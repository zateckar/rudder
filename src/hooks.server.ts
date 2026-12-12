import { sequence, type Handle } from '@sveltejs/kit/hooks';
import { building, dev } from '$app/env';
import { backgroundJobsEnabled } from '#lib/server/background-jobs.ts';
import { holdInstanceLease } from '#lib/server/instance-lease.ts';
import { db } from '#lib/db/index.ts';
import { users, auditLogs, apiKeys } from '#lib/db/schema.ts';
import { eq } from 'drizzle-orm';
import { getSessionIdFromCookies, validateSession } from '#lib/auth/index.ts';
import { AUDITED_READS, classifyRequest, isAuditable } from '#lib/server/audit.ts';
import { touchApiKey } from '#lib/server/api-keys.ts';
import { hashKey } from '#lib/server/encryption.ts';
import { crossOriginWriteRefused } from '#lib/server/cross-origin.ts';
import { recoverInterruptedDeploys } from '#lib/server/recover.ts';
import { migrateLegacyOidcAtStartup } from '#lib/server/oidc-identity.ts';

const securityHeaders: Handle = async ({ event, resolve }) => {
  const response = await resolve(event);

  // Basic security headers
  response.headers.set('X-Content-Type-Options', 'nosniff');
  // DENY, to agree with `frame-ancestors 'none'` in the CSP below rather than
  // contradict it. Modern browsers take frame-ancestors and ignore this header;
  // the two disagreeing only mattered to whoever read them next.
  response.headers.set('X-Frame-Options', 'DENY');
  response.headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  // X-XSS-Protection is deliberately not set: the legacy auditor it enables is
  // removed from current browsers and could itself introduce vulnerabilities.
  // The CSP below is the actual defence.
  response.headers.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');

  // HSTS: only set in production to avoid breaking local dev (HTTP)
  if (process.env.NODE_ENV === 'production') {
    response.headers.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }

  // Content-Security-Policy
  //
  // Pages get theirs from SvelteKit, which is the only thing that can put a
  // nonce on the inline hydration script it emits — see the `csp` block in
  // svelte.config.js. Setting it here as well would overwrite that nonce and
  // break every page, so this only fills in the responses SvelteKit does not
  // cover: API JSON, the Monaco assets, anything else that is not a rendered
  // page. None of those load subresources, so they get a policy that permits
  // nothing at all.
  if (!response.headers.has('Content-Security-Policy')) {
    response.headers.set(
      'Content-Security-Policy',
      "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
    );
  }

  return response;
};

/**
 * Record that an account was used, at most once every few minutes.
 *
 * The users list could say when an account was created and — for OIDC accounts —
 * when the provider last synced it, and nothing at all about a local account that
 * has been dormant for a year. That is the question an operator actually asks
 * before deleting one.
 *
 * Throttled because the alternative is a write on every authenticated request,
 * including every poll of the metrics and container endpoints. Five minutes'
 * granularity is far finer than "when was this last used" needs, and it keeps a
 * page load at zero extra writes.
 */
const LAST_SEEN_INTERVAL_MS = 5 * 60 * 1000;

async function touchLastSeen(userId: string, lastSeenAt: Date | null): Promise<void> {
  const now = new Date();
  if (lastSeenAt && now.getTime() - lastSeenAt.getTime() < LAST_SEEN_INTERVAL_MS) return;

  try {
    await db.update(users).set({ lastSeenAt: now }).where(eq(users.id, userId));
  } catch (e) {
    // Bookkeeping. A failure here must not turn into a failed request.
    console.error('[auth] Could not record last access:', e);
  }
}

const authentication: Handle = async ({ event, resolve }) => {
  let userId: string | null = null;

  // Resolved once, here, and read from `locals` everywhere downstream.
  //
  // This used to set `locals.userId` and `locals.userRole` and stop there, and
  // almost nothing read them: 56 route files instead re-ran this same session
  // validation and user lookup for themselves via an inline
  // `await import('#lib/auth/index.ts')`. A single application page load performed three
  // session validations and three user reads as a result. `locals.auth` now
  // carries the whole context so the helpers in #lib/server/auth are pure
  // reads.
  const sessionId = getSessionIdFromCookies(event.cookies);
  if (sessionId) {
    userId = await validateSession(sessionId);
    if (userId) {
      const user = await db.select().from(users).where(eq(users.id, userId)).get();
      if (user) {
        event.locals.userId = userId;
        event.locals.userRole = user.role;
        event.locals.auth = {
          user: {
            id: user.id,
            username: user.username,
            email: user.email,
            role: user.role as 'admin' | 'member',
            fullName: user.fullName,
          },
          sessionUserId: userId,
        };
        await touchLastSeen(user.id, user.lastSeenAt);
      } else {
        // A session pointing at a user that no longer exists is not a session.
        userId = null;
      }
    }
  }
  event.locals.auth ??= null;

  if (userId && crossOriginWriteRefused(event.request, event.url)) {
    return new Response(JSON.stringify({ error: 'Cross-origin request refused' }), {
      status: 403, headers: { 'Content-Type': 'application/json' },
    });
  }

  // Bearer token auth via API keys (for K8s-compatible API and programmatic access)
  if (!userId) {
    const authHeader = event.request.headers.get('authorization');
    if (authHeader?.startsWith('Bearer ')) {
      const token = authHeader.slice(7).trim();
      if (token) {
        try {
          const keyHash = hashKey(token);
          const apiKey = await db.select().from(apiKeys).where(eq(apiKeys.keyHash, keyHash)).get();
          if (apiKey && (!apiKey.expiresAt || apiKey.expiresAt > new Date())) {
            event.locals.apiUser = true;
            event.locals.teamId = apiKey.teamId;
            event.locals.apiKeyId = apiKey.id;
            event.locals.apiKeyName = apiKey.name;
            await touchApiKey(apiKey.id, apiKey.lastUsedAt);
          }
        } catch (e) {
          console.error('Bearer auth error:', e);
        }
      }
    }
  }

  const response = await resolve(event);

  // Audit every mutating request that carried *some* identity — session or API
  // key.  Previously only session users were recorded, so the entire
  // kubectl/API-key surface mutated state with no trail at all.
  const isMutation =
    event.request.method !== 'GET' &&
    event.request.method !== 'HEAD' &&
    event.request.method !== 'OPTIONS';

  if (userId || event.locals.apiUser) {
    const url = new URL(event.request.url);
    if (isAuditable(url.pathname)) {
      // What was done, not which HTTP verb carried it — see classifyRequest.
      const { action, resourceType, resourceId } = classifyRequest(
        event.request.method,
        url.pathname,
        url.search,
      );

      // Classified first, because whether a *read* is worth recording depends on
      // what it reads and not on its method: a volume backup streams a whole
      // volume to the caller. See `AUDITED_READS`.
      if (!isMutation && !AUDITED_READS.has(action)) return response;

      try {
        await db.insert(auditLogs).values({
          id: crypto.randomUUID(),
          userId: userId ?? null,
          teamId: event.locals.teamId ?? null,
          action,
          resourceType,
          resourceId,
          details: JSON.stringify({
            method: event.request.method,
            path: url.pathname,
            status: response.status,
            // Identify the actor when there is no user behind the request.
            ...(event.locals.apiUser
              ? { via: 'api_key', apiKeyId: event.locals.apiKeyId, apiKeyName: event.locals.apiKeyName }
              : {}),
          }),
          createdAt: new Date(),
        });
      } catch (e) {
        console.error('Failed to write audit log:', e);
      }
    }
  }

  return response;
};

export const handle = sequence(securityHeaders, authentication);

// ── WebSocket routes ─────────────────────────────────────────────────────────
// Registered from inside the app so the handlers share its database connection
// and Podman clients; the HTTP server (Vite in dev, server.js in production)
// only dispatches upgrades to them. SvelteKit itself does not serve upgrades —
// see src/lib/server/ws/registry.ts.
import '#lib/server/ws/handlers.ts';

const legacyOidcIssuer = process.env.OIDC_LEGACY_LINK_MIGRATION_ISSUER?.trim();
if (legacyOidcIssuer) {
  try {
    const result = migrateLegacyOidcAtStartup(legacyOidcIssuer);
    console.log(`[oidc] Migrated ${result.migrated} legacy login link(s). ${result.needsReview} require individual review.`);
  } catch (error) {
    console.error('[oidc] Legacy login link migration was skipped:', error);
  }
}

// ── Single instance ──────────────────────────────────────────────────────────
// Awaited before recovery, which would otherwise fail a deploy that another
// process sharing this database is running. Exits if another process holds it.
if (!building && !(globalThis as any).__instanceLeaseHeld) {
  (globalThis as any).__instanceLeaseHeld = true;
  await holdInstanceLease();
}

// ── Recovery from an interrupted deploy ──────────────────────────────────────
// Before anything else touches the fleet: a deploy that was running when this
// process last stopped left a `pending` deployment row and a `pending` container
// generation that nothing would ever have looked at again. See recover.ts. Runs
// once, at startup only — the same statement at any other time would fail a
// deploy that is legitimately in flight.
if (!(globalThis as any).__recoveryRan) {
  (globalThis as any).__recoveryRan = true;
  recoverInterruptedDeploys()
    .catch((e) => console.error('[recover] Failed to run startup recovery:', e));
}

// ── Geographic database refresh ─────────────────────────────────────────────
import('#lib/server/geoip-policy-data.ts')
  .then(({ startGeographicRefresh }) => startGeographicRefresh())
  .catch((e) => console.error('[geoip] Failed to start database refresh:', e));

// ── Jobs that act on workers and outside services ────────────────────────────
// Off by default under the dev server; see background-jobs.ts.
const backgroundJobs = backgroundJobsEnabled(process.env.RUDDER_BACKGROUND_JOBS, dev);
if (!backgroundJobs && !(globalThis as any).__backgroundJobsNotice) {
  (globalThis as any).__backgroundJobsNotice = true;
  console.warn('[startup] Background jobs are off: no metrics collection, alerts, backups or image updates. ' +
    (dev ? 'The dev server defaults to this so a copied database cannot act on its workers. ' : '') +
    'Set RUDDER_BACKGROUND_JOBS=on to run them.');
}

// ── Background metrics collection ────────────────────────────────────────────
// Guard against re-initialization (e.g. HMR hot reloads in dev)
if (backgroundJobs && !(globalThis as any).__metricsStarted) {
  (globalThis as any).__metricsStarted = true;
  import('#lib/server/metrics.ts')
    .then(({ startMetricsCollection }) => startMetricsCollection())
    .catch((e) => console.error('[metrics] Failed to start collection:', e));
}

// ── Alert evaluation ─────────────────────────────────────────────────────────
// On its own timer rather than as the last step of the metrics cycle, so
// raising `metrics_interval_seconds` no longer silently delays alerting by the
// same amount. See the scheduler note in alerts.ts.
if (backgroundJobs && !(globalThis as any).__alertsStarted) {
  (globalThis as any).__alertsStarted = true;
  import('#lib/server/alerts.ts')
    .then(({ startAlertEvaluation }) => startAlertEvaluation())
    .catch((e) => console.error('[alerts] Failed to start evaluation:', e));
}

// ── Audit and alert retention ────────────────────────────────────────────────
// The two tables that only ever grew. Daily, batched, and off the metrics loop
// because nothing about it is per-cycle work. See retention.ts.
if (!(globalThis as any).__retentionStarted) {
  (globalThis as any).__retentionStarted = true;
  import('#lib/server/retention.ts')
    .then(({ startRetentionSweep }) => startRetentionSweep())
    .catch((e) => console.error('[retention] Failed to start sweep:', e));
}

// ── Backup scheduler ─────────────────────────────────────────────────────────
if (backgroundJobs && !(globalThis as any).__backupStarted) {
  (globalThis as any).__backupStarted = true;
  import('#lib/server/backup.ts')
    .then(({ startBackupScheduler }) => startBackupScheduler())
    .catch((e) => console.error('[backup] Failed to start scheduler:', e));
}

// ── Opt-in automatic image updates ────────────────────────────────────────────
if (backgroundJobs && !(globalThis as any).__imageUpdatesStarted) {
  (globalThis as any).__imageUpdatesStarted = true;
  import('#lib/server/image-updates.ts')
    .then(({ startImageUpdateChecks }) => startImageUpdateChecks())
    .catch((e) => console.error('[image-updates] Failed to start checks:', e));
}

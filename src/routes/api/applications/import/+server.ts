import { json } from '@sveltejs/kit';
import { db } from '#lib/db/index.ts';
import { applications, volumes, workers } from '#lib/db/schema.ts';
import { eq, inArray } from 'drizzle-orm';
import { referencedVolumeIds } from '#lib/server/app-volumes.ts';
import type { RequestHandler } from './$types';
import { requireTeam, route } from '#lib/server/auth.ts';
import { buildAppDomain, assertDomainAvailable, withApplicationDomainWrite } from '#lib/server/domains.ts';
import { normalizeTokenHeader, tokenHeaderNameError } from '#lib/server/oidc.ts';
import { parseExposedPorts, serializeExposedPorts } from '#lib/server/deploy/plan.ts';
import { IMAGE_UPDATE_INTERVAL_ERROR, parseImageUpdateInterval } from '#lib/image-update-settings.ts';
import { RATE_LIMIT_ERROR, parseRateLimit } from '#lib/rate-limit-settings.ts';
import { MAX_SCALE_TO_ZERO_IDLE_MINUTES, SCALE_TO_ZERO_SETTINGS_ERROR } from '#lib/scale-to-zero-policy.ts';
import { APPSEC_RULES_ERROR, appsecRuleError, parseRuleList, serializeAppsecRules } from '#lib/server/appsec.ts';
import { validatedNetworkPolicy, checkGeographicLocations } from '#lib/server/network-access-store.ts';
import { k8sReplicas } from '#lib/server/kubernetes.ts';
import { createApplicationWithQuota } from '#lib/server/quota.ts';

/** A token header name from an imported file, or null if it is unusable. */
function importedTokenHeader(raw: unknown): string | null {
  const name = normalizeTokenHeader(typeof raw === 'string' ? raw : null);
  return name && !tokenHeaderNameError(name) ? name : null;
}

/**
 * The replica count from an imported file, clamped to what every other entry
 * point allows.
 *
 * Both application forms clamp to 1–10 and the Kubernetes scale sub-resource
 * rejects anything outside it, but this route wrote `config.replicas` straight
 * through — so an imported file was the one way for an ordinary member to ask a
 * worker for ten thousand containers, or to put a string in an integer column.
 */
function importedReplicas(raw: unknown): number {
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(n)) return 1;
  return Math.max(1, Math.min(10, Math.trunc(n)));
}

export const POST: RequestHandler = route(async (event) => {
  const body = await event.request.json().catch(() => null) ?? {};
  const { config, name, teamId, workerId } = body;

  if (!config || typeof config !== 'object' || Array.isArray(config) || !name || !teamId || !workerId) {
    return json({ error: 'Missing required fields: config, name, teamId, workerId' }, { status: 400 });
  }

  // Import writes an application into a team — verify the caller belongs to
  // it, otherwise any user could plant an app in someone else's team.
  const ctx = await requireTeam(event, teamId);

  if (config.exportVersion !== undefined && config.exportVersion !== 1) {
    return json({ error: 'Unsupported application export version.' }, { status: 400 });
  }
  if (config.adminNetworkPolicy != null || config.requiresAdminNetworkPolicy) {
    return json({ error: 'This application requires an administrator network policy. Administrator policies cannot be transferred by import.' }, { status: 400 });
  }
  const teamNetworkPolicy = config.teamNetworkPolicy == null
    ? null : await validatedNetworkPolicy(config.teamNetworkPolicy);
  const idle = config.scaleToZeroIdleMinutes ?? null;
  if (idle !== null && (!Number.isSafeInteger(idle) || idle < 1 || idle > MAX_SCALE_TO_ZERO_IDLE_MINUTES)) {
    return json({ error: SCALE_TO_ZERO_SETTINGS_ERROR }, { status: 400 });
  }
  const disabled = config.appsecDisabledRules ?? [];
  if (!Array.isArray(disabled) || disabled.some(rule => typeof rule !== 'number' && typeof rule !== 'string')) {
    return json({ error: APPSEC_RULES_ERROR }, { status: 400 });
  }
  const rules = parseRuleList(disabled.join(','));
  if (!rules || rules.length !== disabled.length || appsecRuleError(rules)) {
    return json({ error: rules && appsecRuleError(rules) || APPSEC_RULES_ERROR }, { status: 400 });
  }
  const autoUpdateIntervalMinutes = parseImageUpdateInterval(config.autoUpdateIntervalMinutes);
  if (autoUpdateIntervalMinutes === null) {
    return json({ error: IMAGE_UPDATE_INTERVAL_ERROR }, { status: 400 });
  }

  // Refused rather than clamped: an imported limit that is not the one the file
  // names is worse than no import, and the form path validates the same range.
  const rateLimitAvg = parseRateLimit(config.rateLimitAvg);
  const rateLimitBurst = parseRateLimit(config.rateLimitBurst);
  if (!rateLimitAvg.ok || !rateLimitBurst.ok) {
    return json({ error: RATE_LIMIT_ERROR }, { status: 400 });
  }

  // The column holds JSON text. An exported file carries it as a string, but a
  // hand-edited one may inline the array, so accept both and nothing else.
  const importedVolumes =
    typeof config.volumes === 'string' && config.volumes
      ? config.volumes
      : Array.isArray(config.volumes)
        ? JSON.stringify(config.volumes)
        : null;

  // A registry volume has to be one of the target team's, the same rule the edit
  // form applies. Without it an imported file naming another team's volume id
  // mounted that team's data under its name and path, and deleting the mount
  // with `registry=1` deleted their registry row.
  const volumeIds = [...new Set(referencedVolumeIds(importedVolumes))];
  if (volumeIds.length) {
    const rows = await db.select({ id: volumes.id, teamId: volumes.teamId })
      .from(volumes).where(inArray(volumes.id, volumeIds)).all();
    if (rows.length !== volumeIds.length || rows.some((row) => row.teamId !== teamId)) {
      return json(
        { error: 'The imported configuration references a volume that does not belong to this team. Remove it from the file and import again.' },
        { status: 400 },
      );
    }
  }

  // Validate name format
  if (!/^[a-z][a-z0-9-]*$/.test(name)) {
    return json({ error: 'Name must start with a lowercase letter and contain only lowercase letters, numbers, and hyphens' }, { status: 400 });
  }

  // Check for unique name
  const existingApp = await db.select().from(applications).where(eq(applications.name, name)).get();
  if (existingApp) {
    return json({ error: `Application name "${name}" is already taken` }, { status: 400 });
  }

  // Validate worker exists
  const worker = await db.select().from(workers).where(eq(workers.id, workerId)).get();
  if (!worker) {
    return json({ error: 'Worker not found' }, { status: 404 });
  }

  const domain = buildAppDomain(name, worker.baseDomain);
  const domainConflict = await assertDomainAvailable(domain);
  if (domainConflict) {
    return json({ error: domainConflict }, { status: 400 });
  }

  // If the imported config has an image-based manifest, update image name for git apps
  let manifest = config.manifest || '';
  if (config.gitRepo && config.type === 'single') {
    try {
      const cfg = JSON.parse(manifest);
      cfg.image = `rudder/${name}:latest`;
      manifest = JSON.stringify(cfg);
    } catch {
      manifest = JSON.stringify({ image: `rudder/${name}:latest` });
    }
  }

  let replicas: number;
  try {
    replicas = config.type === 'k8s' ? k8sReplicas(manifest) : importedReplicas(config.replicas);
  } catch (error) {
    return json({ error: (error as Error).message }, { status: 400 });
  }
  const appId = crypto.randomUUID();

  let quota: ReturnType<typeof createApplicationWithQuota>;
  const reservationConflict = await withApplicationDomainWrite({
    id: appId, name, workerId, domain, type: config.type || 'single', manifest,
    environment: config.environment || null, restartPolicy: config.restartPolicy || 'always',
    healthcheck: config.healthcheck || null,
    exposedPorts: serializeExposedPorts(parseExposedPorts(config.exposedPorts)),
  }, async () => {
  checkGeographicLocations(null, teamNetworkPolicy);
  quota = createApplicationWithQuota({
    id: appId,
    name,
    description: config.description || null,
    workerId,
    teamId,
    domain,
    type: config.type || 'single',
    deploymentFormat: config.deploymentFormat || 'compose',
    manifest,
    environment: config.environment || null,
    volumes: importedVolumes,
    restartPolicy: config.restartPolicy || 'always',
    autoUpdateEnabled: config.autoUpdateEnabled === true,
    autoUpdateIntervalMinutes,
    // Re-parsed rather than trusted: an exported file is user-editable by the
    // time it comes back, and this value ends up deciding what is public.
    // Anything unreadable degrades to undeclared, which is the safe direction —
    // one route rather than several.
    exposedPorts: serializeExposedPorts(parseExposedPorts(config.exposedPorts)),
    rateLimitAvg: rateLimitAvg.ok ? rateLimitAvg.value : null,
    rateLimitBurst: rateLimitBurst.ok ? rateLimitBurst.value : null,
    // Default to the worker's global auth rather than 'none': an imported
    // config should never silently end up less protected than a new app.
    authType: config.authType === 'none' || config.authType === 'oidc' ? config.authType : 'global',
    // Dropped rather than rejected if unusable: an imported file naming a header
    // this installation will not send is worth an application without token
    // forwarding, not a failed import.
    oidcIdTokenHeader: importedTokenHeader(config.oidcIdTokenHeader),
    oidcAccessTokenHeader: importedTokenHeader(config.oidcAccessTokenHeader),
    healthcheck: config.healthcheck || null,
    replicas,
    teamNetworkPolicy,
    appsecDisabledRules: serializeAppsecRules(rules),
    scaleToZeroIdleMinutes: idle,
    gitRepo: config.gitRepo || null,
    gitBranch: config.gitBranch || null,
    gitDockerfile: config.gitDockerfile || null,
    createdBy: ctx.user.id,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  });

  if (reservationConflict) return json({ error: reservationConflict }, { status: 409 });
  if (!quota!.allowed) return json({ error: quota!.message }, { status: 403 });
  return json({ success: true, applicationId: appId, message: `Application "${name}" imported successfully` });
});

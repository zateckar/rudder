/**
 * Routing configuration generated from the database.
 *
 * Workers persist this document as /etc/traefik/dynamic/routes.yml.
 */
import { createHash } from 'node:crypto';
import {
  generateTraefikConfigForApp,
  renderGlobalOidcConfig,
  usableTokenHeaders,
  usesGlobalOidc,
  type AppMiddlewareOptions,
  type AppTokenForwarding,
} from './provisioning';
import { InvalidAppOidcConfig, normalizeOidcSecret, parseAppOidcConfig } from './oidc';
import { domainFormatError, routerName } from './domains';
import { decryptField } from './encryption';
import { MAX_ROUTES_PER_CONTAINER, ROUTE_ENTRYPOINTS, routeKey } from './deploy/plan';
import { networkDenialRule } from './network-access';
import { cachedGeographicPredicates, type GeographicIndex } from './geo-network-policy';
import { geographicDataset } from './geoip-policy-data';
import { hasGeographicRules, type NetworkPolicy } from '#lib/network-access.ts';
import { MAX_RATE_LIMIT } from '#lib/rate-limit-settings.ts';

export interface DynamicConfig {
  http: {
    routers: Record<string, any>;
    services: Record<string, any>;
    middlewares: Record<string, any>;
  };
}

/** What actually goes over the wire — empty sections are omitted. See below. */
export interface ServedConfig {
  http: {
    routers?: Record<string, any>;
    services?: Record<string, any>;
    middlewares?: Record<string, any>;
  };
}

/**
 * Drop sections with nothing in them.
 *
 * Traefik's file provider rejects an empty section outright — a document
 * carrying `"middlewares": {}` fails to load with *"middlewares cannot be a
 * standalone element"*, and the failure is per-file, so one empty map discards
 * every router in the document. An application with no rate limit and no
 * per-app OIDC produces exactly that. Verified against Traefik 3.7.10: the same
 * document without the empty key loads fine.
 */
export function pruneEmptySections(config: DynamicConfig): ServedConfig {
  const http: ServedConfig['http'] = {};
  for (const section of ['routers', 'services', 'middlewares'] as const) {
    const value = config.http[section];
    if (value && Object.keys(value).length > 0) http[section] = value;
  }
  return { http };
}

/**
 * A stored rate limit, if it is one Traefik can take. Rows written before the
 * write sites validated their input can hold fractions or huge values, and one
 * such value makes Traefik reject the worker's entire dynamic document. Ignoring
 * it leaves the app unlimited rather than taking every route on the worker down.
 */
function usableRateLimit(raw: unknown): number | null {
  return typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 1 && raw <= MAX_RATE_LIMIT
    ? raw
    : null;
}

export function buildMiddlewareOpts(app: any): AppMiddlewareOptions | undefined {
  const opts: AppMiddlewareOptions = {};
  let hasOpts = false;

  const rateLimitAvg = usableRateLimit(app.rateLimitAvg);
  if (rateLimitAvg !== null) {
    opts.rateLimitAvg = rateLimitAvg;
    opts.rateLimitBurst = usableRateLimit(app.rateLimitBurst) ?? rateLimitAvg * 2;
    hasOpts = true;
  }

  if (app.authType === 'oidc') {
    opts.authType = 'oidc';
    opts.authConfig = parseAppOidcConfig(decryptField(app.authConfig));
    hasOpts = true;
  }

  if (app.authType === 'none') {
    opts.authType = 'none';
    hasOpts = true;
  }

  // Not gated on authType: whether the worker's middleware is on this router at
  // all is `usesGlobalOidc`'s decision, and duplicating it here is how the
  // reference and the definition would come to disagree.
  const tokenHeaders = usableTokenHeaders({
    idTokenHeader: app.oidcIdTokenHeader,
    accessTokenHeader: app.oidcAccessTokenHeader,
  });
  if (tokenHeaders) {
    opts.tokenHeaders = tokenHeaders;
    hasOpts = true;
  }

  // Extract health check path for Traefik routing
  if (app.healthcheck) {
    try {
      const hc = JSON.parse(app.healthcheck);
      const test = hc.test?.trim() || '';
      // Extract path from curl commands like "curl -f http://localhost:80/health"
      const curlMatch = test.match(/curl\s+.*https?:\/\/[^/]+(\/\S*)/);
      if (curlMatch) {
        opts.healthCheckPath = curlMatch[1].split(/\s+/)[0]; // strip trailing args
        hasOpts = true;
      }
    } catch { /* ignore */ }
  }

  return hasOpts ? opts : undefined;
}

/**
 * One entryPoint of a routed group: the router, and every replica behind it.
 *
 * `ports` is the *replica* dimension — one server per container — and must not
 * be confused with the route dimension. Folding a second published port into
 * this array would make Traefik load-balance the S3 API against the web UI as
 * though they were two copies of one service.
 */
export interface RouteEntry {
  /** `routeKey(index)` — empty for the 443 route. */
  key: string;
  entryPoint: string;
  /** Host ports of the containers behind this router, one per replica. */
  ports: number[];
}

/** One routed group: an application's containers sharing a hostname. */
export interface RouteGroup {
  routerBase: string;
  domain: string;
  /** One per entryPoint, in entryPoint order. Index 0 is the 443 route. */
  entries: RouteEntry[];
  /** Includes compose services, matching the deploy path. */
  middlewareOpts?: AppMiddlewareOptions;
  networkPolicies?: readonly (NetworkPolicy | null)[];
}

/**
 * The applications on a worker that need their own copy of the OIDC middleware.
 *
 * Derived from the same `RouteGroup`s the routers are generated from, and
 * filtered by the same `usesGlobalOidc` those routers use, so the set of
 * middlewares defined is exactly the set referenced. An application that is
 * public, or that runs its own per-app OIDC, asks for nothing here even if it
 * has header names saved — there is no worker session for it to describe.
 */
export function tokenForwardingApps(
  groups: readonly RouteGroup[],
  globalOidcEnabled: boolean,
): AppTokenForwarding[] {
  const apps: AppTokenForwarding[] = [];
  for (const group of groups) {
    if (!usesGlobalOidc(globalOidcEnabled, group.middlewareOpts)) continue;
    const tokens = usableTokenHeaders(group.middlewareOpts?.tokenHeaders);
    if (!tokens) continue;
    apps.push({ routerBase: group.routerBase, ...tokens });
  }
  return apps;
}

/** Merge `source` into `target`, later definitions winning per key. */
function mergeInto(target: DynamicConfig, source: DynamicConfig): void {
  Object.assign(target.http.routers, source.http.routers ?? {});
  Object.assign(target.http.services, source.http.services ?? {});
  Object.assign(target.http.middlewares, source.http.middlewares ?? {});
}

/** Build the dynamic configuration for one set of route groups. */
export function configForRouteGroups(
  groups: RouteGroup[], globalOidcEnabled: boolean, geography?: GeographicIndex,
): DynamicConfig {
  const config: DynamicConfig = { http: { routers: {}, services: {}, middlewares: {} } };
  const geographicRoutes = new Map<string, {
    hosts: Set<string>; predicates: string[]; entryPoints: string[]; tls: unknown;
  }>();

  for (const group of groups) {
    if (!group.entries.length || !group.entries[0].ports.length || !group.domain) continue;

    // Skipped, not serialised. This path reads `applications.domain` straight
    // out of the database, so it reaches rows written before the domain was
    // validated at the write sites — and the value becomes the interior of a
    // ``Host(`…`)`` rule, which Traefik parses as an expression. Dropping the
    // one route is the fail-closed option: throwing would make
    // `buildWorkerDynamicConfig` fail and cost every *other* application on the
    // worker its routing too.
    const malformed = domainFormatError(group.domain);
    if (malformed) {
      console.error(
        `[traefik-config] Refusing to route "${group.routerBase}": ${malformed}`,
      );
      continue;
    }

    const generated: DynamicConfig = generateTraefikConfigForApp(
      group.routerBase, group.domain, group.entries, true, group.middlewareOpts, globalOidcEnabled,
    );
    if (group.networkPolicies) {
      const policies = group.networkPolicies;
      const geographic = policies.some(hasGeographicRules);
      const policyKey = geographic ? JSON.stringify(policies) : '';
      for (const [name, router] of Object.entries(generated.http.routers)) {
        if (name.endsWith('-secure-ws')) continue; // covered by the higher-priority 443 denial route
        if (geographic) {
          const key = JSON.stringify([policyKey, router.entryPoints, router.tls]);
          let routes = geographicRoutes.get(key);
          if (!routes) {
            routes = {
              hosts: new Set(),
              predicates: cachedGeographicPredicates(policyKey, policies, geography),
              entryPoints: router.entryPoints,
              tls: router.tls,
            };
            geographicRoutes.set(key, routes);
          }
          routes.hosts.add(router.rule);
          continue;
        }
        const rule = networkDenialRule(router.rule, policies);
        if (!rule) continue;
        // Keep the normal host router for allowed clients. The denial router
        // wins over regular routes and learning overlays.
        const identity = JSON.stringify([group.domain, router.entryPoints]);
        const denialName = 'rudder-network-deny-' + createHash('sha256').update(identity).digest('hex');
        generated.http.routers[denialName] = {
          rule,
          entryPoints: router.entryPoints,
          tls: router.tls,
          priority: 1_000_000,
          service: 'noop@internal',
        };
      }
    }

    mergeInto(config, generated);
  }

  for (const [key, { hosts, predicates, entryPoints, tls }] of geographicRoutes) {
    const identity = createHash('sha256').update(key).digest('hex');
    const rules = [...hosts].sort();
    for (let offset = 0; offset < rules.length; offset += 32) {
      const hostRule = rules.slice(offset, offset + 32).join(' || ');
      for (const [shard, predicate] of predicates.entries()) {
        config.http.routers[`rudder-network-geo-${identity}-${offset}-${shard}`] = {
          rule: predicate ? `(${hostRule}) && (${predicate})` : hostRule,
          entryPoints,
          tls,
          priority: 1_000_000,
          service: 'noop@internal',
        };
      }
    }
  }
  return config;
}

/**
 * Assemble the served document from already-resolved inputs.
 *
 * Split out from `buildWorkerDynamicConfig` so the part that decides what goes
 * over the wire is a pure function with tests — in particular that empty
 * sections never survive, which Traefik rejects at whole-file granularity.
 */
export function assembleWorkerConfig(
  groups: RouteGroup[],
  globalOidcEnabled: boolean,
  globalOidcMiddleware?: DynamicConfig | null,
  geography?: GeographicIndex,
): ServedConfig {
  const config = configForRouteGroups(groups, globalOidcEnabled, geography);
  if (globalOidcMiddleware) mergeInto(config, globalOidcMiddleware);
  return pruneEmptySections(config);
}

/**
 * The complete dynamic configuration for a worker.
 *
 * `crowdsec` and `security-headers` are deliberately absent: they never change,
 * and leaving them in their own static file means a worker that somehow ends up
 * with no routes still has its protective middlewares. Worker OIDC *is*
 * included, so changing it no longer needs a manual push.
 */
/** A stored route, as the config generator needs it. */
interface StoredRoute {
  entryPoint: string;
  hostPort: number;
}

/**
 * A container's routes, from `containers.routes` or from the primary columns.
 *
 * Tolerant on purpose. This runs on every configuration fetch for every worker,
 * and a row holding something unexpected must cost that container its extra
 * routes, not cost the whole worker its routing — `buildWorkerDynamicConfig`
 * failing takes every *other* application down with it, which is the same
 * reasoning `domainFormatError` is skipped rather than thrown on below.
 */
export function containerRoutes(container: {
  routes?: string | null;
  exposedPort: number | null;
}): StoredRoute[] {
  const fallback: StoredRoute[] = container.exposedPort
    ? [{ entryPoint: ROUTE_ENTRYPOINTS[0], hostPort: container.exposedPort }]
    : [];
  if (!container.routes) return fallback;
  try {
    const parsed = JSON.parse(container.routes);
    if (!Array.isArray(parsed) || parsed.length === 0) return fallback;
    const routes: StoredRoute[] = [];
    for (const route of parsed.slice(0, MAX_ROUTES_PER_CONTAINER)) {
      const hostPort = Number(route?.hostPort);
      const entryPoint = String(route?.entryPoint ?? '');
      // An entryPoint this worker does not bind would produce a router Traefik
      // silently never serves. Dropping it is what makes the mismatch visible
      // as a missing URL rather than as a request that hangs.
      if (!Number.isInteger(hostPort) || hostPort <= 0) return fallback;
      if (!(ROUTE_ENTRYPOINTS as readonly string[]).includes(entryPoint)) return fallback;
      routes.push({ entryPoint, hostPort });
    }
    return routes.length > 0 ? routes : fallback;
  } catch {
    return fallback;
  }
}

/**
 * The routed groups on a worker, in a stable order.
 */
export async function routeGroupsForWorker(
  workerId: string,
  networkPolicy: NetworkPolicy | null = null,
): Promise<RouteGroup[]> {
  // Imported lazily so the pure generators above stay usable from tests and
  // from modules that must not open the database.
  const [{ db }, { applications, containers }, { and, eq }] = await Promise.all([
    import('#lib/db/index.ts'),
    import('#lib/db/schema.ts'),
    import('drizzle-orm'),
  ]);

  // `state = 'active'` is what makes blue/green work: generation N+1 is created
  // as `pending` and is therefore invisible here until the deploy has verified
  // it, and generation N flips to `draining` at cutover and disappears from the
  // next fetch. Rows default to `active`, so nothing changes for an application
  // deployed before generations existed.
  const rows = await db
    // Manifest, environment and labels can dwarf the routes, especially across replicas.
    .select({
      app: {
        id: applications.id, authType: applications.authType, authConfig: applications.authConfig,
        rateLimitAvg: applications.rateLimitAvg, rateLimitBurst: applications.rateLimitBurst,
        oidcIdTokenHeader: applications.oidcIdTokenHeader, oidcAccessTokenHeader: applications.oidcAccessTokenHeader,
        healthcheck: applications.healthcheck, adminNetworkPolicy: applications.adminNetworkPolicy,
        teamNetworkPolicy: applications.teamNetworkPolicy,
      },
      container: {
        routerName: containers.routerName, domain: containers.domain,
        exposedPort: containers.exposedPort, routes: containers.routes,
      },
    })
    .from(containers)
    .innerJoin(applications, eq(containers.applicationId, applications.id))
    .where(
      and(
        eq(containers.workerId, workerId),
        eq(containers.state, 'active'),
        eq(containers.status, 'running'),
      ),
    )
    .all();

  // Some legacy deployments share a router name. Keep each application's
  // backends and policy on its own router even when their normalized names match.
  const groupIdentity = (appId: string, storedName: string, domain: string) =>
    JSON.stringify([appId, storedName, domain]);
  const routerOwners = new Map<string, string>();
  const ambiguousNames = new Set<string>();
  for (const { app, container } of rows) {
    if (!container.routerName || !container.domain || !container.exposedPort) continue;
    const name = routerName(container.routerName);
    const identity = groupIdentity(app.id, container.routerName, container.domain);
    const owner = routerOwners.get(name);
    if (owner && owner !== identity) ambiguousNames.add(name);
    routerOwners.set(name, identity);
  }

  const byRouter = new Map<string, RouteGroup>();
  const invalidAuthApps = new Set<string>();
  for (const { app, container } of rows) {
    if (invalidAuthApps.has(app.id) || !container.routerName || !container.domain || !container.exposedPort) continue;

    // `containers.routes` when the row has it, the primary columns otherwise.
    // Null is every container deployed before the column existed, and it means
    // the single 443 route those containers have always had — not "no routes".
    const routes = containerRoutes(container);

    // Keyed by the *443* router name, which is what `containers.router_name`
    // holds for every row old and new. Grouping by each route's own name would
    // put an application's second port in its own group and lose the ordering
    // the entryPoint assignment depends on.
    const routerBase = ambiguousNames.has(routerName(container.routerName))
      ? 'rudder-route-' + createHash('sha256')
        .update(groupIdentity(app.id, container.routerName, container.domain)).digest('hex').slice(0, 32)
      : container.routerName;
    const existing = byRouter.get(routerBase);
    if (existing) {
      // A replica. It adds a server to each of the group's routers rather than
      // a router of its own.
      routes.forEach((route, index) => {
        const entry = existing.entries[index];
        if (entry) entry.ports.push(route.hostPort);
      });
      continue;
    }
    let middlewareOpts;
    try { middlewareOpts = buildMiddlewareOpts(app); }
    catch (error) {
      if (!(error instanceof InvalidAppOidcConfig)) throw error;
      invalidAuthApps.add(app.id);
      console.warn(`[routing] Withholding routes for application ${app.id}: ${error.message}`);
      continue;
    }
    byRouter.set(routerBase, {
      routerBase,
      domain: container.domain,
      entries: routes.map((route, index) => ({
        key: routeKey(index),
        entryPoint: route.entryPoint,
        ports: [route.hostPort],
      })),
      // Apply the same authentication and rate limits across all deployment formats.
      middlewareOpts,
      networkPolicies: [networkPolicy, app.adminNetworkPolicy, app.teamNetworkPolicy],
    });
  }

  return [...byRouter.values()].sort((a, b) => a.routerBase.localeCompare(b.routerBase));
}

export async function buildWorkerDynamicConfig(workerId: string): Promise<ServedConfig> {
  const [{ db }, { workers }, { eq }, { decryptField, encryptField }] = await Promise.all([
    import('#lib/db/index.ts'),
    import('#lib/db/schema.ts'),
    import('drizzle-orm'),
    import('./encryption'),
  ]);

  const worker = await db.select({
    id: workers.id, networkPolicy: workers.networkPolicy, baseDomain: workers.baseDomain,
    oidcEnabled: workers.oidcEnabled, oidcProviderUrl: workers.oidcProviderUrl,
    oidcClientId: workers.oidcClientId, oidcClientSecret: workers.oidcClientSecret,
    oidcEncryptionKey: workers.oidcEncryptionKey, oidcCallbackPath: workers.oidcCallbackPath,
  }).from(workers).where(eq(workers.id, workerId)).get();
  if (!worker) throw new Error(`Worker ${workerId} not found`);

  const groups = await routeGroupsForWorker(workerId, worker.networkPolicy);

  const globalOidcConfigured = !!(
    worker.oidcEnabled && worker.oidcProviderUrl && worker.oidcClientId &&
    worker.oidcClientSecret && worker.baseDomain
  );

  let globalOidcMiddleware: DynamicConfig | null = null;

  // Worker OIDC travels with the routes rather than being pushed over SSH, so
  // the middleware and the routers referencing it can never be out of step.
  if (globalOidcConfigured) {
    const clientSecret = decryptField(worker.oidcClientSecret);
    const { secret, rotated } = normalizeOidcSecret(decryptField(worker.oidcEncryptionKey));
    if (rotated) {
      // Persist immediately: this runs on every fetch, and a secret that is
      // regenerated each time would invalidate every session on every poll.
      await db.update(workers)
        .set({ oidcEncryptionKey: encryptField(secret) })
        .where(eq(workers.id, worker.id));
    }
    if (clientSecret) {
      globalOidcMiddleware = Bun.YAML.parse(
        renderGlobalOidcConfig(
          worker.baseDomain!,
          {
            providerURL: worker.oidcProviderUrl!,
            clientID: worker.oidcClientId!,
            clientSecret,
            secret,
            callbackPath: worker.oidcCallbackPath,
          },
          // The per-application copies travel with the routers that reference
          // them, which is why token forwarding needs no separate push.
          tokenForwardingApps(groups, globalOidcConfigured),
        ),
      ) as DynamicConfig;
    }
  }

  const geography = groups.some((group) => group.networkPolicies?.some(hasGeographicRules))
    ? (await geographicDataset())?.index : undefined;
  return assembleWorkerConfig(groups, globalOidcConfigured, globalOidcMiddleware, geography);
}

/** Only project the router table. Middleware definitions contain secrets. */
export function dashboardRoutes({ http }: ServedConfig) {
  return Object.entries(http.routers ?? {}).map(([router, config]) => ({
    router,
    rule: config.rule,
    entrypoint: (config.entryPoints ?? config.entrypoints ?? []).join(', '),
    service: config.service,
  }));
}

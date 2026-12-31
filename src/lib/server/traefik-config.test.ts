import { describe, expect, test } from 'bun:test';
import {
  configForRouteGroups,
  dashboardRoutes,
  type DynamicConfig,
  buildMiddlewareOpts,
  pruneEmptySections,
  assembleWorkerConfig,
  containerRoutes,
  tokenForwardingApps,
} from './traefik-config';
import { generateTraefikConfigForApp } from './provisioning';
import { traefikRouterName } from './domains';
import { encryptField } from './encryption';

const OIDC = {
  providerURL: 'https://idp.example.com',
  clientID: 'shop',
  clientSecret: 'sh',
  sessionEncryptionKey: 'a'.repeat(32),
};

function appConfig(name: string, domain: string, port: number, ws = true,
  opts?: Parameters<typeof generateTraefikConfigForApp>[4], global = false): DynamicConfig {
  return generateTraefikConfigForApp(name, domain, [{ key: '', entryPoint: 'websecure', ports: [port] }], ws, opts, global);
}

describe('file routing — routers', () => {
  const doc = appConfig('shop', 'shop.example.com', 31000);

  test('drops the docker-provider-only enable flag', () => {
    expect(JSON.stringify(doc)).not.toContain('traefik.enable');
  });

  test('carries the Host rule verbatim', () => {
    expect(doc.http.routers['shop-secure'].rule).toBe('Host(`shop.example.com`)');
  });

  test('uses an entryPoint list', () => {
    expect(doc.http.routers['shop-secure'].entryPoints).toEqual(['websecure']);
  });

  test('uses a TLS object with a certificate resolver', () => {
    expect(doc.http.routers['shop-secure'].tls).toEqual({ certResolver: 'letsencrypt' });
  });

  test('keeps the middleware chain and its order', () => {
    expect(doc.http.routers['shop-secure'].middlewares).toEqual([
      'crowdsec@file',
      'security-headers@file',
    ]);
  });

  test('points the router at its service', () => {
    expect(doc.http.routers['shop-secure'].service).toBe('shop');
  });

  test('keeps the WebSocket router', () => {
    expect(doc.http.routers['shop-secure-ws'].rule).toContain('Header(`Upgrade`');
  });
});

describe('file routing — services', () => {
  test('uses a servers list', () => {
    const doc = appConfig('shop', 'shop.example.com', 31000);
    expect(doc.http.services.shop.loadBalancer.servers).toEqual([
      { url: 'http://127.0.0.1:31000' },
    ]);
  });

  test('adds the health check block', () => {
    const doc = appConfig('shop', 'shop.example.com', 31000, true, {
      healthCheckPath: '/healthz',
    });
    expect(doc.http.services.shop.loadBalancer.healthCheck).toEqual({
      path: '/healthz',
      interval: '10s',
      timeout: '5s',
    });
  });
});

describe('file routing — middlewares', () => {
  test('rate limit numbers deserialise as numbers, not strings', () => {
    const doc = appConfig('shop', 'shop.example.com', 31000, true, {
      rateLimitAvg: 100,
      rateLimitBurst: 250,
    });
    const rl = doc.http.middlewares['shop-ratelimit'].rateLimit;
    expect(rl.average).toBe(100);
    expect(rl.burst).toBe(250);
    expect(typeof rl.average).toBe('number');
    // A duration stays a string — Traefik parses it itself.
    expect(rl.period).toBe('1s');
  });

  test('only uses file-provider references', () => {
    const doc = appConfig('shop', 'shop.example.com', 31000, true, {
      rateLimitAvg: 100,
    });
    expect(doc.http.routers['shop-secure'].middlewares).toContain('shop-ratelimit@file');
    expect(JSON.stringify(doc)).not.toContain('@docker');
  });

  test('per-app OIDC keeps the plugin schema exactly as the plugin expects', () => {
    const doc = appConfig('shop', 'shop.example.com', 31000, true, {
      authType: 'oidc',
      authConfig: { ...OIDC, allowedUsers: ['a@example.com', 'b@example.com'] },
    });
    const plugin = doc.http.middlewares['shop-oidc'].plugin['traefik-oidc-auth'];
    expect(plugin.Provider.Url).toBe('https://idp.example.com');
    expect(plugin.Provider.UsePkce).toBe(true);
    expect(plugin.Secret).toHaveLength(32);
    expect(plugin.CallbackUri).toBe('/oidc/callback');
    expect(plugin.Authorization.CheckOnEveryRequest).toBe(true);
  });

  test('scopes and claims are arrays', () => {
    const doc = appConfig('shop', 'shop.example.com', 31000, true, {
      authType: 'oidc',
      authConfig: { ...OIDC, allowedUsers: ['a@example.com', 'b@example.com'] },
    });
    const plugin = doc.http.middlewares['shop-oidc'].plugin['traefik-oidc-auth'];
    expect(plugin.Scopes).toEqual(['openid', 'profile', 'email', 'offline_access']);
    expect(plugin.SessionCookie.MaxAge).toBe(604800);
    expect(plugin.Authorization.AssertClaims[0].Name).toBe('email');
    expect(plugin.Authorization.AssertClaims[0].AnyOf).toEqual([
      'a@example.com',
      'b@example.com',
    ]);
  });

  test('global OIDC is referenced but not redefined', () => {
    const doc = appConfig('shop', 'shop.example.com', 31000, true, undefined, true);
    expect(doc.http.routers['shop-secure'].middlewares).toContain('global-oidc@file');
    // The middleware itself comes from the worker's OIDC settings, merged in by
    // buildWorkerDynamicConfig.
    expect(doc.http.middlewares['global-oidc']).toBeUndefined();
  });

  test('the WebSocket route inherits the complete protected middleware chain', () => {
    const { http } = appConfig('shop', 'shop.example.com', 31000, true, {
      rateLimitAvg: 10, tokenHeaders: { idTokenHeader: 'X-Id' },
    }, true);
    for (const name of ['shop-secure', 'shop-secure-ws']) {
      expect(http.routers[name].middlewares).toEqual([
        'crowdsec@file', 'security-headers@file', 'shop-ratelimit@file', 'shop-oidc-tokens@file',
      ]);
    }
  });

  test('per-app login replaces global login and rejects unsafe bypass matchers', () => {
    const { http } = appConfig('shop', 'shop.example.com', 31000, true, {
      authType: 'oidc',
      authConfig: { ...OIDC, providerURL: OIDC.providerURL + '/.well-known/openid-configuration',
        scopes: ['openid'], callbackURL: '/custom', excludedURLs: ['/health', '/invalid path'] },
    }, true);
    expect(http.routers['shop-secure'].middlewares).toEqual([
      'crowdsec@file', 'security-headers@file', 'shop-oidc@file',
    ]);
    const plugin = http.middlewares['shop-oidc'].plugin['traefik-oidc-auth'];
    expect(plugin.BypassAuthenticationRule).toBe('PathPrefix(`/health`)');
    expect(plugin.Provider.Url).toBe(OIDC.providerURL);
    expect(plugin.Scopes).toEqual(['openid', 'offline_access']);
    expect(plugin.CallbackUri).toBe('/custom');
  });

  test('uses the native file-provider schema', () => {
    const doc = appConfig('shop', 'shop.example.com', 31000, true, {
      rateLimitAvg: 10,
      authType: 'oidc',
      authConfig: { ...OIDC, excludedURLs: ['/health', '/metrics'] },
    });
    const flat = JSON.stringify(doc);
    expect(flat).not.toContain('traefik.http.');
    expect(flat).not.toContain('loadbalancer');
    expect(flat).not.toContain('certresolver');
  });
});

test('literal boolean strings stay strings in OIDC credentials and service names', () => {
  const { http } = configForRouteGroups([{
    routerBase: 'true', domain: 'shop.example.com',
    entries: [{ key: '', entryPoint: 'websecure', ports: [31000] }],
    middlewareOpts: { authType: 'oidc', authConfig: { ...OIDC, clientID: 'true', clientSecret: 'false' } },
  }], false);
  expect(http.routers['true-secure'].service).toBe('true');
  expect(http.middlewares['true-oidc'].plugin['traefik-oidc-auth'].Provider)
    .toMatchObject({ ClientId: 'true', ClientSecret: 'false', UsePkce: true });
});

describe('containerRoutes', () => {
  test('a container with no routes column keeps the single route it has always had', () => {
    // Every container deployed before this column existed. Reading null as "no
    // routes" would take every one of them off the air on the next config fetch.
    expect(containerRoutes({ routes: null, exposedPort: 31000 })).toEqual([
      { entryPoint: 'websecure', hostPort: 31000 },
    ]);
  });

  test('reads the stored routes when the row has them', () => {
    const routes = JSON.stringify([
      { entryPoint: 'websecure', hostPort: 31000 },
      { entryPoint: 'websecure-1', hostPort: 31001 },
    ]);
    expect(containerRoutes({ routes, exposedPort: 31000 })).toEqual([
      { entryPoint: 'websecure', hostPort: 31000 },
      { entryPoint: 'websecure-1', hostPort: 31001 },
    ]);
  });

  test('falls back rather than throwing on a row it cannot read', () => {
    // This runs on every configuration fetch for every worker. Throwing would
    // fail `buildWorkerDynamicConfig` and cost every *other* application on the
    // worker its routing, over one bad row.
    for (const routes of ['not json', '{}', '[]', '[{"entryPoint":"websecure"}]']) {
      expect(containerRoutes({ routes, exposedPort: 31000 }), routes).toEqual([
        { entryPoint: 'websecure', hostPort: 31000 },
      ]);
    }
  });

  test('refuses an entryPoint this worker does not bind', () => {
    // A router on an unbound entryPoint is one Traefik accepts and never
    // serves — a request that hangs instead of a URL that is visibly missing.
    const routes = JSON.stringify([
      { entryPoint: 'websecure', hostPort: 31000 },
      { entryPoint: 'websecure-9', hostPort: 31001 },
    ]);
    expect(containerRoutes({ routes, exposedPort: 31000 })).toEqual([
      { entryPoint: 'websecure', hostPort: 31000 },
    ]);
  });
});

describe('long application names', () => {
  // A router base is the application's name plus eight hex digits of its id, so
  // a 60-character name gives a 69-character identifier. Anything that normalised
  // it again cut at 63 characters, which removed the id: two applications with
  // long names then shared a router, and replicas were attached under a service
  // name the lookup did not use.
  const LONG = 'a'.repeat(60);
  const APP = 'abcdef1234567890';
  const OTHER_APP = 'fedcba0987654321';
  const base = traefikRouterName(APP, LONG);

  test('the identifier keeps the application id', () => {
    expect(base.length).toBe(69);
    expect(base.endsWith('-abcdef12')).toBe(true);
  });

  test('the generator names its routers and services with the full identifier', () => {
    const { http } = generateTraefikConfigForApp(base, 'app.example.com', [
      { key: '', entryPoint: 'websecure', ports: [31000] },
      { key: 'p1', entryPoint: 'websecure-1', ports: [31001] },
    ]);
    expect(http.routers[base + '-secure'].service).toBe(base);
    expect(http.services[base].loadBalancer.servers[0].url).toBe('http://127.0.0.1:31000');
    expect(http.services[base + '-p1'].loadBalancer.servers[0].url).toBe('http://127.0.0.1:31001');
  });

  test('replicas attach to the services the generator defined', () => {
    const doc = configForRouteGroups(
      [
        {
          routerBase: base,
          domain: 'app.example.com',
          entries: [
            { key: '', entryPoint: 'websecure', ports: [31000, 31010] },
            { key: 'p1', entryPoint: 'websecure-1', ports: [31001, 31011] },
          ],
        },
      ],
      false,
    );
    expect(doc.http.services[base].loadBalancer.servers.map((s: any) => s.url)).toEqual([
      'http://127.0.0.1:31000',
      'http://127.0.0.1:31010',
    ]);
    expect(doc.http.services[`${base}-p1`].loadBalancer.servers.map((s: any) => s.url)).toEqual([
      'http://127.0.0.1:31001',
      'http://127.0.0.1:31011',
    ]);
  });

  test('two applications with the same long name keep separate routers', () => {
    const other = traefikRouterName(OTHER_APP, LONG);
    expect(other).not.toBe(base);
    const doc = configForRouteGroups(
      [
        { routerBase: base, domain: 'one.example.com', entries: [{ key: '', entryPoint: 'websecure', ports: [31000] }] },
        { routerBase: other, domain: 'two.example.com', entries: [{ key: '', entryPoint: 'websecure', ports: [32000] }] },
      ],
      false,
    );
    expect(doc.http.services[base].loadBalancer.servers).toEqual([{ url: 'http://127.0.0.1:31000' }]);
    expect(doc.http.services[other].loadBalancer.servers).toEqual([{ url: 'http://127.0.0.1:32000' }]);
  });
});

describe('configForRouteGroups', () => {
  test('replicas collapse into one service with one server each', () => {
    const doc = configForRouteGroups(
      [{ routerBase: 'shop', domain: 'shop.example.com', entries: [{ key: '', entryPoint: 'websecure', ports: [31000, 31001, 31002] }] }],
      false,
    );
    expect(doc.http.services.shop.loadBalancer.servers).toEqual([
      { url: 'http://127.0.0.1:31000' },
      { url: 'http://127.0.0.1:31001' },
      { url: 'http://127.0.0.1:31002' },
    ]);
    expect(Object.keys(doc.http.routers)).toEqual(['shop-secure', 'shop-secure-ws']);
  });

  test('replicas and ports are different axes, and stay so', () => {
    // The mistake this exists to catch: three replicas each publishing two
    // ports is two routers of three servers, not one router of six. Folding
    // the port dimension into `ports` would make Traefik load-balance the S3
    // API against the web UI as though they were copies of one service — half
    // the requests to each would reach the wrong process.
    const doc = configForRouteGroups(
      [
        {
          routerBase: 'shop',
          domain: 'shop.example.com',
          entries: [
            { key: '', entryPoint: 'websecure', ports: [31000, 31010, 31020] },
            { key: 'p1', entryPoint: 'websecure-1', ports: [31001, 31011, 31021] },
          ],
        },
      ],
      false,
    );

    expect(doc.http.services.shop.loadBalancer.servers.map((s: any) => s.url)).toEqual([
      'http://127.0.0.1:31000',
      'http://127.0.0.1:31010',
      'http://127.0.0.1:31020',
    ]);
    expect(doc.http.services['shop-p1'].loadBalancer.servers.map((s: any) => s.url)).toEqual([
      'http://127.0.0.1:31001',
      'http://127.0.0.1:31011',
      'http://127.0.0.1:31021',
    ]);
    expect(doc.http.routers['shop-p1-secure'].entryPoints).toEqual(['websecure-1']);
  });

  test('the extra route carries the WAF but not the login flow', () => {
    const doc = configForRouteGroups(
      [
        {
          routerBase: 'shop',
          domain: 'shop.example.com',
          entries: [
            { key: '', entryPoint: 'websecure', ports: [31000] },
            { key: 'p1', entryPoint: 'websecure-1', ports: [31001] },
          ],
        },
      ],
      true,
    );
    expect(doc.http.routers['shop-secure'].middlewares).toContain('global-oidc@file');
    expect(doc.http.routers['shop-p1-secure'].middlewares).toContain('crowdsec@file');
    expect(doc.http.routers['shop-p1-secure'].middlewares).not.toContain('global-oidc@file');
  });

  test('several applications merge without colliding', () => {
    const doc = configForRouteGroups(
      [
        { routerBase: 'shop', domain: 'shop.example.com', entries: [{ key: '', entryPoint: 'websecure', ports: [31000] }] },
        { routerBase: 'shop-api', domain: 'shop-api.example.com', entries: [{ key: '', entryPoint: 'websecure', ports: [31001] }] },
      ],
      false,
    );
    expect(Object.keys(doc.http.routers).sort()).toEqual([
      'shop-api-secure',
      'shop-api-secure-ws',
      'shop-secure',
      'shop-secure-ws',
    ]);
    expect(doc.http.services.shop.loadBalancer.servers[0].url).toBe('http://127.0.0.1:31000');
    expect(doc.http.services['shop-api'].loadBalancer.servers[0].url).toBe('http://127.0.0.1:31001');
  });

  test('a group with no running container is skipped, not emitted empty', () => {
    const doc = configForRouteGroups(
      [{ routerBase: 'shop', domain: 'shop.example.com', entries: [{ key: '', entryPoint: 'websecure', ports: [] }] }],
      false,
    );
    expect(doc.http.routers).toEqual({});
    expect(doc.http.services).toEqual({});
  });

  test('a group whose domain is not a hostname is skipped, not serialised', () => {
    // This path reads `applications.domain` straight from the database, so it
    // reaches rows written before the domain was validated on the way in. The
    // value becomes the interior of a ``Host(`…`)`` rule, which Traefik parses
    // as an expression: a backtick closes the matcher and what follows is rule
    // logic — here a second, longer router for a host this application does not
    // own, which Traefik would prefer over the real one.
    const doc = configForRouteGroups(
      [
        {
          routerBase: 'evil',
          domain: 'evil.example.com`) || Host(`victim.example.com',
          entries: [{ key: '', entryPoint: 'websecure', ports: [31000] }],
        },
      ],
      false,
    );
    expect(doc.http.routers).toEqual({});
    expect(doc.http.services).toEqual({});
    expect(JSON.stringify(doc)).not.toContain('victim');
  });

  test('one bad domain does not cost the other applications their routes', () => {
    // Skipping the group rather than throwing is the point: a single malformed
    // row must not fail whole-worker config generation and take every other
    // application offline with it.
    const doc = configForRouteGroups(
      [
        { routerBase: 'evil', domain: 'a`) || Host(`b', entries: [{ key: '', entryPoint: 'websecure', ports: [31000] }] },
        { routerBase: 'shop', domain: 'shop.example.com', entries: [{ key: '', entryPoint: 'websecure', ports: [31001] }] },
      ],
      false,
    );
    expect(Object.keys(doc.http.routers).sort()).toEqual(['shop-secure', 'shop-secure-ws']);
    expect(doc.http.services.shop.loadBalancer.servers[0].url).toBe('http://127.0.0.1:31001');
  });

  test('authType none suppresses OIDC even when the worker has it', () => {
    const doc = configForRouteGroups(
      [
        {
          routerBase: 'shop',
          domain: 'shop.example.com',
          entries: [{ key: '', entryPoint: 'websecure', ports: [31000] }],
          middlewareOpts: { authType: 'none' },
        },
      ],
      true,
    );
    expect(doc.http.routers['shop-secure'].middlewares).not.toContain('global-oidc@file');
  });
});

describe('pruneEmptySections', () => {
  // Traefik 3.7.10 rejects a document containing an empty section with
  // "middlewares cannot be a standalone element", and rejects the *whole file*
  // — so one empty map takes every router on the worker down. An application
  // with no rate limit and no per-app OIDC produces exactly that document.
  // Confirmed on a live worker: identical document minus the empty key loads.
  test('drops a section with nothing in it', () => {
    const served = pruneEmptySections(
      configForRouteGroups([{ routerBase: 'shop', domain: 'shop.example.com', entries: [{ key: '', entryPoint: 'websecure', ports: [31000] }] }], false),
    );
    expect(served.http.routers).toBeDefined();
    expect(served.http.services).toBeDefined();
    expect('middlewares' in served.http).toBe(false);
  });

  test('keeps a section that has content', () => {
    const served = pruneEmptySections(
      configForRouteGroups(
        [
          {
            routerBase: 'shop',
            domain: 'shop.example.com',
            entries: [{ key: '', entryPoint: 'websecure', ports: [31000] }],
            middlewareOpts: { rateLimitAvg: 10 },
          },
        ],
        false,
      ),
    );
    expect(Object.keys(served.http.middlewares!)).toEqual(['shop-ratelimit']);
  });

  test('a worker with no applications yields no sections at all', () => {
    const served = pruneEmptySections(configForRouteGroups([], false));
    expect(served).toEqual({ http: {} });
  });
});

describe('assembleWorkerConfig', () => {
  const GROUPS = [{ routerBase: 'shop', domain: 'shop.example.com', entries: [{ key: '', entryPoint: 'websecure', ports: [31000] }] }];

  test('never serves an empty section', () => {
    // The pruning has to happen on the path that actually reaches the worker,
    // not merely be available. Traefik discards the entire file over one empty
    // map, so this is the difference between routing and a fleet of 404s.
    const served = assembleWorkerConfig(GROUPS, false);
    for (const [name, section] of Object.entries(served.http)) {
      expect(Object.keys(section as object).length, `${name} is empty`).toBeGreaterThan(0);
    }
    expect('middlewares' in served.http).toBe(false);
  });

  test('merges the worker OIDC middleware in alongside the routes', () => {
    const oidc = {
      http: {
        routers: { 'global-oidc-callback': { rule: 'Host(`auth.example.com`)' } },
        services: {},
        middlewares: { 'global-oidc': { plugin: { 'traefik-oidc-auth': { Secret: 'x' } } } },
      },
    };
    const served = assembleWorkerConfig(GROUPS, true, oidc);
    expect(served.http.middlewares!['global-oidc']).toBeDefined();
    expect(served.http.routers!['global-oidc-callback']).toBeDefined();
    expect(served.http.routers!['shop-secure'].middlewares).toContain('global-oidc@file');
  });

  test('a worker with nothing deployed serves an empty document', () => {
    expect(assembleWorkerConfig([], false)).toEqual({ http: {} });
  });
});

describe('buildMiddlewareOpts', () => {
  test('reports nothing for an application with no routing settings', () => {
    expect(buildMiddlewareOpts({ authType: 'global' })).toBeUndefined();
  });

  test('derives the burst from the average when unset', () => {
    expect(buildMiddlewareOpts({ rateLimitAvg: 40 })).toMatchObject({
      rateLimitAvg: 40,
      rateLimitBurst: 80,
    });
  });

  test('ignores stored rate limits Traefik cannot parse as integers', () => {
    // These came from rows written before the write sites validated input; a
    // fractional or huge average makes Traefik reject the whole worker document.
    for (const rateLimitAvg of [0.5, 1e300, -3, NaN, '0.5' as any]) {
      expect(buildMiddlewareOpts({ rateLimitAvg })).toBeUndefined();
    }
    expect(buildMiddlewareOpts({ rateLimitAvg: 40, rateLimitBurst: 2.5 })).toMatchObject({
      rateLimitAvg: 40,
      rateLimitBurst: 80,
    });
  });

  test('extracts the health check path from a curl healthcheck', () => {
    const opts = buildMiddlewareOpts({
      healthcheck: JSON.stringify({ test: 'curl -f http://localhost:80/healthz' }),
    });
    expect(opts?.healthCheckPath).toBe('/healthz');
  });

  test('malformed auth config does not become an unauthenticated app by accident', () => {
    for (const authConfig of [null, '{not json', 'null', '{}']) {
      expect(() => buildMiddlewareOpts({ authType: 'oidc', authConfig })).toThrow(/OIDC/);
    }
  });

  // ── auth_config is encrypted at rest ───────────────────────────────────────
  //
  // The column carries the per-app OIDC client secret and the plugin's AES key.
  // It was stored in plain text while every other credential went through
  // `encryptField`; both shapes have to keep working, because rows written
  // before the change are still in deployed databases.

  test('reads an encrypted auth config', () => {
    const cfg = {
      providerURL: 'https://idp.example.com',
      clientID: 'shop',
      clientSecret: 'super-secret',
      sessionEncryptionKey: 'a'.repeat(32),
    };
    const opts = buildMiddlewareOpts({
      authType: 'oidc',
      authConfig: encryptField(JSON.stringify(cfg)),
    });
    expect(opts?.authConfig).toEqual(cfg);
  });

  test('still reads a legacy plaintext auth config', () => {
    const cfg = {
      providerURL: 'https://idp.example.com',
      clientID: 'shop',
      clientSecret: 'super-secret',
      sessionEncryptionKey: 'a'.repeat(32),
    };
    const opts = buildMiddlewareOpts({ authType: 'oidc', authConfig: JSON.stringify(cfg) });
    expect(opts?.authConfig).toEqual(cfg);
  });

  test('encryptField does not double-encrypt on re-save', () => {
    const once = encryptField('{"clientSecret":"s"}')!;
    expect(encryptField(once)).toBe(once);
  });

  test('the stored form does not contain the secret in the clear', () => {
    const stored = encryptField(JSON.stringify({ clientSecret: 'super-secret' }))!;
    expect(stored).not.toContain('super-secret');
    expect(stored).not.toContain('clientSecret');
  });

  test('carries the token header names an application saved', () => {
    expect(
      buildMiddlewareOpts({ oidcIdTokenHeader: 'X-Id', oidcAccessTokenHeader: '  ' })?.tokenHeaders,
    ).toEqual({ idTokenHeader: 'X-Id', accessTokenHeader: null });
  });

  test('an application that named no header is still an application with no settings', () => {
    expect(buildMiddlewareOpts({ oidcIdTokenHeader: null, oidcAccessTokenHeader: '' })).toBeUndefined();
  });
});

describe('tokenForwardingApps', () => {
  const group = (routerBase: string, middlewareOpts: any) => ({
    routerBase,
    domain: `${routerBase}.example.com`,
    entries: [{ key: '', entryPoint: 'websecure', ports: [3000] }],
    middlewareOpts,
  });

  test('names the applications whose routers reference a copy of the middleware', () => {
    const groups = [
      group('shop', { tokenHeaders: { idTokenHeader: 'X-Id' } }),
      group('blog', undefined),
    ];
    expect(tokenForwardingApps(groups, true)).toEqual([
      { routerBase: 'shop', idTokenHeader: 'X-Id', accessTokenHeader: null },
    ]);
  });

  test('nothing at all when the worker has no global OIDC', () => {
    const groups = [group('shop', { tokenHeaders: { idTokenHeader: 'X-Id' } })];
    expect(tokenForwardingApps(groups, false)).toEqual([]);
  });

  test('skips an application that is not routed through the worker middleware', () => {
    // Defining a middleware nothing references is only clutter, but the two
    // decisions have to be made by the same function — the dangerous direction
    // is a router naming a middleware that was never defined.
    const groups = [
      group('public', { authType: 'none', tokenHeaders: { idTokenHeader: 'X-Id' } }),
      group('own-idp', {
        authType: 'oidc',
        authConfig: OIDC,
        tokenHeaders: { idTokenHeader: 'X-Id' },
      }),
      group('opted-out', { useGlobalAuth: false, tokenHeaders: { idTokenHeader: 'X-Id' } }),
    ];
    expect(tokenForwardingApps(groups, true)).toEqual([]);
  });

  test('every middleware a generated router names is one the renderer defines', () => {
    // The invariant the whole design rests on: Traefik drops a router whose
    // middleware is missing, so the application would 404 rather than 401.
    const groups = [
      group('shop', { tokenHeaders: { idTokenHeader: 'X-Id' } }),
      group('blog', { tokenHeaders: { accessTokenHeader: 'X-Access' } }),
      group('plain', undefined),
    ];
    const config = configForRouteGroups(groups, true);
    const referenced = Object.values(config.http.routers)
      .flatMap((r: any) => r.middlewares ?? [])
      .filter((m: string) => m.endsWith('-oidc-tokens@file'));
    const defined = tokenForwardingApps(groups, true).map((a) => `${a.routerBase}-oidc-tokens@file`);

    expect(referenced.length).toBeGreaterThan(0);
    expect([...new Set(referenced)].sort()).toEqual(defined.sort());
  });
});

test('dashboard lists control-plane routers without sending middleware credentials', () => {
  const config = appConfig('shop', 'shop.example.com', 31000, true, {
    authType: 'oidc', authConfig: { ...OIDC, clientSecret: 'hidden-secret' },
  });
  config.http.routers.callback = { entrypoints: ['websecure'], service: 'noop@internal' };
  const routes = dashboardRoutes(config);
  expect(routes.map(row => row.router)).toEqual(['shop-secure', 'shop-secure-ws', 'callback']);
  expect(routes.every(row => row.entrypoint === 'websecure')).toBe(true);
  expect(JSON.stringify(routes)).not.toContain('hidden-secret');
  expect(dashboardRoutes({ http: {} })).toEqual([]);
});

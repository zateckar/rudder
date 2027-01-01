import { describe, expect, test } from 'bun:test';
import {
  PLATFORM_IMAGES,
  generateProvisioningScript,
  isPlainPathPrefix,
  renderGlobalOidcConfig,
  type AppTokenForwarding,
} from './index';

const controlPlane = {
  endpoint: 'https://rudder.example.com/x',
  appsecEndpoint: 'https://rudder.example.com/a',
  token: 'deadbeef',
};

describe('isPlainPathPrefix', () => {
  test('accepts ordinary absolute paths', () => {
    for (const path of ['/', '/health', '/api/v1/status', '/a-b_c.d/~x', '/%20encoded']) {
      expect(isPlainPathPrefix(path), path).toBe(true);
    }
  });

  test('rejects anything that is not an absolute path', () => {
    for (const path of ['health', '', 'http://x/y', ' /health']) {
      expect(isPlainPathPrefix(path), path).toBe(false);
    }
  });

  test('rejects the characters Traefik reads as rule syntax', () => {
    for (const path of ['/x`', "/x'", '/x"', '/x(', '/x)', '/x|', '/x&', '/x,', '/x y', '/x\\y']) {
      expect(isPlainPathPrefix(path), path).toBe(false);
    }
  });

  test('rejects non-strings', () => {
    expect(isPlainPathPrefix(undefined)).toBe(false);
    expect(isPlainPathPrefix(null)).toBe(false);
    expect(isPlainPathPrefix(42)).toBe(false);
  });
});

describe('renderGlobalOidcConfig', () => {
  const rendered = renderGlobalOidcConfig('apps.example.com', {
    providerURL: 'https://idp.example.com',
    clientID: 'rudder-worker',
    clientSecret: 's3cr3t',
    secret: 'a'.repeat(32),
  });
  const doc = Bun.YAML.parse(rendered) as any;
  const mw = doc.http.middlewares['global-oidc'].plugin['traefik-oidc-auth'];

  test('substitutes every placeholder', () => {
    expect(rendered).not.toMatch(/\{\{[A-Z][A-Z0-9_]*\}\}/);
  });

  test('uses one absolute callback URL for the whole worker', () => {
    // This is what makes a single IdP registration cover every application.
    expect(mw.CallbackUri).toBe('https://auth.apps.example.com/oidc/callback');
  });

  test('shares the session cookie across every subdomain', () => {
    expect(mw.SessionCookie.Domain).toBe('.apps.example.com');
    expect(mw.SessionCookie.MaxAge).toBe(604800);
    expect(mw.Scopes).toEqual(['openid', 'profile', 'email', 'offline_access']);
    expect(mw.SessionCookie.Secure).toBe(true);
    expect(mw.SessionCookie.HttpOnly).toBe(true);
  });

  test('re-checks claims on every request, because the cookie is shared', () => {
    expect(mw.Authorization.CheckOnEveryRequest).toBe(true);
  });

  test('carries a 32-character secret', () => {
    expect(String(mw.Secret)).toHaveLength(32);
  });

  test('reduces a stored discovery URL to the issuer', () => {
    // Rows written before the field was validated still hold discovery URLs,
    // and the plugin appends the path itself — so shipping one verbatim gives
    // the provider a doubled path and a 404 on the first login attempt. Fixed
    // here as well as on save so a re-provision repairs an existing worker.
    const doc = Bun.YAML.parse(
      renderGlobalOidcConfig('apps.example.com', {
        providerURL: 'https://idp.example.com/realms/x/.well-known/openid-configuration',
        clientID: 'rudder-worker',
        clientSecret: 's3cr3t',
        secret: 'a'.repeat(32),
      }),
    ) as any;
    expect(doc.http.middlewares['global-oidc'].plugin['traefik-oidc-auth'].Provider.Url).toBe(
      'https://idp.example.com/realms/x',
    );
  });

  test('booleans deserialise as booleans, not strings', () => {
    expect(typeof mw.Provider.UsePkce).toBe('boolean');
    expect(typeof mw.SessionCookie.Secure).toBe('boolean');
    expect(typeof mw.Authorization.CheckOnEveryRequest).toBe('boolean');
  });

  test('routes the callback host through a service-less router', () => {
    const router = doc.http.routers['global-oidc-callback'];
    expect(router.rule).toBe('Host(`auth.apps.example.com`)');
    expect(router.service).toBe('noop@internal');
    expect(router.middlewares).toEqual(['global-oidc']);
    expect(router.tls.certResolver).toBe('letsencrypt');
  });

  function callbackUriFor(callbackPath: string | null | undefined): string {
    const doc = Bun.YAML.parse(
      renderGlobalOidcConfig('apps.example.com', {
        providerURL: 'https://idp.example.com',
        clientID: 'rudder-worker',
        clientSecret: 's3cr3t',
        secret: 'a'.repeat(32),
        callbackPath,
      }),
    ) as any;
    return doc.http.middlewares['global-oidc'].plugin['traefik-oidc-auth'].CallbackUri;
  }

  test('honours a callback path the identity provider already has registered', () => {
    // Providers compare redirect URIs by exact string; /oauth2/callback is the
    // other common convention, and a mismatch fails at the IdP, not here.
    expect(callbackUriFor('/oauth2/callback')).toBe('https://auth.apps.example.com/oauth2/callback');
  });

  test('falls back to the default path when none is set or the stored one is junk', () => {
    const expected = 'https://auth.apps.example.com/oidc/callback';
    expect(callbackUriFor(null)).toBe(expected);
    expect(callbackUriFor('')).toBe(expected);
    // A path that slipped past validation must not produce a broken CallbackUri
    // — that would make the middleware unbuildable and cost Traefik the whole file.
    expect(callbackUriFor('oauth2/callback')).toBe(expected);
    expect(callbackUriFor('/cb?next=x')).toBe(expected);
  });
});

describe('identity headers', () => {
  const oidcConfig = {
    providerURL: 'https://idp.example.com',
    clientID: 'rudder-worker',
    clientSecret: 's3cr3t',
    secret: 'a'.repeat(32),
  };

  function headersOf(middleware: string, apps: AppTokenForwarding[] = []): any[] {
    const doc = Bun.YAML.parse(
      renderGlobalOidcConfig('apps.example.com', oidcConfig, apps),
    ) as any;
    return doc.http.middlewares[middleware]?.plugin['traefik-oidc-auth'].Headers;
  }

  test('every application under worker OIDC gets the identity headers', () => {
    const names = headersOf('global-oidc').map((h) => h.Name);
    expect(names).toEqual([
      'X-Forwarded-User',
      'X-Forwarded-Email',
      'X-Forwarded-Preferred-Username',
      'X-Forwarded-Groups',
    ]);
  });

  test('never sets Authorization on its own', () => {
    // An application that uses that header for its own API tokens would find
    // them replaced on every request. It has to be asked for by name.
    expect(headersOf('global-oidc').map((h) => h.Name)).not.toContain('Authorization');
  });

  test('wraps every template so Traefik passes it to the plugin verbatim', () => {
    // Traefik runs dynamic configuration files through text/template before
    // parsing them. An unescaped {{ .claims.email }} is evaluated by Traefik,
    // against a context with no claims, and the plugin receives "".
    for (const header of headersOf('global-oidc')) {
      const value = header.Value ?? header.Values;
      expect(value).toStartWith('{{`');
      expect(value).toEndWith('`}}');
      // A backtick inside would close the raw string literal early and turn the
      // rest into Traefik template syntax.
      expect(value.slice(3, -3)).not.toContain('`');
    }
  });

  test('a claim the provider did not send renders empty, not "<no value>"', () => {
    // Go prints a missing map key as `<no value>`, and an application would
    // create an account named that.
    for (const header of headersOf('global-oidc')) {
      expect(header.Value ?? header.Values).toContain('{{ with ');
    }
  });

  test('groups use Values, so an empty list deletes the header', () => {
    const groups = headersOf('global-oidc').find((h) => h.Name === 'X-Forwarded-Groups');
    // The plugin deletes a header whose Values render to an empty array; with
    // `Value` it would be set to the empty string and any client-supplied
    // leftover under that name would merely be blanked, not removed.
    expect(groups.Value).toBeUndefined();
    expect(groups.Values).toContain('mapToJsonArray');
    expect(groups.Values).toContain('[]');
  });
});

describe('token forwarding', () => {
  const oidcConfig = {
    providerURL: 'https://idp.example.com',
    clientID: 'rudder-worker',
    clientSecret: 's3cr3t',
    secret: 'a'.repeat(32),
  };

  function render(apps: AppTokenForwarding[]): any {
    return Bun.YAML.parse(renderGlobalOidcConfig('apps.example.com', oidcConfig, apps));
  }

  test('defines nothing extra when no application asked for its tokens', () => {
    expect(Object.keys(render([]).http.middlewares)).toEqual(['global-oidc']);
  });

  test('gives an application that asked a copy of the whole middleware', () => {
    const doc = render([{ routerBase: 'shop', idTokenHeader: 'X-Auth-Request-Id-Token' }]);
    const shared = doc.http.middlewares['global-oidc'].plugin['traefik-oidc-auth'];
    const copy = doc.http.middlewares['shop-oidc-tokens'].plugin['traefik-oidc-auth'];

    // Same client, same Secret, same cookie: the copy accepts the session any
    // other application on the worker established.
    expect(copy.Secret).toBe(shared.Secret);
    expect(copy.Provider).toEqual(shared.Provider);
    expect(copy.CallbackUri).toBe(shared.CallbackUri);
    expect(copy.SessionCookie).toEqual(shared.SessionCookie);

    // The headers are the only difference.
    expect(copy.Headers).toEqual([
      ...shared.Headers,
      { Name: 'X-Auth-Request-Id-Token', Value: '{{`{{ .idToken }}`}}' },
    ]);
  });

  test('sends only the tokens that were named', () => {
    const doc = render([{ routerBase: 'shop', accessTokenHeader: 'X-Token' }]);
    const headers = doc.http.middlewares['shop-oidc-tokens'].plugin['traefik-oidc-auth'].Headers;
    const added = headers.filter((h: any) => !h.Name.startsWith('X-Forwarded-'));
    expect(added).toEqual([{ Name: 'X-Token', Value: '{{`{{ .accessToken }}`}}' }]);
  });

  test('prefixes the scheme for Authorization and nothing else', () => {
    const doc = render([
      { routerBase: 'shop', idTokenHeader: 'Authorization', accessTokenHeader: 'X-Token' },
    ]);
    const headers = doc.http.middlewares['shop-oidc-tokens'].plugin['traefik-oidc-auth'].Headers;
    const by = (name: string) => headers.find((h: any) => h.Name === name).Value;
    expect(by('Authorization')).toBe('{{`Bearer {{ .idToken }}`}}');
    expect(by('X-Token')).toBe('{{`{{ .accessToken }}`}}');
  });

  test('one copy per application, and only for the ones that asked', () => {
    const doc = render([
      { routerBase: 'shop', idTokenHeader: 'X-Id' },
      { routerBase: 'blog', accessTokenHeader: 'X-Access' },
    ]);
    expect(Object.keys(doc.http.middlewares).sort()).toEqual([
      'blog-oidc-tokens',
      'global-oidc',
      'shop-oidc-tokens',
    ]);
  });

  test('drops a header name that would not survive as configuration', () => {
    // These are rejected where they are saved, so reaching the renderer means a
    // row written before that validation existed. An unusable `Name:` makes the
    // plugin fail to build, which costs every application on the worker its
    // routing — not just this one.
    const doc = render([
      { routerBase: 'shop', idTokenHeader: 'X-Bad"\nName: evil', accessTokenHeader: 'X-Good' },
    ]);
    const headers = doc.http.middlewares['shop-oidc-tokens'].plugin['traefik-oidc-auth'].Headers;
    const added = headers.filter((h: any) => !h.Name.startsWith('X-Forwarded-'));
    expect(added).toEqual([{ Name: 'X-Good', Value: '{{`{{ .accessToken }}`}}' }]);
  });

  test('an application whose names are all unusable gets no copy at all', () => {
    // A middleware defined but never referenced is only clutter; the danger is
    // the reverse, and `usesGlobalOidc` keeps the two decisions in one place.
    const doc = render([{ routerBase: 'shop', idTokenHeader: 'Cookie' }]);
    expect(Object.keys(doc.http.middlewares)).toEqual(['global-oidc']);
  });

});

describe('generateProvisioningScript', () => {
  const script = generateProvisioningScript('worker-1', {
    controlPlane,
    baseDomain: 'apps.example.com',
    bouncerKey: 'bouncer-key',
    sshPort: 2222,
  });

  test('leaves no unsubstituted placeholder', () => {
    expect(script).not.toMatch(/\{\{[A-Z][A-Z0-9_]*\}\}/);
  });

  test('removes obsolete OIDC files without deleting the last routing snapshot', () => {
    expect(script).toContain('rm -f /etc/traefik/dynamic/global-oidc.yml');
    expect(script).not.toMatch(/rm .*routes\.yml/);
    const fetch = script.indexOf('if /usr/local/bin/rudder-traefik-config.sh; then');
    const clear = script.indexOf('rm -f /var/lib/rudder/routing-fetch.json');
    expect(clear).toBeGreaterThan(0);
    expect(fetch).toBeGreaterThan(clear);
    expect(script.indexOf('systemctl enable --now rudder-traefik-config.timer')).toBeGreaterThan(fetch);
  });

  test('the WAF middleware does not refuse traffic when AppSec cannot answer', () => {
    // The bouncer plugin defaults to blocking when the AppSec server is
    // unreachable or erroring, and this middleware is first in every router's
    // chain — so with the defaults, every application on the worker returned
    // 403 to everyone for as long as CrowdSec was not answering. Applying a
    // rule exclusion restarts CrowdSec, so that window was reached by using
    // Rudder as intended, and nothing in Rudder could show it: a bouncer-side
    // 403 is not a decision and appears in no `cscli` output.
    const crowdsecYml = Buffer.from(
      script.match(/echo "([^"]*)" \| base64 -d > \/etc\/traefik\/dynamic\/crowdsec\.yml/)![1],
      'base64',
    ).toString();

    expect(crowdsecYml).toContain('crowdsecAppsecUnreachableBlock: false');
    expect(crowdsecYml).toContain('crowdsecAppsecFailureBlock: false');
    // And only the head of a body is inspected. The default is 10 MB, buffered
    // in Traefik and run through CRS under a 10-second timeout, which turned
    // file uploads into 403s for the uploader.
    expect(crowdsecYml).toContain('crowdsecAppsecBodyLimit: 65536');
  });

  test('preserves Go template syntax used by podman commands', () => {
    // The substitution regex must not consume Podman's Go template fields.
    expect(script).toContain('{{.Digest}}');
    expect(script).toContain('{{.Status}}');
  });

  describe('worker identity token', () => {
    test('registration and routing use the same token', () => {
      const http = script;

      expect(http).toContain('WORKER_TOKEN=deadbeef');
      const env = Buffer.from(
        http.match(/echo "([^"]*)" \| base64 -d > \/etc\/rudder\/traefik-config\.env/)![1],
        'base64',
      ).toString();
      expect(env).toContain("CONFIG_TOKEN='deadbeef'");
    });

    test('is kept out of a world-readable file', () => {
      expect(script).toContain('chmod 600 /etc/rudder/worker.env');
    });
  });

  describe('control-plane Basic credentials', () => {
    const withBasic = (basicUser?: string | null, basicPassword?: string | null) =>
      generateProvisioningScript('worker-1', {
        controlPlane: { ...controlPlane, basicUser, basicPassword },
      });

    /** The traefik-config.env the script writes, decoded. */
    const fetchEnv = (source: string) =>
      Buffer.from(
        source.match(/echo "([^"]*)" \| base64 -d > \/etc\/rudder\/traefik-config\.env/)![1],
        'base64',
      ).toString();

    test('are written to the fetch environment when configured', () => {
      const env = fetchEnv(withBasic('proxyuser', 'proxypass'));
      expect(env).toContain("CONFIG_BASIC_USER='proxyuser'");
      expect(env).toContain("CONFIG_BASIC_PASS='proxypass'");
    });

    test('are shell-quoted, because the file they land in is sourced', () => {
      // Unquoted, a password like this leaves an unmatched double quote in
      // traefik-config.env; `. "$ENV_FILE"` then fails and the worker stops
      // fetching entirely, for a reason that shows up nowhere near the field
      // it was typed into.
      const env = fetchEnv(withBasic('user2', 'pa"ss\\word'));
      expect(env).toContain(`CONFIG_BASIC_PASS='pa"ss\\word'`);
    });

    test('a single quote in the password is escaped, not terminated', () => {
      const env = fetchEnv(withBasic('user2', "it's"));
      expect(env).toContain(`CONFIG_BASIC_PASS='it'\\''s'`);
    });

    test('never reach the script as shell text, so nothing in them is expanded on the worker', () => {
      // An unquoted heredoc used to expand these as root at write time: `$$`
      // corrupted the password and `$(...)` ran. Base64 means the script text
      // carries none of the raw characters at all.
      const script = withBasic('user$(id)', 'pa$$w0rd `id` \\x');
      expect(script).not.toContain('pa$$w0rd');
      expect(script).not.toContain('$(id)');
      const env = fetchEnv(script);
      expect(env).toContain(`CONFIG_BASIC_PASS='pa$$w0rd \`id\` \\x'`);
      expect(env).toContain(`CONFIG_BASIC_USER='user$(id)'`);
    });

    test('are absent entirely when not configured', () => {
      // Not "written as empty": the fetch script branches on the username being
      // set, and an empty one would send `Authorization: Basic :` instead of the
      // bearer token — turning a working worker into a 401.
      const env = fetchEnv(withBasic(null, null));
      expect(env).not.toContain('CONFIG_BASIC_USER');
      expect(env).toContain('CONFIG_TOKEN=');
    });

    test('land in the same 600 file as the token', () => {
      expect(withBasic('u', 'p')).toContain('chmod 600 /etc/rudder/traefik-config.env');
    });
  });

  test('embeds every required config blob', () => {
    // A missing template variable renders as an empty string, which would
    // silently produce `echo "" | base64 -d > <file>` and an empty config.
    for (const target of [
      '/etc/traefik/traefik.yml',
      '/etc/traefik/dynamic/crowdsec.yml',
      '/etc/crowdsec/acquis.yaml',
      '/etc/containers/registries.conf',
    ]) {
      expect(script).not.toContain(`echo "" | base64 -d > ${target}`);
    }
  });

  /** Decode a base64 blob `source` writes to `target`. */
  function blobIn(source: string, target: string): string {
    const m = source.match(new RegExp(`echo "([^"]*)" \\| base64 -d > ${target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    if (!m) throw new Error(`no blob written to ${target}`);
    return Buffer.from(m[1], 'base64').toString('utf-8');
  }

  /** Decode a base64 blob the script writes to `target`. */
  function blobFor(target: string): string {
    return blobIn(script, target);
  }

  test('Traefik uses only the file provider and has no Podman socket', () => {
    const config = Bun.YAML.parse(blobIn(script, '/etc/traefik/traefik.yml')) as any;
    const unit = blobIn(script, '/etc/systemd/system/traefik-container.service');
    expect(config.providers.file.watch).toBe(true);
    expect(config.providers.docker).toBeUndefined();
    expect(unit).not.toMatch(/podman\.sock|docker\.sock|podman-api-socket.service/);
    expect(unit).toContain('/etc/traefik/dynamic:/etc/traefik/dynamic:ro,z');
    expect(unit).not.toContain('{{');
  });

  test('observes only the out-of-band AppSec scenario before evaluating default profiles', () => {
    const encoded = script.match(/echo "([A-Za-z0-9+/=]+)" \| base64 -d &&\n\s*\{ \[ ! -s "\$profiles"/)?.[1];
    expect(encoded).toBeDefined();
    const profile = Buffer.from(encoded!, 'base64').toString('utf8');
    const unit = blobFor('/etc/systemd/system/crowdsec-container.service');
    expect(profile).toContain('Alert.GetScenario() == "crowdsecurity/crowdsec-appsec-outofband"');
    expect(profile).toContain('on_success: break');
    expect(profile).not.toContain('decisions:');
    expect(unit).toContain('/etc/crowdsec/profiles.yaml.local:/etc/crowdsec/profiles.yaml.local:ro,z');
  });

  test('installs every AppSec config the acquisition references', () => {
    // The CrowdSec container re-fetches the hub on every start and does not
    // persist /etc/crowdsec, so an appsec_config that is not in COLLECTIONS is
    // simply absent at boot. CrowdSec then exits fatally — "no appsec-config
    // found" — and restarts forever, taking the WAF down with it. Verified on a
    // live worker.
    const acquis = blobFor('/etc/crowdsec/acquis.d/appsec.yaml');
    const unit = blobFor('/etc/systemd/system/crowdsec-container.service');
    const collections = unit.match(/COLLECTIONS=([^"]*)/)![1].split(/\s+/);

    const configs = [...acquis.matchAll(/^\s*-\s*(crowdsecurity\/\S+)$/gm)].map((m) => m[1]);
    expect(configs).toContain('crowdsecurity/crs');

    for (const config of configs) {
      const collection =
        config === 'crowdsecurity/crs'
          ? 'crowdsecurity/appsec-crs'
          : config === 'crowdsecurity/appsec-default'
            ? null // ships with the image
            : config;
      if (collection) expect(collections).toContain(collection);
    }
  });

  describe('per-application rule exclusions', () => {
    // `rudder/exclusions` is the one appsec_config that is *not* a hub item, so
    // the test above cannot cover it. It arrives by bind mount instead, and the
    // failure mode is the same one that test documents: an appsec_config the
    // acquisition names but CrowdSec cannot find is a fatal start, forever, with
    // the WAF down.
    test('the acquisition names it and the container is given a file for it', () => {
      const acquis = blobFor('/etc/crowdsec/acquis.d/appsec.yaml');
      const unit = blobFor('/etc/systemd/system/crowdsec-container.service');

      expect(acquis).toContain('- rudder/exclusions');
      expect(unit).toContain(
        '/etc/rudder/appsec/rudder-exclusions.yaml:/etc/crowdsec/appsec-configs/rudder-exclusions.yaml',
      );
    });

    test('the file exists before the container that mounts it starts', () => {
      // Podman creates a *directory* at a bind-mount source that does not
      // exist, and CrowdSec then fails to load the config the acquisition names.
      const created = script.indexOf('base64 -d > /etc/rudder/appsec/rudder-exclusions.yaml');
      const started = script.indexOf('systemctl start crowdsec-container.service');
      expect(created).toBeGreaterThan(-1);
      expect(started).toBeGreaterThan(created);
    });

    test('new workers start with the fleet baseline before their first config fetch', () => {
      const baseline = blobFor('/etc/rudder/appsec/rudder-exclusions.yaml');
      expect(baseline).toContain('name: rudder/exclusions');
      expect(baseline).toContain('on_load:');
      expect(baseline).toContain('RemoveOutBandRuleByID(911100)');
      expect(baseline).toContain('RemoveOutBandRuleByID(920420)');
    });

    test('AppSec fetches with the worker credential', () => {
      expect(script).toContain('systemctl enable --now rudder-appsec-config.timer');
      const env = Buffer.from(
        script.match(/echo "([^"]*)" \| base64 -d > \/etc\/rudder\/appsec-config\.env/)![1],
        'base64',
      ).toString();
      expect(env).toContain("APPSEC_ENDPOINT='https://rudder.example.com/a'");
      expect(env).toContain("APPSEC_TOKEN='deadbeef'");
      expect(script).toContain('chmod 600 /etc/rudder/appsec-config.env');
    });
  });

  test('opens the configured SSH port in the firewall', () => {
    expect(script).toContain('local SSH_PORT="2222"');
  });

  describe('mTLS certificate step', () => {
    const step = script.match(/^step_mtls_certs\(\) \{[\s\S]*?^\}$/m)?.[0] ?? '';

    test('reissues the client certificate once it is inside 30 days of expiry', () => {
      // A year-long certificate used to be emitted again, expired, on every run.
      expect(step).toContain('openssl x509 -checkend "$RENEW_WINDOW"');
      expect(step).toContain('RENEW_WINDOW=$((30 * 86400))');
    });

    test('checks each file on its own rather than keying the whole step on ca.key', () => {
      expect(step).toContain('[ ! -s "$CERTS/client.crt" ]');
      expect(step).toContain('[ ! -s "$CERTS/client.key" ]');
      expect(step).toContain('[ ! -s "$CERTS/ca.crt" ]');
    });

    test('fails the step on an openssl error instead of discarding it', () => {
      expect(step).not.toContain('2>/dev/null');
      expect(step).toContain('-days 365 || return 1');
    });
  });

  test('the host metrics listener binds to loopback only', () => {
    // `nc -l -p 9100` with no address listens on every interface. The metrics
    // are for the control plane's local scrape, not for the network.
    const metricsHttp = blobFor('/usr/local/bin/rudder-metrics-http.sh');
    expect(metricsHttp).toContain('nc -l -q 1 127.0.0.1 9100');
    expect(metricsHttp).not.toMatch(/nc -l -p 9100/);
  });

  describe('Podman API route', () => {
    test('requires a verified client certificate when there is a base domain', () => {
      const routing = blobFor('/etc/traefik/dynamic/podman-api.yml');
      expect(routing).toContain('Host(`podman-api.apps.example.com`)');
      expect(routing).toContain('clientAuthType: RequireAndVerifyClientCert');
      expect(routing).toContain('options: podman-mtls');
    });

    test('is not published at all without a base domain', () => {
      // There used to be a "notls" variant for this case: a catch-all
      // ``PathPrefix(`/`)`` router with no clientAuth block. Traefik listens on
      // 443 and the firewall admits 443, so it published the root-equivalent
      // Podman API to anyone who could reach the worker — `POST
      // /containers/create` with a privileged bind mount of `/` is host
      // takeover. It cannot be secured in place, because Traefik binds
      // tls.options to a router's SNI and a catch-all has no host to bind to.
      const noDomain = generateProvisioningScript('worker-1', { controlPlane, bouncerKey: 'k' });

      // The blob is empty, so the guard around the write is not taken and the
      // stale file from any earlier run is removed instead.
      expect(blobIn(noDomain, '/etc/traefik/dynamic/podman-api.yml')).toBe('');
      expect(noDomain).toContain('rm -f /etc/traefik/dynamic/podman-api.yml');
      expect(noDomain).not.toContain('PathPrefix(`/`)');
    });

    test('never claims mTLS on a run that did not configure it', () => {
      // This line was unconditional, so the operator was told the Podman API was
      // "secured with mTLS client certificate authentication" on exactly the
      // runs where it was not secured at all.
      const noDomain = generateProvisioningScript('worker-1', { controlPlane, bouncerKey: 'k' });
      expect(noDomain).toContain('Podman API NOT published');
    });
  });

  test('lets containers reach aardvark-dns on the bridge gateway', () => {
    // The input chain is traversed by container→host traffic, so without these
    // two rules every application on the worker loses DNS: name resolution
    // between services, and outbound requests by hostname. Verified on a live
    // worker — removing them breaks `nslookup` in any container on a
    // user-defined network, which is every container Rudder deploys.
    expect(script).toContain('iifname "podman*" meta l4proto { tcp, udp } th dport 53 accept');
    expect(script).toContain('iifname "cni-podman*" meta l4proto { tcp, udp } th dport 53 accept');
  });

  test('keeps the host services blocked from the bridges', () => {
    // The DNS exception must stay an exception. Nothing may accept container
    // traffic to the Podman API, the CrowdSec LAPI or the metrics endpoint.
    for (const port of ['8080', '8081', '7422', '9100', '6060']) {
      expect(script).not.toContain(`th dport ${port} accept`);
      expect(script).not.toContain(`tcp dport ${port} accept`);
    }
  });

  test('treats the firewall as non-fatal but reports it when skipped', () => {
    // It must not abort provisioning on a host without nftables, but it also
    // must not disappear silently — a worker with no firewall used to report
    // complete success.
    expect(script).toContain('soft_step "firewall" step_firewall');
    expect(script).toContain('STEP_SKIP:${name}');
  });

  test('hard-fails on steps the worker cannot run without', () => {
    for (const critical of ['podman', 'mtls-certs', 'podman-api', 'traefik-config']) {
      expect(script).toContain(`step "${critical}" step_`);
    }
  });

  test('falls back to port 22 when none is given', () => {
    const noPort = generateProvisioningScript('worker-1', {
      controlPlane,
      baseDomain: 'apps.example.com',
      bouncerKey: 'bouncer-key',
    });
    expect(noPort).toContain('local SSH_PORT="22"');
  });


  // ── Patching, pinning and patch reporting (2-05) ──────────────────────────

  test('re-provisioning installs pending updates by default', () => {
    // provision.sh had no `apt-get upgrade` anywhere and step_podman
    // short-circuits on `command -v podman`, so a re-provision refreshed
    // configuration and left the host's packages a year behind.
    expect(script).toContain('soft_step "updates" step_updates');
    expect(script).toContain('unattended-upgrade -v');
    // The flag is substituted, so the rendered guard is what to assert on.
    expect(script).toContain('if [ "1" != "1" ]');
  });

  test('the flag turns installation off while still reporting what is pending', () => {
    const noUpdates = generateProvisioningScript('worker-1', {
      controlPlane,
      baseDomain: 'apps.example.com',
      bouncerKey: 'bouncer-key',
      applyUpdates: false,
    });
    expect(noUpdates).toContain('if [ "0" != "1" ]');
    expect(noUpdates).toContain('Update installation is disabled for this run — reporting only');
    // The count is computed before the flag is consulted.
    expect(noUpdates).toContain('Pending package updates:');
  });

  test('passes conffile options on the command line, not into global apt config', () => {
    // As a global Dpkg::Options this would silently answer conffile prompts
    // for an administrator's own interactive apt run too.
    expect(script).toContain("-o 'Dpkg::Options::=--force-confold'");
    const conf = blobFor('/etc/apt/apt.conf.d/51rudder-unattended');
    expect(conf).not.toContain('Dpkg::Options {');
  });

  test('brings the -updates pocket into unattended-upgrades, which is what covers podman', () => {
    const conf = blobFor('/etc/apt/apt.conf.d/51rudder-unattended');
    expect(conf).toContain('${distro_id}:${distro_codename}-updates');
    expect(conf).toContain('${distro_id}:${distro_codename}-security');
  });

  test('never reboots a worker on its own', () => {
    const conf = blobFor('/etc/apt/apt.conf.d/51rudder-unattended');
    expect(conf).toContain('Unattended-Upgrade::Automatic-Reboot "false"');
    expect(script).not.toMatch(/^\s*(reboot|shutdown -r)\b/m);
  });

  test('platform images are pinned, and the pin comes from PLATFORM_IMAGES', () => {
    expect(script).toContain(`CROWDSEC_VERSION="${PLATFORM_IMAGES.crowdsec.version}"`);
    expect(script).toContain(`TRAEFIK_VERSION="${PLATFORM_IMAGES.traefik.version}"`);
    expect(script).not.toContain('TRAEFIK_VERSION="latest"');
    expect(script).not.toContain('CROWDSEC_VERSION="latest"');
  });

  test('pulls before pinning the unit, so the digest is the one this run fetched', () => {
    const pullAt = script.indexOf('podman pull "$ref"');
    const digestAt = script.indexOf('resolve_image_digest "$traefik_ref"');
    const sedAt = script.indexOf('s|docker.io/traefik:TRAEFIK_VERSION_PLACEHOLDER|');
    expect(pullAt).toBeGreaterThan(-1);
    expect(digestAt).toBeGreaterThan(pullAt);
    expect(sedAt).toBeGreaterThan(digestAt);
    expect(script.indexOf('step "platform-images"')).toBeLessThan(script.indexOf('step "cleanup-old"'));
    expect(script.indexOf('step "plugin-version"')).toBeLessThan(script.indexOf('step "cleanup-old"'));
    expect(script).toContain('podman image exists "$CROWDSEC_IMAGE" && podman image exists "$TRAEFIK_IMAGE"');
  });

  test('waits for CrowdSec and AppSec without removing their database on startup failure', () => {
    const services = script.slice(script.indexOf('step_systemd_services() {'), script.indexOf('# ── Execute steps'));
    const checks = services.indexOf('podman exec crowdsec cscli lapi status');
    expect(checks).toBeGreaterThan(services.indexOf('systemctl start crowdsec-container.service'));
    expect(services.indexOf('systemctl start traefik-container.service')).toBeGreaterThan(checks);
    expect(services).toContain("ss -H -lnt 'sport = :7422'");
    expect(services).not.toMatch(/crowdsec\.db|fuser -k/);
  });

  test('OIDC uses a reviewed release without downgrading an existing worker', () => {
    expect(script).toContain('OIDC_VERSION=v0.25.1');
    expect(script).not.toContain('releases/latest');
    // The old fallback replaced whatever was installed with a hardcoded older
    // version — a security control moving backwards with nothing in the log.
    expect(script).toContain('keeping the installed version');
    expect(script).toContain('refusing to continue');
  });

  test('containers with a restart policy come back after the worker reboots', () => {
    // Podman is daemonless: a restart policy is enforced by conmon while the
    // host is up and by nothing across a reboot. Traefik and CrowdSec returned
    // because they have units; every application Rudder deployed did not.
    expect(script).toContain('systemctl enable --now rudder-container-boot.service');

    const unit = blobFor('/etc/systemd/system/rudder-container-boot.service');
    expect(unit).toContain('WantedBy=multi-user.target');
    expect(unit).toContain('ExecStart=/usr/local/bin/rudder-container-boot.sh start');
    // A oneshot without RemainAfterExit reads as inactive the moment it
    // finishes, and its ExecStop would then never run.
    expect(unit).toContain('RemainAfterExit=yes');
    expect(unit).toContain('ExecStop=/usr/local/bin/rudder-container-boot.sh stop');
  });

  test('the boot script covers unless-stopped, which podman-restart.service does not', () => {
    const boot = blobFor('/usr/local/bin/rudder-container-boot.sh');
    expect(boot).toContain('restart-policy=$policy');
    expect(boot).toContain('POLICIES=(always unless-stopped)');
    // Neither Docker nor podman-restart.service starts these at boot, and a
    // container that exits non-zero on every start would spin from power-on.
    expect(boot).not.toContain('on-failure)');
  });

  test('does not leave podman-restart.service racing the Rudder unit', () => {
    // It covers `always` only, so it cannot replace ours — and two things
    // starting the same containers is how a boot ends in half-started state.
    const disableAt = script.indexOf('systemctl disable --now podman-restart.service');
    const enableAt = script.indexOf('systemctl enable --now rudder-container-boot.service');
    expect(disableAt).toBeGreaterThan(-1);
    expect(enableAt).toBeGreaterThan(disableAt);
  });

  test('re-provisioning does not take the applications down', () => {
    // Stopping the API socket stops the boot unit too (Requires=), and its
    // ExecStop runs whatever script is installed. The one that stopped every
    // application must be replaced before that, not after.
    const boot = blobFor('/usr/local/bin/rudder-container-boot.sh');
    expect(boot).toContain('if ! host_is_going_down; then');
    const installAt = script.indexOf('base64 -d > /usr/local/bin/rudder-container-boot.sh');
    expect(installAt).toBeGreaterThan(-1);
    expect(installAt).toBeLessThan(script.indexOf('systemctl stop podman-api-socket.service'));
  });

  test('installs the patch-state scan on its own daily timer', () => {
    // apt-get -s upgrade takes seconds and holds the apt lock; it has no
    // business on the 30-second metrics timer.
    expect(script).toContain('systemctl enable --now rudder-updates.timer');
    const timer = blobFor('/etc/systemd/system/rudder-updates.timer');
    expect(timer).toContain('OnUnitActiveSec=1d');
    const metricsTimer = blobFor('/etc/systemd/system/rudder-metrics.timer');
    expect(metricsTimer).not.toContain('1d');
  });

  test('the metrics collector reads the cache instead of running apt itself', () => {
    const collector = blobFor('/usr/local/bin/rudder-metrics.sh');
    expect(collector).toContain('/var/lib/rudder/updates.json');
    expect(collector).toContain('[ -f /var/run/reboot-required ]');
    // No apt invocation on this path — only the comment explaining why.
    expect(collector).not.toMatch(/^\s*apt-get/m);
    expect(collector).not.toMatch(/\$\(\s*apt-get/);
  });

  test('a worker with no scan reports nothing rather than zero', () => {
    // Zero would read as "fully patched" for a host nobody has scanned.
    const collector = blobFor('/usr/local/bin/rudder-metrics.sh');
    expect(collector).toContain('patch_state=""');
    expect(collector).not.toContain('"updates_pending":0');
  });

  test('exposes Traefik metrics on loopback only, behind the mTLS host', () => {
    const traefikYml = blobFor('/etc/traefik/traefik.yml');
    expect(traefikYml).toContain('address: "127.0.0.1:8082"');
    expect(traefikYml).toContain('addRoutersLabels: true');
    // The metrics entryPoint in particular must never be bound publicly. The
    // firewall would drop it anyway; an entryPoint that only ever listens on
    // loopback cannot be re-exposed by a firewall mistake.
    expect(traefikYml).not.toMatch(/address: ":8082"/);

    const metricsRouting = blobFor('/etc/traefik/dynamic/metrics.yml');
    expect(metricsRouting).toContain('options: podman-mtls');
    expect(metricsRouting).toContain('/prometheus');
  });

  /** Public entryPoint ports from the rendered traefik.yml, ascending. */
  function traefikPublicPorts(source = script): number[] {
    const parsed = Bun.YAML.parse(blobIn(source, '/etc/traefik/traefik.yml')) as {
      entryPoints: Record<string, { address: string }>;
    };
    return Object.values(parsed.entryPoints)
      .map((e) => e.address)
      .filter((a) => !a.startsWith('127.0.0.1'))
      .map((a) => Number(a.replace(/^:/, '')))
      .sort((a, b) => a - b);
  }

  /** Ports the nftables rule accepts, ascending, deduplicated. */
  function firewallPorts(source = script): number[] {
    const m = source.match(/for p in ([^;]+); do/);
    if (!m) throw new Error('firewall port list not found');
    const ports = m[1]
      .split(/\s+/)
      .map((t) => Number(t.replace(/["$A-Z_]/g, '')))
      .filter((n) => Number.isFinite(n) && n > 0);
    return [...new Set(ports)].sort((a, b) => a - b);
  }

  test('binds five public HTTPS entryPoints, 443 first', () => {
    // 443 is index 0 and cannot be anything else: ACME's TLS-ALPN-01 challenge
    // is served there and nowhere else, so a hostname with no router on 443
    // never obtains the certificate the other entryPoints would serve.
    const traefikYml = blobFor('/etc/traefik/traefik.yml');
    const parsed = Bun.YAML.parse(traefikYml) as {
      entryPoints: Record<string, { address: string }>;
    };
    expect(parsed.entryPoints.websecure.address).toBe(':443');
    for (const i of [1, 2, 3, 4]) {
      expect(parsed.entryPoints[`websecure-${i}`].address).toBe(`:${i}443`);
    }
    expect(traefikPublicPorts()).toEqual([443, 1443, 2443, 3443, 4443]);
  });

  test('the firewall admits exactly the ports Traefik binds, plus SSH', () => {
    // The check that matters is the agreement, not either list on its own. A
    // port Traefik binds but nftables drops presents as an application that
    // does not answer, which is indistinguishable from an application bug and
    // is not one; a port the firewall opens with nothing behind it is exposure
    // bought for nothing.
    //
    // 22 is the difference between the two sets, and the only one allowed.
    const traefik = traefikPublicPorts();
    const firewall = firewallPorts();
    expect(firewall).toEqual([22, ...traefik].sort((a, b) => a - b));

    // The rule is fed by that list and not by a second hand-written one.
    expect(script).toContain('tcp dport { ${ACCEPT_PORTS} } accept');

    // The loopback-only entryPoint is in neither set.
    expect(firewall).not.toContain(8082);
  });

  test('cannot emit a duplicate element when SSH runs on an HTTPS port', () => {
    // nftables rejects a repeated element in an anonymous set and refuses the
    // whole ruleset — and the failure path then deletes the table, so a
    // duplicate does not misconfigure the firewall, it removes it. The SSH port
    // is operator input and is the only value that can collide.
    // The deduplication itself runs in bash on the worker, so what is assertable
    // here is that the SSH port goes through it rather than being concatenated
    // into the set: the old code special-cased 22 and 443 by hand, which is
    // exactly the shape that missed 1443-4443 when they were added.
    for (const sshPort of [22, 443, 2443, 2222]) {
      const rendered = generateProvisioningScript('worker-1', {
        controlPlane,
        bouncerKey: 'k',
        baseDomain: 'example.com',
        sshPort,
      });
      expect(rendered).toContain(`local SSH_PORT="${sshPort}"`);
      expect(rendered.match(/for p in ([^;]+); do/)![1]).toContain('"$SSH_PORT"');
      expect(rendered).toContain('*",${p},"*) continue ;;');
      // No hand-built set survives anywhere.
      expect(rendered).not.toContain('SSH_PORTS');
      // The literal ports Traefik binds are unaffected by the SSH port.
      expect(firewallPorts(rendered)).toEqual([22, 443, 1443, 2443, 3443, 4443]);
    }
  });

});

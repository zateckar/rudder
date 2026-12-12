import { describe, expect, test } from 'bun:test';
import {
  buildAppDomain,
  buildServiceDomain,
  domainFormatError,
  routerDisplayName,
  routerName,
  toDnsLabel,
  traefikRouterName,
} from './domains';

describe('toDnsLabel', () => {
  test('lowercases', () => {
    expect(toDnsLabel('MyApp')).toBe('myapp');
  });

  test('collapses runs of invalid characters into a single hyphen', () => {
    expect(toDnsLabel('my app')).toBe('my-app');
    expect(toDnsLabel('my   app')).toBe('my-app');
    expect(toDnsLabel('my_app.v2')).toBe('my-app-v2');
  });

  test('strips leading and trailing hyphens', () => {
    expect(toDnsLabel('--foo--')).toBe('foo');
    expect(toDnsLabel('.foo.')).toBe('foo');
  });

  test('drops non-ascii rather than emitting it into a hostname', () => {
    expect(toDnsLabel('café')).toBe('caf');
    expect(toDnsLabel('日本語')).toBe('');
  });

  test('truncates to the 63-character DNS label limit', () => {
    expect(toDnsLabel('a'.repeat(70))).toHaveLength(63);
  });

  test('truncation never leaves a trailing hyphen', () => {
    // Cutting at 63 lands exactly on the hyphen; an unstripped result would be
    // an invalid DNS label and Let's Encrypt would refuse to issue for it.
    const value = `${'a'.repeat(62)}-bbbb`;
    const label = toDnsLabel(value);
    expect(label).toBe('a'.repeat(62));
    expect(label.endsWith('-')).toBe(false);
  });

  test('yields an empty label when nothing usable remains', () => {
    expect(toDnsLabel('---')).toBe('');
    expect(toDnsLabel('')).toBe('');
  });
});

describe('buildAppDomain', () => {
  test('is <app>.<baseDomain>, with no team segment', () => {
    expect(buildAppDomain('grafana', 'apps.example.com')).toBe('grafana.apps.example.com');
  });

  test('normalises the app name into the hostname', () => {
    expect(buildAppDomain('My App', 'apps.example.com')).toBe('my-app.apps.example.com');
  });

  test('returns null without a base domain', () => {
    expect(buildAppDomain('grafana', null)).toBeNull();
    expect(buildAppDomain('grafana', undefined)).toBeNull();
    expect(buildAppDomain('grafana', '')).toBeNull();
  });

  test('returns null rather than a bare dot-prefixed host for an unusable name', () => {
    expect(buildAppDomain('---', 'apps.example.com')).toBeNull();
  });
});

describe('buildServiceDomain', () => {
  test('disambiguates secondary services inside one label', () => {
    expect(buildServiceDomain('shop', 'api', 'apps.example.com')).toBe('shop-api.apps.example.com');
  });

  test('collapses to the app hostname when the service shares the app name', () => {
    expect(buildServiceDomain('shop', 'shop', 'apps.example.com')).toBe('shop.apps.example.com');
  });

  test('collapses to the app hostname when the service name is unusable', () => {
    expect(buildServiceDomain('shop', '', 'apps.example.com')).toBe('shop.apps.example.com');
    expect(buildServiceDomain('shop', '///', 'apps.example.com')).toBe('shop.apps.example.com');
  });

  test('returns null without a base domain', () => {
    expect(buildServiceDomain('shop', 'api', null)).toBeNull();
  });
});

describe('domainFormatError', () => {
  test('accepts ordinary hostnames', () => {
    for (const domain of [
      'example.com',
      'app.example.com',
      'my-app.apps.example.com',
      'a.b.c.d.example.com',
      'localhost',
      'x1.example.com',
    ]) {
      expect(domainFormatError(domain), domain).toBeNull();
    }
  });

  test('accepts everything buildAppDomain produces', () => {
    // The generated path and the user-supplied path share this validator, so a
    // canonical hostname must never be rejected by it.
    expect(domainFormatError(buildAppDomain('My App', 'apps.example.com')!)).toBeNull();
    expect(domainFormatError(buildServiceDomain('shop', 'api', 'apps.example.com')!)).toBeNull();
  });

  test('rejects a backtick, which closes the Traefik matcher', () => {
    // The whole point. ``Host(`<domain>`)`` is parsed by Traefik as an
    // expression, so a backtick ends the hostname and everything after it is
    // rule logic — here, a second router for a host the caller does not own,
    // longer than the victim's rule and therefore higher priority.
    const injected = 'a.example.com`) || Host(`victim.example.com';
    const error = domainFormatError(injected);
    expect(error).toContain('illegal character');
    expect(error).toContain('`');
  });

  test('rejects the rest of the Traefik rule grammar', () => {
    for (const domain of [
      'a.example.com) || Host(b.example.com',
      'a.example.com && PathPrefix(/x)',
      "a.example.com'",
      'a.example.com"',
      'a b.example.com',
      'a.example.com\tb',
    ]) {
      expect(domainFormatError(domain), domain).not.toBeNull();
    }
  });

  test('rejects malformed hostnames', () => {
    expect(domainFormatError('')).toContain('required');
    expect(domainFormatError('   ')).toContain('required');
    expect(domainFormatError('a..example.com')).toContain('empty label');
    expect(domainFormatError('.example.com')).toContain('empty label');
    expect(domainFormatError('example.com.')).toContain('empty label');
    expect(domainFormatError('-a.example.com')).toContain('not a valid hostname label');
    expect(domainFormatError('a-.example.com')).toContain('not a valid hostname label');
    expect(domainFormatError('a_b.example.com')).toContain('not a valid hostname label');
    expect(domainFormatError(`${'a'.repeat(64)}.example.com`)).toContain('not a valid hostname label');
  });

  test('rejects surrounding whitespace instead of silently trimming it', () => {
    // Callers store the value as given, so accepting a trimmed copy would write
    // the spaces and produce a router rule that matches nothing.
    expect(domainFormatError(' app.example.com')).not.toBeNull();
    expect(domainFormatError('app.example.com ')).not.toBeNull();
    expect(domainFormatError('app.example.com\n')).not.toBeNull();
  });

  test('rejects an over-long hostname', () => {
    const long = `${Array.from({ length: 40 }, () => 'abcdef').join('.')}.example.com`;
    expect(long.length).toBeGreaterThan(253);
    expect(domainFormatError(long)).toContain('too long');
  });
});

describe('routerName', () => {
  test('matches the hostname label for the primary route', () => {
    expect(routerName('My App')).toBe('my-app');
    expect(buildAppDomain('My App', 'x.com')).toBe(`${routerName('My App')}.x.com`);
  });

  test('matches the hostname label for secondary services', () => {
    expect(routerName('shop', 'api')).toBe('shop-api');
    expect(buildServiceDomain('shop', 'api', 'x.com')).toBe(`${routerName('shop', 'api')}.x.com`);
  });

  test('collapses a service equal to the app name, like the hostname does', () => {
    expect(routerName('shop', 'shop')).toBe('shop');
  });

  test('distinguishes the same service name across different apps', () => {
    // Two apps each with a "web" service must not collide on one Traefik router.
    expect(routerName('shop', 'web')).not.toBe(routerName('blog', 'web'));
  });

  test('does not distinguish two applications that share a name', () => {
    // The gap `traefikRouterName` exists to close: this is derived from the
    // application *name*, and names are unique per team, not per installation.
    expect(routerName('web')).toBe(routerName('web'));
  });
});

describe('traefikRouterName', () => {
  const A = 'abcdef12-3456-7890-abcd-ef1234567890';
  const B = '99887766-3456-7890-abcd-ef1234567890';

  test('keeps two teams’ same-named applications apart', () => {
    expect(traefikRouterName(A, 'web')).toBe('web-abcdef12');
    expect(traefikRouterName(B, 'web')).toBe('web-99887766');
    expect(traefikRouterName(A, 'web')).not.toBe(traefikRouterName(B, 'web'));
  });

  test('still disambiguates services within one application', () => {
    expect(traefikRouterName(A, 'shop', 'api')).toBe('shop-api-abcdef12');
    expect(traefikRouterName(A, 'shop', 'api')).not.toBe(traefikRouterName(A, 'shop'));
  });

  test('is stable for one application, so replicas group into one service', () => {
    expect(traefikRouterName(A, 'shop')).toBe(traefikRouterName(A, 'shop'));
  });
});

describe('routerDisplayName', () => {
  test('takes the identifier back to something worth showing', () => {
    expect(routerDisplayName('shop-abcdef12')).toBe('shop');
    expect(routerDisplayName('shop-api-abcdef12')).toBe('shop-api');
  });

  test('leaves a name without the suffix alone', () => {
    // Routers written before the identifier carried an id, and any label that
    // simply happens not to end in eight hex digits.
    expect(routerDisplayName('shop')).toBe('shop');
    expect(routerDisplayName('shop-api')).toBe('shop-api');
  });
});

describe('reserved infrastructure hostnames', () => {
  const workerId = 'reserved-hostname-test-worker';

  test('refuses a worker\'s own routers and the control plane host, and still allows the rest', async () => {
    const [{ db }, { workers }, { eq }, { assertDomainAvailable, assertDomainsAvailable }] = await Promise.all([
      import('#lib/db/index.ts'), import('#lib/db/schema.ts'), import('drizzle-orm'), import('./domains'),
    ]);
    const publicUrl = process.env.PUBLIC_URL;
    process.env.PUBLIC_URL = 'https://rudder.reserved.test';
    db.insert(workers).values({ id: workerId, name: workerId, hostname: 'localhost', sshUser: 'root',
      podmanApiUrl: 'https://custom-api.reserved.test', baseDomain: 'apps.reserved.test', createdAt: new Date() }).run();
    try {
      for (const host of ['auth.apps.reserved.test', 'METRICS.apps.reserved.test', 'podman-api.apps.reserved.test',
        'traefik.apps.reserved.test', 'custom-api.reserved.test', 'rudder.reserved.test']) {
        expect(await assertDomainAvailable(host)).toContain('used by Rudder itself');
      }
      // The deploy-time check sees an application named `metrics` the same way.
      expect(await assertDomainsAvailable(['metrics.apps.reserved.test'], 'some-app')).toContain('used by Rudder itself');
      expect(await assertDomainAvailable('shop.apps.reserved.test')).toBeNull();
    } finally {
      db.delete(workers).where(eq(workers.id, workerId)).run();
      if (publicUrl === undefined) delete process.env.PUBLIC_URL; else process.env.PUBLIC_URL = publicUrl;
    }
  });
});

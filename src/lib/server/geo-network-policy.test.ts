import { expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { BlockList, isIP } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { NetworkPolicy } from '#lib/network-access.ts';
import {
  geographicDenialPredicates, geographicRuleTerms, MAX_GEOGRAPHIC_RULE_TERMS,
  type GeographicIndex, type Interval,
} from './geo-network-policy';
import { assertPlausibleUpdate, installPublicCityDatabase, refreshPublicCityDatabase } from './geoip-policy-data';
import { parseNetworkPolicy } from './network-access';
import { configForRouteGroups, type RouteGroup } from './traefik-config';

const empty: NetworkPolicy = { allow: [], deny: [], denyUnmatched: false };
const local = 0xc0000200n;
const ipv6 = 0x20010db8000000000000000000000000n;
const index: GeographicIndex = {
  32: new Map([
    ['US', [[local, local + 256n]]],
    ['US-CA', [[local, local + 128n]]],
    ['US-WA', [[local + 128n, local + 256n]]],
  ]),
  128: new Map([
    ['US', [[ipv6, ipv6 + (1n << 96n)]]],
    ['US-CA', [[ipv6, ipv6 + (1n << 95n)]]],
  ]),
};

function matches(predicates: string[], ip: string) {
  return predicates.some((predicate) => {
    const expression = predicate.replace(/ClientIP\(`([^`]+)`\)/g, (_, cidr) => {
      const [network, mask] = cidr.split('/');
      if (isIP(network) !== isIP(ip)) return 'false';
      const family = isIP(ip) === 4 ? 'ipv4' : 'ipv6';
      const block = new BlockList();
      block.addSubnet(network, Number(mask), family);
      return String(block.check(ip, family));
    });
    if (!/^[()!&| truefals]+$/.test(expression)) throw new Error(`Unexpected matcher ${expression}`);
    return Function(`return (${expression})`)();
  });
}

test('parses location-only policies and rejects malformed selectors', () => {
  expect(parseNetworkPolicy({ ...empty, denyGeo: [' us-ca ', 'US-CA', 'cz'] }))
    .toEqual({ ...empty, denyGeo: ['CZ', 'US-CA'] });
  expect(parseNetworkPolicy({ ...empty, allowGeo: [], denyGeo: [] })).toBeNull();
  expect(parseNetworkPolicy({ ...empty, allowGeo: [' au:New South Wales '] })?.allowGeo)
    .toEqual(['AU:NEW SOUTH WALES']);
  expect(() => parseNetworkPolicy({ ...empty, allowGeo: ['US-CA` || PathPrefix('] })).toThrow('location codes');
  expect(() => parseNetworkPolicy({ ...empty, allowGeo: 'CZ' })).toThrow('location codes');
});

test('combines location and IP decisions in worker, administrator, then team order', () => {
  const team = { ...empty, denyGeo: ['US'] };
  const admin = { ...empty, allowGeo: ['US-CA'] };
  const worker = { ...empty, allowGeo: ['US-WA'], deny: ['192.0.2.129', '2001:db8::1'] };
  const rules = geographicDenialPredicates([worker, admin, team], index);
  expect(matches(rules, '192.0.2.10')).toBe(false);
  expect(matches(rules, '192.0.2.129')).toBe(true);
  expect(matches(rules, '192.0.2.130')).toBe(false);
  expect(matches(rules, '2001:db8::1')).toBe(true);
  expect(matches(rules, '2001:db8::2')).toBe(false);
  expect(matches(rules, '2001:db8:8000::')).toBe(true);
  expect(matches(rules, '198.51.100.5')).toBe(false);
});

test('unmatched denial includes unknown locations and honors explicit IPv4 and IPv6 exceptions', () => {
  const rules = geographicDenialPredicates([{
    ...empty, denyUnmatched: true, allowGeo: ['US-CA'],
    allow: ['::ffff:198.51.100.1'], deny: ['192.0.2.1'],
  }], index);
  expect(matches(rules, '198.51.100.1')).toBe(false);
  expect(matches(rules, '198.51.100.2')).toBe(true);
  expect(matches(rules, '192.0.2.1')).toBe(true);
  expect(matches(rules, '192.0.2.2')).toBe(false);
  expect(matches(rules, '192.0.2.128')).toBe(true);
  expect(matches(rules, '2001:db8::')).toBe(false);
  expect(matches(rules, '2001:db9::')).toBe(true);
});

test('shards a large region while preserving positive and negative bucket matches', () => {
  const ranges: Interval[] = Array.from({ length: 400 }, (_, i) => {
    const start = local + BigInt(i * 2);
    return [start, start + 1n];
  });
  ranges.push([local + 511n, local + 513n]);
  const dense: GeographicIndex = { 32: new Map([['US-CA', ranges]]), 128: new Map() };
  const rules = geographicDenialPredicates([{ ...empty, denyGeo: ['US-CA'] }], dense);
  expect(rules.length).toBeGreaterThan(1);
  expect(rules.every((rule) => (rule.match(/ClientIP/g)?.length ?? 0) <= 129)).toBe(true);
  for (const ip of ['192.0.2.0', '192.0.3.254', '192.0.3.255', '192.0.4.0', '192.0.5.30']) {
    expect(matches(rules, ip)).toBe(true);
  }
  for (const ip of ['192.0.2.1', '192.0.5.31', '192.0.5.32']) expect(matches(rules, ip)).toBe(false);
});

test('groups equivalent geographic rules and protects all relevant hosts when data is missing', () => {
  const policy = { ...empty, denyGeo: ['US-CA'] };
  const groups: RouteGroup[] = ['one', 'two'].map((name) => ({
    routerBase: name, domain: `${name}.example.test`,
    entries: [{ key: '', entryPoint: 'websecure', ports: [31000] }],
    middlewareOpts: {}, networkPolicies: [policy],
  }));
  const routers = Object.values(configForRouteGroups(groups, false).http.routers);
  const denials = routers.filter((router) => router.service === 'noop@internal');
  expect(denials).toHaveLength(1);
  expect(denials[0].rule).toBe('Host(`one.example.test`) || Host(`two.example.test`)');
  expect(routers.some((router) => router.middlewares?.includes('crowdsec@file'))).toBe(true);
});

test('an invalid update preserves the installed database', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rudder-geoip-'));
  try {
    const path = join(dir, 'GeoLite2-City.mmdb');
    await writeFile(path, 'installed');
    const wrong = new Response(Bun.gzipSync(Buffer.from('invalid')));
    await expect(installPublicCityDatabase(wrong, path)).rejects.toThrow();
    expect(await readFile(path, 'utf8')).toBe('installed');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('account-free refresh probes the previous month only when a fresh install sees a missing release', async () => {
  const urls: string[] = [];
  const fetchMissing = (async (url: string, options?: RequestInit) => {
    urls.push(url);
    expect(new Headers(options?.headers).get('Authorization')).toBeNull();
    return new Response(null, { status: 404 });
  }) as typeof fetch;
  const now = new Date('2026-01-01T10:00:00Z');
  await expect(refreshPublicCityDatabase('unused', now, undefined, fetchMissing)).rejects.toThrow('404');
  expect(urls.map((url) => url.split('/').at(-1)))
    .toEqual(['dbip-city-lite-2026-01.mmdb.gz', 'dbip-city-lite-2025-12.mmdb.gz']);
  urls.length = 0;
  const current = { index, buildTime: new Date('2025-12-01'), source: 'db-ip' as const };
  expect(await refreshPublicCityDatabase('unused', now, current, fetchMissing)).toBe(current);
  expect(urls).toHaveLength(1);
  expect(await refreshPublicCityDatabase('unused', current.buildTime, current, fetchMissing)).toBe(current);
  expect(urls).toHaveLength(1);
});

test('a release already downloaded this month is not fetched again whatever its build date', async () => {
  let fetches = 0;
  const fetchCounting = (async () => {
    fetches++;
    return new Response(null, { status: 404 });
  }) as unknown as typeof fetch;
  // Built in December, published as the January release.
  const current = { index, buildTime: new Date('2025-12-30'), source: 'db-ip' as const, release: '2026-01' };
  expect(await refreshPublicCityDatabase('unused', new Date('2026-01-20T10:00:00Z'), current, fetchCounting)).toBe(current);
  expect(fetches).toBe(0);
  await refreshPublicCityDatabase('unused', new Date('2026-02-02T10:00:00Z'), current, fetchCounting);
  expect(fetches).toBe(1);
});

test('counts the address matchers a policy compiles to and flags a pathologically fragmented one', () => {
  const policy = { ...empty, denyGeo: ['US-CA'] };
  const rules = geographicDenialPredicates([policy], index);
  expect(geographicRuleTerms(policy, index))
    .toBe(rules.join(' ').split('ClientIP(').length - 1);

  // Every other address in 10.0.0.0/8: neither the ranges nor their complement compress.
  const base = 0x0a000000n;
  const fragments: Interval[] = Array.from({ length: MAX_GEOGRAPHIC_RULE_TERMS }, (_, i) => {
    const start = base + BigInt(i * 2);
    return [start, start + 1n];
  });
  const fragmented: GeographicIndex = { 32: new Map([['US-CA', fragments]]), 128: new Map() };
  expect(geographicRuleTerms(policy, fragmented)).toBeGreaterThan(MAX_GEOGRAPHIC_RULE_TERMS);
});

test('refuses a downloaded database that lost a major country or most of its coverage', () => {
  const block = (i: number): Interval[] => [[BigInt(i) << 24n, BigInt(i + 1) << 24n]];
  const countries = ['US', 'DE', 'CN', 'JP', 'BR', 'IN', 'CZ', 'FR', 'GB', 'IT'];
  const world = (count: number): GeographicIndex => ({
    32: new Map(countries.slice(0, count).map((code, i) => [code, block(i + 1)] as const)),
    128: new Map(),
  });
  // Subdivisions overlap their country and must not count towards coverage.
  const withSubdivision = world(10);
  withSubdivision[32].set('US-CA', block(1));

  expect(() => assertPlausibleUpdate(world(10))).not.toThrow();
  expect(() => assertPlausibleUpdate(world(10), withSubdivision)).not.toThrow();
  expect(() => assertPlausibleUpdate(world(5))).toThrow('IN');
  expect(() => assertPlausibleUpdate(world(6), world(10))).toThrow('less IPv4 space');
  expect(() => assertPlausibleUpdate(world(9), world(10))).not.toThrow();
});

test('an unresolved saved denial denies at its scope and respects a higher priority override', () => {
  const rules = geographicDenialPredicates([
    { ...empty, allow: ['192.0.2.1'] },
    { ...empty, denyGeo: ['ZZ-999'] },
  ], index);
  expect(matches(rules, '192.0.2.1')).toBe(false);
  expect(matches(rules, '192.0.2.2')).toBe(true);
  expect(matches(rules, '2001:db8::1')).toBe(true);
});

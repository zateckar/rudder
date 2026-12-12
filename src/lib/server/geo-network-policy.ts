import { isIP } from 'node:net';
import type { NetworkPolicy } from '#lib/network-access.ts';

export type AddressBits = 32 | 128;
export type Interval = [start: bigint, end: bigint];
export type GeographicIndex = Record<AddressBits, Map<string, Iterable<Interval>>>;
export const MAPPED_V4_START = 0xffffn << 32n;

export function hasLocation(index: GeographicIndex, code: string) {
  return index[32].has(code) || index[128].has(code);
}

export function formatAddress(value: bigint, bits: AddressBits): string {
  if (bits === 32) {
    const ipv4 = Number(value);
    return `${ipv4 >>> 24}.${(ipv4 >>> 16) & 255}.${(ipv4 >>> 8) & 255}.${ipv4 & 255}`;
  }
  const groups = [];
  for (let shift = 112n; shift >= 0n; shift -= 16n) {
    groups.push(((value >> shift) & 65535n).toString(16));
  }
  return groups.join(':');
}

function ipInterval(range: string, bits: AddressBits): Interval[] {
  const [address, prefix] = range.split('/');
  const family = isIP(address);
  const width = family === 4 ? 32 : 128;
  if (!family) return [];
  let value: bigint;
  if (width === 32) {
    value = address.split('.').reduce((result, octet) => result * 256n + BigInt(octet), 0n);
  } else {
    // URL normalizes the embedded dotted IPv4 part of an IPv6 address.
    const [left, right] = new URL(`http://[${address}]`).hostname.slice(1, -1).split('::');
    const head = left ? left.split(':') : [];
    const tail = right ? right.split(':') : [];
    const groups = [...head, ...Array(8 - head.length - tail.length).fill('0'), ...tail];
    value = groups.reduce((result, group) => result * 65536n + BigInt(`0x${group}`), 0n);
  }
  const size = 1n << BigInt(width - (prefix === undefined ? width : Number(prefix)));
  const start = value / size * size;
  if (width === bits) return [[start, start + size]];
  // Go's CIDR matching treats a mapped IPv6 subnet with a /96 or longer as IPv4.
  if (width === 128 && start >= MAPPED_V4_START && start + size <= MAPPED_V4_START + (1n << 32n)) {
    return [[start - MAPPED_V4_START, start + size - MAPPED_V4_START]];
  }
  return [];
}

function union(intervals: Interval[]): Interval[] {
  let length = 0;
  for (const interval of intervals.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
    const last = intervals[length - 1];
    if (last && last[1] >= interval[0]) {
      if (last[1] < interval[1]) intervals[length - 1] = [last[0], interval[1]];
    } else {
      intervals[length++] = interval;
    }
  }
  intervals.length = length;
  return intervals;
}

function subtract(intervals: Interval[], exclusions: Interval[]): Interval[] {
  if (!exclusions.length) return intervals;
  const result: Interval[] = [];
  let i = 0;
  for (const [start, end] of intervals) {
    let cursor = start;
    while (i < exclusions.length && exclusions[i][0] < end) {
      const [low, high] = exclusions[i];
      if (low > cursor) result.push([cursor, low]);
      if (high >= end) {
        cursor = end;
        break;
      }
      if (high > cursor) cursor = high;
      i++;
    }
    if (cursor < end) result.push([cursor, end]);
  }
  return result;
}

function* cidrs(intervals: Iterable<Interval>, bits: AddressBits): Generator<string> {
  for (let [start, end] of intervals) {
    while (start < end) {
      let size = start === 0n ? 1n << BigInt(bits) : start & -start;
      while (size > end - start) size >>= 1n;
      yield `${formatAddress(start, bits)}/${bits - size.toString(2).length + 1}`;
      start += size;
    }
  }
}

function limits(bits: AddressBits): Interval[] {
  // Go unwraps mapped IPv6 source addresses before evaluating CIDRs.
  return bits === 32
    ? [[0n, 1n << 32n]]
    : [[0n, MAPPED_V4_START], [MAPPED_V4_START + (1n << 32n), 1n << 128n]];
}

const RULE_TERMS = 128;

/**
 * The predicates are repeated for every batch of hosts and every entryPoint, in
 * one dynamic configuration that every tenant on the worker shares and that
 * Traefik rejects as a whole. A team can edit its own policy, so its size is
 * bounded when saved. Policies already stored are not re-checked.
 */
export const MAX_GEOGRAPHIC_RULE_TERMS = 100_000;

/** Number of address matchers one policy compiles to on its own. */
export function geographicRuleTerms(policy: NetworkPolicy, index: GeographicIndex): number {
  let terms = 0;
  for (const predicate of geographicDenialPredicates([policy], index)) {
    terms += predicate.split('ClientIP(').length - 1;
  }
  return terms;
}
const clientIp = (range: string) => `ClientIP(\`${range}\`)`;
const compiled = new WeakMap<GeographicIndex, Map<string, string[]>>();

export function cachedGeographicPredicates(
  key: string,
  policies: readonly (NetworkPolicy | null | undefined)[],
  index?: GeographicIndex,
): string[] {
  if (!index) return ['']; // An empty predicate denies the entire host when data is unavailable.
  let cache = compiled.get(index);
  if (!cache) compiled.set(index, cache = new Map());
  const existing = cache.get(key);
  if (existing) return existing;
  const predicates = geographicDenialPredicates(policies, index);
  if (cache.size >= 16) cache.delete(cache.keys().next().value!);
  cache.set(key, predicates);
  return predicates;
}

/** Ascending country/subdivision prefixes are indexed once per dataset. */
export function geographicDenialPredicates(
  policies: readonly (NetworkPolicy | null | undefined)[],
  index: GeographicIndex,
): string[] {
  const predicates: string[] = [];
  for (const bits of [32, 128] as const) {
    const universe = limits(bits);
    let denied: Interval[] = [];
    for (const policy of [...policies].reverse()) {
      if (!policy) continue;
      const resolve = (ranges: string[], locations: string[] = []) => {
        const all = ranges.flatMap((range) => ipInterval(range, bits));
        for (const code of locations) {
          for (const interval of index[bits].get(code) ?? []) all.push(interval);
        }
        const matches = union(all);
        return bits === 32 ? matches : subtract(matches, [[MAPPED_V4_START, MAPPED_V4_START + (1n << 32n)]]);
      };
      const allow = resolve(policy.allow, policy.allowGeo);
      const deny = policy.denyGeo?.some((code) => !hasLocation(index, code))
        ? universe : resolve(policy.deny, policy.denyGeo);
      const fallback = subtract(policy.denyUnmatched ? universe : denied, allow);
      denied = !fallback.length ? deny : !deny.length ? fallback : union([...deny, ...fallback]);
    }
    // Bound Traefik parser depth. For each address-space bucket choose the shorter
    // representation, which also keeps restrictive geographic allowlists compact.
    function* window(start: bigint, end: bigint, from: number, to: number, complement: boolean): Generator<Interval> {
      let cursor = start;
      for (let i = from; i < to; i++) {
        const [low, high] = denied[i];
        const lower = low > start ? low : start;
        const upper = high < end ? high : end;
        if (complement) {
          if (cursor < lower) yield [cursor, lower];
          cursor = upper;
        } else {
          yield [lower, upper];
        }
      }
      if (complement && cursor < end) yield [cursor, end];
    }
    function emit(start: bigint, end: bigint, from: number, to: number, prefix: number) {
      if (from === to) return;
      const collect = (values: Iterable<Interval>) => {
        const terms: string[] = [];
        for (const range of cidrs(values, bits)) {
          terms.push(clientIp(range));
          if (terms.length > RULE_TERMS) break;
        }
        return terms;
      };
      const positive = collect(window(start, end, from, to, false));
      const negative = collect(window(start, end, from, to, true));
      const guard = clientIp(`${formatAddress(start, bits)}/${prefix}`);
      const acceptPositive = () => {
        const rule = positive.join(' || ');
        predicates.push(prefix && positive.length > 1 ? `${guard} && (${rule})` : rule);
      };
      if (positive.length <= RULE_TERMS && positive.length <= negative.length + 1) {
        acceptPositive();
      } else if (negative.length < RULE_TERMS) {
        predicates.push(negative.length ? `${guard} && !(${negative.join(' || ')})` : guard);
      } else if (positive.length <= RULE_TERMS) {
        acceptPositive();
      } else {
        const middle = (start + end) / 2n;
        let lo = from;
        let hi = to;
        while (lo < hi) {
          const offset = Math.floor((lo + hi) / 2);
          if (denied[offset][0] < middle) lo = offset + 1;
          else hi = offset;
        }
        const crosses = lo > from && denied[lo - 1][1] > middle;
        emit(start, middle, from, lo, prefix + 1);
        emit(middle, end, crosses ? lo - 1 : lo, to, prefix + 1);
      }
    }
    emit(0n, 1n << BigInt(bits), 0, denied.length, 0);
  }
  return predicates;
}

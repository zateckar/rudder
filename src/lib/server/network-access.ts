import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { normalizeLocationSelector, type NetworkPolicy, type NetworkPolicyView } from '#lib/network-access.ts';

const MAX_RANGES_PER_LIST = 100;

function parseRanges(input: unknown): string[] {
  if (!Array.isArray(input) || input.length > MAX_RANGES_PER_LIST) {
    throw new Error(`Enter at most ${MAX_RANGES_PER_LIST} ranges per list.`);
  }

  const ranges = input.map((entry: unknown) => {
    if (typeof entry !== 'string') throw new Error('Each range must be an IP address or CIDR.');
    const range = entry.trim().toLowerCase();
    const [address, prefix, ...extra] = range.split('/');
    const family = address.includes('%') ? 0 : isIP(address);
    if (!family || extra.length || (prefix !== undefined &&
        (!/^(0|[1-9][0-9]{0,2})$/.test(prefix) || Number(prefix) > (family === 4 ? 32 : 128)))) {
      throw new Error(`Invalid IP address or CIDR: ${range.slice(0, 80)}`);
    }
    return range;
  });
  return [...new Set(ranges)].sort();
}

function parseLocations(input: unknown): string[] {
  if (input === undefined) return [];
  if (!Array.isArray(input) || input.length > MAX_RANGES_PER_LIST) {
    throw new Error(`Enter at most ${MAX_RANGES_PER_LIST} location codes per list.`);
  }
  return [...new Set(input.map((value: unknown) => {
    const code = typeof value === 'string' ? normalizeLocationSelector(value) : undefined;
    if (!code) throw new Error('Use location codes such as CZ or US-CA, or names such as US:California.');
    return code;
  }))].sort();
}

export function parseNetworkPolicy(input: unknown): NetworkPolicy | null {
  if (!input || typeof input !== 'object' || !('allow' in input) || !('deny' in input) ||
      !('denyUnmatched' in input) || typeof input.denyUnmatched !== 'boolean') {
    throw new Error('Supply allow and deny lists and an unmatched-address setting.');
  }
  const allowGeo = parseLocations('allowGeo' in input ? input.allowGeo : undefined);
  const denyGeo = parseLocations('denyGeo' in input ? input.denyGeo : undefined);
  const policy: NetworkPolicy = {
    allow: parseRanges(input.allow),
    deny: parseRanges(input.deny),
    denyUnmatched: input.denyUnmatched,
    ...(allowGeo.length ? { allowGeo } : {}),
    ...(denyGeo.length ? { denyGeo } : {}),
  };
  return policy.allow.length || policy.deny.length || allowGeo.length || denyGeo.length || policy.denyUnmatched
    ? policy : null;
}

export function networkPolicyView(policy: NetworkPolicy | null): NetworkPolicyView {
  return { policy, version: createHash('sha256').update(JSON.stringify(policy)).digest('hex') };
}

function matchRanges(ranges: string[]): string {
  return ranges.map((range) => `ClientIP(\`${range}\`)`).join(' || ');
}

/** Compile a denial predicate. Callers pass policies in descending priority order. */
export function networkDenialRule(
  hostRule: string,
  policies: readonly (NetworkPolicy | null | undefined)[],
): string | undefined {
  let denied = '';
  for (const policy of [...policies].reverse()) {
    if (!policy) continue;
    const deny = matchRanges(policy.deny);
    const allow = matchRanges(policy.allow);
    const fallback = policy.denyUnmatched ? hostRule : denied;
    const miss = allow && fallback ? `(!(${allow}) && (${fallback}))` : fallback;
    denied = [deny, miss].filter(Boolean).join(' || ');
  }
  return denied ? `${hostRule} && (${denied})` : undefined;
}

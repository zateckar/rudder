/**
 * Upper bound on a per-application rate limit, in requests per second.
 *
 * Traefik's rateLimit middleware takes integers. A fraction or an enormous value
 * in the dynamic config is enough to get the whole file rejected for the worker,
 * so both the import route and the routing generator hold to this range.
 */
export const MAX_RATE_LIMIT = 100_000;
export const RATE_LIMIT_ERROR =
  `Rate limits must be whole numbers from 1 to ${MAX_RATE_LIMIT} requests per second.`;

/**
 * Parse an imported rate limit. Empty means no limit; anything else must be a
 * whole number in range. Fractions, exponents, booleans and out-of-range values
 * are refused rather than coerced, because a silently rounded or clamped limit
 * would not be the one the file asked for.
 */
export function parseRateLimit(raw: unknown): { ok: true; value: number | null } | { ok: false } {
  if (raw === undefined || raw === null || raw === '') return { ok: true, value: null };

  let n: number;
  if (typeof raw === 'number') {
    n = raw;
  } else if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) {
    n = Number(raw.trim());
  } else {
    return { ok: false };
  }

  return Number.isSafeInteger(n) && n >= 1 && n <= MAX_RATE_LIMIT
    ? { ok: true, value: n }
    : { ok: false };
}

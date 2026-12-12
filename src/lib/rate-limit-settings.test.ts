import { describe, expect, test } from 'bun:test';
import { MAX_RATE_LIMIT, parseRateLimit } from './rate-limit-settings.ts';

describe('parseRateLimit', () => {
  test('empty input means no limit', () => {
    expect(parseRateLimit(undefined)).toEqual({ ok: true, value: null });
    expect(parseRateLimit(null)).toEqual({ ok: true, value: null });
    expect(parseRateLimit('')).toEqual({ ok: true, value: null });
  });

  test('accepts whole numbers in range, including digit strings', () => {
    expect(parseRateLimit(100)).toEqual({ ok: true, value: 100 });
    expect(parseRateLimit('250')).toEqual({ ok: true, value: 250 });
    expect(parseRateLimit(MAX_RATE_LIMIT)).toEqual({ ok: true, value: MAX_RATE_LIMIT });
  });

  test('refuses fractions, exponents, booleans, out-of-range and non-numeric values', () => {
    for (const raw of [0.5, 0, -1, 1e300, MAX_RATE_LIMIT + 1, NaN, Infinity, '0.5', '1e3', '12abc', true, {}, []]) {
      expect(parseRateLimit(raw)).toEqual({ ok: false });
    }
  });
});

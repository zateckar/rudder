import { expect, test } from 'bun:test';
import { crossOriginWriteRefused } from './cross-origin';

const url = new URL('https://rudder.example.com/api/users');
const request = (method: string, origin?: string) =>
  new Request(url, { method, headers: origin ? { origin } : {} });

test('refuses a write from another origin, including a same-site one', () => {
  expect(crossOriginWriteRefused(request('POST', 'https://shop.example.com'), url)).toBe(true);
  expect(crossOriginWriteRefused(request('DELETE', 'https://evil.test'), url)).toBe(true);
  expect(crossOriginWriteRefused(request('PATCH', 'null'), url)).toBe(true);
});

test('allows same-origin writes, reads, and requests without an Origin', () => {
  expect(crossOriginWriteRefused(request('POST', 'https://rudder.example.com'), url)).toBe(false);
  expect(crossOriginWriteRefused(request('GET', 'https://evil.test'), url)).toBe(false);
  expect(crossOriginWriteRefused(request('POST'), url)).toBe(false);
});

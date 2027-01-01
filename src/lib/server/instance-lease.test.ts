import { afterEach, expect, test } from 'bun:test';
import { db } from '#lib/db/index.ts';
import { instanceLease } from '#lib/db/schema.ts';
import { claimInstanceLease, LEASE_STALE_MS, processAlive, releaseInstanceLease } from './instance-lease';

const first = { owner: 'first', hostname: 'host-a', pid: 100 };
const second = { owner: 'second', hostname: 'host-b', pid: 200 };
const start = new Date('2026-12-12T10:00:00Z');
const later = (ms: number) => new Date(start.getTime() + ms);
const allAlive = () => true;

afterEach(() => {
  db.delete(instanceLease).run();
});

test('one holder at a time, renewed by its heartbeat', () => {
  expect(claimInstanceLease(first, start, allAlive)).toBeNull();
  expect(claimInstanceLease(second, later(1000), allAlive)?.owner).toBe('first');
  expect(claimInstanceLease(first, later(LEASE_STALE_MS - 1), allAlive)).toBeNull();
  // Renewed, so still fresh a full stale period after the original claim.
  expect(claimInstanceLease(second, later(LEASE_STALE_MS + 1), allAlive)?.owner).toBe('first');
});

test('a stale lease is taken over, and the old holder learns it lost', () => {
  claimInstanceLease(first, start, allAlive);
  expect(claimInstanceLease(second, later(LEASE_STALE_MS + 1), allAlive)).toBeNull();
  expect(claimInstanceLease(first, later(LEASE_STALE_MS + 2), allAlive)?.owner).toBe('second');
});

test('on the same host a dead holder, or this container\'s previous run, is replaced at once', () => {
  claimInstanceLease(first, start, allAlive);
  const sameHostLive = { owner: 'restart', hostname: 'host-a', pid: 101 };
  expect(claimInstanceLease(sameHostLive, later(1000), allAlive)?.owner).toBe('first');
  expect(claimInstanceLease(sameHostLive, later(1000), () => false)).toBeNull();

  const previousRun = { owner: 'next-run', hostname: 'host-a', pid: 101 };
  expect(claimInstanceLease(previousRun, later(2000), allAlive)).toBeNull();
});

test('a clean exit releases the lease for an immediate successor', () => {
  claimInstanceLease(first, start, allAlive);
  releaseInstanceLease('someone-else');
  expect(claimInstanceLease(second, later(1000), allAlive)?.owner).toBe('first');
  releaseInstanceLease('first');
  expect(claimInstanceLease(second, later(1000), allAlive)).toBeNull();
});

test('process liveness', () => {
  expect(processAlive(process.pid)).toBe(true);
  expect(processAlive(2 ** 22 + 12345)).toBe(false);
});

test('heartbeat errors retry briefly then terminate the owner at the stale deadline', () => {
  // Exercise the real process.exit path in a separate disposable database.
  const child = Bun.spawnSync([process.execPath, '--preload', './test/preload.ts', '-e', `
    import { sqlite } from './src/lib/db/index';
    import { holdInstanceLease, LEASE_STALE_MS } from './src/lib/server/instance-lease';
    let heartbeat;
    let time = 0;
    globalThis.setInterval = fn => { heartbeat = fn; return { unref() {} }; };
    Object.defineProperty(performance, 'now', { value: () => time });
    await holdInstanceLease();
    sqlite.run('PRAGMA query_only = ON');
    time = LEASE_STALE_MS - 1;
    heartbeat();
    console.log('survived transient error');
    time++;
    heartbeat();
    process.exit(99);
  `]);
  expect(child.stdout.toString()).toContain('survived transient error');
  expect(child.stderr.toString()).toContain('Renewal deadline exceeded');
  expect(child.exitCode).toBe(1);
});

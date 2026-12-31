import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ContainerInspect } from './podman';
import { StorageHandoff, writableSources } from './storage-handoff';

const rows = [
  { containerId: 'old', state: 'active' },
  { containerId: 'idle', state: 'active' },
  { containerId: 'other', state: 'active' },
  { containerId: 'reader', state: 'active' },
];

function runtime() {
  const live = new Set(['old', 'other', 'reader']);
  const calls: string[] = [];
  return {
    calls, live,
    async getContainer(id: string) {
      return {
        Id: id, State: { Running: live.has(id), Status: live.has(id) ? 'running' : 'exited' },
        Mounts: [{ Type: 'volume', Name: id === 'other' ? 'logs' : 'data', RW: id !== 'reader' }],
      } as ContainerInspect;
    },
    async stopContainer(id: string) { calls.push('stop ' + id); live.delete(id); },
    async startContainer(id: string) { calls.push('start ' + id); live.add(id); },
  };
}

test('releases the SQLite writer before startup and restores it after failed verification', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rudder-lock-'));
  const path = join(dir, 'monitor.db');
  const old = new Database(path);
  const next = new Database(path);
  try {
    for (const db of [old, next]) db.exec('PRAGMA busy_timeout=0');
    old.exec('BEGIN IMMEDIATE');
    expect(() => next.exec('BEGIN IMMEDIATE')).toThrow(/locked/);
    const client = runtime();
    const databases = new Map([['old', old], ['new', next]]);
    const worker = {
      ...client,
      async startContainer(id: string) {
        databases.get(id)!.exec('BEGIN IMMEDIATE');
        await client.startContainer(id);
      },
      async stopContainer(id: string) {
        databases.get(id)!.exec('ROLLBACK');
        await client.stopContainer(id);
      },
    };
    const handoff = new StorageHandoff();
    await handoff.release(worker, rows, new Set(['data']));
    await handoff.start(worker, 'new');
    expect(client.calls).toEqual(['stop old', 'start new']);
    await handoff.restore(worker);
    expect(client.calls).toEqual(['stop old', 'start new', 'stop new', 'start old']);
    expect(() => next.exec('BEGIN IMMEDIATE')).toThrow(/locked/);
  } finally {
    old.close();
    next.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('read-only binds and tmpfs are excluded from writable sources', () => {
  expect(writableSources({
    HostConfig: { Binds: ['data:/data:rw,rprivate', '/docs:/docs:ro,Z', '/files:/files'] },
    Mounts: [{ Type: 'tmpfs' }, { Type: 'bind', Source: '/docs', RW: false }],
  } as ContainerInspect)).toEqual(['data', '/files']);
});

test('a lost start response cannot put two writers in service during recovery', async () => {
  const client = runtime();
  const handoff = new StorageHandoff();
  await handoff.release(client, rows, new Set(['data']));
  await expect(handoff.start({ ...client, async startContainer(id) {
    await client.startContainer(id);
    throw new Error('lost');
  } }, 'new')).rejects.toThrow('lost');
  await handoff.restore(client);
  expect(client.calls).toEqual(['stop old', 'start new', 'stop new', 'start old']);
});

test('an unconfirmed candidate stop prevents a second writer', async () => {
  const client = runtime();
  const handoff = new StorageHandoff();
  await handoff.release(client, rows, new Set(['data']));
  await handoff.start(client, 'new');
  await expect(handoff.restore({ ...client, async stopContainer() {
    throw new Error('unreachable');
  } })).rejects.toThrow('unreachable');
  expect(client.live.has('old')).toBe(false);
});

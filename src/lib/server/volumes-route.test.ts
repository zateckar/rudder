import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { eq, inArray } from 'drizzle-orm';
import { db } from '#lib/db/index.ts';
import { applications, volumes } from '#lib/db/schema.ts';
import { PATCH } from '../../routes/api/volumes/[id]/+server';

const ADMIN = { id: 'volume-route-test-admin', role: 'admin' };
const MOUNTED = 'volume-route-test-mounted';
const FREE = 'volume-route-test-free';
const APP = 'volume-route-test-app';

function patch(id: string, body: unknown) {
  return PATCH({
    params: { id },
    locals: { auth: { user: ADMIN } },
    url: new URL(`https://rudder.test/api/volumes/${id}`),
    request: new Request(`https://rudder.test/api/volumes/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  } as any);
}

beforeAll(() => {
  const now = new Date();
  db.insert(volumes).values([
    { id: MOUNTED, name: 'data', containerPath: '/var/lib/data', createdAt: now, updatedAt: now },
    { id: FREE, name: 'scratch', containerPath: '/tmp/scratch', createdAt: now, updatedAt: now },
  ]).run();
  db.insert(applications).values({
    id: APP, name: 'volume-route-app', manifest: 'nginx', createdAt: now, updatedAt: now,
    volumes: JSON.stringify([{ volumeId: MOUNTED, containerPath: '/var/lib/data' }]),
  }).run();
});

afterAll(() => {
  db.delete(applications).where(eq(applications.id, APP)).run();
  db.delete(volumes).where(inArray(volumes.id, [MOUNTED, FREE])).run();
});

describe('PATCH /api/volumes/[id]', () => {
  test('refuses a rename while an application mounts the volume', async () => {
    const response = await patch(MOUNTED, { name: 'renamed' });
    expect(response.status).toBe(409);
    const body = await response.json();
    expect(body.error).toContain('volume-route-app');
    expect(db.select().from(volumes).where(eq(volumes.id, MOUNTED)).get()!.name).toBe('data');
  });

  test('still allows changing the mount point of a mounted volume', async () => {
    const response = await patch(MOUNTED, { containerPath: '/srv/data' });
    expect(response.status).toBe(200);
    expect(db.select().from(volumes).where(eq(volumes.id, MOUNTED)).get()!.containerPath).toBe('/srv/data');
  });

  test('allows a rename of a volume nothing mounts', async () => {
    const response = await patch(FREE, { name: 'renamed-scratch' });
    expect(response.status).toBe(200);
    expect(db.select().from(volumes).where(eq(volumes.id, FREE)).get()!.name).toBe('renamed-scratch');
  });

  test('applies the creation rules to the body', async () => {
    for (const body of [{ name: '' }, { name: 'a/b' }, { containerPath: 'relative' },
      { containerPath: '/' }, { containerPath: '/foo:rw' }]) {
      expect((await patch(FREE, body)).status).toBe(400);
    }
    expect((await patch(FREE, { name: 'x'.repeat(101) })).status).toBe(400);
    expect((await patch(FREE, { containerPath: '' })).status).toBe(400);
    expect((await patch(FREE, { sizeLimit: -5 })).status).toBe(400);
    expect((await patch(FREE, { sizeLimit: 1.5 })).status).toBe(400);
  });

  test('does not move a volume between teams', async () => {
    const response = await patch(FREE, { teamId: crypto.randomUUID() });
    expect(response.status).toBe(200);
    expect(db.select().from(volumes).where(eq(volumes.id, FREE)).get()!.teamId).toBeNull();
  });
});

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { eq, inArray } from 'drizzle-orm';
import { db } from '#lib/db/index.ts';
import { applications, teams, users, volumes, workers } from '#lib/db/schema.ts';
import { POST } from '../../routes/api/applications/import/+server';

const ADMIN = { id: 'import-route-test-admin', role: 'admin' };
const TEAM = 'import-route-test-team';
const OTHER_TEAM = 'import-route-test-other';
const WORKER = 'import-route-test-worker';
const OWN_VOLUME = 'import-route-test-own';
const FOREIGN_VOLUME = 'import-route-test-foreign';

function importApp(name: string, volumesValue: unknown) {
  const url = 'https://rudder.test/api/applications/import';
  return POST({
    locals: { auth: { user: ADMIN } },
    url: new URL(url),
    request: new Request(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name,
        teamId: TEAM,
        workerId: WORKER,
        config: { type: 'single', manifest: JSON.stringify({ image: 'nginx' }), volumes: volumesValue },
      }),
    }),
  } as any);
}

beforeAll(() => {
  const now = new Date();
  db.insert(users).values({ id: ADMIN.id, username: ADMIN.id, email: `${ADMIN.id}@example.test`, fullName: ADMIN.id,
    role: 'admin', createdAt: now, updatedAt: now }).run();
  for (const id of [TEAM, OTHER_TEAM]) {
    db.insert(teams).values({ id, name: id, slug: id, createdAt: now, updatedAt: now }).run();
  }
  db.insert(workers).values({
    id: WORKER, name: 'import-route-worker', hostname: 'localhost', sshUser: 'root',
    podmanApiUrl: 'http://localhost:9999', baseDomain: 'import-route.test', createdAt: now,
  }).run();
  db.insert(volumes).values([
    { id: OWN_VOLUME, name: 'data', containerPath: '/data', teamId: TEAM, createdAt: now, updatedAt: now },
    { id: FOREIGN_VOLUME, name: 'theirs', containerPath: '/theirs', teamId: OTHER_TEAM, createdAt: now, updatedAt: now },
  ]).run();
});

afterAll(() => {
  db.delete(applications).where(eq(applications.workerId, WORKER)).run();
  db.delete(volumes).where(inArray(volumes.id, [OWN_VOLUME, FOREIGN_VOLUME])).run();
  db.delete(workers).where(eq(workers.id, WORKER)).run();
  db.delete(teams).where(inArray(teams.id, [TEAM, OTHER_TEAM])).run();
  db.delete(users).where(eq(users.id, ADMIN.id)).run();
});

describe('POST /api/applications/import volumes', () => {
  test("refuses another team's registry volume", async () => {
    const response = await importApp('import-foreign', JSON.stringify([{ volumeId: FOREIGN_VOLUME, containerPath: '/theirs' }]));
    expect(response.status).toBe(400);
    expect(db.select().from(applications).where(eq(applications.name, 'import-foreign')).get()).toBeUndefined();
  });

  test('refuses a volume id that does not exist', async () => {
    const response = await importApp('import-missing', JSON.stringify([{ volumeId: 'no-such-volume', containerPath: '/x' }]));
    expect(response.status).toBe(400);
  });

  test("accepts the team's own volume, as a string or an inline array", async () => {
    const entry = [{ volumeId: OWN_VOLUME, containerPath: '/data' }];
    expect((await importApp('import-own-string', JSON.stringify(entry))).status).toBe(200);
    expect((await importApp('import-own-array', entry)).status).toBe(200);
    const stored = db.select().from(applications).where(eq(applications.name, 'import-own-array')).get();
    expect(JSON.parse(stored!.volumes!)).toEqual(entry);
  });

  test('stores nothing for a value that is neither', async () => {
    expect((await importApp('import-odd', { volumeId: FOREIGN_VOLUME })).status).toBe(200);
    expect(db.select().from(applications).where(eq(applications.name, 'import-odd')).get()!.volumes).toBeNull();
  });
});

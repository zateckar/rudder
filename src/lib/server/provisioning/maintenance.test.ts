import { afterEach, beforeEach, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { db } from '#lib/db/index.ts';
import { applicationScaleGenerations, applications, containers, workerConfigCandidates, workers } from '#lib/db/schema.ts';
import { GET, POST } from '../../../routes/api/workers/[id]/traefik-config/+server';
import { expectedRoutingHash } from '../routing-convergence';
import { stageWorkerToken, workerCredentialMatches } from '../worker-token';
import { withLock, workerDeployLock, LockError } from '../locks';
import { withWorkerMaintenance, recoveryCheck } from './maintenance';

const workerId = crypto.randomUUID();
const appId = crypto.randomUUID();
const old = 'known-good';
const id = 'a'.repeat(64);
const now = new Date();
beforeEach(() => {
  db.insert(workers).values({ id: workerId, name: workerId, hostname: 'localhost',
    sshUser: 'test', podmanApiUrl: 'http://localhost:9999', configToken: old, createdAt: now }).run();
  db.insert(applications).values({ id: appId, workerId, name: appId, manifest: 'nginx',
    createdAt: now, updatedAt: now }).run();
});
afterEach(() => {
  db.delete(containers).where(eq(containers.workerId, workerId)).run();
  db.delete(applications).where(eq(applications.id, appId)).run();
  db.delete(workers).where(eq(workers.id, workerId)).run();
});

function request(token: string, hash?: string) {
  return { params: { id: workerId }, setHeaders() {}, request: new Request('https://control.test', {
    method: hash ? 'POST' : 'GET', headers: { authorization: `Bearer ${token}` },
    body: hash ? JSON.stringify({ hash }) : undefined,
  }) } as any;
}

test('a lost SSH response or retry does not revoke either working token before installation', async () => {
  const token = stageWorkerToken(workerId);
  expect(stageWorkerToken(workerId)).toBe(token);
  expect(db.select().from(workerConfigCandidates).where(eq(workerConfigCandidates.workerId, workerId)).get()!.token)
    .not.toBe(token);
  expect((await GET(request(old))).status).toBe(200);
  expect((await GET(request(token))).status).toBe(200);
  expect((await POST(request(token, 'a'.repeat(64)))).status).toBe(409);
  const hash = await expectedRoutingHash(workerId);
  expect((await POST(request(old, hash))).status).toBe(200);
  expect(workerCredentialMatches(workerId, old)).toBe(true);
  expect((await POST(request(token, hash))).status).toBe(200);
  expect((await POST(request(old, hash))).status).toBe(401);
  expect((await GET(request(token))).status).toBe(200);
  expect(stageWorkerToken(workerId)).not.toBe(token);
});

test('maintenance and worker mutations exclude each other, including an outstanding sleep job', async () => {
  const lock = workerDeployLock(workerId);
  await withLock(lock, { operation: 'restore' }, async () => {
    await expect(withWorkerMaintenance(workerId, 'user', async () => {})).rejects.toBeInstanceOf(LockError);
  });
  await withWorkerMaintenance(workerId, 'user', async () => {
    await expect(withLock(lock, { operation: 'deploy' }, async () => {})).rejects.toBeInstanceOf(LockError);
  });
  db.insert(applicationScaleGenerations).values({ id, workerId, applicationId: appId, members: [id], phase: 'stopping' }).run();
  await expect(withWorkerMaintenance(workerId, 'user', async () => {})).rejects.toBeInstanceOf(LockError);
});

test('boot requires a fresh route acknowledgement, exact running identities and stopped intent', async () => {
  db.insert(containers).values({ id, workerId, applicationId: appId, containerId: id,
    image: 'nginx', name: 'test', status: 'running', createdAt: now, updatedAt: now }).run();
  const hash = await expectedRoutingHash(workerId);
  const ack = () => POST(request(old, hash));
  await ack();
  const check = recoveryCheck(workerId);
  const running = id + ' running Up a minute (healthy)';
  expect(await check('boot1', running)).toContain('routing');
  await ack();
  expect(await check('boot1', running)).toBeNull();
  expect(await check('boot1', '')).toContain('missing');
  expect(await check('boot1', running.replace('healthy', 'unhealthy'))).toContain('running');
  expect(await check('boot1', id + ' exited Exited')).toContain('running');
  expect(await check('boot2', running)).toContain('routing');
  await ack();
  db.update(containers).set({ desiredStatus: 'stopped' }).where(eq(containers.id, id)).run();
  expect(await check('boot2', running)).toContain('stopped');
  expect(await check('boot2', id + ' exited Exited')).toBeNull();
  db.update(containers).set({ desiredStatus: null }).where(eq(containers.id, id)).run();
  db.insert(applicationScaleGenerations).values({ id, workerId, applicationId: appId, members: [id], phase: 'sleeping' }).run();
  expect(await check('boot2', id + ' exited Exited')).toBeNull();
});

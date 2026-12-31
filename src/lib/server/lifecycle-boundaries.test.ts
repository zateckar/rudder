import { test, expect } from 'bun:test';
import { eq } from 'drizzle-orm';
import { db } from '#lib/db/index.ts';
import { apiKeys, applications, containers, teams, workers } from '#lib/db/schema.ts';
import { DELETE } from '../../routes/k8s/api/v1/[...path]/+server';
import { hashKey } from './encryption';
import { withLock, workerDeployLock } from './locks';
import { createPodmanClient } from './podman';
import { evictPodmanClient } from './podman-client';

test('prune only submits dangling image cleanup and rejects ambiguous inventory', async () => {
  const calls: string[] = [];
  let body: unknown = {};
  const server = Bun.serve({ port: 0, fetch(request) {
    calls.push(request.method + ' ' + decodeURIComponent(new URL(request.url).pathname + new URL(request.url).search));
    return Response.json(body);
  } });
  const client = createPodmanClient({ apiUrl: server.url.origin });
  try {
    await client.pruneDanglingImages();
    expect(calls).toEqual(['POST /images/prune?filters={"dangling":["true"]}']);
    const valid = { Id: 'one', State: 'running' };
    body = [valid];
    expect(await client.listContainers()).toMatchObject([valid]);
    for (body of [{}, [null], [{ Id: '' }], [{ Id: 'one' }], [{ Id: 'one', State: 'missing' }], [valid, valid]]) {
      await expect(client.listContainers()).rejects.toThrow('inventory');
    }
    for (body of [{}, [null], [{ Name: 'db' }, { Name: 'db' }], { Volumes: [], Warnings: ['incomplete'] }]) {
      await expect(client.listVolumes()).rejects.toThrow('inventory');
    }
  } finally {
    client.destroy();
    server.stop(true);
  }
});

test('authenticated pod delete serializes and retries cached absence until runtime confirmation', async () => {
  const id = crypto.randomUUID(), token = crypto.randomUUID(), now = new Date();
  const calls: string[] = [];
  let status = 500, detail = 'lost response';
  const server = Bun.serve({ port: 0, fetch(request) {
    calls.push(request.method + ' ' + new URL(request.url).pathname);
    return Response.json({ message: detail }, { status });
  } });
  const remove = (bearer: string = token) => DELETE({
    request: new Request('http://localhost/', { method: 'DELETE', headers: { authorization: 'Bearer ' + bearer } }),
    params: { path: 'namespaces/' + id + '/pods/example' },
  });
  const row = () => db.select().from(containers).where(eq(containers.id, id)).get();
  try {
    db.insert(teams).values({ id, name: id, slug: id, createdAt: now, updatedAt: now }).run();
    db.insert(apiKeys).values({ id, name: id, keyHash: hashKey(token), teamId: id, createdAt: now }).run();
    const worker = db.insert(workers).values({ id, name: id, hostname: 'local.invalid',
      sshUser: 'test', podmanApiUrl: server.url.origin, createdAt: now }).returning().get();
    db.insert(applications).values({ id, teamId: id, workerId: id, name: id, manifest: 'nginx', createdAt: now, updatedAt: now }).run();
    db.insert(containers).values({ id, applicationId: id, workerId: id, name: '/example', image: 'example',
      containerId: 'original', status: 'missing', state: 'active', createdAt: now, updatedAt: now }).run();
    expect((await remove('invalid')).status).toBe(401);
    await withLock(workerDeployLock(id), { operation: 'deploy' }, async () => {
      expect((await remove()).status).toBe(409);
    });
    expect(calls).toEqual([]);
    expect((await remove()).status).toBe(502);
    expect(row()).toBeDefined();
    status = 404;
    detail = 'page not found';
    expect((await remove()).status).toBe(502);
    expect(row()).toBeDefined();
    detail = 'no container with name or ID original found';
    expect((await remove()).status).toBe(200);
    expect(calls).toEqual(Array(3).fill('DELETE /containers/original'));
    expect(row()).toBeUndefined();
    expect(db.select().from(workers).where(eq(workers.id, id)).get()!.routingRevision).toBeGreaterThan(worker.routingRevision);
  } finally {
    evictPodmanClient(id);
    server.stop(true);
    db.delete(containers).where(eq(containers.id, id)).run();
    db.delete(applications).where(eq(applications.id, id)).run();
    db.delete(workers).where(eq(workers.id, id)).run();
    db.delete(apiKeys).where(eq(apiKeys.id, id)).run();
    db.delete(teams).where(eq(teams.id, id)).run();
  }
});

import { acknowledgeRoutes } from '../../../test/routing';
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { db, sqlite } from '#lib/db/index.ts';
import { applicationOperations, applications, containers, deployments, workers } from '#lib/db/schema.ts';
import { desc, eq } from 'drizzle-orm';
import { commitGenerationCutover, revertGenerationCutover, revertRetainedGenerationCutover } from './lifecycle-cutover';
import { fastRollbackTargets, executeApplicationDeploy, executeFastRollback, replicasOfRetainedGeneration, sweepExpiredGenerations, sweepInterruptedGenerations } from './deploy';
import { withLock, workerDeployLock } from './locks';
import { recoverInterruptedDeploymentHistory } from './recover';
import { rollbackToDeployment } from './rollback';
import { routeGroupsForWorker } from './traefik-config';
import { applicationTask, deploymentForTask, getTask, latestTask, launchTask, OperationBusy, recoverApplicationOperations } from './application-operations';

const workerId = crypto.randomUUID();
const appId = crypto.randomUUID();
const oldId = crypto.randomUUID();
const nextId = crypto.randomUUID();
const deployId = crypto.randomUUID();
const removed: string[] = [];
const started: string[] = [];
let created = 0;
let refuseStart = false;
let refuseRemove = false;
const server = Bun.serve({ port: 0, async fetch(request) {
  const path = new URL(request.url).pathname;
  if (path === '/v4.0.0/libpod/volumes/json' || path === '/containers/json') return Response.json([]);
  if (path === '/networks/create') return Response.json({ Id: 'test-network' });
  if (path === '/images/create') return new Response('{"status":"done"}\n');
  if (path.startsWith('/images/') && path.endsWith('/json')) return Response.json({ Id: 'sha256:test' });
  if (path === '/containers/create') {
    const body = await request.json() as { Labels?: Record<string, string> };
    const helper = body.Labels?.['rudder.role'] === 'volume-helper';
    return Response.json({ Id: helper ? 'intent-helper' : created++ === 0 ? 'bare-created-runtime' : 'bare-created-runtime-' + created, Warnings: [] });
  }
  if (/^\/containers\/bare-created-runtime(?:-\d+)?\/json$/.test(path)) return Response.json({ Id: path.split('/')[2], State: { Running: true, Health: { Status: 'healthy' } } });
  if (path === '/containers/intent-helper/wait') return Response.json({ StatusCode: 0 });
  if (path.endsWith('/logs')) return new Response('');
  if (path.endsWith('/start')) {
    started.push(path);
    if (refuseStart && path.includes('bare-created-runtime')) return new Response('injected start failure', { status: 500 });
    return new Response(null, { status: 204 });
  }
  if (request.method === 'DELETE') {
    if (refuseRemove && path.includes('old-runtime')) return new Response('injected removal failure', { status: 500 });
    removed.push(new URL(request.url).pathname);
    return new Response(null, { status: 204 });
  }
  return new Response('unexpected request', { status: 500 });
} });
afterAll(() => server.stop(true));

beforeEach(() => {
  sqlite.run('DROP TRIGGER IF EXISTS lifecycle_abort_promotion');
  sqlite.run('DROP TRIGGER IF EXISTS lifecycle_abort_container_insert');
  db.delete(containers).where(eq(containers.applicationId, appId)).run();
  db.delete(deployments).where(eq(deployments.applicationId, appId)).run();
  db.delete(applications).where(eq(applications.id, appId)).run();
  db.delete(workers).where(eq(workers.id, workerId)).run();
  const now = new Date();
  db.insert(workers).values({ id: workerId, name: 'lifecycle', hostname: 'lifecycle.example.com', sshUser: 'root',
    podmanApiUrl: server.url.toString(), configAppliedHash: 'old-ack',
    createdAt: now }).run();
  db.insert(applications).values({ id: appId, workerId, name: 'lifecycle', type: 'compose',
    manifest: 'services:\n  web:\n    image: nginx:1.27', retainPreviousMinutes: 1, createdAt: now, updatedAt: now }).run();
  db.insert(deployments).values({ id: deployId, applicationId: appId, version: 2, status: 'pending', createdAt: now }).run();
  db.insert(containers).values([
    { id: oldId, applicationId: appId, workerId, containerId: 'old-runtime', name: 'old', image: 'nginx',
      status: 'running', state: 'active', generation: 1, createdAt: now, updatedAt: now },
    { id: nextId, applicationId: appId, workerId, containerId: 'next-runtime', name: 'next', image: 'nginx',
      status: 'running', state: 'pending', generation: 2, deploymentId: deployId, createdAt: now, updatedAt: now },
  ]).run();
  db.update(workers).set({ configAppliedHash: 'old-ack' }).where(eq(workers.id, workerId)).run();
  removed.length = 0;
  started.length = 0;
  created = 0;
  refuseStart = false;
  refuseRemove = false;
});
const row = (id: string) => db.select().from(containers).where(eq(containers.id, id)).get()!;

describe('atomic lifecycle role transitions', () => {
  test('commits exclusive roles, recovery phase, retention clock and ACK invalidation together', () => {
    const before = db.select().from(workers).where(eq(workers.id, workerId)).get()!.routingRevision;
    commitGenerationCutover(workerId, [nextId], [oldId], deployId);
    expect(row(nextId).state).toBe('active');
    expect(row(oldId).state).toBe('draining');
    expect(row(oldId).retainedAt).toBeInstanceOf(Date);
    expect(row(nextId).retainedAt).toBeNull();
    expect(db.select().from(deployments).where(eq(deployments.id, deployId)).get()!.cutoverAt).toBeInstanceOf(Date);
    const worker = db.select().from(workers).where(eq(workers.id, workerId)).get()!;
    expect(worker.routingRevision).toBeGreaterThan(before);
    expect(worker.configAppliedHash).toBeNull();
  });

  test('SQL failure between role writes rolls back every write', () => {
    // A failure after demotion but before promotion has the same transaction
    // boundary as a crash: no partially committed roles/recovery metadata.
    sqlite.run(`CREATE TRIGGER lifecycle_abort_promotion BEFORE UPDATE OF state ON containers
      WHEN NEW.id = '${nextId}' AND NEW.state = 'active'
      BEGIN SELECT RAISE(ABORT, 'injected promotion failure'); END`);
    expect(() => commitGenerationCutover(workerId, [nextId], [oldId], deployId)).toThrow('injected');
    expect(row(oldId).state).toBe('active');
    expect(row(nextId).state).toBe('pending');
    expect(db.select().from(deployments).where(eq(deployments.id, deployId)).get()!.cutoverAt).toBeNull();
    expect(db.select().from(workers).where(eq(workers.id, workerId)).get()!.configAppliedHash).toBe('old-ack');
  });

  test('failed ACK restores only the previous active generation and retains candidate', () => {
    const before = db.select().from(applications).where(eq(applications.id, appId)).get()!;
    const original = { manifest: before.manifest, environment: before.environment, volumes: before.volumes };
    const configuration = { manifest: 'historical', environment: 'VERSION=old', volumes: null };
    commitGenerationCutover(workerId, [nextId], [oldId], deployId, appId, 'running', configuration);
    expect(db.select().from(applications).where(eq(applications.id, appId)).get()).toMatchObject(configuration);
    revertGenerationCutover(workerId, [oldId], [nextId], deployId, appId, before.desiredStatus, original);
    expect(db.select().from(applications).where(eq(applications.id, appId)).get()).toMatchObject(original);
    expect(row(oldId).state).toBe('active');
    expect(row(nextId).state).toBe('pending');
    expect(row(nextId).status).toBe('running');
    expect(removed).toEqual([]);
  });

  test('a busy-worker rollback keeps the application configuration and history', async () => {
    const app = db.select().from(applications).where(eq(applications.id, appId)).get()!;
    db.update(deployments).set({ manifest: 'services:\n  web:\n    image: nginx:1.25', status: 'succeeded' })
      .where(eq(deployments.id, deployId)).run();
    await withLock(workerDeployLock(workerId), { operation: 'existing deploy' }, async () => {
      expect(await rollbackToDeployment(app, deployId, null)).toMatchObject({ success: false, statusCode: 409 });
    });
    expect(db.select().from(applications).where(eq(applications.id, appId)).get()).toEqual(app);
    expect(db.select().from(deployments).where(eq(deployments.applicationId, appId)).all()).toHaveLength(1);
  });

  for (const starts of [false, true]) {
    test(`rollback ${starts ? 'commits' : 'preserves'} configuration after a ${starts ? 'successful' : 'failed'} redeploy`, async () => {
      const app = db.select().from(applications).where(eq(applications.id, appId)).get()!;
      const historical = { manifest: 'services:\n  web:\n    image: nginx:1.25', environment: 'VERSION=old', volumes: null };
      db.update(deployments).set({ ...historical, status: 'succeeded' }).where(eq(deployments.id, deployId)).run();
      db.delete(containers).where(eq(containers.applicationId, appId)).run();
      await acknowledgeRoutes(workerId);
      refuseStart = !starts;
      const result = await rollbackToDeployment(app, deployId, null);
      if (starts) expect(result).toMatchObject({ success: true, message: 'Rolled back to version 2' });
      else expect(result).toMatchObject({ success: false, message: expect.stringContaining('injected start failure') });
      expect(started).toContain('/containers/bare-created-runtime/start');
      expect(db.select().from(applications).where(eq(applications.id, appId)).get()).toMatchObject(starts ? historical : app);
    });
  }

  test('an invalid per-app OIDC configuration is refused during deploy and omitted from routing', async () => {
    db.update(applications).set({ authType: 'oidc', authConfig: null }).where(eq(applications.id, appId)).run();
    db.update(containers).set({ routerName: 'protected', domain: 'protected.example.test', exposedPort: 31000 })
      .where(eq(containers.id, oldId)).run();
    expect(await routeGroupsForWorker(workerId)).toEqual([]);
    expect(await executeApplicationDeploy(appId)).toMatchObject({ success: false, statusCode: 400 });
    expect(started).toEqual([]);
  });

  test('startup recovery distinguishes interrupted build from committed cutover', () => {
    commitGenerationCutover(workerId, [nextId], [oldId], deployId);
    recoverInterruptedDeploymentHistory();
    const history = db.select().from(deployments).where(eq(deployments.id, deployId)).get()!;
    expect(history.status).toBe('failed');
    expect(history.errorMessage).toContain('after committed cutover');
    expect(history.errorMessage).not.toContain('previous version continued');
    expect(row(oldId).state).toBe('draining');
    expect(row(nextId).state).toBe('active');
  });

  test('running deployment history is recovered as an interrupted nonterminal state', () => {
    db.update(deployments).set({ status: 'running' }).where(eq(deployments.id, deployId)).run();
    recoverInterruptedDeploymentHistory();
    const history = db.select().from(deployments).where(eq(deployments.id, deployId)).get()!;
    expect(history.status).toBe('failed');
    expect(history.errorMessage).toContain('before a committed generation switch');
    expect(row(nextId).state).toBe('pending');
  });

  test('records stages and links the exact history row even when another row is newer', async () => {
    const app = db.select().from(applications).where(eq(applications.id, appId)).get()!;
    const init = applicationTask(app, 'deploy', 'browser-test');
    const { promise: gate, resolve } = Promise.withResolvers<void>();
    const { task, completion } = launchTask(init, async (report) => {
      report('verifying', deployId);
      await gate;
      return { success: false, message: 'Health check failed' };
    });
    expect(() => launchTask(init, async () => ({ success: true, message: 'Done' }))).toThrow(OperationBusy);
    try {
      await Promise.resolve();
      db.insert(deployments).values({
        id: crypto.randomUUID(), applicationId: appId, version: 3, status: 'failed', createdAt: new Date(),
      }).run();
      expect(latestTask(appId)).toMatchObject({ id: task.id, stage: 'verifying' });
      expect(deploymentForTask(getTask(task.id)!)?.id).toBe(deployId);
    } finally {
      resolve();
      await completion;
    }
    expect(getTask(task.id)).toMatchObject({ status: 'failed', deploymentId: deployId, message: 'Health check failed' });
  });

  test.each(['pending', 'succeeded'] as const)('startup restores operation status from %s deployment history', (status) => {
    const taskId = crypto.randomUUID();
    const now = new Date();
    if (status === 'pending') commitGenerationCutover(workerId, [nextId], [oldId], deployId);
    else db.update(deployments).set({ status }).where(eq(deployments.id, deployId)).run();
    db.insert(applicationOperations).values({
      id: taskId, applicationId: appId, applicationName: 'lifecycle', startedBy: 'test',
      kind: 'deploy', status: 'running', stage: 'routing', deploymentId: deployId, createdAt: now, updatedAt: now,
    }).run();
    recoverInterruptedDeploymentHistory();
    recoverApplicationOperations();
    expect(getTask(taskId)).toMatchObject({
      status: status === 'succeeded' ? 'succeeded' : 'failed',
      stage: 'routing', deploymentId: deployId, finishedAt: expect.any(Date),
    });
    expect(getTask(taskId)?.message).toContain(status === 'succeeded' ? 'completed before' : 'after committed cutover');
  });

  test('failed rollback preserves a manually stopped previous replica and candidate retention deadline', () => {
    const deadline = new Date(Math.floor((Date.now() - 20_000) / 1000) * 1000);
    db.update(containers).set({ desiredStatus: 'stopped', status: 'exited' }).where(eq(containers.id, oldId)).run();
    db.update(containers).set({ state: 'draining', retainedAt: deadline }).where(eq(containers.id, nextId)).run();
    const previous = row(oldId);
    const candidate = row(nextId);
    commitGenerationCutover(workerId, [nextId], [oldId], undefined, appId);
    revertRetainedGenerationCutover(workerId, appId, 'running', [previous], [candidate]);
    expect(row(oldId).state).toBe('active');
    expect(row(oldId).desiredStatus).toBe('stopped');
    expect(row(nextId).state).toBe('draining');
    expect(row(nextId).retainedAt).toEqual(deadline);
  });
});

describe('cleanup serialization and eligibility', () => {
  test('busy worker cannot be reaped and a promoted target is re-read on retry', async () => {
    const expired = new Date(Date.now() - 120_000);
    db.update(containers).set({ state: 'draining', retainedAt: expired }).where(eq(containers.id, oldId)).run();
    await withLock(workerDeployLock(workerId), { operation: 'rollback' }, async () => {
      expect((await sweepExpiredGenerations()).removedContainerIds).not.toContain('old-runtime');
      commitGenerationCutover(workerId, [oldId], []);
    });
    expect((await sweepExpiredGenerations()).removedContainerIds).not.toContain('old-runtime');
    expect(row(oldId).state).toBe('active');
    expect(removed).toEqual([]);
  });

  test('retention uses demotion clock even when observed status was refreshed', async () => {
    db.update(containers).set({ state: 'draining', retainedAt: new Date(Date.now() - 120_000), updatedAt: new Date() })
      .where(eq(containers.id, oldId)).run();
    await acknowledgeRoutes(workerId);
    expect((await sweepExpiredGenerations()).removedContainerIds).toContain('old-runtime');
    expect(removed.some((path) => path.includes('old-runtime'))).toBe(true);
  }, 40_000);

  test('unacknowledged HTTP routing blocks draining and abandoned candidate deletion', async () => {
    db.update(workers).set({ configAppliedHash: null }).where(eq(workers.id, workerId)).run();
    db.update(containers).set({ state: 'draining', retainedAt: new Date(Date.now() - 120_000) })
      .where(eq(containers.id, oldId)).run();
    db.update(deployments).set({ status: 'failed' }).where(eq(deployments.id, deployId)).run();
    expect((await sweepExpiredGenerations()).removedContainerIds).not.toContain('old-runtime');
    expect((await sweepInterruptedGenerations()).removedContainerIds).not.toContain('next-runtime');
    expect(removed).toEqual([]);
    expect(row(oldId)).toBeDefined();
    expect(row(nextId)).toBeDefined();
  });

  test('an expired rollback target is rejected before contacting the worker', async () => {
    db.update(containers).set({ state: 'draining', deploymentId: deployId, retainedAt: new Date(Date.now() - 120_000) })
      .where(eq(containers.id, oldId)).run();
    const result = await executeFastRollback(appId, deployId);
    expect(result.success).toBe(false);
    expect(result.message).toContain('expired');
    expect(result.statusCode).toBe(409);
    expect(removed).toEqual([]);
  });
});

test('a worker that has never fetched routes cannot replace a fixed-port app', async () => {
  db.update(applications).set({ type: 'single', manifest: JSON.stringify({
    image: 'nginx', ports: [{ containerPort: '80', hostPort: '21000', protocol: 'tcp' }],
  }) }).where(eq(applications.id, appId)).run();
  expect(await executeApplicationDeploy(appId)).toMatchObject({
    success: false, statusCode: 409, message: expect.stringContaining('never fetched'),
  });
  expect(removed).toEqual([]);
  expect(started).toEqual([]);
});

describe('fixed host port redeploy removal', () => {
  test('lost serving storage blocks replacement before removing the old generation', async () => {
    const manifest = `services:
  web:
    image: nginx
    ports: ["21000:80"]
    volumes: ["db:/data"]
volumes:
  db: {}`;
    db.update(applications).set({ manifest }).where(eq(applications.id, appId)).run();
    db.update(deployments).set({ status: 'succeeded', manifest }).where(eq(deployments.id, deployId)).run();
    await acknowledgeRoutes(workerId);
    expect(await executeApplicationDeploy(appId)).toMatchObject({
      statusCode: 409, message: expect.stringContaining('is missing'),
    });
    expect(row(oldId)).toBeDefined();
    expect(removed).toEqual([]);
    expect(started).toEqual([]);
  });

  test('a previous container that cannot be removed keeps its row and nothing new is created', async () => {
    db.update(applications).set({ type: 'single', manifest: JSON.stringify({
      image: 'nginx', ports: [{ containerPort: '80', hostPort: '21000', protocol: 'tcp' }],
    }) }).where(eq(applications.id, appId)).run();
    await acknowledgeRoutes(workerId);
    refuseRemove = true;
    await expect(executeApplicationDeploy(appId)).rejects.toThrow('Could not remove previous container old');
    expect(row(oldId)).toBeDefined();
    expect(started).toEqual([]);
  });
});

describe('historical capacity', () => {
  test('partially deleted retained membership is not offered for fast rollback', async () => {
    db.update(containers).set({ state: 'draining', retainedAt: new Date() }).where(eq(containers.id, nextId)).run();
    expect(await fastRollbackTargets(appId)).toContain(deployId);
    db.update(deployments).set({ planSnapshot: { version: 1, type: 'compose', containerCount: 2,
      replicas: 1, restartPolicy: 'always', healthcheck: null, exposedPorts: null } }).where(eq(deployments.id, deployId)).run();
    expect(await fastRollbackTargets(appId)).not.toContain(deployId);
  });

  test('an expired generation restores the recorded replica count and health settings', async () => {
    const manifest = JSON.stringify({ image: 'nginx:1.27' });
    db.update(applications).set({ type: 'single', manifest, replicas: 1, healthcheck: 'changed' })
      .where(eq(applications.id, appId)).run();
    const app = db.select().from(applications).where(eq(applications.id, appId)).get()!;
    const planSnapshot = { version: 1, type: 'single', replicas: 3, containerCount: 3,
      healthcheck: null, restartPolicy: 'unless-stopped', exposedPorts: null } as const;
    db.update(deployments).set({ status: 'succeeded', manifest, planSnapshot })
      .where(eq(deployments.id, deployId)).run();
    db.delete(containers).where(eq(containers.applicationId, appId)).run();
    await acknowledgeRoutes(workerId);
    expect(await rollbackToDeployment(app, deployId, null)).toMatchObject({ success: true });
    expect(created).toBe(3);
    expect(db.select().from(applications).where(eq(applications.id, appId)).get())
      .toMatchObject({ replicas: 3, healthcheck: null, restartPolicy: 'unless-stopped' });
    expect(db.select().from(deployments).where(eq(deployments.applicationId, appId))
      .orderBy(desc(deployments.version)).get()!.planSnapshot).toEqual(planSnapshot);
  });

  test('scaling YAML creates every member and records the actual plan', async () => {
    const manifest = 'apiVersion: apps/v1\nkind: Deployment\nmetadata: {name: web}\nspec:\n  template:\n    spec:\n      containers: [{name: web, image: nginx}, {name: helper, image: redis}]';
    db.update(applications).set({ type: 'k8s', manifest }).where(eq(applications.id, appId)).run();
    db.delete(containers).where(eq(containers.applicationId, appId)).run();
    await acknowledgeRoutes(workerId);
    expect(await executeApplicationDeploy(appId, null, { replicas: 3 })).toMatchObject({ success: true });
    const deployed = db.select().from(containers).where(eq(containers.applicationId, appId)).all();
    expect(new Set(deployed.map(row => row.containerId)).size).toBe(6);
    expect(new Set(deployed.map(row => JSON.parse(row.labels!)['rudder.replica'])).size).toBe(3);
    const latest = db.select().from(deployments).where(eq(deployments.applicationId, appId))
      .orderBy(desc(deployments.version)).get()!;
    expect(latest.planSnapshot).toMatchObject({ replicas: 3, containerCount: 6 });
    expect(JSON.parse(latest.manifest!).spec.replicas).toBe(3);
  });
});

describe('fast rollback replica count', () => {
  const single = { type: 'single' as const, manifest: '{"image":"nginx"}' };
  test('a single-container generation restores the count it ran with', () => {
    expect(replicasOfRetainedGeneration(single, [{}, {}, {}])).toBe(3);
  });
  test('a Kubernetes manifest restores its own spec.replicas, defaulting to one', () => {
    const k8s = { type: 'k8s' as const, manifest: '{"spec":{"replicas":4}}' };
    expect(replicasOfRetainedGeneration(k8s, [{}], { manifest: '{"spec":{"replicas":2}}' })).toBe(2);
    expect(replicasOfRetainedGeneration({ type: 'k8s', manifest: '{"spec":{}}' }, [{}])).toBe(1);
    expect(replicasOfRetainedGeneration({ type: 'k8s', manifest: 'kind: Deployment' }, [{}])).toBeUndefined();
  });
  test('a generation with no recorded count leaves the column alone', () => {
    expect(replicasOfRetainedGeneration({ type: 'compose', manifest: 'services: {}' }, [{}, {}])).toBeUndefined();
    expect(replicasOfRetainedGeneration(single, [])).toBeUndefined();
  });
});

describe('rollback targets', () => {
  for (const status of ['pending', 'failed'] as const) {
    test(`a ${status} deployment is refused as a rollback target before anything is touched`, async () => {
      const app = db.select().from(applications).where(eq(applications.id, appId)).get()!;
      db.update(deployments).set({ status }).where(eq(deployments.id, deployId)).run();
      expect(await rollbackToDeployment(app, deployId, null)).toMatchObject({ success: false, statusCode: 409 });
      expect(removed).toEqual([]);
      expect(started).toEqual([]);
    });
  }
});

describe('scale persistence', () => {
  test('a scale whose deploy fails leaves the stored replica count unchanged', async () => {
    const manifest = '{"image":"nginx:1.27"}';
    db.update(applications).set({ type: 'single', manifest, replicas: 1 }).where(eq(applications.id, appId)).run();
    await acknowledgeRoutes(workerId);
    refuseStart = true;
    await expect(executeApplicationDeploy(appId, null, { replicas: 3 })).rejects.toThrow('injected start failure');
    expect(db.select().from(applications).where(eq(applications.id, appId)).get())
      .toMatchObject({ replicas: 1, manifest });
  });
});

describe('remote creation compensation', () => {
  test(`failed container insert compensates a bare remote create`, async () => {
    db.delete(containers).where(eq(containers.applicationId, appId)).run();
    await acknowledgeRoutes(workerId);
    sqlite.run(`CREATE TRIGGER lifecycle_abort_container_insert BEFORE INSERT ON containers
      WHEN NEW.application_id = '${appId}'
      BEGIN SELECT RAISE(ABORT, 'injected container insert failure'); END`);
    await expect(executeApplicationDeploy(appId)).rejects.toThrow('injected container insert failure');
    expect(removed.some((path) => path.includes('bare-created-runtime'))).toBe(true);
    expect(started).toEqual([]);
    expect(db.select().from(containers).where(eq(containers.applicationId, appId)).all()).toEqual([]);
    const history = db.select().from(deployments).where(eq(deployments.applicationId, appId))
      .orderBy(desc(deployments.version)).get()!;
    expect(history.status).toBe('failed');
  });
});

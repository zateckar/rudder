import { afterEach, beforeEach, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { db } from '#lib/db/index.ts';
import { apiKeys, applications, containers, deployments, teams } from '#lib/db/schema.ts';
import { hashKey } from '#lib/server/encryption.ts';
import { GET, PATCH, PUT } from './apis/apps/v1/[...path]/+server';

const appId = crypto.randomUUID();
const teamId = crypto.randomUUID();
const token = crypto.randomUUID();
const slug = 'k8s-deployment-test';
const path = `namespaces/${slug}/deployments/web`;
const initial = {
  apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name: 'web' },
  spec: { replicas: 1, template: { spec: { containers: [
    { name: 'web', image: 'nginx', env: [{name:'KEY',value:'private-value'}] },
    { name: 'helper', image: 'busybox', args:['private-value'] },
  ] } } },
};
const environment = JSON.stringify([{key:'PRIVATE', value:'private-value', secret:true}]);
const app = () => db.select().from(applications).where(eq(applications.id, appId)).get()!;

beforeEach(() => {
  const now = new Date();
  db.insert(teams).values({ id: teamId, name: slug, slug, createdAt: now, updatedAt: now }).run();
  db.insert(apiKeys).values({ id: token, name: slug, keyHash: hashKey(token), teamId, createdAt: now }).run();
  db.insert(applications).values({
    id: appId, teamId, name: 'web', type: 'k8s', manifest: JSON.stringify(initial),
    environment, createdAt: now, updatedAt: now,
  }).run();
});

afterEach(() => {
  db.delete(containers).where(eq(containers.applicationId, appId)).run();
  db.delete(deployments).where(eq(deployments.applicationId, appId)).run();
  db.delete(applications).where(eq(applications.id, appId)).run();
  db.delete(apiKeys).where(eq(apiKeys.id, token)).run();
  db.delete(teams).where(eq(teams.id, teamId)).run();
});

function request(method = 'GET', body?: unknown, type = 'application/merge-patch+json', suffix = '') {
  const handler = method === 'PATCH' ? PATCH : method === 'PUT' ? PUT : GET;
  return handler({
    params: { path: path + suffix },
    request: new Request('http://localhost/' + path + suffix, {
      method, headers: { authorization: 'Bearer ' + token, 'content-type': type },
      body: JSON.stringify(body),
    }),
  });
}

test('merge and strategic edits preserve concealed values, sidecars and separate app environment', async () => {
  const projected = await (await request()).json();
  expect(JSON.stringify(projected)).not.toContain('private-value');
  expect((await request('PUT', projected)).status).toBe(422);
  expect((await request('PATCH', { spec: { replicas: 0 } })).status).toBe(422);
  expect((await request('PATCH', { metadata: { resourceVersion: 'stale' } })).status).toBe(409);
  expect(app().manifest).toBe(JSON.stringify(initial));
  // No worker assigned: deployment fails before history is created.
  expect((await request('PATCH', { spec: { replicas: 2 } })).status).toBe(200);
  expect((await request('PATCH', {
    spec: { template: { spec: { containers: [{ name: 'web', image: 'nginx:stable' }] } } },
  }, 'application/strategic-merge-patch+json')).status).toBe(200);
  const saved = app();
  const next = structuredClone(initial);
  next.spec.replicas = 2;
  next.spec.template.spec.containers[0].image = 'nginx:stable';
  expect(JSON.parse(saved.manifest!)).toEqual(next);
  expect(saved.environment).toBe(environment);
  expect((await (await request()).json()).status.conditions[1].status).toBe('False');
});

test('GET and scale ignore retained rows and preserve failed rollout status', async () => {
  const now = new Date();
  db.insert(deployments).values({
    id: crypto.randomUUID(), applicationId: appId, version: 2, status: 'failed',
    errorMessage: 'private-value', createdAt: now,
  }).run();
  for (const state of ['active', 'draining', 'pending'] as const) {
    db.insert(containers).values({
      id: crypto.randomUUID(), applicationId: appId, containerId: crypto.randomUUID(),
      name: state, image: 'nginx', state, status: 'running', createdAt: now, updatedAt: now,
    }).run();
  }
  const read = await (await request()).json();
  expect(read.status).toMatchObject({ replicas: 1, readyReplicas: 0, updatedReplicas: 0 });
  expect(read.status.conditions[1].status).toBe('False');
  expect(JSON.stringify(read)).not.toContain('private-value');
  const scale = await (await request('GET', undefined, 'application/json', '/scale')).json();
  expect(scale.status.replicas).toBe(1);
});

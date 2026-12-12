import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { eq, like } from 'drizzle-orm';
import { db } from '#lib/db/index.ts';
import { applications, containers, teamMembers, teams, users, workers } from '#lib/db/schema.ts';
import { GET as readTeam, PUT as writeTeam } from '../../routes/api/applications/[id]/network-access/+server';
import { GET as readWorker, PUT as writeWorker } from '../../routes/api/workers/[id]/network-access/+server';
import { PUT as changeMode } from '../../routes/api/workers/[id]/routing-mode/+server';
import { networkDenialRule, networkPolicyView, parseNetworkPolicy } from './network-access';
import { acknowledgeRoutingSnapshot, routingSnapshot } from './routing-convergence';

const prefix = 'network-access-test-';
const workerId = `${prefix}worker`;
const oldWorkerId = `${prefix}old`;
const appId = `${prefix}app`;
const otherAppId = `${prefix}other`;
const teamId = `${prefix}team`;
const memberId = `${prefix}member`;
const initial = networkPolicyView(null).version;
const empty = { allow: [], deny: [], denyUnmatched: false };
const teamPolicy = { ...empty, deny: ['192.0.2.0/24'] };
const adminPolicy = { ...empty, allow: ['192.0.2.1'] };
const workerPolicy = { ...empty, deny: ['192.0.2.1', '2001:db8::/32'] };

function event(id: string, role: 'admin' | 'member' | 'outsider', edit?: unknown, application?: string) {
  const isMember = role === 'member';
  const userId = isMember ? memberId : `${prefix}${role}`;
  const url = new URL('http://rudder.test/network-access');
  if (application) url.searchParams.set('application', application);
  return {
    params: { id },
    locals: { auth: { user: { id: userId, role: role === 'admin' ? 'admin' : 'member' }, sessionUserId: userId } },
    url,
    request: new Request(url, { method: edit ? 'PUT' : 'GET', body: edit ? JSON.stringify(edit) : undefined }),
  } as any;
}

beforeAll(() => {
  const now = new Date();
  db.insert(teams).values({ id: teamId, slug: teamId, name: teamId, createdAt: now, updatedAt: now }).run();
  db.insert(users).values({ id: memberId, username: memberId, email: `${memberId}@example.test`,
    fullName: 'Network access test member', role: 'member', createdAt: now, updatedAt: now }).run();
  db.insert(teamMembers).values({ teamId, userId: memberId, joinedAt: now }).run();
  db.insert(workers).values([workerId, oldWorkerId].map((id) => ({
    id, name: id, hostname: id, sshUser: 'root', podmanApiUrl: 'http://127.0.0.1:1',
    routingMode: 'http' as const, createdAt: now,
  }))).run();
  db.insert(applications).values([appId, otherAppId].map((id) => ({
    id, name: id, teamId, workerId, manifest: 'nginx', createdAt: now, updatedAt: now,
  }))).run();
  db.insert(containers).values([workerId, oldWorkerId].flatMap((id) => [appId, otherAppId].map((applicationId) => ({
    id: `${id}-${applicationId}`, containerId: `${id}-${applicationId}-runtime`,
    name: applicationId, image: 'nginx', workerId: id, applicationId,
    status: 'running', domain: `${applicationId}.example.test`, routerName: applicationId, exposedPort: 31000,
    routes: '[{"entryPoint":"websecure","hostPort":31000},{"entryPoint":"websecure-1","hostPort":31001}]',
    createdAt: now, updatedAt: now,
  })))).run();
});

afterAll(() => {
  db.delete(containers).where(like(containers.id, `${prefix}%`)).run();
  db.delete(applications).where(like(applications.id, `${prefix}%`)).run();
  db.delete(workers).where(like(workers.id, `${prefix}%`)).run();
  db.delete(teamMembers).where(eq(teamMembers.teamId, teamId)).run();
  db.delete(users).where(eq(users.id, memberId)).run();
  db.delete(teams).where(eq(teams.id, teamId)).run();
});

describe('network access', () => {
  test('validates request data and compiles safe, ordered matchers', () => {
    for (const invalid of ['192.0.2.1/33', '2001:db8::/129', 'fe80::1%test', '192.0.2.1/0/0', '192.0.2.1`) || Host(`x']) {
      expect(() => parseNetworkPolicy({ ...empty, allow: [invalid] })).toThrow('Invalid IP address or CIDR');
    }
    expect(parseNetworkPolicy({ ...empty, allow: [' 2001:DB8::/32 ', '2001:db8::/32'] })?.allow)
      .toEqual(['2001:db8::/32']);
    expect(parseNetworkPolicy(empty)).toBeNull();
    const host = 'Host(`app.example.test`)';
    expect(networkDenialRule(host, [{ ...empty, allow: ['192.0.2.1'] }])).toBeUndefined();
    expect(networkDenialRule(host, [workerPolicy, adminPolicy, teamPolicy])).toBe(
      'Host(`app.example.test`) && (ClientIP(`192.0.2.1`) || ClientIP(`2001:db8::/32`) || (!(ClientIP(`192.0.2.1`)) && (ClientIP(`192.0.2.0/24`))))',
    );
    expect(networkDenialRule(host, [{ ...adminPolicy, denyUnmatched: true }, teamPolicy]))
      .toBe(`${host} && ((!(ClientIP(\`192.0.2.1\`)) && (${host})))`);
  });

  test('isolates management privileges and delivers each policy on the correct worker and routes', async () => {
    const input = { version: initial, policy: teamPolicy };
    expect((await readTeam(event(appId, 'outsider'))).status).toBe(404);
    expect((await writeTeam(event(appId, 'outsider', input))).status).toBe(404);
    expect((await writeTeam(event(appId, 'admin', input))).status).toBe(403);
    expect((await writeWorker(event(workerId, 'member', input, appId))).status).toBe(403);
    expect((await writeWorker(event(workerId, 'admin', input, 'unknown'))).status).toBe(404);
    db.update(workers).set({ routingMode: 'labels' }).where(eq(workers.id, oldWorkerId)).run();
    expect((await writeTeam(event(appId, 'member', input))).status).toBe(409);
    db.update(workers).set({ routingMode: 'http' }).where(eq(workers.id, oldWorkerId)).run();
    const before = await routingSnapshot(oldWorkerId);
    expect((await writeTeam(event(appId, 'member', input))).status).toBe(200);
    expect((await writeTeam(event(appId, 'member', input))).status).toBe(409);
    expect((await writeWorker(event(workerId, 'admin', { version: initial, policy: adminPolicy }, appId))).status).toBe(200);
    expect((await writeWorker(event(workerId, 'admin', { version: initial, policy: workerPolicy }))).status).toBe(200);

    const old = await routingSnapshot(oldWorkerId);
    expect(old.revision).toBe(before.revision + 2);
    expect(acknowledgeRoutingSnapshot(oldWorkerId, before)).toBe(false);
    expect((await (await readTeam(event(appId, 'member'))).json()).status).toBe('pending');

    const current = await routingSnapshot(workerId);
    const { routers } = JSON.parse(current.body).http;
    const main = routers[`${appId}-secure`];
    const denied = Object.values(routers).filter((router: any) => router.service === 'noop@internal') as any[];
    expect(denied).toHaveLength(4);
    expect(main.middlewares).toContain('crowdsec@file');
    expect(denied.some((router) => router.entryPoints.includes('websecure-1') &&
      router.rule.startsWith(`Host(\`${appId}.example.test\`)`) &&
      router.rule.includes('192.0.2.0/24') && router.priority > 1001)).toBe(true);
    expect(denied.filter((router) => router.rule.includes(`${otherAppId}.example.test`))
      .every((router) => !router.rule.includes('192.0.2.0/24'))).toBe(true);
    expect(acknowledgeRoutingSnapshot(workerId, current)).toBe(true);
    expect(acknowledgeRoutingSnapshot(oldWorkerId, old)).toBe(true);
    expect((await (await readTeam(event(appId, 'member'))).json()).status).toBe('applied');
    const workerView = await (await readWorker(event(oldWorkerId, 'admin'))).json();
    expect(workerView.applications.find((item: any) => item.id === appId).admin.policy).toEqual(adminPolicy);
    expect((await changeMode(event(oldWorkerId, 'admin', { routingMode: 'labels' }))).status).toBe(409);

    db.update(containers).set({ routerName: 'legacy-router' }).where(eq(containers.workerId, workerId)).run();
    const legacy = JSON.parse((await routingSnapshot(workerId)).body).http;
    for (const id of [appId, otherAppId]) {
      const router = Object.values(legacy.routers).find((item: any) =>
        item.rule === `Host(\`${id}.example.test\`)` && item.entryPoints.includes('websecure')) as any;
      expect(legacy.services[router.service].loadBalancer.servers).toHaveLength(1);
    }
  });
});

import { afterAll, beforeAll, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { db } from '#lib/db/index.ts';
import { applications, containers, teamMembers, teams, users, workers } from '#lib/db/schema.ts';
import { GET as appTraffic } from '../../routes/api/applications/[id]/network-access/traffic/+server';
import { GET as workerTraffic } from '../../routes/api/workers/[id]/network-access/traffic/+server';
import { evictPodmanClient } from './podman-client';
import { parseAccessLog, summarizeTraffic } from './traffic-sources';

const appId = 'traffic-test-app';
const workerId = 'traffic-test-worker';
const teamId = 'traffic-test-team';
const memberId = 'traffic-test-member';
const host = 'traffic.example.test';
const before = '2026-11-25T22:00:00Z';
const deployed = '2026-11-26T08:00:00Z';
const first = '2026-11-26T09:30:00Z';
const last = '2026-11-26T10:30:00Z';

const line = (ip: string, at: string, hostname = host) => JSON.stringify({
  ClientHost: ip, StartUTC: at, RequestHost: hostname, RequestPath: '/private-path',
  'request_X-Forwarded-For': '192.0.2.100',
});

const sample = [
  'truncated}',
  line('192.0.2.77', before),
  line('2001:0DB8:0::1', last, 'TRAFFIC.EXAMPLE.TEST.:1443'),
  line('2001:db8::1', first),
  line('192.0.2.2', last),
  line('192.0.2.44', last, 'other.example.test'),
  line('198.51.100.10:80', last),
  line('192.0.2.8', 'invalid date'),
].join('\n');

const remoteCommands: string[][] = [];
let server: ReturnType<typeof Bun.serve>;

function event(id: string, role: 'admin' | 'member' | 'outsider', selectedApp?: string) {
  const userId = role === 'member' ? memberId : role;
  const url = new URL('http://rudder.test/traffic');
  if (selectedApp) url.searchParams.set('application', selectedApp);
  return {
    params: { id }, url,
    locals: { auth: { user: { id: userId, role: role === 'admin' ? 'admin' : 'member' }, sessionUserId: userId } },
  } as any;
}

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(request) {
      switch (new URL(request.url).pathname) {
        case '/containers/traefik/exec':
          remoteCommands.push((await request.json() as { Cmd: string[] }).Cmd);
          return Response.json({ Id: 'traffic-exec' });
        case '/exec/traffic-exec/start': {
          const payload = Buffer.from(sample);
          const frame = Buffer.alloc(8);
          frame[0] = 1;
          frame.writeUInt32BE(payload.length, 4);
          return new Response(Buffer.concat([frame, payload]), {
            headers: { 'Content-Type': 'application/vnd.docker.multiplexed-stream' },
          });
        }
        case '/exec/traffic-exec/json':
          return Response.json({ ExitCode: 0, Running: false });
        default:
          return Response.json({ message: 'not found' }, { status: 404 });
      }
    },
  });
  const now = new Date(deployed);
  db.insert(workers).values({ id: workerId, name: workerId, hostname: 'localhost', sshUser: 'root',
    podmanApiUrl: server.url.origin, createdAt: now }).run();
  db.insert(teams).values({ id: teamId, name: teamId, slug: teamId, createdAt: now, updatedAt: now }).run();
  db.insert(users).values({ id: memberId, username: memberId, email: `${memberId}@example.test`,
    fullName: memberId, role: 'member', createdAt: now, updatedAt: now }).run();
  db.insert(teamMembers).values({ teamId, userId: memberId, joinedAt: now }).run();
  db.insert(applications).values({ id: appId, name: appId, teamId, workerId, manifest: 'nginx',
    createdAt: now, updatedAt: now }).run();
  db.insert(containers).values({ id: appId, applicationId: appId, workerId, containerId: appId,
    status: 'running', name: appId, image: 'nginx', domain: host, createdAt: now, updatedAt: now }).run();
});

afterAll(() => {
  evictPodmanClient(workerId);
  server?.stop(true);
  db.delete(containers).where(eq(containers.id, appId)).run();
  db.delete(applications).where(eq(applications.id, appId)).run();
  db.delete(workers).where(eq(workers.id, workerId)).run();
  db.delete(teamMembers).where(eq(teamMembers.teamId, teamId)).run();
  db.delete(users).where(eq(users.id, memberId)).run();
  db.delete(teams).where(eq(teams.id, teamId)).run();
});

test('aggregates actual IPv4 and IPv6 peers with scoped dates and skips invalid log rows', () => {
  const observations = parseAccessLog(sample);
  expect(observations).toHaveLength(5);
  const result = summarizeTraffic([{ observations, hosts: new Map([[host, Date.parse(deployed)]]) }]);
  expect(result.sources.map(({ ip }) => ip)).toEqual(['192.0.2.2', '2001:db8::1']);
  expect(result.sources[1]).toEqual({
    ip: '2001:db8::1', requests: 2, firstSeen: '2026-11-26T09:30:00.000Z', lastSeen: '2026-11-26T10:30:00.000Z',
  });
  expect(summarizeTraffic([{ observations, hosts: new Map() }]).sources).toEqual([]);
});

test('authorization, deployment scope, and metadata fallback work through the traffic endpoints', async () => {
  expect((await appTraffic(event(appId, 'outsider'))).status).toBe(404);
  expect((await workerTraffic(event(workerId, 'member', appId))).status).toBe(403);
  expect(remoteCommands).toHaveLength(0);

  const appResponse = await appTraffic(event(appId, 'member'));
  expect(appResponse.headers.get('Cache-Control')).toBe('no-store');
  const app = await appResponse.json();
  expect(app.workersSampled).toBe(1);
  expect(app.unavailableWorkers).toBe(0);
  expect(app.geoIp).toEqual({ country: false, provider: false });
  expect(app.sources.map(({ ip }: { ip: string }) => ip)).toEqual(['192.0.2.2', '2001:db8::1']);
  expect(JSON.stringify(app)).not.toContain('/private-path');
  expect(remoteCommands[0]).toEqual(['tail', '-c', '2097152', '/var/log/traefik/access.log']);

  const selected = await (await workerTraffic(event(workerId, 'admin', appId))).json();
  expect(selected.sources).toEqual(app.sources);
  const all = await (await workerTraffic(event(workerId, 'admin'))).json();
  expect(all.sources).toHaveLength(4);
  expect((await workerTraffic(event(workerId, 'admin', 'missing'))).status).toBe(404);
  // The three reads above answered from one sample of the worker's log.
  expect(remoteCommands).toHaveLength(1);
});

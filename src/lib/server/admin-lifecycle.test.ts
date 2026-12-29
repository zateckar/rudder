import { expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { db } from '#lib/db/index.ts';
import { availability, metricHistory } from './worker-history';
import { workerMemory } from './worker-memory';
import { getAllEligibleWorkers, selectWorker } from './worker-selector';
import { workerMetrics, workerPings, alertEvents, alertRules, auditLogs, notificationChannels, reconcileReports, sessions, users, workers } from '#lib/db/schema.ts';
import { DELETE as deleteChannel } from '../../routes/api/notifications/[id]/+server';
import { DELETE as deleteRule, PATCH as patchRule } from '../../routes/api/alerts/[id]/+server';
import { DELETE as deleteUser } from '../../routes/api/users/[id]/+server';
import { DELETE as deleteWorker, PATCH as patchWorker } from '../../routes/api/workers/[id]/+server';
import { publishPlatformVersions, readPlatformVersions, forgetWorkerInfo } from './worker-info-cache';

test('worker memory distinguishes exhausted, idle and missing readings', () => {
  expect(workerMemory({ memTotal: 100, memFree: 0 }).memPercent).toBe(100);
  expect(workerMemory({ memTotal: 100, memFree: 100 }).memPercent).toBe(0);
  expect(workerMemory({ memTotal: 100 }).memPercent).toBeNull();
});

function event(id: string, patch?: object) {
  const url = new URL(`https://rudder.test/api/test/${id}`);
  return {
    url, params: { id }, locals: { auth: { user: { id: 'admin-fixture', role: 'admin' } } },
    request: new Request(url, { method: patch ? 'PATCH' : 'DELETE', body: JSON.stringify(patch) }),
  } as any;
}

test('removing a channel detaches rules, removing a rule retains alert history', async () => {
  const id = crypto.randomUUID();
  const now = new Date();
  const metric = { resourceType: 'worker' as const, metric: 'cpu_percent', threshold: 25 };
  try {
    db.insert(notificationChannels).values({ id, name: id, type: 'webhook', config: '{}', createdAt: now, updatedAt: now }).run();
    db.insert(alertRules).values({ id, name: id, ...metric, channelId: id, createdAt: now, updatedAt: now }).run();
    db.insert(alertEvents).values({ id, ruleId: id, ...metric, value: 30, message: 'historical', createdAt: now }).run();
    for (const patch of [{ duration: -1 }, { duration: 604801 }, { threshold: null }, { metric: 'net_tx_bytes' }, { channelId: 'missing' }]) {
      expect((await patchRule(event(id, patch))).status).toBe(400);
    }
    expect((await deleteChannel(event(id))).status).toBe(200);
    expect(db.select().from(alertRules).where(eq(alertRules.id, id)).get()?.channelId).toBeNull();
    expect((await deleteRule(event(id))).status).toBe(200);
    expect(db.select().from(alertEvents).where(eq(alertEvents.id, id)).get()).toMatchObject({ ruleId: null, message: 'historical' });
  } finally {
    db.delete(alertEvents).where(eq(alertEvents.id, id)).run();
    db.delete(alertRules).where(eq(alertRules.id, id)).run();
    db.delete(notificationChannels).where(eq(notificationChannels.id, id)).run();
  }
});

test('worker edits validate ports, invalidate cached versions and allow deletion after reconciliation', async () => {
  const id = crypto.randomUUID();
  try {
    db.insert(workers).values({ id, name: 'test-worker', sshUser: 'tester', hostname: 'localhost',
      podmanApiUrl: 'http://localhost:9999', createdAt: new Date() }).run();
    db.insert(reconcileReports).values({ workerId: id, ranAt: new Date(), findings: '[]' }).run();
    publishPlatformVersions(id, { version: 'old' });
    for (const patch of [{ sshPort: 0 }, { sshPort: 65536 }, { hostname: 'not valid' }, { status: 'invalid' }]) {
      expect((await patchWorker(event(id, patch))).status).toBe(400);
    }
    expect((await patchWorker(event(id, { sshPort: 2222 }))).status).toBe(200);
    expect(readPlatformVersions(id)).toBeNull();
    expect((await deleteWorker(event(id))).status).toBe(200);
    expect(db.select().from(reconcileReports).where(eq(reconcileReports.workerId, id)).get()).toBeUndefined();
  } finally {
    forgetWorkerInfo(id);
    db.delete(reconcileReports).where(eq(reconcileReports.workerId, id)).run();
    db.delete(workers).where(eq(workers.id, id)).run();
  }
});

test('a refused account deletion preserves sessions and attribution', async () => {
  const id = crypto.randomUUID();
  const now = new Date();
  try {
    db.insert(users).values({ id, username: id, email: id + '@test.invalid', fullName: 'Test', createdAt: now, updatedAt: now }).run();
    db.insert(sessions).values({ id, userId: id, expiresAt: new Date(Date.now() + 60000), createdAt: now }).run();
    db.insert(auditLogs).values({ id, userId: id, action: 'test', resourceType: 'user', createdAt: now }).run();
    expect((await deleteUser(event(id))).status).toBe(409);
    expect(db.select().from(sessions).where(eq(sessions.id, id)).get()?.userId).toBe(id);
    expect(db.select().from(auditLogs).where(eq(auditLogs.id, id)).get()?.userId).toBe(id);
  } finally {
    db.delete(auditLogs).where(eq(auditLogs.id, id)).run();
    db.delete(sessions).where(eq(sessions.id, id)).run();
    db.delete(users).where(eq(users.id, id)).run();
  }
});

test('an old success cannot put an offline worker back in the picker and summaries span the full day', async () => {
  const id = crypto.randomUUID();
  const now = Date.now();
  try {
    db.insert(workers).values({ id, name: id, hostname: 'localhost', sshUser: 'tester',
      podmanApiUrl: 'http://localhost:9999', baseDomain: 'example.test', status: 'offline', createdAt: new Date() }).run();
    const ago = (seconds: number) => new Date(now - seconds * 1000);
    for (const [seconds, status] of [[3600, 'online'], [120, 'online'], [60, 'offline']] as const) {
      db.insert(workerPings).values({ id: crypto.randomUUID(), workerId: id, pingedAt: ago(seconds), status, latencyMs: seconds }).run();
      db.insert(workerMetrics).values({ id: crypto.randomUUID(), workerId: id, collectedAt: ago(seconds), cpuPercent: seconds / 60 }).run();
    }
    expect((await selectWorker())?.worker.id).not.toBe(id);
    expect((await getAllEligibleWorkers()).some(w => w.worker.id === id)).toBe(false);
    expect(availability(id, ago(86400)).summary).toEqual({ total: 3, online: 2, uptimePercent: 66.67, avgLatency: 1260 });
    expect(metricHistory(id, ago(4000), 2).map(m => m.cpuPercent)).toEqual([1, 60]);
  } finally {
    db.delete(workerPings).where(eq(workerPings.workerId, id)).run();
    db.delete(workerMetrics).where(eq(workerMetrics.workerId, id)).run();
    db.delete(workers).where(eq(workers.id, id)).run();
  }
});

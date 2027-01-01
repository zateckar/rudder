import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { eq, inArray } from 'drizzle-orm';
import { db } from '#lib/db/index.ts';
import {
  alertEvents,
  notificationChannels,
  alertRules,
  applications,
  containerMetrics,
  containers,
  workerMetrics,
  workers,
} from '#lib/db/schema.ts';
import { drainAlertDeliveries, evaluateAlerts, getSeverity } from './alerts';

const W1 = 'alerts-test-w1';
const W2 = 'alerts-test-w2';
const W3 = 'alerts-test-w3';
const APP = 'alerts-test-app';
const OTHER_APP = 'alerts-test-other-app';
const C1 = 'alerts-test-c1';
const C2 = 'alerts-test-c2';
const C3 = 'alerts-test-c3';
const RULES = {
  fleet: 'alerts-test-rule-fleet',
  stale: 'alerts-test-rule-stale',
  app: 'alerts-test-rule-app',
  singleContainer: 'alerts-test-rule-container',
};
const ALL_RULE_IDS = Object.values(RULES);
const ALL_WORKER_IDS = [W1, W2, W3];
const ALL_CONTAINER_IDS = [C1, C2, C3];

const ago = (ms: number) => new Date(Date.now() - ms);
const SECOND = 1000;
const MINUTE = 60 * SECOND;

function rule(id: string, over: Partial<typeof alertRules.$inferInsert>): typeof alertRules.$inferInsert {
  return {
    id,
    name: id,
    resourceType: 'worker',
    resourceId: null,
    metric: 'cpu_percent',
    operator: 'gt',
    threshold: 50,
    enabled: true,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...over,
  };
}

function eventsFor(ruleId: string) {
  return db.select().from(alertEvents).where(eq(alertEvents.ruleId, ruleId)).all();
}

beforeAll(() => {
  const now = new Date();
  for (const [id, name] of [[W1, 'alerts-w1'], [W2, 'alerts-w2'], [W3, 'alerts-w3']] as const) {
    db.insert(workers).values({ id, name, hostname: 'localhost', sshUser: 'root',
      podmanApiUrl: 'http://localhost:9999', createdAt: now }).run();
  }
  db.insert(workerMetrics).values([
    // W1's row is the newest in the table, and it is healthy. The old query read
    // only that row, so W2's breach, one row older, never fired.
    { id: 'alerts-test-wm-1', workerId: W1, collectedAt: ago(5 * SECOND), cpuPercent: 10 },
    { id: 'alerts-test-wm-2', workerId: W2, collectedAt: ago(30 * SECOND), cpuPercent: 95 },
    // Last heard from ten minutes ago with a breaching value. Stale, so ignored.
    { id: 'alerts-test-wm-3', workerId: W3, collectedAt: ago(10 * MINUTE), cpuPercent: 99 },
  ]).run();

  db.insert(applications).values({ id: APP, name: 'alerts-app', workerId: W1, manifest: 'nginx',
    createdAt: now, updatedAt: now }).run();
  db.insert(applications).values({ id: OTHER_APP, name: 'alerts-other', workerId: W1, manifest: 'nginx',
    createdAt: now, updatedAt: now }).run();
  const container = (id: string, applicationId: string, name: string) => ({
    id, applicationId, workerId: W1, containerId: `${id}-runtime`, name, image: 'nginx',
    status: 'running', createdAt: now, updatedAt: now,
  });
  db.insert(containers).values([
    container(C1, APP, 'alerts-c1'),
    container(C2, APP, 'alerts-c2'),
    container(C3, OTHER_APP, 'alerts-c3'),
  ]).run();
  db.insert(containerMetrics).values([
    { id: 'alerts-test-cm-1', containerId: C1, collectedAt: ago(5 * SECOND), cpuPercent: 5 },
    { id: 'alerts-test-cm-2', containerId: C2, collectedAt: ago(5 * SECOND), cpuPercent: 80 },
    // Another application's container breaching: must not count for APP.
    { id: 'alerts-test-cm-3', containerId: C3, collectedAt: ago(5 * SECOND), cpuPercent: 99 },
  ]).run();

  db.insert(alertRules).values([
    rule(RULES.fleet, { resourceType: 'worker' }),
    rule(RULES.stale, { resourceType: 'worker', resourceId: W3 }),
    rule(RULES.app, { resourceType: 'application', resourceId: APP }),
    rule(RULES.singleContainer, { resourceType: 'container', resourceId: C1 }),
  ]).run();
});

afterAll(() => {
  db.delete(alertEvents).where(inArray(alertEvents.ruleId, ALL_RULE_IDS)).run();
  db.delete(alertRules).where(inArray(alertRules.id, ALL_RULE_IDS)).run();
  db.delete(containerMetrics).where(inArray(containerMetrics.containerId, ALL_CONTAINER_IDS)).run();
  db.delete(containers).where(inArray(containers.id, ALL_CONTAINER_IDS)).run();
  db.delete(applications).where(inArray(applications.id, [APP, OTHER_APP])).run();
  db.delete(workerMetrics).where(inArray(workerMetrics.workerId, ALL_WORKER_IDS)).run();
  db.delete(workers).where(inArray(workers.id, ALL_WORKER_IDS)).run();
});

describe('alert evaluation', () => {
  test('an unscoped worker rule fires for the worker that breaches, not the newest row', async () => {
    await evaluateAlerts();
    const events = eventsFor(RULES.fleet);
    expect(events).toHaveLength(1);
    expect(events[0].value).toBe(95);
    expect(events[0].message).toContain('worker alerts-w2');
  });

  test('severity reflects shortfalls as well as excesses', () => {
    expect(getSeverity({ threshold: 100 }, 50)).toBe('critical');
    expect(getSeverity({ threshold: 100 }, 80)).toBe('warning');
    expect(getSeverity({ threshold: 100 }, 99)).toBe('info');
    expect(getSeverity({ threshold: 100 }, 150)).toBe('critical');
  });

  test('duration requires consecutive breaching readings from the same worker', async () => {
    const id = 'alerts-test-duration';
    db.insert(alertRules).values(rule(id, { resourceId: W2, duration: 90 })).run();
    try {
      await evaluateAlerts();
      expect(eventsFor(id)).toHaveLength(0);
      db.insert(workerMetrics).values([
        { id: id + '-old', workerId: W2, collectedAt: ago(125 * SECOND), cpuPercent: 90 },
        { id: id + '-gap', workerId: W2, collectedAt: ago(75 * SECOND), cpuPercent: 10 },
      ]).run();
      await evaluateAlerts();
      expect(eventsFor(id)).toHaveLength(0);
      db.update(workerMetrics).set({ cpuPercent: 92 }).where(eq(workerMetrics.id, id + '-gap')).run();
      await evaluateAlerts();
      expect(eventsFor(id).map(e => e.value)).toEqual([95]);
    } finally {
      db.delete(alertEvents).where(eq(alertEvents.ruleId, id)).run();
      db.delete(alertRules).where(eq(alertRules.id, id)).run();
      db.delete(workerMetrics).where(inArray(workerMetrics.id, [id + '-old', id + '-gap'])).run();
    }
  });

  test('a stale worker row does not fire a rule', async () => {
    await evaluateAlerts();
    expect(eventsFor(RULES.stale)).toHaveLength(0);
  });

  test('a fired rule records lastTriggeredAt and stays quiet for the repeat interval', async () => {
    const before = db.select().from(alertRules).where(eq(alertRules.id, RULES.fleet)).get()!;
    expect(before.lastTriggeredAt).not.toBeNull();
    await evaluateAlerts();
    expect(eventsFor(RULES.fleet)).toHaveLength(1);
  });

  test('an application rule reads its own containers, not any container', async () => {
    await evaluateAlerts();
    const events = eventsFor(RULES.app);
    expect(events).toHaveLength(1);
    expect(events[0].value).toBe(80);
    expect(events[0].message).toContain('alerts-c2');
  });

  test('a container rule scoped to a calm container does not fire', async () => {
    await evaluateAlerts();
    expect(eventsFor(RULES.singleContainer)).toHaveLength(0);
  });
});

describe('durable alert delivery', () => {
  for (const behavior of ['success', 'exhaustion', 'retarget', 'acknowledge']) {
    test(behavior + ' after the initial delivery failed', async () => {
      const id = 'alerts-delivery-test-' + behavior;
      const now = new Date();
      // Invalid config fails locally without a network connection.
      db.insert(notificationChannels).values({
        id, type: 'webhook', enabled: true, config: 'invalid', name: id, createdAt: now, updatedAt: now,
      }).run();
      db.insert(alertRules).values(rule(id, { resourceId: W2, channelId: id })).run();
      try {
        await Promise.all([evaluateAlerts(), evaluateAlerts()]);
        const events = eventsFor(id);
        expect(events).toHaveLength(1);
        expect(events[0].deliveryAttempts).toBe(1);
        const due = events[0].deliveryDueAt!;
        expect(due.getTime()).toBeGreaterThan(now.getTime());
        if (behavior === 'retarget') db.update(alertRules).set({ channelId: null }).where(eq(alertRules.id, id)).run();
        if (behavior === 'acknowledge') db.update(alertEvents).set({ acknowledged: true }).where(eq(alertEvents.ruleId, id)).run();
        let calls = 0;
        const send = async () => {
          calls++;
          if (behavior === 'exhaustion' && calls === 1) throw new Error('injected');
          return behavior === 'success';
        };
        await drainAlertDeliveries(new Date(due.getTime() - 1), send);
        expect(calls).toBe(0);
        await Promise.all([drainAlertDeliveries(due, send), drainAlertDeliveries(due, send)]);
        await drainAlertDeliveries(new Date(due.getTime() + 120000), send);
        await drainAlertDeliveries(new Date(due.getTime() + 600000), send);
        expect(calls).toBe(behavior === 'success' ? 1 : behavior === 'exhaustion' ? 2 : 0);
        expect(eventsFor(id)).toHaveLength(1);
        expect(eventsFor(id)[0].deliveryDueAt).toBeNull();
      } finally {
        db.delete(alertEvents).where(eq(alertEvents.ruleId, id)).run();
        db.delete(alertRules).where(eq(alertRules.id, id)).run();
        db.delete(notificationChannels).where(eq(notificationChannels.id, id)).run();
      }
    });
  }
});

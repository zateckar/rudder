/**
 * Alert evaluation engine.
 * Checks all enabled alert rules against latest metrics and fires notifications.
 */

import { db } from '#lib/db/index.ts';
import {
  alertRules,
  alertEvents,
  notificationChannels,
  workerMetrics,
  containerMetrics,
  containers,
  workers,
} from '#lib/db/schema.ts';
import { mapWithConcurrency } from './concurrency';
import { asc, lte, eq, and, desc, gte, inArray, isNotNull } from 'drizzle-orm';
import { sendNotification } from './notifications';
import { numericSetting } from './settings';
import { getIntervalMs } from './metrics';

/**
 * How long a rule stays quiet after it fires. While a fault persists, the rule
 * re-notifies at this pace rather than on every evaluation cycle.
 */
const REPEAT_ALERT_INTERVAL_MS = 60 * 60 * 1000; // 1 hour

/**
 * A metric row older than this many collection intervals is not evidence of
 * anything. A worker that drops off the network keeps its last row, and a rule
 * reading it would fire on a value nobody has seen change since.
 */
const STALE_METRIC_INTERVALS = 3;

/**
 * Evaluate all enabled alert rules.
 * For each rule, check the latest metric value and fire an alert event + notification if threshold is exceeded.
 */
export async function evaluateAlerts(): Promise<void> {
  let rules;
  try {
    rules = await db.select().from(alertRules).where(eq(alertRules.enabled, true)).all();
  } catch (e) {
    console.error('[alerts] Failed to load alert rules:', e);
    return;
  }

  if (rules.length === 0) return drainAlertDeliveries();

  const intervalMs = await getIntervalMs().catch(() => 60_000);
  const maxGap = STALE_METRIC_INTERVALS * intervalMs;

  for (const rule of rules) {
    try {
      await evaluateRule(rule, maxGap);
    } catch (e) {
      console.error(`[alerts] Error evaluating rule "${rule.name}" (${rule.id}):`, e);
    }
  }
  await drainAlertDeliveries();
}

// ── Scheduler ───────────────────────────────────────────────────────────────
//
// Alerting used to be the last statement of the metrics collection cycle, so
// `metrics_interval_seconds` silently doubled as the alerting interval. An
// operator raising it to an hour — a reasonable thing to do to a fleet whose
// graphs they read once a day — got alerts up to an hour late, with nothing in
// the settings page saying so. Reconciliation is still a passenger on that
// loop, because it reuses the container listing the sweep has just fetched;
// this is not, because it only reads metrics rows the collector has already
// written, so its own timer costs nothing but a database read.
//
// Evaluating more often than metrics are collected is harmless: a rule that has
// fired is suppressed for REPEAT_ALERT_INTERVAL_MS, and re-reading the same latest row
// reaches the same verdict.

const DEFAULT_ALERT_INTERVAL_SECONDS = 60;

async function alertLoop(): Promise<void> {
  try {
    await evaluateAlerts();
  } catch (e) {
    console.error('[alerts] Evaluation cycle failed:', (e as any)?.message ?? e);
  }
  // Re-read every cycle so a change in the settings page takes effect without a
  // restart, and scheduled from the end of the run so a slow cycle cannot
  // overlap the next one.
  const seconds = await numericSetting(
    'alert_interval_seconds',
    DEFAULT_ALERT_INTERVAL_SECONDS,
    10,
    3600,
  ).catch(() => DEFAULT_ALERT_INTERVAL_SECONDS);
  setTimeout(alertLoop, seconds * 1000).unref?.();
}

export function startAlertEvaluation(): void {
  console.log('[alerts] Starting rule evaluation');
  // Same delay as the metrics collector: let database initialization finish,
  // and let the first collection put something there to evaluate.
  setTimeout(alertLoop, 10_000).unref?.();
  // Retry independently even if administrators run evaluation only once an hour.
  setInterval(() => {
    void drainAlertDeliveries().catch(error => console.error('[alerts] Delivery queue error:', error));
  }, 10_000).unref?.();
}

type AlertRule = typeof alertRules.$inferSelect;

/** One fresh reading, with what it belongs to for the notification text. */
interface MetricSample {
  value: number;
  label: string;
}

async function evaluateRule(rule: AlertRule, maxGap: number): Promise<void> {
  // Deduplication: skip if triggered recently
  if (rule.lastTriggeredAt) {
    const lastTriggered = rule.lastTriggeredAt instanceof Date
      ? rule.lastTriggeredAt.getTime()
      : new Date(rule.lastTriggeredAt as any).getTime();
    if (Date.now() - lastTriggered < REPEAT_ALERT_INTERVAL_MS) {
      return;
    }
  }

  // Any member of the rule's scope breaching is enough to fire. The notification
  // names the member, so a worker's breach is not hidden behind another's.
  const breach = await worstBreach(rule, maxGap);
  if (!breach) return;

  // Threshold exceeded — create alert event
  const metricValue = breach.value;
  const message = buildAlertMessage(rule, metricValue, breach.label);
  const now = new Date();
  const inserted = db.transaction(tx => {
    const current = tx.select().from(alertRules).where(eq(alertRules.id, rule.id)).get();
    // Two evaluations can overlap while loading the samples. Do not enqueue a
    // stale rule or a second event if another evaluation won that race.
    if (!current?.enabled || current.channelId !== rule.channelId ||
        current.updatedAt.getTime() !== rule.updatedAt.getTime() ||
        (current.lastTriggeredAt && now.getTime() - current.lastTriggeredAt.getTime() < REPEAT_ALERT_INTERVAL_MS)) return false;
    tx.insert(alertEvents).values({
      id: crypto.randomUUID(), ruleId: rule.id, resourceType: rule.resourceType,
      resourceId: rule.resourceId, metric: rule.metric, value: metricValue,
      threshold: rule.threshold, message, acknowledged: false, createdAt: now,
      deliveryChannelId: rule.channelId, deliveryAttempts: rule.channelId ? 0 : null,
      deliveryDueAt: rule.channelId ? now : null,
    }).run();
    tx.update(alertRules).set({ lastTriggeredAt: now }).where(eq(alertRules.id, rule.id)).run();
    return true;
  });
  if (inserted) console.log(`[alerts] Rule "${rule.name}" triggered: ${message}`);
}

// Persist the next deadline *before* sending. A crash can mean an ambiguous
// external outcome, but never an unbounded retry or a second alert event.
const RETRY_MS = [30_000, 120_000];
let delivering = false;
export async function drainAlertDeliveries(now = new Date(), send = sendNotification): Promise<void> {
  if (delivering) return;
  delivering = true;
  try {
    const due = db.select({ id: alertEvents.id }).from(alertEvents)
      .where(lte(alertEvents.deliveryDueAt, now)).orderBy(asc(alertEvents.deliveryDueAt)).limit(32).all();
    await mapWithConcurrency(due, 4, async ({ id }) => {
      const job = db.transaction(tx => {
        const event = tx.select().from(alertEvents)
          .where(and(eq(alertEvents.id, id), lte(alertEvents.deliveryDueAt, now))).get();
        if (!event) return;
        const rule = event.ruleId && tx.select().from(alertRules).where(eq(alertRules.id, event.ruleId)).get();
        const channel = event.deliveryChannelId && tx.select().from(notificationChannels)
          .where(eq(notificationChannels.id, event.deliveryChannelId)).get();
        const previous = event.deliveryAttempts ?? 0;
        if (!rule || !rule.enabled || !channel || !channel.enabled || rule.channelId !== channel.id ||
            event.acknowledged || previous > RETRY_MS.length) {
          tx.update(alertEvents).set({ deliveryDueAt: null }).where(eq(alertEvents.id, id)).run();
          return;
        }
        const delay = RETRY_MS[previous];
        tx.update(alertEvents).set({
          deliveryAttempts: previous + 1,
          deliveryDueAt: delay ? new Date(now.getTime() + delay) : null,
        }).where(eq(alertEvents.id, id)).run();
        return { channel, event, rule, delay };
      });
      if (!job) return;
      const { event, channel, rule, delay } = job;
      let sent = false;
      try {
        sent = await send(channel, {
          title: `Alert: ${rule.name}`, message: event.message,
          severity: getSeverity(event, event.value),
        });
      } catch (error) {
        console.error(`[alerts] Delivery failed for event ${id}`, error);
      }
      if (sent) {
        db.update(alertEvents).set({ deliveryDueAt: null }).where(eq(alertEvents.id, id)).run();
      } else if (!delay) {
        console.error(`[alerts] Delivery exhausted for event ${id}`);
      }
    });
  } finally { delivering = false; }
}

/** The member of the rule's scope breaching the threshold furthest, or null. */
async function worstBreach(rule: AlertRule, maxGap: number): Promise<MetricSample | null> {
  let worst: MetricSample | null = null;
  for (const sample of await latestSamples(rule, maxGap)) {
    if (!worst || isFurtherPast(sample.value, worst.value, rule.operator)) worst = sample;
  }
  return worst;
}

/**
 * Whether `value` is a more extreme breach than `other` for this operator. For
 * `lt`/`lte` that is the smaller value, so the reported number is the one that
 * actually crossed the line. Equality has no direction, so the first breach stands.
 */
function isFurtherPast(value: number, other: number, operator: string): boolean {
  if (operator === 'gt' || operator === 'gte') return value > other;
  if (operator === 'lt' || operator === 'lte') return value < other;
  return false;
}

/**
 * The latest fresh reading for each member of a rule's scope: one per worker for
 * worker rules, one per container for container and application rules.
 *
 * Reading only the newest row in the table, as this used to, let one member's
 * row hide another member's breach. Application rules also ignored their
 * `resourceId` and read any container at all.
 */
async function latestSamples(rule: AlertRule, maxGap: number): Promise<MetricSample[]> {
  const now = Date.now();
  // Include one sample before the duration boundary, even when the latest
  // reading is itself nearly a full freshness window old.
  const since = new Date(now - maxGap * 2 - (rule.duration ?? 0) * 1000);
  const workerNames = new Map(
    (await db.select({ id: workers.id, name: workers.name }).from(workers).all())
      .map((worker) => [worker.id, worker.name] as const),
  );

  if (rule.resourceType === 'worker') {
    const rows = await db.select().from(workerMetrics)
      .where(and(
        gte(workerMetrics.collectedAt, since),
        rule.resourceId ? eq(workerMetrics.workerId, rule.resourceId) : undefined,
      ))
      .orderBy(desc(workerMetrics.collectedAt))
      .all();

    return sustained(rows, row => row.workerId, row => extractWorkerMetric(row, rule.metric), rule, now, maxGap).flatMap((row) => {
      const value = extractWorkerMetric(row, rule.metric);
      if (value === null) return [];
      return [{ value, label: `worker ${workerNames.get(row.workerId) ?? row.workerId}` }];
    });
  }

  if (rule.resourceType === 'container' || rule.resourceType === 'application') {
    let scope;
    if (rule.resourceType === 'application') {
      scope = rule.resourceId
        ? eq(containers.applicationId, rule.resourceId)
        : isNotNull(containers.applicationId);
    } else {
      scope = rule.resourceId ? eq(containers.id, rule.resourceId) : undefined;
    }
    const members = await db.select({
      id: containers.id,
      name: containers.name,
      workerId: containers.workerId,
    }).from(containers).where(scope).all();
    if (members.length === 0) return [];

    const memberById = new Map(members.map((member) => [member.id, member] as const));
    const rows = await db.select().from(containerMetrics)
      .where(and(
        inArray(containerMetrics.containerId, members.map((member) => member.id)),
        gte(containerMetrics.collectedAt, since),
      ))
      .orderBy(desc(containerMetrics.collectedAt))
      .all();

    return sustained(rows, row => row.containerId, row => extractContainerMetric(row, rule.metric), rule, now, maxGap).flatMap((row) => {
      const value = extractContainerMetric(row, rule.metric);
      if (value === null) return [];
      const member = memberById.get(row.containerId);
      const name = member?.name ?? row.containerId;
      const worker = member?.workerId ? workerNames.get(member.workerId) ?? member.workerId : null;
      return [{ value, label: worker ? `container ${name} on worker ${worker}` : `container ${name}` }];
    });
  }

  return [];
}

// Rows arrive newest first. Only the uninterrupted run ending at the latest
// reading counts. A missing metric, recovery or collection gap ends that run.
function sustained<T extends { collectedAt: Date }>(
  rows: T[], key: (row: T) => string, metric: (row: T) => number | null,
  rule: AlertRule, now: number, maxGap: number,
): T[] {
  const runs = new Map<string, { latest: T; previous: number } | null>();
  const result: T[] = [];
  const duration = (rule.duration ?? 0) * 1000;
  for (const row of rows) {
    const id = key(row);
    const run = runs.get(id);
    if (run === null) continue;
    const time = row.collectedAt.getTime();
    const value = metric(row);
    if ((run?.previous ?? now) - time > maxGap || value === null ||
        !checkThreshold(value, rule.operator, rule.threshold)) {
      runs.set(id, null);
      continue;
    }
    const latest = run?.latest ?? row;
    if (latest.collectedAt.getTime() - time >= duration) {
      result.push(latest);
      runs.set(id, null);
    } else {
      runs.set(id, { latest, previous: time });
    }
  }
  return result;
}

function extractWorkerMetric(row: typeof workerMetrics.$inferSelect, metric: string): number | null {
  switch (metric) {
    case 'cpu_percent': return row.cpuPercent ?? null;
    case 'mem_percent': return row.memPercent ?? null;
    case 'disk_percent': return row.diskPercent ?? null;
    case 'mem_usage_bytes': return row.memUsageBytes ?? null;
    case 'disk_usage_bytes': return row.diskUsageBytes ?? null;
    case 'containers_running': return row.containersRunning ?? null;
    case 'containers_total': return row.containersTotal ?? null;
    // Patch state. Null when the worker never reported it — returning 0 would
    // read as "fully patched" and silence a rule for a host nobody scanned.
    case 'updates_pending': return row.updatesPending ?? null;
    case 'updates_security': return row.updatesSecurity ?? null;
    case 'reboot_required': return row.rebootRequired ?? null;
    default: return null;
  }
}

function extractContainerMetric(row: typeof containerMetrics.$inferSelect, metric: string): number | null {
  switch (metric) {
    case 'cpu_percent': return row.cpuPercent ?? null;
    case 'mem_percent': return row.memPercent ?? null;
    case 'mem_usage_bytes': return row.memUsageBytes ?? null;
    case 'net_rx_bytes': return row.netRxBytes ?? null;
    case 'net_tx_bytes': return row.netTxBytes ?? null;
    default: return null;
  }
}

function checkThreshold(value: number, operator: string, threshold: number): boolean {
  switch (operator) {
    case 'gt': return value > threshold;
    case 'lt': return value < threshold;
    case 'gte': return value >= threshold;
    case 'lte': return value <= threshold;
    case 'eq': return value === threshold;
    default: return false;
  }
}

function buildAlertMessage(rule: AlertRule, value: number, label: string): string {
  const operatorSymbol: Record<string, string> = {
    gt: '>',
    lt: '<',
    gte: '>=',
    lte: '<=',
    eq: '==',
  };
  const op = operatorSymbol[rule.operator] || rule.operator;

  return `${rule.name}: ${rule.metric} is ${value} (${op} ${rule.threshold}) on ${label}`;
}

export function getSeverity(rule: Pick<AlertRule, 'threshold'>, value: number): 'info' | 'warning' | 'critical' {
  // Severity is distance past the threshold in either direction.
  if (rule.threshold === 0) return 'critical';
  const deviation = Math.abs(value - rule.threshold) / Math.abs(rule.threshold);
  if (deviation >= 0.5) return 'critical';
  if (deviation >= 0.2) return 'warning';
  return 'info';
}

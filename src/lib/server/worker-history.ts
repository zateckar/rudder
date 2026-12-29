import { and, desc, eq, gte, sql } from 'drizzle-orm';
import { db } from '#lib/db/index.ts';
import { workerMetrics, workerPings } from '#lib/db/schema.ts';

export function historyHours(url: URL) {
  const hours = Number(url.searchParams.get('hours') ?? 24);
  return Number.isInteger(hours) && hours >= 1 && hours <= 720 ? hours : null;
}

// Aggregate before limiting the raw rows sent to the browser. At the default
// collection interval a 24-hour window contains 1,440 pings.
export function availability(workerId: string, since: Date) {
  const start = Math.floor(since.getTime() / 1000);
  const bucket = sql<number>`cast((${workerPings.pingedAt} - ${start}) / 1800 as integer)`;
  const buckets = db.select({
    bucket,
    total: sql<number>`count(*)`,
    online: sql<number>`sum(${workerPings.status} = 'online')`,
    latency: sql<number>`coalesce(sum(${workerPings.latencyMs}), 0)`,
    measured: sql<number>`count(${workerPings.latencyMs})`,
  }).from(workerPings).where(and(eq(workerPings.workerId, workerId), gte(workerPings.pingedAt, since)))
    .groupBy(bucket).all();
  let total = 0, online = 0, latency = 0, measured = 0;
  for (const b of buckets) {
    total += b.total;
    online += b.online;
    latency += b.latency;
    measured += b.measured;
  }
  return { buckets, summary: { total, online,
    uptimePercent: total ? Math.round(online / total * 10000) / 100 : null,
    avgLatency: measured ? Math.round(latency / measured) : null,
  } };
}

// Keep the latest observation in each time bucket for dense histories.
// Short or sparse series retain all of their samples.
export function metricHistory(workerId: string, since: Date, limit: number) {
  const where = and(eq(workerMetrics.workerId, workerId), gte(workerMetrics.collectedAt, since));
  const rows = db.select().from(workerMetrics).where(where).orderBy(desc(workerMetrics.collectedAt))
    .limit(limit + 1).all();
  if (rows.length <= limit) return rows;
  const start = Math.floor(since.getTime() / 1000);
  const seconds = Math.max(1, Math.ceil((Date.now() / 1000 - start + 1) / limit));
  const bucket = sql`cast((${workerMetrics.collectedAt} - ${start}) / ${seconds} as integer)`;
  // SQLite selects bare columns from the row supplying the single max().
  return db.select().from(workerMetrics).where(where).groupBy(bucket)
    .having(sql`max(${workerMetrics.collectedAt}) is not null`)
    .orderBy(desc(workerMetrics.collectedAt)).limit(limit).all();
}

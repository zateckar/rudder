import { damagedVolume } from './resource-lifecycle';
/**
 * Background metrics collection.
 *
 * One cycle, one pass per worker. `startMetricsCollection()` is called once at
 * server startup (guarded by a globalThis flag in hooks.server.ts).
 *
 * ## Why this is shaped as a sweep
 *
 * It used to be three independent walks of the fleet — container metrics,
 * worker metrics, then reconciliation — each building its own
 * `getRestPodmanClient` and each awaiting one worker before starting the next.
 * That meant three mTLS handshakes and *two* `listContainers` calls per worker
 * per cycle, and, because every loop was `for … await`, a single unresponsive
 * worker held up the entire fleet for the Podman client's 30-second request
 * timeout. The four-minute `COLLECTION_TIMEOUT_MS` below exists to catch that.
 *
 * Now each worker is swept once — ping, info, disk usage, container list, and
 * every container's stats — behind one client, workers are swept concurrently,
 * and the container list is handed to reconciliation rather than fetched again.
 */
import { db, sqlite } from '#lib/db/index.ts';
import { containers, workers, containerMetrics, workerMetrics, workerPings } from '#lib/db/schema.ts';
import { and, eq, lt, ne, sql } from 'drizzle-orm';
import { getRestPodmanClient } from './podman-client';
import { workerMemory } from '#lib/server/worker-memory.ts';
import { getHostStatsHttp } from './host-metrics-http';
import type { HostStats } from './host-metrics';
import { publishWorkerInfo } from './worker-info-cache';
import { reconcileAllWorkers, toObserved, type ObservedContainer, type ObservedSnapshot } from './reconcile';
import { workerMutationEpoch, workerSnapshotIsCurrent } from './locks';
import { numericSetting } from './settings';
import { mapWithConcurrency } from './concurrency';
import { PodmanApiError, type LibpodStats, type PodmanClient } from './podman';

const DEFAULT_INTERVAL_SECONDS = 60;    // 1 minute
const DEFAULT_RETENTION_DAYS = 30;
const COLLECTION_TIMEOUT_MS = 4 * 60 * 1000; // 4 minutes — safety net if HTTP requests hang

/**
 * How many workers to sweep at once.
 *
 * Workers share nothing, so this is bounded only by the control plane's own
 * sockets and event loop. Eight keeps a large fleet's cycle short without
 * opening an unbounded number of TLS connections at the instant the timer
 * fires.
 */
const WORKER_CONCURRENCY = 8;

/**
 * How many `getContainerStats` calls to have in flight against one worker.
 *
 * Deliberately lower than the worker fan-out: this multiplies with it, and the
 * ceiling that matters is the load put on a single worker's Podman API, which
 * is a socket-activated service on the machine running the applications.
 */
const STATS_CONCURRENCY = 4;

/** The collection interval in ms. Exported so alert freshness follows the same setting. */
export async function getIntervalMs(): Promise<number> {
  return (await numericSetting('metrics_interval_seconds', DEFAULT_INTERVAL_SECONDS, 10, 3600)) * 1000;
}

async function getRetentionDays(): Promise<number> {
  return numericSetting('metrics_retention_days', DEFAULT_RETENTION_DAYS, 1, 365);
}

// ── One worker, one pass ─────────────────────────────────────────────────────

type Worker = typeof workers.$inferSelect;
type ContainerRow = Pick<typeof containers.$inferSelect, 'id' | 'name' | 'status' | 'containerId'>;

/** A container metric row, ready to insert. */
type MetricValues = typeof containerMetrics.$inferInsert;

interface WorkerSweep {
  worker: Worker;
  status: 'online' | 'offline' | 'error';
  latencyMs: number;
  podmanCalls: number;
  observedAt: number | null;
  /** Every container Podman reports, in the shape reconciliation compares. */
  observed: ObservedContainer[];
  /** True when `observed` is what the worker actually said, not an empty stand-in. */
  observedIsReal: boolean;
  mutationEpoch: number;
  sysInfo: any;
  systemDf: any;
  damagedVolume?: string | null;
  /** Rows whose recorded status disagrees with Podman, keyed by the new status. */
  statusFixes: Map<string, ObservedRowIdentity[]>;
  containerMetrics: MetricValues[];
}

export interface ObservedRowIdentity {
  id: string;
  containerId: string;
}

function emptySweep(worker: Worker, status: WorkerSweep['status'], latencyMs: number): WorkerSweep {
  return {
    worker,
    status,
    latencyMs,
    podmanCalls: 0,
    observedAt: null,
    observed: [],
    observedIsReal: false,
    mutationEpoch: workerMutationEpoch(worker.id),
    sysInfo: null,
    systemDf: null,
    statusFixes: new Map(),
    containerMetrics: [],
  };
}

/**
 * Everything this cycle needs from one worker, over one client.
 *
 * Never throws: a worker that cannot be reached comes back as `offline` or
 * `error` with nothing collected, because one unreachable machine must not stop
 * the others being swept.
 */
export async function sweepWorker(worker: Worker, rows: readonly ContainerRow[], epoch: number): Promise<WorkerSweep> {
  const start = Date.now();

  if (!worker.podmanApiUrl) {
    return emptySweep(worker, 'offline', 0);
  }

  let client: PodmanClient;
  try {
    client = getRestPodmanClient(worker);
  } catch (e) {
    // No usable credentials. `error` rather than `offline`: the machine may well
    // be up — what is missing is a way to reach it that this deployment is
    // willing to use.
    console.error(`[metrics] Cannot reach ${worker.name}:`, (e as any).message || e);
    return emptySweep(worker, 'error', Date.now() - start);
  }

  try {
    const reachable = await client.ping();
    const latencyMs = Date.now() - start;
    if (!reachable) return { ...emptySweep(worker, 'offline', latencyMs), podmanCalls: 1 };

    const sweep = emptySweep(worker, 'online', latencyMs);
    sweep.podmanCalls = 1;
    sweep.mutationEpoch = epoch;
    sweep.observedIsReal = true;

    // Each of these is separately survivable — a worker whose `systemDf` fails
    // should still report its container states.
    sweep.podmanCalls += 2;
    try { sweep.sysInfo = await client.info(); } catch (e) { console.error(`[metrics] info() failed for ${worker.name}:`, (e as any).message || e); }
    try { sweep.systemDf = await client.systemDf(); sweep.damagedVolume = null; } catch (e) {
      sweep.damagedVolume = damagedVolume(e);
      console.error(`[metrics] systemDf() failed for ${worker.name}:`, (e as any).message || e);
    }

    try {
      sweep.podmanCalls += 1;
      sweep.observed = (await client.listContainers(true)).map(toObserved);
      sweep.observedAt = Date.now();
    } catch (e) {
      console.error(`[metrics] Failed to list containers for ${worker.name}:`, (e as any).message || e);
      // Not a real observation, so reconciliation must not treat the empty list
      // as "every container has vanished" — see `observedIsReal`.
      sweep.observedIsReal = false;
      return sweep;
    }

    const byPodmanId = new Map(sweep.observed.map((c) => [c.id, c]));

    // Podman is the source of truth for status. Grouped rather than written per
    // container: one UPDATE per distinct status beats one per row.
    const running: ContainerRow[] = [];
    for (const row of rows) {
      const realStatus = byPodmanId.get(row.containerId)?.state ?? 'missing';
      if (realStatus !== row.status) {
        const bucket = sweep.statusFixes.get(realStatus) ?? [];
        bucket.push({ id: row.id, containerId: row.containerId });
        sweep.statusFixes.set(realStatus, bucket);
      }
      if (realStatus === 'running') running.push(row);
    }

    const collectedAt = new Date();
    const batch = await runningStats(client, sweep, running);
    const stats = await mapWithConcurrency(
      running,
      STATS_CONCURRENCY,
      async (row): Promise<MetricValues | null> => {
        try {
          let sample = batch.get(row.containerId);
          if (!sample) {
            sweep.podmanCalls += 1;
            sample = parseStats(await client.getContainerStats(row.containerId), row.containerId);
          }
          return { ...sample, id: crypto.randomUUID(), containerId: row.id, collectedAt };
        } catch (e) {
          console.error(`[metrics] Failed to collect stats for container ${row.name}:`, (e as any).message || e);
          return null;
        }
      },
    );
    sweep.containerMetrics = stats.filter((s): s is MetricValues => s !== null);
    if (!workerSnapshotIsCurrent(worker.id, epoch)) previousCpu.delete(client);

    return sweep;
  } finally {
    client.destroy();
  }
}

type Sample = Omit<MetricValues, 'id' | 'containerId' | 'collectedAt'>;
type Cpu = Pick<LibpodStats, 'CPUNano' | 'SystemNano'>;

// REST clients are pooled per worker until eviction or credential rotation.
// Replace, never accumulate, the previous sweep's managed container counters.
const previousCpu = new WeakMap<PodmanClient, Map<string, Cpu>>();
const retryBatchAt = new WeakMap<PodmanClient, number>();

async function runningStats(client: PodmanClient, sweep: WorkerSweep, rows: ContainerRow[]) {
  const samples = new Map<string, Sample>();
  const previous = previousCpu.get(client);
  previousCpu.delete(client);
  if (rows.length < 2 || Date.now() < (retryBatchAt.get(client) ?? 0)) return samples;

  sweep.podmanCalls++;
  let stats: LibpodStats[];
  try {
    stats = await client.getRunningStats();
  } catch (error) {
    // Older workers and Docker-compatible proxies can lack this endpoint.
    if (PodmanApiError.hasStatus(error, 404) || PodmanApiError.hasStatus(error, 405)) {
      retryBatchAt.set(client, Date.now() + 10 * 60_000);
    }
    return samples;
  }

  const byId = new Map<string, LibpodStats | null>();
  for (const stat of stats) {
    const id = stat?.ContainerID;
    if (id) byId.set(id, byId.has(id) ? null : stat);
  }
  const counters = new Map<string, Cpu>();
  for (const { containerId } of rows) {
    const stat = byId.get(containerId);
    if (!stat) continue;
    const sample = nativeStats(stat, previous?.get(containerId));
    if (!sample) continue;
    samples.set(containerId, sample);
    counters.set(containerId, { CPUNano: stat.CPUNano, SystemNano: stat.SystemNano });
  }
  previousCpu.set(client, counters);
  return samples;
}

const counter = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0;
const percent = (n: number) => Math.round(n * 100) / 100;

function nativeStats(stat: LibpodStats, previous?: Cpu): Sample | null {
  const { CPU, CPUNano, SystemNano, MemUsage, MemLimit, BlockInput, BlockOutput } = stat;
  if (![CPU, CPUNano, SystemNano, MemUsage, MemLimit, BlockInput, BlockOutput].every(counter)
    || !SystemNano || !MemLimit) return null;

  // Libpod's first CPU reading averages since start. Subsequent samples should
  // reflect this interval. Both counters use ns, with 100% per busy core.
  const cpu = previous && SystemNano > previous.SystemNano && CPUNano >= previous.CPUNano
    ? 100 * (CPUNano - previous.CPUNano) / (SystemNano - previous.SystemNano)
    : CPU;

  let rx = 0, tx = 0;
  if (stat.Network === undefined) {
    if (!counter(stat.NetInput) || !counter(stat.NetOutput)) return null;
    rx = stat.NetInput;
    tx = stat.NetOutput;
  } else if (stat.Network !== null) {
    if (typeof stat.Network !== 'object' || Array.isArray(stat.Network)) return null;
    for (const iface of Object.values(stat.Network)) {
      if (!counter(iface?.RxBytes) || !counter(iface?.TxBytes)) return null;
      rx += iface.RxBytes;
      tx += iface.TxBytes;
    }
  }
  return {
    cpuPercent: percent(cpu), memUsageBytes: MemUsage, memLimitBytes: MemLimit,
    memPercent: percent(100 * MemUsage / MemLimit), netRxBytes: rx, netTxBytes: tx,
    blockReadBytes: BlockInput, blockWriteBytes: BlockOutput,
  };
}

/** Compatibility endpoint. Never turn an error body into a row of zeroes. */
function parseStats(raw: any, id: string): Sample {
  if (Array.isArray(raw?.Stats)) {
    const stat = raw.Stats[0];
    const sample = raw.Stats.length === 1 && stat?.ContainerID === id && nativeStats(stat);
    if (!sample) throw new Error('Invalid Libpod stats');
    return sample;
  }
  if (!counter(raw?.cpu_stats?.cpu_usage?.total_usage) || !counter(raw.cpu_stats.system_cpu_usage)
    || !counter(raw.memory_stats?.usage) || !counter(raw.memory_stats.limit) || (raw.id && raw.id !== id)) {
    throw new Error('Invalid Docker stats');
  }
  const cpuDelta = raw.cpu_stats.cpu_usage.total_usage - (raw.precpu_stats?.cpu_usage?.total_usage ?? 0);
  const systemDelta = raw.cpu_stats.system_cpu_usage - (raw.precpu_stats?.system_cpu_usage ?? 0);
  const numCpus = raw.cpu_stats.online_cpus ?? raw.cpu_stats.cpu_usage.percpu_usage?.length ?? 1;
  const cpu = systemDelta > 0 && cpuDelta > 0 ? (cpuDelta / systemDelta) * numCpus * 100 : 0;
  const { usage, limit } = raw.memory_stats;
  let rx = 0, tx = 0, read = 0, write = 0;
  for (const iface of Object.values(raw.networks ?? {}) as any[]) {
    rx += iface.rx_bytes ?? 0;
    tx += iface.tx_bytes ?? 0;
  }
  for (const entry of raw.blkio_stats?.io_service_bytes_recursive ?? []) {
    if (entry.op === 'Read' || entry.op === 'read') read += entry.value;
    if (entry.op === 'Write' || entry.op === 'write') write += entry.value;
  }
  return {
    cpuPercent: percent(cpu), memUsageBytes: usage, memLimitBytes: limit,
    memPercent: limit > 0 ? percent(100 * usage / limit) : 0, netRxBytes: rx, netTxBytes: tx,
    blockReadBytes: read, blockWriteBytes: write,
  };
}

// ── Writing a sweep down ─────────────────────────────────────────────────────

/**
 * Commit an observation only if no lifecycle callback crossed its read. The
 * identity guard additionally protects rows recreated/adopted under a new
 * Podman ID. This function must stay synchronous through the whole transaction.
 */
export function persistContainerObservations(
  workerId: string,
  epoch: number,
  fixes: ReadonlyMap<string, readonly ObservedRowIdentity[]>,
): boolean {
  if (!workerSnapshotIsCurrent(workerId, epoch)) return false;
  db.transaction((tx) => {
    let changed = false;
    for (const [status, identities] of fixes) {
      for (const identity of identities) {
        const result = tx.update(containers).set({ status }).where(and(
          eq(containers.id, identity.id),
          eq(containers.workerId, workerId),
          eq(containers.containerId, identity.containerId),
          ne(containers.status, status),
        )).returning({ id: containers.id }).all();
        changed ||= result.length > 0;
      }
    }
    if (changed) tx.update(workers).set({ routingRevision: sql`routing_revision + 1`, configAppliedHash: null })
      .where(eq(workers.id, workerId)).run();
  });
  return true;
}

export async function persistSweep(sweep: WorkerSweep, now: Date): Promise<void> {
  const { worker } = sweep;

  await db.insert(workerPings).values({
    id: crypto.randomUUID(),
    workerId: worker.id,
    pingedAt: now,
    status: sweep.status,
    latencyMs: sweep.latencyMs,
    error: sweep.status !== 'online' ? 'Unreachable' : null,
  });

  await db.update(workers).set({
    status: sweep.status,
    lastSeenAt: sweep.status === 'online' ? now : worker.lastSeenAt,
  }).where(eq(workers.id, worker.id));

  // updatedAt is a lifecycle/retention timestamp, not an observation timestamp.
  const observationCurrent = persistContainerObservations(worker.id, sweep.mutationEpoch, sweep.statusFixes);

  if (observationCurrent && sweep.containerMetrics.length > 0) {
    // One insert for the whole worker, not one per container.
    try {
      await db.insert(containerMetrics).values(sweep.containerMetrics);
    } catch (e) {
      console.error(`[metrics] Failed to record container metrics for ${worker.name}:`, (e as any).message || e);
    }
  }

  if (sweep.status !== 'online' || !sweep.sysInfo) {
    // Published for an unreachable worker too, and that is the case that
    // matters most: it is what lets the worker page say "offline" at once
    // instead of discovering it again through five timeouts of its own.
    publishWorkerInfo(worker.id, {
      sysInfo: sweep.sysInfo,
      systemDf: sweep.systemDf,
      hostStats: null,
      status: sweep.status,
      latencyMs: sweep.latencyMs,
    });
    return;
  }

  // Discovery used to run here: a recently provisioned worker had its
  // containers walked, reverse-engineered into application records and written
  // to the database, with nobody asked. It existed because nothing reconciled,
  // so import had to guess at everything to be useful.
  //
  // Reconciliation now reports drift, and adoption is an operator decision made
  // on the worker's page. Rudder does not decide what it owns while the person
  // who provisioned a machine is looking somewhere else.

  const host = sweep.sysInfo.host || {};
  const store = sweep.sysInfo.store || {};
  const { memTotal, memUsed, memPercent } = workerMemory(host);

  let diskUsage: number | null = null;
  if (sweep.systemDf) {
    const imagesSize = (sweep.systemDf.ImagesDiskUsage || []).reduce((s: number, i: any) => s + (i.Size || 0), 0);
    const containersSize = (sweep.systemDf.ContainersDiskUsage || []).reduce((s: number, c: any) => s + (c.Size || 0), 0);
    const volumesSize = (sweep.systemDf.VolumesDiskUsage || []).reduce((s: number, v: any) => s + (v.UsageData?.Size || 0), 0);
    diskUsage = imagesSize + containersSize + volumesSize;
  }

  // Host-level stats (CPU, disk, network) — the gaps the Podman API does not
  // report. Collected over the worker's own metrics endpoint, behind the same
  // mTLS as the Podman API.
  //
  // There used to be an SSH fallback here for workers provisioned before that
  // endpoint existed. It cannot work any more: SSH keys live in the browser
  // vault, not on the server, so no background timer can open a session. A
  // worker that reports nothing here leaves these null, which is the honest
  // answer — re-provision it to get the endpoint.
  let hostCpu: number | null = host.cpuUtilization?.userPercent ?? null;
  let hostDiskLimit: number | null = null;
  let hostDiskPercent: number | null = null;
  let hostNetRx: number | null = null;
  let hostNetTx: number | null = null;
  let hostMemTotal: number | null = memTotal;
  let hostMemUsed: number | null = memUsed;
  let hostMemPercent: number | null = memPercent;
  let updatesPending: number | null = null;
  let updatesSecurity: number | null = null;
  let rebootRequired: number | null = null;
  // Kept whole as well as picked apart, for the worker info endpoint — which
  // used to fetch this itself, per request, on top of everything else.
  let hostStats: HostStats | null = null;

  if (worker.baseDomain && worker.podmanCaCert) {
    try {
      const httpStats = await getHostStatsHttp(worker as any);
      hostStats = httpStats ?? null;
      if (httpStats) {
        if (httpStats.cpuPercent != null) hostCpu = httpStats.cpuPercent;
        if (httpStats.diskTotal != null) hostDiskLimit = httpStats.diskTotal;
        if (httpStats.diskPercent != null) hostDiskPercent = httpStats.diskPercent;
        if (httpStats.netRxBytes != null) hostNetRx = httpStats.netRxBytes;
        if (httpStats.netTxBytes != null) hostNetTx = httpStats.netTxBytes;
        if (httpStats.memTotal != null) hostMemTotal = httpStats.memTotal;
        if (httpStats.memUsed != null) hostMemUsed = httpStats.memUsed;
        if (httpStats.memPercent != null) hostMemPercent = httpStats.memPercent;
        // Left null when the worker did not report them, so "never scanned"
        // stays distinguishable from "nothing pending".
        updatesPending = httpStats.updatesPending ?? null;
        updatesSecurity = httpStats.updatesSecurity ?? null;
        rebootRequired = httpStats.rebootRequired ?? null;

        // Only update fetch diagnostics when the worker reports an attempt.
        if (httpStats.routingFetchCode != null) {
          await db
            .update(workers)
            .set({
              configFetchStatus: httpStats.routingFetchCode,
              configFetchDetail: httpStats.routingFetchDetail ?? null,
              configFetchAttemptAt: httpStats.routingFetchAt
                ? new Date(httpStats.routingFetchAt * 1000)
                : null,
            })
            .where(eq(workers.id, worker.id));
        }
      }
    } catch (e) {
      console.warn(`[metrics] HTTP host stats failed for ${worker.name}:`, (e as any).message || e);
    }
  }

  publishWorkerInfo(worker.id, {
    sysInfo: sweep.sysInfo,
    systemDf: sweep.systemDf,
    hostStats,
    status: sweep.status,
    latencyMs: sweep.latencyMs,
  });

  await db.insert(workerMetrics).values({
    id: crypto.randomUUID(),
    workerId: worker.id,
    collectedAt: now,
    cpuPercent: hostCpu,
    memUsageBytes: hostMemUsed,
    memLimitBytes: hostMemTotal,
    memPercent: hostMemPercent,
    diskUsageBytes: diskUsage,
    diskLimitBytes: hostDiskLimit,
    diskPercent: hostDiskPercent,
    netRxBytes: hostNetRx,
    netTxBytes: hostNetTx,
    containersRunning: store.containerStore?.running ?? null,
    containersTotal: store.containerStore?.number ?? null,
    imagesCount: store.imageStore?.number ?? null,
    volumesCount: store.volumeStore?.number ?? null,
    updatesPending,
    updatesSecurity,
    rebootRequired,
  });
}

/**
 * Sweep every worker, write what came back, and return what reconciliation can
 * reuse.
 */
async function collectFleet(): Promise<Map<string, ObservedSnapshot>> {
  const now = new Date();
  const allWorkers = await db.select().from(workers).all();
  if (allWorkers.length === 0) return new Map();

  // Upgrade/retry worker-side durable intent before taking this cycle's
  // observation epoch. A busy lifecycle operation remains authoritative.
  const { synchronizeWorkerRuntimePolicies } = await import('./runtime-policy');
  await mapWithConcurrency(allWorkers.filter((worker) => worker.status === 'online'), WORKER_CONCURRENCY, async (worker) => {
    try {
      const result = await synchronizeWorkerRuntimePolicies(worker.id);
      if (result.failures.length) console.warn(`[metrics] Runtime policy sync incomplete for ${worker.name}:`, result.failures);
    }
    catch (e) { console.warn(`[metrics] Runtime policy sync failed for ${worker.name}:`, (e as any).message || e); }
  });

  // Every tracked container in one query, grouped in memory — this used to be a
  // join re-read per worker.
  const epochs = new Map(allWorkers.map((worker) => [worker.id, workerMutationEpoch(worker.id)]));
  const allRows = db.select({
    workerId: containers.workerId, id: containers.id, name: containers.name,
    status: containers.status, containerId: containers.containerId,
  }).from(containers).all();
  const rowsByWorker = new Map<string, ContainerRow[]>();
  for (const row of allRows) {
    if (!row.workerId) continue;
    const bucket = rowsByWorker.get(row.workerId) ?? [];
    bucket.push(row);
    rowsByWorker.set(row.workerId, bucket);
  }

  const observedByWorker = new Map<string, ObservedSnapshot>();
  const timings = await mapWithConcurrency(allWorkers, WORKER_CONCURRENCY, async (worker) => {
    const startedAt = Date.now();
    let sweep: WorkerSweep;
    try {
      sweep = await sweepWorker(worker, rowsByWorker.get(worker.id) ?? [], epochs.get(worker.id)!);
    } catch (e) {
      console.error(`[metrics] Sweep failed for ${worker.name}:`, (e as any).message || e);
      sweep = emptySweep(worker, 'error', 0);
    }
    const sweepMs = Date.now() - startedAt;
    try {
      await persistSweep(sweep, now);
    } catch (e) {
      console.error(`[metrics] Failed to record metrics for ${sweep.worker.name}:`, (e as any).message || e);
    }
    // Only a real listing is handed on. A worker whose list call failed must not
    // reconcile against an empty set, which would report every one of its
    // containers as missing.
    if (sweep.observedIsReal && workerSnapshotIsCurrent(sweep.worker.id, sweep.mutationEpoch)) {
      observedByWorker.set(sweep.worker.id, { containers: sweep.observed, mutationEpoch: sweep.mutationEpoch, damagedVolume: sweep.damagedVolume });
    }
    return { workerId: worker.id, sweepMs, podmanCalls: sweep.podmanCalls, observedAt: sweep.observedAt };
  });

  const finishedAt = Date.now();
  console.log('[metrics] Fleet sweep', JSON.stringify(timings.map(({ observedAt, ...timing }) => ({
    ...timing, snapshotAgeMs: observedAt === null ? null : finishedAt - observedAt,
  }))));

  return observedByWorker;
}

// ── Prune old data ──────────────────────────────────────────────────────────────

/**
 * Keep at most one row per hour per resource, for rows older than a week.
 *
 * Prepared once rather than per cycle, and bound rather than interpolated: the
 * values are internally derived integers so the previous string interpolation
 * was not injectable, but every other query in the codebase binds and there is
 * no reason for these three to be the exception.
 */
const DOWNSAMPLE = {
  worker_pings: 'worker_id, pinged_at',
  worker_metrics: 'worker_id, collected_at',
  container_metrics: 'container_id, collected_at',
} as const;

const downsampleStatements = new Map<string, ReturnType<typeof sqlite.prepare>>();

function downsampleStatement(table: keyof typeof DOWNSAMPLE) {
  const cached = downsampleStatements.get(table);
  if (cached) return cached;

  const [partition, timestamp] = DOWNSAMPLE[table].split(', ');
  const statement = sqlite.prepare(`
    DELETE FROM ${table} WHERE id IN (
      SELECT id FROM (
        SELECT id,
               ROW_NUMBER() OVER (
                 PARTITION BY ${partition}, strftime('%Y-%m-%dT%H', ${timestamp}, 'unixepoch')
                 ORDER BY ${timestamp} DESC
               ) AS rn
        FROM ${table}
        WHERE ${timestamp} >= ? AND ${timestamp} < ?
      ) WHERE rn > 1
    )
  `);
  downsampleStatements.set(table, statement);
  return statement;
}

/**
 * Delete rows older than the retention window.
 * For data older than 7 days, keep only 1 sample per hour (downsampling)
 * to preserve trending ability while dramatically reducing storage.
 */
export async function pruneOldData(): Promise<void> {
  const retentionDays = await getRetentionDays();
  const cutoff = new Date(Date.now() - retentionDays * 86_400_000);
  const cutoffUnix = Math.floor(cutoff.getTime() / 1000);

  // ── Raw retention: delete anything past the absolute retention window ──────
  try {
    await db.delete(workerPings).where(lt(workerPings.pingedAt, cutoff));
  } catch { /* table may not exist yet */ }
  try {
    await db.delete(workerMetrics).where(lt(workerMetrics.collectedAt, cutoff));
  } catch { /* table may not exist yet */ }
  try {
    await db.delete(containerMetrics).where(lt(containerMetrics.collectedAt, cutoff));
  } catch { /* table may not exist yet */ }

  const downsampleCutoff = new Date(Date.now() - 7 * 86_400_000);
  const downsampleUnix = Math.floor(downsampleCutoff.getTime() / 1000);

  // Only downsample if the downsample window is still within the retention window
  if (downsampleCutoff <= cutoff) return;

  // Thins what lies between the retention cutoff and seven days ago, bound as
  // (from, to). The arguments used to be the other way round, an empty range,
  // so nothing was ever downsampled and every sample stayed at full resolution.
  //
  // A day at a time, yielding in between, because SQLite is synchronous here:
  // the first run after that fix thins up to three weeks of per-minute samples,
  // which in one statement would hold the event loop for as long as it took.
  // Slices end on hour boundaries so no hour is split between two of them.
  const end = downsampleUnix - (downsampleUnix % 3600);
  for (let to = end; to > cutoffUnix; to -= 86_400) {
    const from = Math.max(cutoffUnix, to - 86_400);
    for (const table of Object.keys(DOWNSAMPLE) as Array<keyof typeof DOWNSAMPLE>) {
      try {
        downsampleStatement(table).run(from, to);
      } catch (e) {
        console.error(`[metrics] Failed to downsample ${table}:`, (e as any).message || e);
      }
    }
    await Bun.sleep(0);
  }
}

// ── Scheduler ───────────────────────────────────────────────────────────────────

async function collectAll(): Promise<void> {
  // Verify DB is ready before attempting collection
  try {
    await db.select().from(workers).limit(0).all();
  } catch {
    // Tables not created yet -- skip this cycle
    return;
  }

  let observedByWorker = new Map<string, ObservedSnapshot>();
  try {
    observedByWorker = await collectFleet();
  } catch (e) {
    console.error('[metrics] Fleet sweep failed:', (e as any).message || e);
  }

  await pruneOldData();

  // Superseded containers kept for a fast rollback have to be cleaned up even
  // if the application is never deployed again. This loop is the only thing
  // that already runs on a timer against every worker, so it is where the
  // sweep lives rather than in a scheduler of its own.
  try {
    const { sweepExpiredGenerations } = await import('./deploy');
    const { reaped, removedContainerIds } = await sweepExpiredGenerations();
    if (reaped > 0) {
      console.log(`[metrics] Reaped ${reaped} retained container(s)`);
      // `observedByWorker` was listed before the sweep ran, so it still contains
      // the containers the sweep has just removed — whose rows are now gone.
      // Handing that to the reconciler reported each one as an orphan: managed
      // by Rudder, no row, therefore unaccounted for. Dropping them keeps the
      // snapshot consistent with the database it is about to be compared to.
      const removed = new Set(removedContainerIds);
      observedByWorker = new Map(
        [...observedByWorker].map(([workerId, list]) => [
          workerId,
          { ...list, containers: list.containers.filter((c) => !removed.has(c.id)) },
        ]),
      );
    }
  } catch (e) {
    console.error('[metrics] Generation sweep failed:', (e as any).message || e);
  }

  // Generations abandoned by a control-plane restart rather than by a retention
  // window. `recoverInterruptedDeploys` tries this once at startup, but the
  // worker holding the containers may be unreachable then; this is the retry.
  try {
    const { sweepInterruptedGenerations } = await import('./deploy');
    const { removedContainerIds } = await sweepInterruptedGenerations();
    if (removedContainerIds.length > 0) {
      // Same reason as the sweep above: keep the pre-sweep listing consistent
      // with the rows the reconciler is about to compare it against.
      const removed = new Set(removedContainerIds);
      observedByWorker = new Map(
        [...observedByWorker].map(([workerId, list]) => [
          workerId,
          { ...list, containers: list.containers.filter((c) => !removed.has(c.id)) },
        ]),
      );
    }
  } catch (e) {
    console.error('[metrics] Interrupted-generation sweep failed:', (e as any).message || e);
  }

  // Diff what should be running against what is. Read-only: the pass makes no
  // Podman call of its own now — it is handed the container list the sweep
  // above already fetched — and has no path to a create, start, stop or remove.
  // `apply` stays false until the reports have been watched for a full release
  // cycle: the failure mode worth catching is a bug in desiredState that makes
  // a healthy fleet look wrong, and that should be found in a report.
  //
  // Runs after the sweep so container statuses in the database are as fresh as
  // they get before the comparison reads them.
  //
  // Reconciliation stays a passenger on this loop deliberately: it is handed the
  // listing above and makes no Podman call of its own, so giving it a schedule
  // would double the fleet's API load to re-derive what has just been fetched.
  // It does mean `metrics_interval_seconds` is also the drift-detection
  // interval — see the note on that setting in the settings page. That is a
  // reasonable trade for a read-only diagnostic pass; it was not one for
  // alerting, which now has its own timer in `alerts.ts`.
  try {
    const reports = await reconcileAllWorkers({ apply: false, observedByWorker });
    const drifted = reports.filter((r) => !r.clean).length;
    if (drifted > 0) {
      console.log(`[metrics] Reconciliation found drift on ${drifted}/${reports.length} worker(s)`);
    }
  } catch (e) {
    console.error('[metrics] Reconciliation failed:', (e as any).message || e);
  }
}

let running = false;

async function runLoop(): Promise<void> {
  if (running) {
    console.warn('[metrics] Previous collection still running, skipping this cycle');
    scheduleNext();
    return;
  }
  running = true;
  const start = Date.now();

  // `Promise.race` abandons the loser, it does not cancel it, so a timed-out
  // collection is still running when the race rejects. Clearing `running` at
  // that point defeats the guard above and lets the next cycle start alongside
  // it — two concurrent sweeps selecting the same draining rows, two reconcile
  // passes racing the same upsert. So the flag is released by the collection
  // itself, whenever it actually finishes, and the timeout only reports.
  const collection = collectAll();
  let timedOut = false;

  collection
    .catch(() => { /* reported below, or by the race */ })
    .finally(() => {
      running = false;
      if (timedOut) {
        console.warn(
          `[metrics] The collection that timed out finished after ${Date.now() - start}ms; ` +
            `cycles were skipped until it did.`,
        );
      }
    });

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      collection,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          reject(new Error('Collection timed out — possible hung HTTP request'));
        }, COLLECTION_TIMEOUT_MS);
      }),
    ]);
    console.log(`[metrics] Cycle finished in ${Date.now() - start}ms`);
  } catch (e) {
    console.error('[metrics] Collection failed:', (e as any).message || e);
  } finally {
    // Otherwise every fast cycle leaves a four-minute timer pending.
    clearTimeout(timer);
  }
  scheduleNext();
}

function scheduleNext(): void {
  getIntervalMs().then((ms) => {
    setTimeout(runLoop, ms);
  }).catch(() => {
    // Fallback if DB read fails
    setTimeout(runLoop, DEFAULT_INTERVAL_SECONDS * 1000);
  });
}

export function startMetricsCollection(): void {
  console.log('[metrics] Starting background collection');
  // Delay first run to allow DB initialization to complete
  setTimeout(runLoop, 5000);
}

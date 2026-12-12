import { isIP } from 'node:net';
import { and, eq, isNotNull } from 'drizzle-orm';
import { db } from '#lib/db/index.ts';
import { containers, workers, type applications } from '#lib/db/schema.ts';
import type { TrafficSourcesView } from '#lib/network-access.ts';
import { applicationNetworkWorkers } from './network-access-store';
import { withPodman } from './podman-client';
import { trafficGeoIp } from './traffic-geoip';

type Worker = typeof workers.$inferSelect;
type Application = Pick<typeof applications.$inferSelect, 'id' | 'workerId'>;
type SourceObservation = { ip: string; host: string; at: number };
type TrafficTarget = { worker: Worker; hosts?: ReadonlyMap<string, number> };

const LOG_BYTES = 2 * 1024 * 1024;
const MAX_SOURCES = 100;
/**
 * How long one read of a worker's access log answers for. Each read moves up
 * to LOG_BYTES through the worker's Podman API, and every page showing traffic
 * for the worker or any of its applications asks for it on load; a few seconds
 * of staleness is invisible next to a log that spans hours.
 */
const SAMPLE_TTL_MS = 15_000;
const pendingReads = new Map<string, Promise<SourceObservation[] | null>>();
const recentReads = new Map<string, { at: number; observations: SourceObservation[] }>();

export function trafficHost(value: string): string {
  return value.toLowerCase().replace(/:\d+$/, '').replace(/\.$/, '');
}

export function parseAccessLog(lines: string): SourceObservation[] {
  const observations: SourceObservation[] = [];
  for (const line of lines.split('\n')) {
    if (!line.startsWith('{')) continue;
    try {
      const { ClientHost, RequestHost, StartUTC } = JSON.parse(line);
      if (typeof ClientHost !== 'string' || ClientHost.includes('%')) continue;
      const family = isIP(ClientHost);
      const at = typeof StartUTC === 'string' ? Date.parse(StartUTC) : NaN;
      if (!family || !Number.isFinite(at)) continue;
      const ip = family === 6 ? new URL(`http://[${ClientHost}]`).hostname.slice(1, -1) : ClientHost;
      observations.push({ ip, host: typeof RequestHost === 'string' ? trafficHost(RequestHost) : '', at });
    } catch {
      // A byte-bounded tail may start or end inside a record.
    }
  }
  return observations;
}

export function summarizeTraffic(
  samples: Array<{ observations: SourceObservation[]; hosts?: ReadonlyMap<string, number> }>,
) {
  const byIp = new Map<string, { ip: string; first: number; last: number; requests: number }>();
  for (const { observations, hosts } of samples) {
    for (const { ip, host, at } of observations) {
      if (hosts && at < (hosts.get(host) ?? Infinity)) continue;
      const current = byIp.get(ip);
      if (!current) byIp.set(ip, { ip, first: at, last: at, requests: 1 });
      else {
        current.first = Math.min(current.first, at);
        current.last = Math.max(current.last, at);
        current.requests++;
      }
    }
  }
  const sources = [...byIp.values()].sort((a, b) => b.last - a.last || a.ip.localeCompare(b.ip));
  return {
    omitted: Math.max(0, sources.length - MAX_SOURCES),
    sources: sources.slice(0, MAX_SOURCES).map(({ ip, requests, first, last }) => ({
      ip, requests, firstSeen: new Date(first).toISOString(), lastSeen: new Date(last).toISOString(),
    })),
  };
}

function readWorkerTraffic(worker: Worker): Promise<SourceObservation[] | null> {
  const now = Date.now();
  const recent = recentReads.get(worker.id);
  if (recent && now - recent.at < SAMPLE_TTL_MS) return Promise.resolve(recent.observations);
  const pending = pendingReads.get(worker.id);
  if (pending) return pending;
  const read = withPodman(worker, async (client) => {
    const result = await client.execContainerHttp('traefik', [
      'tail', '-c', String(LOG_BYTES), '/var/log/traefik/access.log',
    ]);
    return result.exitCode === 0 ? parseAccessLog(result.stdout) : null;
  }).catch(() => null).then((observations) => {
    // Only successes are kept: a worker that could not be read is asked again
    // next time rather than reported unavailable for the rest of the window.
    for (const [id, entry] of recentReads) if (now - entry.at >= SAMPLE_TTL_MS) recentReads.delete(id);
    if (observations) recentReads.set(worker.id, { at: Date.now(), observations });
    return observations;
  }).finally(() => pendingReads.delete(worker.id));
  pendingReads.set(worker.id, read);
  return read;
}

export function applicationTrafficTargets(app: Application, worker?: Worker): TrafficTarget[] {
  const routes = db.select({
    workerId: containers.workerId,
    domain: containers.domain,
    createdAt: containers.createdAt,
  }).from(containers).where(and(
    eq(containers.applicationId, app.id),
    isNotNull(containers.domain),
    worker ? eq(containers.workerId, worker.id) : undefined,
  )).all();
  const hosted = new Map<string, Map<string, number>>();
  for (const route of routes) {
    if (!route.workerId || !route.domain) continue;
    const hosts = hosted.get(route.workerId) ?? new Map<string, number>();
    const host = trafficHost(route.domain);
    hosts.set(host, Math.min(route.createdAt.getTime(), hosts.get(host) ?? Infinity));
    hosted.set(route.workerId, hosts);
  }
  return (worker ? [worker] : applicationNetworkWorkers(app)).flatMap((target) => {
    const hosts = hosted.get(target.id);
    return hosts ? [{ worker: target, hosts }] : [];
  });
}

export async function recentTrafficSources(targets: TrafficTarget[]): Promise<TrafficSourcesView> {
  const [results, geoIp] = await Promise.all([
    Promise.all(targets.map(async ({ worker, hosts }) => ({
      observations: await readWorkerTraffic(worker), hosts,
    }))),
    trafficGeoIp(),
  ]);
  const samples = results.flatMap(({ observations, hosts }) => observations ? [{ observations, hosts }] : []);
  const { sources, omitted } = summarizeTraffic(samples);
  return {
    sources: sources.map((row) => ({ ...row, ...geoIp.lookup(row.ip) })),
    omitted,
    workersSampled: samples.length,
    unavailableWorkers: results.length - samples.length,
    geoIp: geoIp.available,
  };
}

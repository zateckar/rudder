import { error, redirect } from '@sveltejs/kit';
import { availability, metricHistory } from '#lib/server/worker-history.ts';
import { db, toSafeWorker } from '#lib/db/index.ts';
import type { DriftEntry } from '#lib/server/reconcile.ts';
import { containers, teams, reconcileReports, writerTransfers } from '#lib/db/schema.ts';
import { eq } from 'drizzle-orm';
import { requireWorker } from '#lib/server/auth.ts';

export const load = async ({ params, locals }: { params: { id: string }; locals: App.Locals }) => {
  let access;
  try {
    access = await requireWorker({ locals }, params.id);
  } catch (e: any) {
    if (e.statusCode === 401) throw redirect(303, '/login');
    if (e.statusCode === 403) throw redirect(303, '/dashboard');
    if (e.statusCode === 404) throw error(404, 'Worker not found');
    throw e;
  }

  const { ctx, worker } = access;

  const workerContainers = await db.select().from(containers).where(eq(containers.workerId, params.id)).all();

  const since = new Date(Date.now() - 24 * 3600 * 1000);

  const { buckets, summary: { uptimePercent, avgLatency } } = availability(params.id, since);
  const metrics = metricHistory(params.id, since, 500);
  const safeWorker = toSafeWorker(worker);
  // For the adoption panel: the operator picks which team owns an adopted
  // container. Rudder no longer creates a team from a container label.
  const allTeams = await db.select({ id: teams.id, name: teams.name }).from(teams).all();

  const report = db.select().from(reconcileReports).where(eq(reconcileReports.workerId, worker.id)).get();
  const recovery = db.select().from(writerTransfers).where(eq(writerTransfers.workerId, worker.id)).get();
  let damagedVolumes: string[] = [];
  if (report) {
    try {
      const findings: DriftEntry[] = JSON.parse(report.findings);
      damagedVolumes = findings.filter(f => f.kind === 'storage-damaged').map(f => f.name);
    } catch {
      console.warn('[workers] Cannot read worker storage findings');
    }
  }

  return {
    damagedVolumes,
    recoveringWriters: !!recovery,
    user: ctx.user,
    worker: safeWorker,
    teams: allTeams,
    containers: workerContainers,
    pings: buckets,
    metrics: metrics.map(m => ({
      ...m,
      collectedAt: m.collectedAt instanceof Date ? m.collectedAt.toISOString() : String(m.collectedAt),
    })),
    uptimePercent,
    avgLatency,
  };
};

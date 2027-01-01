import { and, eq, sql } from 'drizzle-orm';
import { db } from '#lib/db/index.ts';
import { applications, applicationScaleGenerations, containers, workers } from '#lib/db/schema.ts';
import { LockError, withLock, workerDeployLock } from '../locks';
import { expectedRoutingHash } from '../routing-convergence';

export function withWorkerMaintenance<T>(workerId: string, holder: string, run: () => Promise<T>) {
  return withLock(workerDeployLock(workerId), {
    operation: 'worker-provisioning', holder, ttlMs: 25 * 60 * 1000,
  }, async () => {
    // Scale jobs can outlive the lock that admitted them.
    const generations = db.select({ phase: applicationScaleGenerations.phase })
      .from(applicationScaleGenerations).where(eq(applicationScaleGenerations.workerId, workerId)).all();
    if (generations.some(({ phase }) => phase !== 'warm' && phase !== 'sleeping')) {
      throw new LockError('Resolve the pending worker runtime transition before provisioning.');
    }
    return run();
  });
}

/** Match full runtime identities, never names or short IDs. Non-active
 * generations must not have been brought up by the restart policy. */
function checkWorkloads(workerId: string, inventory: string): string | null {
  const states = new Map<string, { state: string; status: string }>();
  for (const line of inventory.split('\n')) {
    const match = /^(\S+)\s+(\S+)\s*(.*)$/.exec(line);
    if (match) states.set(match[1], { state: match[2], status: match[3] });
  }
  const sleeping = new Set(db.select({ members: applicationScaleGenerations.members })
    .from(applicationScaleGenerations).where(and(eq(applicationScaleGenerations.workerId, workerId),
      eq(applicationScaleGenerations.phase, 'sleeping'))).all().flatMap(row => row.members));
  const expected = db.select({
    id: containers.containerId, name: containers.name, role: containers.state,
    intent: containers.desiredStatus, inherited: applications.desiredStatus,
  }).from(containers).innerJoin(applications, eq(containers.applicationId, applications.id))
    .where(eq(containers.workerId, workerId)).all();
  for (const row of expected) {
    const observed = states.get(row.id);
    if (!observed) {
      if (row.role === 'active') return `missing container ${row.name}`;
      continue;
    }
    const shouldRun = row.role === 'active' && !sleeping.has(row.id) &&
      (row.intent ?? row.inherited) === 'running';
    if (shouldRun && (observed.state !== 'running' || /\b(unhealthy|starting)\b/i.test(observed.status))) {
      return `container ${row.name} is not confirmed running and ready`;
    }
    if (!shouldRun && !['stopped', 'exited', 'created', 'configured'].includes(observed.state)) {
      return `container ${row.name} should be stopped`;
    }
  }
  return null;
}

/** A successful provision has just acknowledged the PRE-reboot routes.
 * Require a new acknowledgement from the timer after seeing the new boot. */
export function recoveryCheck(workerId: string) {
  let observedBoot = '';
  return async (boot: string, inventory: string): Promise<string | null> => {
    if (boot !== observedBoot) {
      db.update(workers).set({ configAppliedHash: null, routingRevision: sql`${workers.routingRevision} + 1` })
        .where(eq(workers.id, workerId)).run();
      observedBoot = boot;
    }
    const workload = checkWorkloads(workerId, inventory);
    if (workload) return workload;
    const expected = await expectedRoutingHash(workerId);
    const worker = db.select({ applied: workers.configAppliedHash }).from(workers).where(eq(workers.id, workerId)).get();
    return worker?.applied === expected ? null : 'waiting for fresh routing acknowledgement';
  };
}

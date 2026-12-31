import { and, eq } from 'drizzle-orm';
import { db } from '#lib/db/index.ts';
import { applications, containers, workers, writerTransfers } from '#lib/db/schema.ts';
import { LockError } from './locks';
import { PodmanApiError } from './podman';
import { withPodman } from './podman-client';
import { recoveryDecision } from './resource-lifecycle';
import { StorageHandoff, type Runtime, type TransferJournal } from './storage-handoff';

export function transferJournal(workerId: string, applicationId: string): TransferJournal {
  const match = and(eq(writerTransfers.workerId, workerId), eq(writerTransfers.applicationId, applicationId));
  return {
    save(transfer) {
      const row = db.insert(writerTransfers).values({ workerId, applicationId, ...transfer, createdAt: new Date() })
        .onConflictDoUpdate({ target: writerTransfers.workerId, set: transfer, setWhere: match })
        .returning().get();
      if (!row) throw new LockError('Another writer transfer needs recovery.');
    },
    clear() {
      db.delete(writerTransfers).where(match).run();
    },
    eligible(id) {
      const current = db.select({ role: containers.state, override: containers.desiredStatus, intent: applications.desiredStatus })
        .from(containers).innerJoin(applications, eq(applications.id, containers.applicationId))
        .where(and(eq(containers.workerId, workerId), eq(applications.workerId, workerId),
          eq(containers.applicationId, applicationId), eq(containers.containerId, id))).get();
      return current?.role === 'active' && (current.override ?? current.intent) === 'running';
    },
  };
}

/** The atomic role transition also selects the recovery direction. A reboot
 * after commit must never undo a live promotion, including a fast rollback. */
export async function recoverTransfer(client: Runtime, saved: typeof writerTransfers.$inferSelect) {
  const { workerId, applicationId, previous, candidates } = saved;
  const rows = db.select().from(containers).where(and(eq(containers.workerId, workerId),
    eq(containers.applicationId, applicationId))).all();
  const roles = new Map(rows.map(row => [row.containerId, row.state]));
  const journal = transferJournal(workerId, applicationId);
  const decision = recoveryDecision(previous.map(id => roles.get(id)), candidates.map(id => roles.get(id)));
  if (decision === 'committed') return journal.clear();
  if (decision === 'blocked') throw new LockError('Writer identities changed. Inspect the interrupted transfer.');
  // A deleted row alone cannot authorize stopping a live orphan.
  for (const id of candidates) {
    if (roles.has(id)) continue;
    try {
      await client.getContainer(id);
    } catch (error) {
      if (error instanceof PodmanApiError && error.isMissingContainer()) continue;
      throw error;
    }
    throw new LockError('Untracked transfer candidate is still present.');
  }
  await new StorageHandoff(journal, { previous, candidates: candidates.filter(id => roles.has(id)) }).restore(client);
}

/** Called only inside the worker lock. Preserve the journal on every throw.
 * Other requests cannot race recovery or authorize it with their own intent. */
export async function checkWorkerTransfers(workerId: string, recover: boolean) {
  const saved = db.select().from(writerTransfers).where(eq(writerTransfers.workerId, workerId)).get();
  if (!saved) return;
  if (!recover) throw new LockError('Interrupted writer transfer awaiting recovery.');
  const worker = db.select().from(workers).where(eq(workers.id, workerId)).get();
  if (!worker) throw new LockError('Writer transfer worker is unavailable.');
  await withPodman(worker, client => recoverTransfer(client, saved));
}

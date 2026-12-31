import { eq } from 'drizzle-orm';
import { db } from '#lib/db/index.ts';
import { workers } from '#lib/db/schema.ts';
import { acknowledgeRoutingSnapshot, routingSnapshot } from '#lib/server/routing-convergence.ts';

/** Simulate one successful worker poll against the actual fixture routes. */
export async function acknowledgeRoutes(workerId: string) {
  const snapshot = await routingSnapshot(workerId);
  db.update(workers).set({ configFetchedAt: new Date() }).where(eq(workers.id, workerId)).run();
  if (!acknowledgeRoutingSnapshot(workerId, snapshot)) throw new Error('Stale fixture routes');
}

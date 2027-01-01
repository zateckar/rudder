/**
 * Authenticating a worker fetching its own configuration.
 *
 * Machine-to-machine: no session, no CSRF. The credential is the per-worker
 * token issued at provisioning time. Shared by every config endpoint a worker
 * polls, so there is one implementation of the comparison rather than one per
 * endpoint drifting apart.
 */
import { db } from '#lib/db/index.ts';
import { workers, workerConfigCandidates } from '#lib/db/schema.ts';
import { eq } from 'drizzle-orm';
import { decryptField, encrypt } from '#lib/server/encryption.ts';
import { generateConfigToken } from './worker-config-endpoint';
import { timingSafeEqual } from 'crypto';

/** Constant-time compare that does not leak length through an early return. */
export function tokensMatch(presented: string, expected: string): boolean {
  const a = Buffer.from(presented);
  const b = Buffer.from(expected);
  if (a.length !== b.length) {
    // Still burn a comparison so the failure takes the same shape.
    timingSafeEqual(a, a);
    return false;
  }
  return timingSafeEqual(a, b);
}

/**
 * The worker's credential, from whichever header it could use.
 *
 * `Authorization: Bearer` is the normal case. But a control plane published
 * behind a proxy that demands HTTP Basic leaves that header spoken for — the
 * outer layer has to be satisfied first or the request never arrives — so the
 * worker moves its own token to `X-Rudder-Config-Token` and sends Basic in
 * `Authorization`. Both are accepted: workers provisioned before this only know
 * the Bearer form, and a control plane is upgraded before its workers are.
 */
export function presentedToken(request: Request): string {
  const header = request.headers.get('x-rudder-config-token');
  if (header?.trim()) return header.trim();

  const auth = request.headers.get('authorization') ?? '';
  return auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
}

/**
 * The worker this request is authenticated as, or null.
 *
 * Null covers every failure — absent worker, no token issued, wrong token —
 * because the caller must answer all three identically or the endpoint becomes
 * a way to enumerate worker ids.
 */
export async function authenticateWorker(
  workerId: string,
  request: Request,
): Promise<Pick<typeof workers.$inferSelect, 'id'> | null> {
  return workerCredentialMatches(workerId, presentedToken(request)) ? { id: workerId } : null;
}

function candidateFor(workerId: string) {
  return db.select().from(workerConfigCandidates).where(eq(workerConfigCandidates.workerId, workerId)).get();
}

/** SSH may have installed the candidate even when its response was lost.
 * Until an acknowledgement proves which token works, never replace either. */
export function stageWorkerToken(workerId: string): string {
  const pending = candidateFor(workerId);
  if (pending) {
    const token = decryptField(pending.token);
    if (!token || !/^[0-9a-f]{64}$/.test(token)) throw new Error('Pending worker token is unreadable.');
    return token;
  }
  const token = generateConfigToken();
  db.insert(workerConfigCandidates).values({ workerId, token: encrypt(token) }).run();
  return token;
}

export function workerCredentialMatches(workerId: string, presented: string): boolean {
  if (!presented) return false;
  const worker = db.select({ configToken: workers.configToken })
    .from(workers).where(eq(workers.id, workerId)).get();
  if (!worker) return false;
  const current = decryptField(worker.configToken);
  if (current && tokensMatch(presented, current)) return true;
  const candidate = decryptField(candidateFor(workerId)?.token);
  return !!candidate && tokensMatch(presented, candidate);
}

/** Called inside the same synchronous transaction that commits the route hash. */
export function promoteAcknowledgedToken(workerId: string, presented: string): void {
  const candidate = candidateFor(workerId);
  if (!candidate) return;
  const token = decryptField(candidate.token);
  if (!token || !tokensMatch(presented, token)) return;
  db.update(workers).set({ configToken: candidate.token }).where(eq(workers.id, workerId)).run();
  db.delete(workerConfigCandidates).where(eq(workerConfigCandidates.workerId, workerId)).run();
}

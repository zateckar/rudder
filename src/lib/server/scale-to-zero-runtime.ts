import { and, eq, inArray, lt } from 'drizzle-orm';
import { db } from '#lib/db/index.ts';
import { applications, applicationScaleGenerations, applicationScaleOperations, containers, workers } from '#lib/db/schema.ts';
import { withLock, workerDeployLock } from './locks';

type Action = typeof applicationScaleOperations.$inferSelect.action;
type Operation = typeof applicationScaleOperations.$inferSelect;
type Generation = typeof applicationScaleGenerations.$inferSelect;

export interface RuntimeIntent {
  workerId: string;
  generationId: string;
  operationId: string;
  expectedRevision: number;
  proxySession: string;
  bundleHash: string;
  action: Action;
}

export interface RuntimeReceipt {
  workerId: string;
  generationId: string;
  operationId: string;
  revision: number;
  proxySession: string;
}

export class RuntimeConflict extends Error {}

function generationOnWorker(workerId: string, generationId: string): Generation {
  const generation = db.select().from(applicationScaleGenerations).where(and(
    eq(applicationScaleGenerations.id, generationId),
    eq(applicationScaleGenerations.workerId, workerId),
  )).get();
  if (!generation) throw new RuntimeConflict('This runtime generation is no longer available.');
  return generation;
}

function assertEnabled(generation: Generation, bundleHash: string) {
  const app = db.select().from(applications).where(eq(applications.id, generation.applicationId)).get();
  const worker = db.select().from(workers).where(eq(workers.id, generation.workerId)).get();
  if (app?.scaleToZeroIdleMinutes == null || app.desiredStatus !== 'running' || app.workerId !== generation.workerId ||
      worker?.routingMode !== 'http' || !generation.armedBundle || generation.armedBundle !== bundleHash ||
      worker.configAppliedHash !== bundleHash) {
    throw new RuntimeConflict('Scale to zero is not armed for this deployment.');
  }
  const current = db.select({ id: containers.containerId, workerId: containers.workerId, intent: containers.desiredStatus })
    .from(containers).where(and(eq(containers.applicationId, app.id), eq(containers.state, 'active'))).all();
  const memberIds = new Set(generation.members);
  if (memberIds.size === 0 || memberIds.size !== current.length ||
      current.some((member) => member.workerId !== worker.id || member.intent === 'stopped' || !memberIds.has(member.id))) {
    throw new RuntimeConflict('The deployed membership or operator intent changed.');
  }
}

/** Accept exactly one transition for an armed, unchanged deployment. Retries use the original operation ID. */
export async function acceptRuntimeIntent(input: RuntimeIntent): Promise<Operation> {
  return withLock(workerDeployLock(input.workerId), { operation: `scale-to-zero ${input.action}` }, () => {
    return Promise.resolve(db.transaction((tx) => {
      const generation = generationOnWorker(input.workerId, input.generationId);
      const existing = tx.select().from(applicationScaleOperations)
        .where(eq(applicationScaleOperations.id, input.operationId)).get();
      if (existing) {
        if (existing.generationId !== generation.id || existing.action !== input.action ||
            existing.proxySession !== input.proxySession || existing.revision !== input.expectedRevision + 1) {
          throw new RuntimeConflict('Operation identity was already used.');
        }
        return existing;
      }
      assertEnabled(generation, input.bundleHash);
      if (generation.revision !== input.expectedRevision || generation.proxySession !== input.proxySession) {
        throw new RuntimeConflict('The runtime revision or proxy session changed.');
      }
      if (generation.phase !== (input.action === 'sleep' ? 'warm' : 'sleeping')) {
        throw new RuntimeConflict('The deployment is not ready for this transition.');
      }
      const revision = generation.revision + 1;
      const operation = tx.insert(applicationScaleOperations).values({
        id: input.operationId,
        action: input.action,
        generationId: generation.id,
        proxySession: input.proxySession,
        revision,
        createdAt: new Date(),
      }).returning().get();
      tx.update(applicationScaleGenerations).set({
        revision,
        operationId: operation.id,
        phase: input.action === 'sleep' ? 'stopping' : 'starting',
      }).where(eq(applicationScaleGenerations.id, generation.id)).run();
      return operation;
    }));
  });
}

function checkReceipt(input: RuntimeReceipt): { operation: Operation; generation: Generation } {
  const generation = generationOnWorker(input.workerId, input.generationId);
  const operation = db.select().from(applicationScaleOperations).where(and(
    eq(applicationScaleOperations.id, input.operationId),
    eq(applicationScaleOperations.generationId, input.generationId),
    eq(applicationScaleOperations.revision, input.revision),
    eq(applicationScaleOperations.proxySession, input.proxySession),
  )).get();
  if (!operation) throw new RuntimeConflict('Unknown operation receipt.');
  return { operation, generation };
}

function assertCurrentReceipt(input: RuntimeReceipt, generation: Generation) {
  if (generation.operationId !== input.operationId || generation.revision !== input.revision) {
    throw new RuntimeConflict('The operation has been superseded.');
  }
}

/** Receipt handlers must be able to finish while an operator is waiting under the worker lock. */
export function claimRuntimeIntent(input: RuntimeReceipt): Operation {
  return db.transaction((tx) => {
    const { operation, generation } = checkReceipt(input);
    assertCurrentReceipt(input, generation);
    if (operation.state === 'claimed') return operation;
    if (operation.state !== 'accepted' || generation.proxySession !== input.proxySession) {
      throw new RuntimeConflict('The operation cannot be claimed.');
    }
    return tx.update(applicationScaleOperations).set({ state: 'claimed' }).where(and(
      eq(applicationScaleOperations.id, operation.id), eq(applicationScaleOperations.state, 'accepted'),
    )).returning().get()!;
  });
}

/**
 * What a worker's terminal receipt established, mirroring the runner's Outcome.
 * - `succeeded`: every member reached the requested state.
 * - `unchanged`: the job failed before mutating anything, or rolled back every
 *   member it touched. The deployment is back in its previous phase.
 * - `uncertain`: members may be in mixed states. The deployment is `failed`
 *   until {@link reconcileRuntimePhase} records what the worker observed.
 */
export type RuntimeResult = 'succeeded' | 'unchanged' | 'uncertain';

const phaseBefore = (action: Action) => action === 'sleep' ? 'warm' as const : 'sleeping' as const;
const phaseAfter = (action: Action) => action === 'sleep' ? 'sleeping' as const : 'warm' as const;

/** Call only for a terminal worker result. A transport failure must leave the operation claimed. */
export function finishRuntimeIntent(input: RuntimeReceipt, result: RuntimeResult): Operation {
  return db.transaction((tx) => {
    const { operation, generation } = checkReceipt(input);
    const state = result === 'succeeded' ? 'completed' : 'failed';
    if (operation.state === state) return operation;
    assertCurrentReceipt(input, generation);
    if (operation.state !== 'claimed') throw new RuntimeConflict('The operation is not in flight.');
    const finished = tx.update(applicationScaleOperations).set({ state, finishedAt: new Date() }).where(and(
      eq(applicationScaleOperations.id, operation.id), eq(applicationScaleOperations.state, 'claimed'),
    )).returning().get()!;
    tx.update(applicationScaleGenerations).set({
      operationId: null,
      phase: result === 'succeeded' ? phaseAfter(operation.action)
        : result === 'unchanged' ? phaseBefore(operation.action) : 'failed',
    }).where(eq(applicationScaleGenerations.id, generation.id)).run();
    return finished;
  });
}

/**
 * Abandon operations the worker never claimed, returning each deployment to
 * the phase it had before. Safe only because a worker must obtain
 * {@link claimRuntimeIntent} before it issues any Podman command: an expired
 * operation can no longer be claimed, so it can never run. Returns the count.
 */
export function expireUnclaimedRuntimeIntents(acceptedBefore: Date): number {
  return db.transaction((tx) => {
    const stale = tx.select().from(applicationScaleOperations).where(and(
      eq(applicationScaleOperations.state, 'accepted'),
      lt(applicationScaleOperations.createdAt, acceptedBefore),
    )).all();
    for (const operation of stale) {
      tx.update(applicationScaleOperations).set({ state: 'failed', finishedAt: new Date() }).where(and(
        eq(applicationScaleOperations.id, operation.id), eq(applicationScaleOperations.state, 'accepted'),
      )).run();
      tx.update(applicationScaleGenerations).set({ operationId: null, phase: phaseBefore(operation.action) })
        .where(and(
          eq(applicationScaleGenerations.id, operation.generationId),
          eq(applicationScaleGenerations.operationId, operation.id),
        )).run();
    }
    return stale.length;
  });
}

export interface RuntimeReconciliation {
  workerId: string;
  generationId: string;
  expectedRevision: number;
  /** Every member running (`warm`) or every member stopped (`sleeping`), as Podman reports it. */
  observed: 'warm' | 'sleeping';
}

/**
 * Leave `failed`, or abandon a claimed operation whose result never arrived.
 * Call only after the worker journal reports the receipt for this revision
 * resolved, so the command can no longer take effect, and Podman shows every
 * member in the observed state. A late result for the abandoned operation is
 * then refused as superseded.
 */
export async function reconcileRuntimePhase(input: RuntimeReconciliation): Promise<Generation> {
  return withLock(workerDeployLock(input.workerId), { operation: 'scale-to-zero reconcile' }, () => {
    return Promise.resolve(db.transaction((tx) => {
      const generation = generationOnWorker(input.workerId, input.generationId);
      if (generation.revision !== input.expectedRevision) {
        throw new RuntimeConflict('The runtime revision changed.');
      }
      if (generation.operationId) {
        tx.update(applicationScaleOperations).set({ state: 'failed', finishedAt: new Date() }).where(and(
          eq(applicationScaleOperations.id, generation.operationId),
          inArray(applicationScaleOperations.state, ['accepted', 'claimed']),
        )).run();
      }
      return tx.update(applicationScaleGenerations).set({ operationId: null, phase: input.observed })
        .where(eq(applicationScaleGenerations.id, generation.id)).returning().get()!;
    }));
  });
}

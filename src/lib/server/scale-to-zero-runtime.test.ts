import { afterEach, beforeEach, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { db } from '#lib/db/index.ts';
import { applications, applicationScaleGenerations, containers, workers } from '#lib/db/schema.ts';
import { withLock, workerDeployLock } from './locks';
import {
  acceptRuntimeIntent, claimRuntimeIntent, expireUnclaimedRuntimeIntents, finishRuntimeIntent,
  reconcileRuntimePhase, RuntimeConflict,
} from './scale-to-zero-runtime';
import type { RuntimeIntent, RuntimeReceipt } from './scale-to-zero-runtime';

const workerId = 'scale-to-zero-test-worker';
const applicationId = 'scale-to-zero-test-app';
const generationId = 'scale-to-zero-test-generation';
const member = 'b'.repeat(64);
const intent: RuntimeIntent = {
  workerId, generationId, expectedRevision: 0, operationId: 'scale-to-zero-test-sleep',
  proxySession: 'scale-to-zero-test-session', bundleHash: 'a'.repeat(64), action: 'sleep',
};
const receipt: RuntimeReceipt = { ...intent, revision: 1 };

function phase() {
  return db.select().from(applicationScaleGenerations).where(eq(applicationScaleGenerations.id, generationId)).get()?.phase;
}

beforeEach(() => {
  const now = new Date();
  db.insert(workers).values({ id: workerId, name: workerId, hostname: 'worker.invalid', sshUser: 'ubuntu',
    podmanApiUrl: 'https://worker.invalid', createdAt: now, routingMode: 'http' }).run();
  db.insert(applications).values({ id: applicationId, workerId, name: applicationId, createdAt: now,
    updatedAt: now, scaleToZeroIdleMinutes: 15 }).run();
  db.insert(containers).values({ id: member, applicationId, workerId, containerId: member, name: 'backend',
    image: 'example.invalid/backend', status: 'running', createdAt: now, updatedAt: now }).run();
  db.insert(applicationScaleGenerations).values({ id: generationId, applicationId, workerId, members: [member],
    proxySession: intent.proxySession, armedBundle: intent.bundleHash }).run();
  db.update(workers).set({ configAppliedHash: intent.bundleHash }).where(eq(workers.id, workerId)).run();
});

afterEach(() => {
  db.delete(containers).where(eq(containers.applicationId, applicationId)).run();
  db.delete(applications).where(eq(applications.id, applicationId)).run();
  db.delete(workers).where(eq(workers.id, workerId)).run();
});

test('sleep and wake use one bundle and worker receipts can arrive under the deploy lock', async () => {
  expect(db.select().from(applications).where(eq(applications.id, applicationId)).get()).toMatchObject({
    workerId, desiredStatus: 'running', scaleToZeroIdleMinutes: 15,
  });
  expect(db.select().from(workers).where(eq(workers.id, workerId)).get()).toMatchObject({
    routingMode: 'http', configAppliedHash: intent.bundleHash,
  });
  const accepted = await acceptRuntimeIntent(intent);
  expect(accepted.revision).toBe(1);
  expect(phase()).toBe('stopping');
  expect((await acceptRuntimeIntent(intent)).id).toBe(accepted.id);
  await expect(acceptRuntimeIntent({ ...intent, operationId: 'other-sleep' })).rejects.toBeInstanceOf(RuntimeConflict);

  await withLock(workerDeployLock(workerId), { operation: 'test deployment' }, async () => {
    expect(claimRuntimeIntent(receipt).state).toBe('claimed');
    expect(phase()).toBe('stopping');
    expect(finishRuntimeIntent(receipt, 'succeeded').state).toBe('completed');
  });
  expect(phase()).toBe('sleeping');

  const wake = await acceptRuntimeIntent({ ...intent, action: 'wake', expectedRevision: 1, operationId: 'scale-to-zero-test-wake' });
  const wakeReceipt = { ...receipt, revision: wake.revision, operationId: wake.id };
  expect(phase()).toBe('starting');
  expect(finishRuntimeIntent(receipt, 'succeeded').id).toBe(accepted.id);
  expect(phase()).toBe('starting');
  claimRuntimeIntent(wakeReceipt);
  finishRuntimeIntent(wakeReceipt, 'succeeded');
  expect(phase()).toBe('warm');
});

async function sleepThenWake() {
  await acceptRuntimeIntent(intent);
  claimRuntimeIntent(receipt);
  finishRuntimeIntent(receipt, 'succeeded');
  const wake = await acceptRuntimeIntent({ ...intent, action: 'wake', expectedRevision: 1, operationId: 'scale-to-zero-test-wake' });
  return { ...receipt, revision: wake.revision, operationId: wake.id };
}

test('a rolled-back wake returns to sleeping and can be retried', async () => {
  const wakeReceipt = await sleepThenWake();
  claimRuntimeIntent(wakeReceipt);
  expect(finishRuntimeIntent(wakeReceipt, 'unchanged').state).toBe('failed');
  expect(phase()).toBe('sleeping');
  const retry = await acceptRuntimeIntent({
    ...intent, action: 'wake', expectedRevision: wakeReceipt.revision, operationId: 'scale-to-zero-test-retry',
  });
  expect(retry.revision).toBe(wakeReceipt.revision + 1);
  expect(phase()).toBe('starting');
});

test('an uncertain result holds the deployment failed until reconciliation records the observed state', async () => {
  const wakeReceipt = await sleepThenWake();
  claimRuntimeIntent(wakeReceipt);
  finishRuntimeIntent(wakeReceipt, 'uncertain');
  expect(phase()).toBe('failed');
  await expect(acceptRuntimeIntent({
    ...intent, action: 'wake', expectedRevision: wakeReceipt.revision, operationId: 'scale-to-zero-test-blocked',
  })).rejects.toBeInstanceOf(RuntimeConflict);

  await expect(reconcileRuntimePhase({ workerId, generationId, expectedRevision: 0, observed: 'sleeping' }))
    .rejects.toBeInstanceOf(RuntimeConflict);
  await reconcileRuntimePhase({ workerId, generationId, expectedRevision: wakeReceipt.revision, observed: 'sleeping' });
  expect(phase()).toBe('sleeping');
  await acceptRuntimeIntent({
    ...intent, action: 'wake', expectedRevision: wakeReceipt.revision, operationId: 'scale-to-zero-test-after-repair',
  });
  expect(phase()).toBe('starting');
});

test('reconciliation abandons a claimed operation and refuses its late success', async () => {
  const wakeReceipt = await sleepThenWake();
  claimRuntimeIntent(wakeReceipt);
  await reconcileRuntimePhase({ workerId, generationId, expectedRevision: wakeReceipt.revision, observed: 'warm' });
  expect(phase()).toBe('warm');
  expect(() => finishRuntimeIntent(wakeReceipt, 'succeeded')).toThrow(RuntimeConflict);
  // A late failure report is idempotent and leaves the reconciled phase alone.
  expect(finishRuntimeIntent(wakeReceipt, 'uncertain').state).toBe('failed');
  expect(phase()).toBe('warm');
});

test('an operation the worker never claimed expires and can no longer be claimed', async () => {
  await acceptRuntimeIntent(intent);
  expect(expireUnclaimedRuntimeIntents(new Date(Date.now() - 60_000))).toBe(0);
  expect(phase()).toBe('stopping');
  expect(expireUnclaimedRuntimeIntents(new Date(Date.now() + 1))).toBe(1);
  expect(phase()).toBe('warm');
  expect(() => claimRuntimeIntent(receipt)).toThrow(RuntimeConflict);
  await acceptRuntimeIntent({ ...intent, expectedRevision: 1, operationId: 'scale-to-zero-test-sleep-again' });
  expect(phase()).toBe('stopping');
});

test('disabled, manually stopped or changed membership cannot accept worker jobs', async () => {
  db.update(applications).set({ scaleToZeroIdleMinutes: null }).where(eq(applications.id, applicationId)).run();
  await expect(acceptRuntimeIntent(intent)).rejects.toBeInstanceOf(RuntimeConflict);
  db.update(applications).set({ scaleToZeroIdleMinutes: 15 }).where(eq(applications.id, applicationId)).run();
  db.update(containers).set({ desiredStatus: 'stopped' }).where(eq(containers.id, member)).run();
  await expect(acceptRuntimeIntent(intent)).rejects.toBeInstanceOf(RuntimeConflict);
  db.update(containers).set({ desiredStatus: null, containerId: 'c'.repeat(64) }).where(eq(containers.id, member)).run();
  await expect(acceptRuntimeIntent(intent)).rejects.toBeInstanceOf(RuntimeConflict);
  expect(phase()).toBe('warm');
});

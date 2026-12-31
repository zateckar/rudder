import { db } from '#lib/db/index.ts';
import { applications, containers, workers, writerTransfers, reconcileReports } from '#lib/db/schema.ts';
import { eq } from 'drizzle-orm';
import { recoverTransfer, transferJournal } from './writer-recovery';
import { withLock, workerDeployLock, workerMutationEpoch } from './locks';
import { reconcileWorker } from './reconcile';
import { test, expect } from 'bun:test';
import { recoveryDecision, runtimeEvidence, storageEvidence, type Role } from './resource-lifecycle';
import { StorageHandoff, type Runtime, type Transfer } from './storage-handoff';
import { PodmanApiError, type ContainerInspect } from './podman';

test('all storage evidence combinations reject substituting empty data for a known source', () => {
  for (const required of [false, true]) for (const listed of [null, true, false]) {
    for (const backing of [null, true, false]) {
      const result = storageEvidence(required, listed, backing);
      expect(result === 'new').toBe(!required && listed === false);
      expect(result === 'available').toBe(listed === true && backing === true);
      expect(result === 'damaged').toBe(listed === true && backing === false);
    }
  }
});

test('exhaustive role pairs, including partially lost multi-container generations', () => {
  const roles: (Role | undefined)[] = ['pending', 'active', 'draining', undefined];
  for (const a of roles) for (const b of roles) for (const x of roles) for (const y of roles) {
    const action = recoveryDecision([a, b], [x, y]);
    if (action === 'restore') {
      expect([a,b]).toEqual(['active','active']);
      expect([x,y]).not.toContain('active');
    }
    if (action === 'committed') {
      expect([x,y]).toEqual(['active','active']);
      expect([a,b]).not.toContain('active');
    }
    if (a === 'active' && b === 'active' && x === 'pending' && y === 'pending') expect(action).toBe('restore');
    if (a === 'draining' && b === 'draining' && x === 'active' && y === 'active') expect(action).toBe('committed');
  }
});

test('all observed runtimes including paused, ambiguous and transient states', () => {
  expect(runtimeEvidence(null)).toBe('absent');
  expect(runtimeEvidence({ Status: 'exited' } as ContainerInspect['State'])).toBe('unknown');
  for (const Status of ['paused','running','restarting','stopping','created','configured','exited','stopped','removing','unknown','dead','']) {
    expect(runtimeEvidence({ Status, Running: true })).toBe('writer');
    expect(runtimeEvidence({ Status, Running: false })).toBe(
      ['paused','running','restarting','stopping'].includes(Status) ? 'writer' :
      ['created','configured','exited','stopped'].includes(Status) ? 'idle' : 'unknown');
  }
});

function faultRuntime(failAt = -1) {
  const live = new Set(['old']);
  const calls: string[] = [];
  let tick = 0;
  function boundary(event: string) {
    calls.push(event);
    if (++tick === failAt) throw new Error('injected');
  }
  const client: Runtime = {
    async getContainer(id) {
      boundary('inspect ' + id);
      return { Id: id, State: { Running: live.has(id), Status: live.has(id) ? 'running' : 'exited' },
        Mounts: [{ Type: 'volume', Name: 'db', RW: true }] } as ContainerInspect;
    },
    async stopContainer(id) {
      boundary('before stop ' + id);
      live.delete(id);
      boundary('after stop ' + id);
    },
    async startContainer(id) {
      boundary('before start ' + id);
      if (live.size) throw new Error('conflicting writer');
      live.add(id);
      boundary('after start ' + id);
    },
  };
  return { client, calls, live };
}

test('restart before and after each stop/start effect, inspection and rollback response', async () => {
  const run = async (failAt: number) => {
    const { client, calls, live } = faultRuntime(failAt);
    let persisted: Transfer | undefined;
    const journal = {
      save: (state: Transfer) => { persisted = structuredClone(state); },
      clear: () => { persisted = undefined; }, eligible: () => true,
    };
    const h = new StorageHandoff(journal);
    try {
      await h.release(client, [{ containerId: 'old', state: 'active' }], new Set(['db']));
      await h.start(client, 'new');
      await h.restore(client);
    } catch (e) {
      expect((e as Error).message).toBe('injected');
      if (persisted) await new StorageHandoff(journal, persisted).restore(client);
    }
    expect([...live]).toEqual(['old']);
    expect(persisted).toBeUndefined();
    return calls.length;
  };
  const boundaries = await run(-1);
  expect(boundaries).toBeGreaterThan(10);
  for (let at = 1; at <= boundaries; at++) await run(at);
});

test('ambiguous absence, unknown state and unconfirmed stop cannot release a writer', async () => {
  for (const reason of ['404', 'timeout', 'removing', 'still running', 'wrong id', 'missing mounts']) {
    const { client, live } = faultRuntime();
    const original = client.getContainer;
    client.getContainer = async id => {
      if (reason === '404') throw new PodmanApiError(404, 'page not found', '');
      if (reason === 'timeout') throw new Error('timeout');
      const row = await original(id);
      if (reason === 'removing') Object.assign(row.State, { Running: false, Status: 'removing' });
      if (reason === 'missing mounts') Object.assign(row, { Mounts: undefined });
      if (reason === 'wrong id') row.Id = 'different';
      return row;
    };
    client.stopContainer = async () => {};
    await expect(new StorageHandoff().release(client, [{ containerId: 'old', state: 'active' }], new Set(['db']))).rejects.toThrow();
    expect([...live]).toEqual(['old']);
  }
});

test('durable interrupted handoff fences mutations, survives failure and obeys current roles and overrides', async () => {
  const workerId = crypto.randomUUID(), appId = crypto.randomUUID(), now = new Date();
  const worker = db.insert(workers).values({ id: workerId, name: workerId, hostname: 'local.invalid',
    sshUser: 'test', podmanApiUrl: 'http://127.0.0.1:1', createdAt: now }).returning().get();
  const get = () => db.select().from(writerTransfers).where(eq(writerTransfers.workerId, workerId)).get();
  try {
    db.insert(applications).values({ id: appId, workerId, name: appId, manifest: 'nginx', createdAt: now, updatedAt: now }).run();
    const [old, next] = db.insert(containers).values(['old','new'].map((id, index) => ({
      id: crypto.randomUUID(), applicationId: appId, workerId, name: id, containerId: id, image: 'db',
      state: index ? 'pending' as const : 'active' as const, status: 'running', createdAt: now, updatedAt: now,
    }))).returning().all();
    const journal = transferJournal(workerId, appId);
    const { client, live } = faultRuntime();
    const h = new StorageHandoff(journal);
    await h.release(client, [old], new Set(['db']));
    expect(get()?.previous).toEqual(['old']);
    await h.start(client, 'new');
    expect(get()?.candidates).toEqual(['new']);
    await expect(withLock(workerDeployLock(workerId), { operation: 'delete' }, async () => {})).rejects.toThrow('recovery');
    const report = await reconcileWorker(worker, { observedEpoch: workerMutationEpoch(workerId), observed: [], damagedVolume: 'lost' });
    expect(report.clean).toBe(false);
    expect(report.correctable).toEqual([]);
    expect(report.drift.filter(d => d.appId === null).map(d => d.kind).sort()).toEqual(['recovery-required','storage-damaged']);
    const snapshot = { observedEpoch: workerMutationEpoch(workerId), observed: [] };
    expect((await reconcileWorker(worker, snapshot)).drift.some(d => d.kind === 'storage-damaged')).toBe(true);
    expect((await reconcileWorker(worker, { ...snapshot, damagedVolume: null })).drift.some(d => d.kind === 'storage-damaged')).toBe(false);
    await expect(recoverTransfer({ ...client, async stopContainer() { throw new Error('offline'); } }, get()!)).rejects.toThrow('offline');
    expect(get()).toBeDefined();
    await recoverTransfer(client, get()!);
    expect([...live]).toEqual(['old']);
    expect(get()).toBeUndefined();

    const saved = { previous: ['old'], candidates: ['new'] };
    journal.save(saved);
    live.clear(); live.add('new');
    db.update(containers).set({ state: 'draining' }).where(eq(containers.id, old.id)).run();
    db.update(containers).set({ state: 'active' }).where(eq(containers.id, next.id)).run();
    await recoverTransfer(client, get()!);
    expect([...live]).toEqual(['new']);
    expect(get()).toBeUndefined();

    journal.save(saved);
    db.update(containers).set({ state: 'active', desiredStatus: 'stopped' }).where(eq(containers.id, old.id)).run();
    await expect(recoverTransfer(client, get()!)).rejects.toThrow('identities');
    db.update(containers).set({ state: 'draining' }).where(eq(containers.id, next.id)).run();
    await recoverTransfer(client, get()!);
    expect([...live]).toEqual([]);
    expect(get()).toBeUndefined();
    journal.save(saved);
    db.delete(containers).where(eq(containers.id, next.id)).run();
    live.add('new');
    await expect(recoverTransfer(client, get()!)).rejects.toThrow('Untracked');
    expect([...live]).toEqual(['new']);
    expect(get()).toBeDefined();
  } finally {
    db.delete(writerTransfers).where(eq(writerTransfers.workerId, workerId)).run();
    db.delete(reconcileReports).where(eq(reconcileReports.workerId, workerId)).run();
    db.delete(containers).where(eq(containers.applicationId, appId)).run();
    db.delete(applications).where(eq(applications.id, appId)).run();
    db.delete(workers).where(eq(workers.id, workerId)).run();
  }
});

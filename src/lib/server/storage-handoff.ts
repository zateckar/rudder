import type { ContainerInspect } from './podman';
import { PodmanApiError } from './podman';

import { runtimeEvidence } from './resource-lifecycle';

export type Transfer = { previous: string[]; candidates: string[] };
export type TransferJournal = {
  save: (transfer: Transfer) => void;
  clear: () => void;
  eligible: (id: string) => boolean;
};

export type Runtime = {
  getContainer(id: string): Promise<ContainerInspect>;
  stopContainer(id: string): Promise<void>;
  startContainer(id: string): Promise<void>;
};

type Row = { containerId: string; state: string | null };

export function writableBinds(binds: string[]) {
  const sources = new Set<string>();
  for (const bind of binds) {
    const [source, , mode] = bind.split(':');
    if (source && !mode?.split(',').includes('ro')) sources.add(source);
  }
  return sources;
}

export function writableSources(inspect: ContainerInspect): string[] {
  if (!Array.isArray(inspect.Mounts) && !Array.isArray(inspect.HostConfig?.Binds)) {
    throw new Error('Unconfirmed writer mounts');
  }
  const sources = writableBinds(inspect.HostConfig?.Binds ?? []);
  for (const mount of inspect.Mounts ?? []) {
    if (mount.Type !== 'volume' && mount.Type !== 'bind') continue;
    const source = mount.Type === 'volume' ? mount.Name : mount.Source;
    if (source && mount.RW !== false && !mount.Mode?.split(',').includes('ro')) sources.add(source);
  }
  return [...sources];
}

async function inspectWriter(client: Runtime, id: string) {
  try {
    const inspect = await client.getContainer(id);
    if (!inspect.State || inspect.Id !== id) throw new Error('Unconfirmed container identity');
    const evidence = runtimeEvidence(inspect.State);
    if (evidence === 'unknown') throw new Error('Unconfirmed writer state');
    return { inspect, evidence };
  } catch (error) {
    if (error instanceof PodmanApiError && error.isMissingContainer()) return null;
    throw error;
  }
}

async function stopAndConfirm(client: Runtime, id: string) {
  await client.stopContainer(id);
  if ((await inspectWriter(client, id))?.evidence === 'writer') {
    throw new Error('The previous writer is still running');
  }
}

/** A transfer is recorded before every ambiguous remote effect. Retain the
 * evidence until all compensating effects succeed or cutover wins. */
export class StorageHandoff {
  readonly stopped = new Set<string>();
  private resume = new Set<string>();
  private attempted = new Set<string>();

  constructor(private journal?: TransferJournal, saved?: Transfer) {
    for (const id of saved?.previous ?? []) this.resume.add(id);
    for (const id of saved?.candidates ?? []) this.attempted.add(id);
  }

  private checkpoint() {
    if (this.resume.size) this.journal?.save({ previous: [...this.resume], candidates: [...this.attempted] });
  }

  finish() {
    if (this.resume.size) this.journal?.clear();
    this.resume.clear();
    this.attempted.clear();
  }

  async release(client: Runtime, rows: Row[], sources: Set<string>) {
    if (!sources.size) return;
    for (const { containerId: id, state } of rows) {
      const current = await inspectWriter(client, id);
      if (current?.evidence !== 'writer') continue;
      if (!writableSources(current.inspect).some(source => sources.has(source))) continue;
      if (state === 'active') this.resume.add(id);
      this.checkpoint();
      await stopAndConfirm(client, id);
      this.stopped.add(id);
    }
  }

  async start(client: Runtime, id: string) {
    this.attempted.add(id);
    this.checkpoint();
    await client.startContainer(id);
  }

  async restore(client: Runtime) {
    if (!this.stopped.size && !this.resume.size) return;
    for (const id of this.attempted) {
      if ((await inspectWriter(client, id))?.evidence === 'writer') await stopAndConfirm(client, id);
    }
    for (const id of this.resume) {
      if (this.journal && !this.journal.eligible(id)) continue;
      const current = await inspectWriter(client, id);
      if (!current) throw new Error('Previous writer is missing. Inspect storage before redeploying.');
      if (current.evidence === 'idle') {
        await client.startContainer(id);
        if ((await inspectWriter(client, id))?.inspect.State.Running !== true) {
          throw new Error('Previous writer did not resume');
        }
      }
    }
    this.finish();
    this.stopped.clear();
  }
}

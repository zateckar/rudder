import type { ContainerInspect } from './podman';
import { PodmanApiError } from './podman';

type Runtime = {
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
  const sources = writableBinds(inspect.HostConfig?.Binds ?? []);
  for (const mount of inspect.Mounts ?? []) {
    if (mount.Type !== 'volume' && mount.Type !== 'bind') continue;
    const source = mount.Type === 'volume' ? mount.Name : mount.Source;
    if (source && mount.RW !== false && !mount.Mode?.split(',').includes('ro')) sources.add(source);
  }
  return [...sources];
}

async function running(client: Runtime, id: string) {
  try {
    const inspect = await client.getContainer(id);
    return inspect.State.Running || inspect.State.Status === 'restarting' ? inspect : null;
  } catch (error) {
    if (error instanceof PodmanApiError && error.status === 404) return null;
    throw error;
  }
}

/** A generation may have exclusive writers (SQLite, for example). Only stop
 * live writers sharing a source with the candidate. Keep old containers for
 * recovery and never restart an inactive generation or a manually stopped row. */
export class StorageHandoff {
  readonly stopped = new Set<string>();
  private resume = new Set<string>();
  private attempted = new Set<string>();

  async release(client: Runtime, rows: Row[], sources: Set<string>) {
    if (!sources.size) return;
    for (const { containerId: id, state } of rows) {
      const current = await running(client, id);
      if (!current || !writableSources(current).some(source => sources.has(source))) continue;
      if (state === 'active') this.resume.add(id);
      await client.stopContainer(id);
      this.stopped.add(id);
    }
  }

  async start(client: Runtime, id: string) {
    // A lost response can mean a successful start.
    this.attempted.add(id);
    await client.startContainer(id);
  }

  async restore(client: Runtime) {
    if (!this.stopped.size && !this.resume.size) return;
    // Fail closed if a candidate might still own a database lock.
    for (const id of this.attempted) {
      if (await running(client, id)) await client.stopContainer(id);
    }
    for (const id of this.resume) {
      if (!(await running(client, id))) await client.startContainer(id);
    }
    this.resume.clear();
    this.stopped.clear();
  }
}

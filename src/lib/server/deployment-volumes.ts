/** Authorize storage before a deploy can remove or create containers. */
import { db } from '#lib/db/index.ts';
import { applications, containers, teams, volumes, workers } from '#lib/db/schema.ts';
import { and, eq, inArray } from 'drizzle-orm';
import { AuthorizationError } from './auth';
import { desiredState } from './reconcile';
import { realizeMounts } from './mounts';
import { volumeOwnerApp8 } from './volumes';
import type { DeploymentPlan } from './deploy/plan';
import type { Container, ContainerInspect, PodmanVolume } from './podman';

type Application = typeof applications.$inferSelect;
type Worker = typeof workers.$inferSelect;
type RegistryVolume = typeof volumes.$inferSelect;
export interface VolumeAccessSource {
  listContainers(all?: boolean): Promise<Container[]>;
  getContainer(id: string): Promise<ContainerInspect>;
  listVolumes(): Promise<PodmanVolume[]>;
}

function registryIds(raw: string | null): string[] {
  try {
    const mounts = JSON.parse(raw ?? '[]');
    return Array.isArray(mounts)
      ? mounts.flatMap((m) => typeof m?.volumeId === 'string' ? [m.volumeId] : [])
      : [];
  } catch { return []; }
}

export function namedVolumeMounts(inspect: ContainerInspect): Set<string> {
  const names = new Set<string>();
  for (const mount of inspect.Mounts ?? []) {
    if (mount.Type === 'volume' && mount.Name) names.add(mount.Name);
  }
  // Older Docker-compatible inspect responses report named mounts only here.
  for (const bind of inspect.HostConfig?.Binds ?? []) {
    const name = bind.split(':')[0];
    if (/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(name)) names.add(name);
  }
  return names;
}

/** Whoever would mount the volumes: an application, or a team about to create one. */
export interface VolumeClaimant {
  appId: string | null;
  teamId: string | null;
}

/** What the worker holds and which of its containers mount which names. */
export interface WorkerVolumeEvidence {
  present: Set<string>;
  identities?: Map<string, PodmanVolume>;
  observed: { id: string; names: Set<string> }[];
}

export async function inspectWorkerVolumes(source: VolumeAccessSource): Promise<WorkerVolumeEvidence> {
  try {
    const volumes = await source.listVolumes();
    const identities = new Map(volumes.map(v => [v.name, v]));
    if (identities.size !== volumes.length) throw new Error('Ambiguous volume inventory');
    const present = new Set(identities.keys());
    const observed: WorkerVolumeEvidence['observed'] = [];
    for (const live of await source.listContainers(true)) {
      const inspect = await source.getContainer(live.Id);
      if (!live.Id || inspect.Id !== live.Id ||
          (!Array.isArray(inspect.Mounts) && !Array.isArray(inspect.HostConfig?.Binds))) {
        throw new Error('Unconfirmed container identity or mounts');
      }
      observed.push({ id: live.Id, names: namedVolumeMounts(inspect) });
    }
    return { present, observed, identities };
  } catch {
    throw new AuthorizationError('Could not verify volume ownership on the worker. Retry when its container and volume APIs are available.', 502);
  }
}

/**
 * Record only worker-confirmed mounts on a concrete active container. Never
 * derive ownership from labels, editable manifests or a name seen in history.
 * Called under the worker lock. A new container ID needs a fresh observation.
 */
export async function rememberVolumeMounts(
  source: VolumeAccessSource, workerId: string,
  rows: { container: typeof containers.$inferSelect; app: Application | null }[],
) {
  let inventory: PodmanVolume[] | undefined;
  for (const { container: row, app } of rows) {
    if (!app || app.workerId !== workerId || row.workerId !== workerId || row.applicationId !== app.id ||
        row.state !== 'active' || row.status === 'missing' || row.volumeEvidence?.containerId === row.containerId) continue;
    try {
      const inspect = await source.getContainer(row.containerId);
      if (inspect.Id !== row.containerId || !Array.isArray(inspect.Mounts)) continue;
      const names = new Set(inspect.Mounts.flatMap(m =>
        m.Type === 'volume' && m.Name && !volumeOwnerApp8(m.Name) ? [m.Name] : []));
      if (names.size) inventory ??= await source.listVolumes();
      const mounts = (inventory ?? []).flatMap(({ name, createdAt, mountpoint }) =>
        names.has(name) && createdAt && Number.isFinite(Date.parse(createdAt)) &&
        mountpoint === `/var/lib/containers/storage/volumes/${name}/_data`
          ? [{ name, createdAt, mountpoint }] : []);
      if (mounts.length !== names.size || new Set(mounts.map(m => m.name)).size !== names.size) continue;
      db.update(containers).set({ volumeEvidence: {
        applicationId: app.id, teamId: app.teamId, workerId, containerId: row.containerId, mounts,
      } }).where(and(eq(containers.id, row.id), eq(containers.containerId, row.containerId),
        eq(containers.applicationId, app.id), eq(containers.workerId, workerId), eq(containers.state, 'active'))).run();
    } catch {
      // Retry at the next policy sync. Do not block boot policy synchronization.
      console.warn('[volumes] Could not record mounts for', row.id);
    }
  }
}

/** Every recorded application on the worker and the registry volumes they reference. */
function readOwnership(worker: Worker): { workerApps: Application[]; registryRows: RegistryVolume[] } {
  const workerApps = db.select().from(applications).where(eq(applications.workerId, worker.id)).all();
  const ids = [...new Set(workerApps.flatMap((a) => registryIds(a.volumes)))];
  const registryRows = ids.length ? db.select().from(volumes).where(inArray(volumes.id, ids)).all() : [];
  return { workerApps, registryRows };
}

/**
 * The bare names in `requested` that `claimant` may not mount, each with the
 * reason, in the order `assertDeploymentVolumeAccess` meets them, so its first
 * entry is the error a deploy reports.
 *
 * Synchronous on purpose: ownership is read in one go after the worker was
 * inspected (see the caller).
 */
function volumeRefusals(
  claimant: VolumeClaimant,
  worker: Worker,
  requested: Set<string>,
  evidence: WorkerVolumeEvidence,
  workerApps: Application[],
  registryRows: RegistryVolume[],
  shared = new Set<string>(),
  recovered = new Set<string>(),
): Map<string, string> {
  const refused = new Map<string, string>();
  const refuse = (name: string, reason: string) => { if (!refused.has(name)) refused.set(name, reason); };
  const sameOwner = (other: Application) => other.id === claimant.appId ||
    (!!claimant.teamId && other.teamId === claimant.teamId);

  const rows = db.select().from(containers).where(eq(containers.workerId, worker.id)).all();
  const appById = new Map(workerApps.map((a) => [a.id, a]));
  const byId = new Map(rows.map((r) => [r.containerId, r]));
  const attributable = new Set<string>();
  const ownMounts = new Set<string>();
  const neighbours = new Map<string, string>();
  const otherMounts = new Map<string, Set<string>>();
  for (const live of evidence.observed) {
    // Names and application labels alone do not transfer a container's data
    // to a tenant. Adoption records its concrete worker container id.
    const row = byId.get(live.id);
    const owner = row?.applicationId ? appById.get(row.applicationId) : undefined;
    for (const name of requested) {
      if (!live.names.has(name)) continue;
      if (!owner || !sameOwner(owner)) {
        refuse(name, `Volume "${name}" is mounted by a container outside this application's team.`);
        continue;
      }
      attributable.add(name);
      if (owner.id === claimant.appId) ownMounts.add(name);
      else {
        neighbours.set(name, owner.name);
        const ids = otherMounts.get(name) ?? new Set<string>();
        ids.add(owner.id);
        otherMounts.set(name, ids);
      }
    }
  }

  const teamIds = [...new Set(workerApps.flatMap((a) => a.teamId ? [a.teamId] : []))];
  const teamRows = teamIds.length ? db.select().from(teams).where(inArray(teams.id, teamIds)).all() : [];
  const teamById = new Map(teamRows.map((t) => [t.id, t]));
  const volumeRegistry = new Map(registryRows.map((v) => [v.id, { name: v.name, containerPath: v.containerPath }]));
  for (const other of workerApps) {
    if (other.id === claimant.appId) continue;
    let declared: Set<string>;
    try {
      const desired = desiredState({ app: other, worker, team: teamById.get(other.teamId ?? ''), volumeRegistry });
      // An existing owner may keep its private declaration when a peer
      // explicitly joined. Two pre-existing implicit mounts need a decision.
      for (const c of desired.containers) {
        for (const m of c.planned.mounts) {
          if (m.kind === 'volume' && m.shared) otherMounts.get(m.name)?.delete(other.id);
        }
      }
      declared = new Set(desired.containers.flatMap((c) => c.planned.mounts.flatMap((m) => m.kind === 'volume' ? [m.name] : [])));
    } catch {
      // A broken manifest cannot erase ownership: live mounts are checked above.
      continue;
    }
    for (const name of requested) {
      if (sameOwner(other)) {
        if (declared.has(name)) neighbours.set(name, other.name);
        continue;
      }
      // Saving a manifest cannot take ownership away from an existing mount.
      if (!attributable.has(name) && declared.has(name)) refuse(name, `Volume "${name}" is reserved by another application team. Use an application-scoped volume.`);
    }
  }

  // A missing active row may reclaim only the identical, now detached volume.
  // Never authorize a different application (even a teammate) from this record.
  for (const row of rows) {
    const proof = row.volumeEvidence;
    if (!claimant.appId || row.applicationId !== claimant.appId || row.state !== 'active' ||
        !proof || proof.applicationId !== claimant.appId ||
        proof.workerId !== worker.id || proof.containerId !== row.containerId || proof.teamId !== claimant.teamId ||
        evidence.observed.some(live => live.id === row.containerId)) continue;
    for (const mount of proof.mounts) {
      if (!requested.has(mount.name) || evidence.observed.some(live => live.names.has(mount.name))) continue;
      const volume = evidence.identities?.get(mount.name);
      if (!volume || volume.createdAt !== mount.createdAt || volume.mountpoint !== mount.mountpoint) {
        refuse(mount.name, `Volume "${mount.name}" is missing or has changed identity. Verify its data before recovery.`);
      } else if (row.status === 'missing' && !neighbours.has(mount.name)) recovered.add(mount.name);
    }
  }

  for (const name of requested) {
    // A competing declaration cannot lock an existing owner out of its data.
    // The candidate picker previews an explicit opt-in, not an ordinary mount.
    const soleOwner = ownMounts.has(name) && !otherMounts.get(name)?.size;
    if (claimant.appId && neighbours.has(name) && !soleOwner && !shared.has(name)) {
      refuse(name, `Volume "${name}" is already used or declared by "${neighbours.get(name)}". Choose a unique name or explicitly share the data using external: true in Compose, the rudder.dev/shared-volumes annotation in Kubernetes, or shared: true on a single-container named mount.`);
    }
    if (evidence.present.has(name) && !attributable.has(name) && !recovered.has(name)) {
      refuse(name, `Volume "${name}" already exists on the worker without an attributable application mount. Adopt its container or recover it into an application-scoped volume before deploying.`);
    }
  }
  return refused;
}

/**
 * Which of `names` a new application of `teamId` could mount on `worker` today,
 * by the same rules a deploy enforces: name → reason it would be refused, or
 * null. Advisory — it takes no lock, and the deploy decides again.
 *
 * Throws the 502 `AuthorizationError` when the worker cannot be inspected.
 */
export async function bareVolumeAccessForTeam(
  teamId: string,
  worker: Worker,
  names: string[],
  source: VolumeAccessSource,
): Promise<Map<string, string | null>> {
  const requested = new Set(names.filter((n) => !volumeOwnerApp8(n)));
  const result = new Map<string, string | null>(names.map((n) => [n, null]));
  if (requested.size === 0) return result;
  const evidence = await inspectWorkerVolumes(source);
  const { workerApps, registryRows } = readOwnership(worker);
  const refused = volumeRefusals({ appId: null, teamId }, worker, requested, evidence, workerApps, registryRows);
  for (const [name, reason] of refused) result.set(name, reason);
  return result;
}

/**
 * Physical names are preserved, including adopted bare volumes. A declaration
 * reserves a new name, but cannot establish ownership of existing worker data.
 * That requires a recorded mount with matching worker identity. Unproven
 * bare volumes fail closed; operators can adopt their existing container or
 * recover the data into an application-scoped volume.
 *
 * Caller holds workerDeployLock throughout validation and execution. This
 * serializes two tenants attempting the same previously absent bare name.
 */
export async function assertDeploymentVolumeAccess(
  app: Application,
  worker: Worker,
  plan: DeploymentPlan,
  source: VolumeAccessSource,
  saved: Pick<Application, 'manifest' | 'volumes'> = app,
): Promise<PodmanVolume[]> {
  for (const container of plan.containers) realizeMounts(container.mounts, { owner: app.id });
  const requested = new Set(plan.containers.flatMap((c) => c.mounts.flatMap((m) =>
    m.kind === 'volume' && !volumeOwnerApp8(m.name) ? [m.name] : [],
  )));
  const evidence: WorkerVolumeEvidence = requested.size
    ? await inspectWorkerVolumes(source)
    : { present: new Set(), observed: [] };

  // Worker inspection yields to concurrent application edits. Read all current
  // ownership together synchronously afterward; old team membership must never
  // authorize a newly transferred application or mount registry entry.
  const { workerApps, registryRows } = readOwnership(worker);
  const current = workerApps.find((a) => a.id === app.id);
  if (!current || current.teamId !== app.teamId || current.workerId !== app.workerId ||
      current.manifest !== saved.manifest || current.volumes !== saved.volumes || current.type !== app.type) {
    throw new AuthorizationError('Application storage configuration changed during verification. Retry the deployment.', 409);
  }
  const registry = new Map(registryRows.map((v) => [v.id, v]));
  for (const id of registryIds(app.volumes)) {
    const volume = registry.get(id);
    if (!volume || (volume.teamId && volume.teamId !== app.teamId) || (volume.workerId && volume.workerId !== worker.id)) {
      throw new AuthorizationError('A referenced volume is unavailable to this application team or worker.', 409);
    }
  }
  if (requested.size === 0) return [];

  const shared = new Set(plan.containers.flatMap((c) => c.mounts.flatMap((m) =>
    m.kind === 'volume' && m.shared ? [m.name] : [],
  )));
  const recovered = new Set<string>();
  const [first] = volumeRefusals({ appId: app.id, teamId: app.teamId }, worker, requested, evidence, workerApps, registryRows, shared, recovered).values();
  if (first) throw new AuthorizationError(first, 409);
  return [...recovered].map(name => evidence.identities!.get(name)!);
}

import { storageEvidence, damagedVolume } from './resource-lifecycle';
import { AuthorizationError } from './auth';
import { env } from './env';
import type { PodmanClient, PodmanVolume } from './podman';
import { HELPER_ROLE, MANAGED_LABEL, ROLE_LABEL, APP_ID_LABEL } from './reconcile';
import { namedVolumeMounts } from './deployment-volumes';

type Reader = Pick<PodmanClient, 'listVolumes' | 'volumeUsage' | 'listContainers' | 'getContainer'
  | 'createContainer' | 'startContainer' | 'waitContainer' | 'getContainerLogs' | 'removeContainer'>;

const ROOT = '/var/lib/containers/storage/volumes';

// Never mount named volumes for inspection. Podman may create them on demand.
// Only accept the standard local store and pass names as arguments, never shell text.
const MEASURE = `
[ -r /store ] && [ -x /store ] || exit 1
for name do
  dir="/store/$name"
  if [ -L "$dir" ] || [ -L "$dir/_data" ]; then continue; fi
  if [ -d "$dir" ] && [ ! -x "$dir" ]; then continue; fi
  if [ ! -d "$dir/_data" ]; then
    echo "$name missing"
  elif result=$(timeout 3 du -skx "$dir/_data" 2>/dev/null); then
    echo "$name \${result%%[[:space:]]*}"
  fi
done`;

// Existence checks must not traverse a large data set or mount it by name.
const PROBE = `
[ -r /store ] && [ -x /store ] || exit 1
for name do
  dir="/store/$name"
  if [ -L "$dir" ] || [ -L "$dir/_data" ]; then continue; fi
  if [ -d "$dir" ] && [ ! -x "$dir" ]; then continue; fi
  if [ -d "$dir/_data" ]; then echo "$name 0"; else echo "$name missing"; fi
done`;

/** No source is mounted by name during preflight. If accounting fails because
 * of another broken disk, check just the requested paths in the read-only store. */
export async function verifyStorage(client: Reader, requested: Set<string>, required = requested) {
  if (!requested.size) return;
  const listed = (await client.listVolumes()).filter(v => requested.has(v.name));
  const present = new Set(listed.map(v => v.name));
  const broken = new Set<string>();
  const verified = new Map<string, number>();
  if (listed.length) {
    try {
      for (const [name, size] of await client.volumeUsage()) {
        if (Number.isFinite(size) && size >= 0) verified.set(name, size);
      }
    } catch (error) {
      const bad = damagedVolume(error);
      if (bad) broken.add(bad);
    }
    const unresolved = listed.filter(v => !verified.has(v.name) && !broken.has(v.name));
    if (unresolved.length) {
      try { await measure(client, unresolved, verified, broken, true); }
      catch { /* No positive evidence. Fail closed below. */ }
    }
  }
  for (const name of requested) {
    const evidence = storageEvidence(required.has(name), present.has(name),
      broken.has(name) ? false : verified.has(name) ? true : null);
    if (evidence === 'available' || evidence === 'new') continue;
    throw new AuthorizationError(`Volume "${name}" is ${evidence}. Verify its data before starting a replacement.`,
      evidence === 'unknown' ? 502 : 409);
  }
}

async function measure(client: Reader, volumes: PodmanVolume[], usage: Map<string, number>, broken: Set<string>, probe = false) {
  const local = new Set(volumes.filter(v => /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(v.name)
    && v.mountpoint === `${ROOT}/${v.name}/_data`).map(v => v.name));
  if (!local.size) return;
  const { Id } = await client.createContainer({
    name: `rudder-volhelper-${crypto.randomUUID().slice(0, 12)}`,
    image: env.VOLUME_TOOL_IMAGE, networkMode: 'none', restartPolicy: 'no',
    binds: [`${ROOT}:/store:ro`],
    entrypoint: ['sh', '-c'], command: [probe ? PROBE : MEASURE, 'measure', ...local],
    labels: { [MANAGED_LABEL]: 'true', [ROLE_LABEL]: HELPER_ROLE },
  });
  try {
    await client.startContainer(Id);
    // Keep completed results when a later directory exceeds the total budget.
    await client.waitContainer(Id, 15_000).catch(() => undefined);
    const logs = await client.getContainerLogs(Id, { stdout: true });
    for (const line of logs.split(/\r?\n/)) {
      const [name, result] = line.trim().split(' ');
      if (!local.has(name)) continue;
      if (result === 'missing') broken.add(name);
      else if (/^\d+$/.test(result) && Number.isSafeInteger(Number(result) * 1024)) {
        usage.set(name, Number(result) * 1024);
      }
    }
  } finally {
    await client.removeContainer(Id, true).catch(e => console.warn('Volume inspection cleanup failed', e));
  }
}

// Podman metadata can survive the removal of the backing directory. Inspect
// the parent read-only, before a named mount could initialize empty storage.
export async function verifyDetachedVolumes(client: Reader, volumes: PodmanVolume[]) {
  const usage = new Map<string, number>();
  const broken = new Set<string>();
  await measure(client, volumes, usage, broken);
  for (const { name } of volumes) {
    if (!usage.has(name) || broken.has(name)) throw new Error(`Cannot verify backing storage for "${name}".`);
  }
}

async function activeMounts(client: Reader, owners: Map<string, string>) {
  const active = new Map<string, Set<string>>();
  const list = (await client.listContainers(true)).filter(c =>
    ['running', 'paused', 'restarting', 'stopping'].includes(c.State) && c.Labels?.[ROLE_LABEL] !== HELPER_ROLE);
  for (let i = 0; i < list.length; i += 5) {
    await Promise.all(list.slice(i, i + 5).map(async c => {
      const inspect = await client.getContainer(c.Id);
      const owner = owners.get(c.Id) ?? c.Labels?.[APP_ID_LABEL] ?? '';
      for (const name of namedVolumeMounts(inspect)) {
        const ids = active.get(name) ?? new Set<string>();
        ids.add(owner);
        active.set(name, ids);
      }
    }));
  }
  return active;
}

// Page loads, application detail and the volume picker can overlap. A worker
// needs only one measurement helper at a time. Never reuse completed results.
const measuring = new WeakMap<Reader, Promise<{ usage: Map<string, number>; broken: Set<string> }>>();

function individualUsage(client: Reader, volumes: PodmanVolume[]) {
  const running = measuring.get(client);
  if (running) return running;
  const usage = new Map<string, number>();
  const broken = new Set<string>();
  const pending = measure(client, volumes, usage, broken)
    .then(() => ({ usage, broken }))
    .finally(() => measuring.delete(client));
  measuring.set(client, pending);
  return pending;
}

export async function readInventory(client: Reader, sizes: boolean, owners = new Map<string, string>()) {
  const volumes = await client.listVolumes();
  const broken = new Set<string>();
  if (!sizes) return { volumes, usage: null, broken };
  const mounts = activeMounts(client, owners).catch(() => null);
  let usage: Map<string, number>;
  let fallback = false;
  try {
    usage = await client.volumeUsage();
  } catch (error) {
    fallback = true;
    usage = new Map();
    const message = String(error);
    for (const v of volumes) {
      if (v.mountpoint && message.includes(`${v.mountpoint}: no such file or directory`)) broken.add(v.name);
    }
    try {
      const individual = await individualUsage(client, volumes);
      for (const v of volumes) {
        const bytes = individual.usage.get(v.name);
        if (individual.broken.has(v.name)) broken.add(v.name);
        if (bytes !== undefined && !broken.has(v.name)) usage.set(v.name, bytes);
      }
    } catch (e) {
      console.warn('Individual volume measurements unavailable', e);
    }
  }
  return { volumes, usage, broken, fallback, active: await mounts };
}

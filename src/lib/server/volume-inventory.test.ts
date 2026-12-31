import { expect, test } from 'bun:test';
import { damagedVolume } from './resource-lifecycle';
import { readInventory, verifyDetachedVolumes, verifyStorage } from './volume-inventory';
import type { Container, ContainerInspect } from './podman';

const root = '/var/lib/containers/storage/volumes';
function fixture() {
  const events: string[] = [];
  const client = {
    listVolumes: async () => ['rustfs_data_0', 'monitor-data', 'empty', 'slow', '../escape'].map(name =>
      ({ name, labels: {}, createdAt: null, mountpoint: `${root}/${name}/_data` })),
    volumeUsage: async (): Promise<Map<string, number>> => {
      throw new Error(`lstat ${root}/rustfs_data_0/_data: no such file or directory`);
    },
    listContainers: async () => [{ Id: 'monitor', State: 'running' }, { Id: 'old', State: 'exited' }] as Container[],
    getContainer: async (id: string) => {
      events.push(id);
      return { Mounts: [{ Type: 'volume', Name: 'monitor-data' }] } as ContainerInspect;
    },
    createContainer: async (config: { binds?: string[]; command?: string[]; networkMode?: string }) => {
      events.push('created');
      expect(config.binds).toEqual([`${root}:/store:ro`]);
      expect(config.networkMode).toBe('none');
      expect(config.command).not.toContain('../escape');
      return { Id: 'helper', Warnings: [] };
    },
    startContainer: async () => {},
    waitContainer: async () => 0,
    getContainerLogs: async () => 'rustfs_data_0 missing\nmonitor-data 4324\nempty 0\nunlisted 45\nslow invalid\n',
    removeContainer: async () => { events.push('removed'); },
  };
  return { client, events };
}

test('one dangling entry preserves the inventory, active mounts and individual size results', async () => {
  const { client, events } = fixture();
  const result = await readInventory(client, true, new Map([['monitor', 'app-id']]));
  expect(result.volumes).toHaveLength(5);
  expect(result.active?.get('monitor-data')).toEqual(new Set(['app-id']));
  expect(result.broken).toEqual(new Set(['rustfs_data_0']));
  expect(result.usage).toEqual(new Map([['monitor-data', 4324 * 1024], ['empty', 0]]));
  expect(events).not.toContain('old');
  expect(events).toContain('removed');
});

test('failed measurement and mount inspection leave sizes and activity unknown, retaining Podman error evidence', async () => {
  const { client, events } = fixture();
  client.getContainer = async () => { throw new Error('gone'); };
  client.startContainer = async () => { throw new Error('start failed'); };
  const result = await readInventory(client, true);
  expect(result.volumes).toHaveLength(5);
  expect(result.active).toBeNull();
  expect(result.usage?.size).toBe(0);
  expect(result.broken.has('rustfs_data_0')).toBe(true);
  expect(events).toContain('removed');
});

test('overlapping reads share a helper and preserve earlier measurements on timeout', async () => {
  const { client, events } = fixture();
  client.waitContainer = async () => { throw new Error('timeout'); };
  const results = await Promise.all([readInventory(client, true), readInventory(client, true)]);
  for (const result of results) expect(result.usage?.get('monitor-data')).toBe(4324 * 1024);
  expect(events.filter(e => e === 'created')).toHaveLength(1);
  expect(events.filter(e => e === 'removed')).toHaveLength(1);
});

test('normal usage and operations needing only the inventory never create helpers', async () => {
  const { client, events } = fixture();
  expect((await readInventory(client, false)).usage).toBeNull();
  expect(events).toEqual([]);
  client.volumeUsage = async () => new Map([['monitor-data', 99]]);
  expect((await readInventory(client, true)).usage?.get('monitor-data')).toBe(99);
  expect(events).toEqual(['monitor']);
});

test('detached storage recovery requires positive directory evidence for every volume', async () => {
  const { client } = fixture();
  const [missing, present, empty, unverified] = await client.listVolumes();
  await verifyDetachedVolumes(client, [present, empty]);
  for (const bad of [missing, unverified]) {
    await expect(verifyDetachedVolumes(client, [present, bad])).rejects.toThrow('Cannot verify backing storage');
  }
});

test('preflight permits initial implicit creation but never silently replaces known storage', async () => {
  const { client, events } = fixture();
  const names = new Set(['lost']);
  await verifyStorage(client, names, new Set());
  await expect(verifyStorage(client, names)).rejects.toThrow('missing');
  expect(events).toEqual([]);
});

test('damage is isolated by exact path and unknown evidence blocks replacement', async () => {
  const { client, events } = fixture();
  const error = new Error(`lstat ${root}/rustfs_data_0/_data: no such file or directory`);
  expect(damagedVolume(error)).toBe('rustfs_data_0');
  expect(damagedVolume(new Error('no such file or directory'))).toBeUndefined();
  await expect(verifyStorage(client, new Set(['rustfs_data_0']))).rejects.toThrow('damaged');
  await verifyStorage(client, new Set(['monitor-data']));
  await expect(verifyStorage(client, new Set(['slow']))).rejects.toThrow('unknown');
  expect(events.filter(e => e === 'removed')).toHaveLength(2);
});

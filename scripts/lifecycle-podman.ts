import assert from 'node:assert/strict';
import { StorageHandoff } from '../src/lib/server/storage-handoff';
import { damagedVolume } from '../src/lib/server/resource-lifecycle';
import { PodmanApiError, type ContainerInspect } from '../src/lib/server/podman';

const [, , unix, name, file] = Bun.argv;
assert(process.env.RUDDER_ISOLATED_LIFECYCLE === '1' && name.startsWith('rudder-lifecycle-'));
async function request(path: string, method = 'GET') {
  const response = await fetch('http://localhost/containers/' + path, { unix, method, signal: AbortSignal.timeout(15000) });
  assert(response.ok, path + ' failed ' + response.status);
  return response;
}
const runtime = {
  async getContainer(id: string) { return await (await request(id + '/json')).json() as ContainerInspect; },
  async startContainer(id: string) { await request(id + '/start', 'POST'); },
  async stopContainer(id: string) { await request(id + '/stop?t=3', 'POST'); },
};
const old = (await runtime.getContainer(name + '-old')).Id;
const next = (await runtime.getContainer(name + '-new')).Id;
const accounting = await fetch('http://localhost/system/df', { unix, signal: AbortSignal.timeout(15000) });
assert.equal(accounting.status, 500);
assert.equal(damagedVolume(PodmanApiError.fromResponse(accounting.status, await accounting.text())), name + '-detached');
const handoff = new StorageHandoff();
await handoff.release(runtime, [{ containerId: old, state: 'active' }], new Set([name]));
assert.equal((await runtime.getContainer(old)).State.Running, false);
await handoff.start(runtime, next);
for (let i = 0; i < 50 && (await Bun.file(file).text()) !== 'xx'; i++) await Bun.sleep(100);
assert.equal(await Bun.file(file).text(), 'xx');
await handoff.restore(runtime);
assert.equal((await runtime.getContainer(old)).State.Running, true);
assert.equal((await runtime.getContainer(next)).State.Running, false);
for (let i = 0; i < 50 && (await Bun.file(file).text()) !== 'xxx'; i++) await Bun.sleep(100);

import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateProvisioningScript } from './index';
import { packageForInventory, readRuntimePackage, runtimeArchitecture } from './worker-runtime-package';

const controlPlane = { endpoint: 'https://example.com/routes', appsecEndpoint: 'https://example.com/appsec', token: 'deadbeef' };

test('maps the worker machine names provisioning supports', () => {
  expect(runtimeArchitecture('x86_64\n')).toBe('amd64');
  expect(runtimeArchitecture('aarch64')).toBe('arm64');
  expect(runtimeArchitecture('arm64')).toBe('arm64');
  expect(runtimeArchitecture('armv7l')).toBeUndefined();
  expect(runtimeArchitecture('')).toBeUndefined();
});

test('reads only the requested package and refuses an incomplete build', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rudder-runtime-package-'));
  try {
    expect(await readRuntimePackage('amd64', dir)).toBeUndefined();
    await writeFile(join(dir, 'amd64.tar.gz'), 'amd64 archive');
    await expect(readRuntimePackage('amd64', dir)).rejects.toThrow('Incomplete');
    await writeFile(join(dir, 'arm64.tar.gz'), 'arm64 archive');
    const arm64 = await readRuntimePackage('arm64', dir);
    expect(arm64).toEqual({
      architecture: 'arm64',
      sha256: createHash('sha256').update('arm64 archive').digest('hex'),
      base64: Buffer.from('arm64 archive').toString('base64'),
    });
    const inventory = ['a'.repeat(64) + '  rudder-app-proxy', 'b'.repeat(64) + '  rudder-app-runtime'].join('\n');
    expect(await packageForInventory('aarch64\n' + inventory, dir)).toBe(arm64!);
    await writeFile(join(dir, 'arm64.checksums'), inventory + '\n');
    expect(await packageForInventory('aarch64\n' + inventory, dir)).toBeUndefined();
    expect(await packageForInventory('aarch64\n' + inventory.slice(1), dir)).toBe(arm64!);
    expect(await packageForInventory('aarch64', dir)).toBe(arm64!);
    // Cached: the image's archives cannot change while it runs.
    await rm(join(dir, 'arm64.tar.gz'));
    expect(await readRuntimePackage('arm64', dir)).toBe(arm64!);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the provisioning script embeds only the detected architecture', () => {
  const amd64 = { architecture: 'amd64' as const, sha256: 'a'.repeat(64), base64: 'QU1ENjRQQVlMT0FE' };
  const script = generateProvisioningScript('worker-1', { controlPlane, runtimePackage: amd64 });
  expect(script).toContain(`expected="${'a'.repeat(64)}"`);
  expect(script).toContain('QU1ENjRQQVlMT0FE');
  expect(script).toMatch(/aarch64\|arm64\) arch=arm64; expected=""/);

  const none = generateProvisioningScript('worker-1', { controlPlane });
  expect(none).not.toContain('QU1ENjRQQVlMT0FE');
  expect(none).toContain('No app runtime package was sent');
});

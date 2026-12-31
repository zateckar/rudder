import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';

export type RuntimeArchitecture = 'amd64' | 'arm64';
export const RUNTIME_ARCHITECTURES: readonly RuntimeArchitecture[] = ['amd64', 'arm64'];

export interface RuntimePackage {
  architecture: RuntimeArchitecture;
  sha256: string;
  base64: string;
}

/** Map a worker's `uname -m`. Other machines have no package. */
export function runtimeArchitecture(machine: string): RuntimeArchitecture | undefined {
  switch (machine.trim()) {
    case 'x86_64': return 'amd64';
    case 'aarch64':
    case 'arm64': return 'arm64';
  }
}

// Send the architecture even on an older worker without a release. The
// checksums are meaningful only when both active executables are present.
export const runtimeInventoryCommand = `uname -m
if cd /usr/local/lib/rudder/app-runtime/current 2>/dev/null &&
   test -x rudder-app-proxy && test -x rudder-app-runtime; then
  sha256sum rudder-app-proxy rudder-app-runtime || true
fi`;

export async function packageForInventory(output: string, directory = resolve('worker-assets')) {
  const [machine, ...checksums] = output.trim().split(/\r?\n/);
  const architecture = runtimeArchitecture(machine);
  if (!architecture) return undefined;
  if (checksums.length === 2) {
    try {
      const expected = await readFile(resolve(directory, `${architecture}.checksums`), 'utf8');
      if (expected.trim() === checksums.join('\n')) return undefined;
    } catch (error) {
      // Older packages have no manifest. Transfer and verify as before.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return readRuntimePackage(architecture, directory);
}

async function loadRuntimePackage(directory: string, architecture: RuntimeArchitecture): Promise<RuntimePackage | undefined> {
  const files = RUNTIME_ARCHITECTURES.map(arch => resolve(directory, `${arch}.tar.gz`));
  const sizes = await Promise.all(files.map(async file => {
    try { return (await stat(file)).size; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }));
  if (sizes.every(size => size === undefined)) return undefined;
  if (sizes.some(size => !size)) throw new Error('Incomplete Rudder worker runtime packages');
  const archive = await readFile(files[RUNTIME_ARCHITECTURES.indexOf(architecture)]);
  return {
    architecture,
    sha256: createHash('sha256').update(archive).digest('hex'),
    base64: archive.toString('base64').replace(/.{1,120}/g, '$&\n').trimEnd(),
  };
}

// The archives ship inside the image and never change while it runs.
const loaded = new Map<string, RuntimePackage>();

/**
 * The package for one worker architecture, bundled by the control-plane build
 * under `worker-assets` in the working directory (`/app` in the image). Source
 * installs may omit both archives, which yields `undefined`.
 */
export async function readRuntimePackage(
  architecture: RuntimeArchitecture,
  directory = resolve('worker-assets'),
): Promise<RuntimePackage | undefined> {
  const key = `${directory}\0${architecture}`;
  const cached = loaded.get(key);
  if (cached) return cached;
  const runtimePackage = await loadRuntimePackage(directory, architecture);
  if (runtimePackage) loaded.set(key, runtimePackage);
  return runtimePackage;
}

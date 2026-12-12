import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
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

async function readArchive(directory: string, architecture: RuntimeArchitecture): Promise<Buffer | undefined> {
  try {
    return await readFile(resolve(directory, `${architecture}.tar.gz`));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

async function loadRuntimePackage(directory: string, architecture: RuntimeArchitecture): Promise<RuntimePackage | undefined> {
  const archives = await Promise.all(RUNTIME_ARCHITECTURES.map((arch) => readArchive(directory, arch)));
  if (archives.every((archive) => !archive)) return undefined;
  // The image build always produces both, so one missing means a broken build.
  if (archives.some((archive) => !archive?.length)) throw new Error('Incomplete Rudder worker runtime packages');
  const archive = archives[RUNTIME_ARCHITECTURES.indexOf(architecture)]!;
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

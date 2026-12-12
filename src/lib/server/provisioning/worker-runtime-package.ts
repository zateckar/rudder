import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

export type RuntimePackages = Record<'amd64' | 'arm64', { sha256: string; base64: string }>;

async function readArchive(directory: string, architecture: keyof RuntimePackages): Promise<Buffer | undefined> {
  try {
    return await readFile(resolve(directory, `${architecture}.tar.gz`));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** Read the pair bundled by the control-plane build. Source installs may omit it. */
export async function readRuntimePackages(directory = resolve('worker-assets')): Promise<RuntimePackages | undefined> {
  const [amd64, arm64] = await Promise.all([readArchive(directory, 'amd64'), readArchive(directory, 'arm64')]);
  if (!amd64 && !arm64) return undefined;
  if (!amd64?.length || !arm64?.length) throw new Error('Incomplete Rudder worker runtime packages');
  const encode = (archive: Buffer) => ({
    sha256: createHash('sha256').update(archive).digest('hex'),
    base64: archive.toString('base64').replace(/.{1,120}/g, '$&\n').trimEnd(),
  });
  return { amd64: encode(amd64), arm64: encode(arm64) };
}

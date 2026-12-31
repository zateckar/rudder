/** Decisions shared by live operations and exhaustive transition tests. */
export type Role = 'active' | 'pending' | 'draining';
export type RuntimeEvidence = 'absent' | 'idle' | 'writer' | 'unknown';

export function runtimeEvidence(state: { Status: string; Running: boolean } | null): RuntimeEvidence {
  if (!state) return 'absent';
  if (state.Running || ['running', 'paused', 'restarting', 'stopping'].includes(state.Status)) return 'writer';
  if (state.Running !== false) return 'unknown';
  return ['created', 'configured', 'exited', 'stopped'].includes(state.Status) ? 'idle' : 'unknown';
}

export type StorageEvidence = 'new' | 'missing' | 'damaged' | 'available' | 'unknown';
export function storageEvidence(required: boolean, listed: boolean | null, backing: boolean | null): StorageEvidence {
  if (listed === null) return 'unknown';
  if (!listed) return required ? 'missing' : 'new';
  if (backing === null) return 'unknown';
  return backing ? 'available' : 'damaged';
}

export function recoveryDecision(
  previous: readonly (Role | undefined)[],
  candidates: readonly (Role | undefined)[],
) {
  if (candidates.length && candidates.every(role => role === 'active') &&
      previous.every(role => role !== 'active')) return 'committed';
  if (candidates.some(role => role === 'active') || previous.some(role => role !== 'active')) return 'blocked';
  return 'restore';
}

export function damagedVolume(error: unknown): string | undefined {
  return /\/var\/lib\/containers\/storage\/volumes\/([A-Za-z0-9][A-Za-z0-9_.-]*)\/_data: no such file or directory/.exec(String(error))?.[1];
}

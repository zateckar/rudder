/**
 * Recording that an API key is in use.
 *
 * Shared by the request hook and the Kubernetes-compatible surface so both are
 * held to the same write interval — `authenticateK8s` used to write on every
 * call, which put the coarsening somewhere it did not matter and left it out of
 * the one path that actually needed it.
 */
import { db } from '#lib/db/index.ts';
import { apiKeys } from '#lib/db/schema.ts';
import { and, eq, isNull } from 'drizzle-orm';

/**
 * Revoke the keys a user minted for a team they no longer belong to, or, with
 * `teamId` null, the global keys of a user who is no longer an admin.
 *
 * A key recorded only its team, so it outlived the access of whoever created
 * it: removed from the team, withdrawn by OIDC group sync or demoted, they
 * could go on deploying, deleting and exec'ing into the team's containers
 * through the Kubernetes-compatible API. Deleting the user removes their keys
 * through the foreign key.
 */
export function revokeKeysOf(userId: string, teamId: string | null): number {
  return db.delete(apiKeys).where(and(
    eq(apiKeys.createdBy, userId),
    teamId ? eq(apiKeys.teamId, teamId) : isNull(apiKeys.teamId),
  )).returning({ id: apiKeys.id }).all().length;
}

/**
 * How stale `lastUsedAt` is allowed to get.
 *
 * This column answers "is this key still in use, and roughly when last?" — a
 * question nobody asks to the second. Writing it on every authenticated request
 * put a database write in front of every `kubectl` call, including the reads,
 * which is the hot path for the Kubernetes-compatible API.
 */
export const API_KEY_TOUCH_INTERVAL_MS = 5 * 60 * 1000;

/** Record that a key was used, at most once per interval. */
export async function touchApiKey(id: string, lastUsedAt: Date | null): Promise<void> {
  const now = new Date();
  if (lastUsedAt && now.getTime() - lastUsedAt.getTime() < API_KEY_TOUCH_INTERVAL_MS) {
    return;
  }
  try {
    await db.update(apiKeys).set({ lastUsedAt: now }).where(eq(apiKeys.id, id));
  } catch (e) {
    // Never fail a request because we could not record its timestamp.
    console.error('[auth] Could not update API key lastUsedAt:', e);
  }
}

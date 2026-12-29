import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { db } from '#lib/db/index.ts';
import { users, sessions, teamMembers, userOidc } from '#lib/db/schema.ts';
import { eq } from 'drizzle-orm';
import { hashPassword, validatePassword, verifyPassword } from '#lib/auth/index.ts';
import { parseJsonBody, schemas } from '#lib/server/validation.ts';
import { requireAdminUser, requireUser, route } from '#lib/server/auth.ts';
import { revokeKeysOf } from '#lib/server/api-keys.ts';
import { z } from 'zod';

/**
 * What PATCH accepts.
 *
 * Built on the shared `userUpdate` schema so `fullName`, `email` and `role` are
 * constrained the same way everywhere, and extended with the two fields only
 * this route takes. `password` has to be declared even though
 * `validatePassword` is what checks it: zod strips unknown keys, so an
 * undeclared field would be silently dropped and the password never changed.
 *
 * Which of these the caller is actually allowed to set is decided below —
 * this is the shape, not the permission.
 */
const patchUserSchema = schemas.userUpdate.extend({
  username: z
    .string()
    .min(1)
    .max(100)
    .regex(/^[a-zA-Z0-9_-]+$/, 'Username can only contain letters, numbers, underscores, and hyphens')
    .optional(),
  password: z.string().optional(),
  currentPassword: z.string().optional(),
});

/**
 * Refuse a change that would leave the installation with no administrator.
 *
 * There is no recovery path from zero admins. `ADMIN_PASSWORD` only seeds an
 * admin when the account does not exist, so an installation whose last admin
 * demoted themselves — or was deleted by the other admin, who then demoted
 * themselves — cannot reach `/users`, `/workers`, `/settings` or any admin API
 * again without editing the SQLite file by hand.
 *
 * DELETE already refused self-deletion, which reads like this rule but is not:
 * it stops an admin removing *themselves*, and does nothing about an admin
 * removing the only *other* one and then stepping *down*. Demotion is the hole,
 * and it is the one with no warning attached to it.
 *
 * DELETE consults this too, though the self-deletion check above happens to make
 * it unreachable today — the only caller who could delete the only admin *is*
 * the only admin. It is here so the invariant does not depend on that
 * coincidence holding.
 *
 * Returns a message when the change is refused, or null when it is fine.
 */
async function lastAdminError(
  target: typeof users.$inferSelect,
  action: 'demote' | 'delete',
): Promise<string | null> {
  if (target.role !== 'admin') return null;

  const admins = await db.select({ id: users.id }).from(users).where(eq(users.role, 'admin')).all();
  if (admins.length > 1) return null;

  return action === 'demote'
    ? `"${target.username}" is the only administrator. Promote another account before changing this one's role — an installation with no admin cannot be administered back.`
    : `"${target.username}" is the only administrator. Promote another account before deleting this one.`;
}

export const GET: RequestHandler = route(async (event) => {
  const targetId = event.params.id!;
  const currentUser = requireUser(event).user;

  // Users can view their own profile, admins can view any
  if (targetId !== currentUser.id && currentUser.role !== 'admin') {
    return json({ error: 'Access denied' }, { status: 403 });
  }

  const user = await db.select({
    id: users.id,
    username: users.username,
    email: users.email,
    fullName: users.fullName,
    role: users.role,
    createdAt: users.createdAt,
    updatedAt: users.updatedAt,
  }).from(users).where(eq(users.id, targetId)).get();

  if (!user) {
    return json({ error: 'User not found' }, { status: 404 });
  }

  // Get linked OIDC providers
  const oidcLinks = await db.select({
    provider: userOidc.provider,
    lastSyncedAt: userOidc.lastSyncedAt,
  }).from(userOidc).where(eq(userOidc.userId, targetId)).all();

  return json({ ...user, oidcProviders: oidcLinks });
});

export const PATCH: RequestHandler = route(async (event) => {
  const targetId = event.params.id!;
  const currentUser = requireUser(event).user;

  // Users can update their own profile, admins can update any
  const isAdmin = currentUser.role === 'admin';
  const isSelf = targetId === currentUser.id;

  if (!isSelf && !isAdmin) {
    return json({ error: 'Access denied' }, { status: 403 });
  }

  const targetUser = await db.select().from(users).where(eq(users.id, targetId)).get();
  if (!targetUser) {
    return json({ error: 'User not found' }, { status: 404 });
  }

  // Validated rather than copied through. `role` in particular reaches every
  // authorization check in the codebase, all of which test `role === 'admin'`,
  // so an unconstrained string does not error — it silently demotes the user.
  const body: z.infer<typeof patchUserSchema> = await parseJsonBody(
    event.request,
    patchUserSchema,
  );

  const updates: Record<string, any> = { updatedAt: new Date() };

  // Fields users can update on their own profile
  const selfFields = ['fullName', 'email'] as const;
  // Additional fields admins can update
  const adminFields = ['username', 'role'] as const;

  for (const field of selfFields) {
    if (body[field] !== undefined) {
      updates[field] = body[field];
    }
  }

  if (isAdmin) {
    for (const field of adminFields) {
      if (body[field] !== undefined) {
        updates[field] = body[field];
      }
    }
  }

  if (updates.role && updates.role !== 'admin') {
    const problem = await lastAdminError(targetUser, 'demote');
    if (problem) return json({ error: problem }, { status: 409 });
  }

  // Password update
  let passwordChanged = false;
  if (body.password !== undefined && (isSelf || isAdmin)) {
    const passwordError = validatePassword(body.password);
    if (passwordError) {
      return json({ error: passwordError }, { status: 400 });
    }
    // Changing your own password proves you know the current one. Without that,
    // a stolen session was enough to take the account over for good: the
    // change below revokes every session, the owner's included, and leaves the
    // attacker holding the only password. An account without one signs in
    // through the identity provider; a member adding a local password to it
    // would be the same takeover by another door, so that is for an admin.
    if (isSelf) {
      if (targetUser.passwordHash) {
        if (!body.currentPassword || !(await verifyPassword(body.currentPassword, targetUser.passwordHash))) {
          return json({ error: 'Current password is incorrect' }, { status: 403 });
        }
      } else if (!isAdmin) {
        return json({ error: 'This account signs in through the identity provider. Ask an administrator to set a password.' }, { status: 403 });
      }
    }
    updates.passwordHash = await hashPassword(body.password);
    passwordChanged = true;
  }

  // Check email uniqueness
  if (updates.email && updates.email !== targetUser.email) {
    const existing = await db.select().from(users).where(eq(users.email, updates.email)).get();
    if (existing) {
      return json({ error: 'Email already in use' }, { status: 409 });
    }
  }

  // Check username uniqueness
  if (updates.username && updates.username !== targetUser.username) {
    const existing = await db.select().from(users).where(eq(users.username, updates.username)).get();
    if (existing) {
      return json({ error: 'Username already in use' }, { status: 409 });
    }
  }

  await db.update(users).set(updates).where(eq(users.id, targetId));
  // Global keys are admin-only to mint; one held by someone no longer an admin
  // would keep the cross-team access the demotion took away.
  if (updates.role === 'member' && targetUser.role === 'admin') revokeKeysOf(targetId, null);

  // A password change has to evict the sessions minted under the old one, or
  // resetting a compromised account's password leaves the attacker signed in
  // until the session expires on its own — a week, by default. The caller's own
  // session goes too when they changed their own password; re-authenticating is
  // the correct outcome and the alternative is a carve-out that has to be right.
  if (passwordChanged) {
    try {
      await db.delete(sessions).where(eq(sessions.userId, targetId));
    } catch (e) {
      console.error('Failed to revoke sessions after password change:', e);
    }
  }

  const updated = await db.select({
    id: users.id,
    username: users.username,
    email: users.email,
    fullName: users.fullName,
    role: users.role,
    createdAt: users.createdAt,
    updatedAt: users.updatedAt,
  }).from(users).where(eq(users.id, targetId)).get();

  return json(updated);
});

export const DELETE: RequestHandler = route(async (event) => {
  const targetId = event.params.id!;
  const currentUser = requireAdminUser(event).user;

  // Cannot delete yourself
  if (targetId === currentUser.id) {
    return json({ error: 'Cannot delete your own account' }, { status: 400 });
  }

  const targetUser = await db.select().from(users).where(eq(users.id, targetId)).get();
  if (!targetUser) {
    return json({ error: 'User not found' }, { status: 404 });
  }

  const problem = await lastAdminError(targetUser, 'delete');
  if (problem) return json({ error: problem }, { status: 409 });

  // A referenced account must retain its memberships and sign-in methods
  // if deleting the final row would break historical attribution.
  try {
    db.transaction(tx => {
      tx.delete(sessions).where(eq(sessions.userId, targetId)).run();
      tx.delete(teamMembers).where(eq(teamMembers.userId, targetId)).run();
      tx.delete(userOidc).where(eq(userOidc.userId, targetId)).run();
      tx.delete(users).where(eq(users.id, targetId)).run();
    });
  } catch (error) {
    const cause = error instanceof Error ? error.cause : null;
    if (/FOREIGN KEY constraint failed/i.test(String(cause ?? error))) {
      return json({ error: 'This account is referenced by other records or audit history. No account data was removed.' }, { status: 409 });
    }
    throw error;
  }

  return json({ success: true, message: 'User deleted' });
});

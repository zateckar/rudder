import { redirect } from '@sveltejs/kit';
import { db } from '#lib/db/index.ts';
import { teams, teamMembers, users, apiKeys } from '#lib/db/schema.ts';
import { eq, and, getTableColumns } from 'drizzle-orm';
import { requirePageUser } from '#lib/server/auth.ts';

export const load = async (event: { params: { id: string }; locals: App.Locals }) => {
  const currentUser = requirePageUser(event).user;

  const team = await db.select().from(teams).where(eq(teams.id, event.params.id)).get();
  if (!team) throw redirect(303, '/teams');

  // Teams are flat, so the only question is whether the caller is in this one.
  // Renaming, deleting and membership are admin work and gated on `user.role`.
  if (currentUser.role !== 'admin') {
    const membership = await db.select()
      .from(teamMembers)
      .where(and(eq(teamMembers.teamId, team.id), eq(teamMembers.userId, currentUser.id)))
      .get();

    if (!membership) throw redirect(303, '/teams');
  }

  const members = await db.select({
    id: users.id,
    username: users.username,
    email: users.email,
    fullName: users.fullName,
    joinedAt: teamMembers.joinedAt,
  })
    .from(teamMembers)
    .leftJoin(users, eq(teamMembers.userId, users.id))
    .where(eq(teamMembers.teamId, team.id))
    .all();

  // This team's API keys, without `keyHash`: `/api/api-keys` strips it, and the
  // page has no more reason to hand authentication material to every member.
  const { keyHash: _keyHash, ...keyColumns } = getTableColumns(apiKeys);
  const teamApiKeys = await db.select(keyColumns)
    .from(apiKeys)
    .where(eq(apiKeys.teamId, team.id))
    .all();

  return {
    user: currentUser,
    team,
    members: members.filter(m => m.username),
    apiKeys: teamApiKeys,
  };
};

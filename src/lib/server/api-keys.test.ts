import { afterAll, beforeAll, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { db } from '#lib/db/index.ts';
import { apiKeys, teamMembers, teams, users } from '#lib/db/schema.ts';
import { DELETE as removeMember } from '../../routes/api/teams/[id]/members/+server';
import { revokeKeysOf } from './api-keys';

const adminId = 'api-key-revoke-admin';
const memberId = 'api-key-revoke-member';
const teamId = 'api-key-revoke-team';
const otherTeamId = 'api-key-revoke-other-team';

function key(id: string, team: string | null, createdBy: string | null) {
  db.insert(apiKeys).values({ id, name: id, keyHash: `hash-${id}`, teamId: team, createdBy, createdAt: new Date() }).run();
}
const exists = (id: string) => !!db.select().from(apiKeys).where(eq(apiKeys.id, id)).get();

beforeAll(() => {
  const now = new Date();
  for (const [id, role] of [[adminId, 'admin'], [memberId, 'member']] as const) {
    db.insert(users).values({ id, username: id, email: `${id}@example.test`, fullName: id, role,
      createdAt: now, updatedAt: now }).run();
  }
  for (const id of [teamId, otherTeamId]) {
    db.insert(teams).values({ id, name: id, slug: id, createdAt: now, updatedAt: now }).run();
    db.insert(teamMembers).values({ teamId: id, userId: memberId, joinedAt: now }).run();
  }
});

afterAll(() => {
  for (const id of [adminId, memberId]) {
    db.delete(apiKeys).where(eq(apiKeys.createdBy, id)).run();
    db.delete(teamMembers).where(eq(teamMembers.userId, id)).run();
    db.delete(users).where(eq(users.id, id)).run();
  }
  db.delete(apiKeys).where(eq(apiKeys.id, 'unattributed')).run();
  for (const id of [teamId, otherTeamId]) db.delete(teams).where(eq(teams.id, id)).run();
});

test('removing a member from a team revokes the keys they minted for it, and only those', async () => {
  key('mine-here', teamId, memberId);
  key('mine-elsewhere', otherTeamId, memberId);
  key('unattributed', teamId, null);

  const response = await removeMember({
    params: { id: teamId },
    url: new URL(`http://localhost/api/teams/${teamId}/members?memberId=${memberId}`),
    locals: { auth: { user: { id: adminId, username: adminId, role: 'admin' }, sessionUserId: adminId } },
  } as any);

  expect(response.status).toBe(200);
  expect(exists('mine-here')).toBe(false);
  expect(exists('mine-elsewhere')).toBe(true);
  expect(exists('unattributed')).toBe(true);
});

test('a demoted admin loses their global keys, and a deleted user all of theirs', () => {
  key('admin-global', null, adminId);
  key('admin-team', teamId, adminId);
  expect(revokeKeysOf(adminId, null)).toBe(1);
  expect(exists('admin-global')).toBe(false);
  expect(exists('admin-team')).toBe(true);

  db.delete(users).where(eq(users.id, adminId)).run();
  expect(exists('admin-team')).toBe(false);
});

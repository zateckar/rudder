import { historyHours, availability } from '#lib/server/worker-history.ts';
import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { db } from '#lib/db/index.ts';
import { workerPings } from '#lib/db/schema.ts';
import { eq, and, gte, desc } from 'drizzle-orm';
import { requireAdminUser, route } from '#lib/server/auth.ts';

export const GET: RequestHandler = route(async ({ params, url, locals }) => {
  requireAdminUser({ locals });

  const hours = historyHours(url);
  if (!hours) return json({ error: 'Hours must be an integer from 1 to 720' }, { status: 400 });
  const since = new Date(Date.now() - hours * 3600 * 1000);

  const pings = await db.select()
    .from(workerPings)
    .where(and(
      eq(workerPings.workerId, params.id!),
      gte(workerPings.pingedAt, since)
    ))
    .orderBy(desc(workerPings.pingedAt))
    .limit(500)
    .all();

  const { summary } = availability(params.id!, since);

  return json({
    pings: pings.map(p => ({
      ...p,
      pingedAt: p.pingedAt instanceof Date ? p.pingedAt.toISOString() : p.pingedAt,
    })),
    summary,
  });
});

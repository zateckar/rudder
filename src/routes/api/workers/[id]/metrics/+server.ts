import { historyHours, metricHistory } from '#lib/server/worker-history.ts';
import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireAdminUser, route } from '#lib/server/auth.ts';

export const GET: RequestHandler = route(async ({ params, url, locals }) => {
  requireAdminUser({ locals });

  const hours = historyHours(url);
  if (!hours) return json({ error: 'Hours must be an integer from 1 to 720' }, { status: 400 });
  const since = new Date(Date.now() - hours * 3600 * 1000);

  const metrics = metricHistory(params.id!, since, 5000);

  return json(metrics.map(m => ({
    ...m,
    collectedAt: m.collectedAt instanceof Date ? m.collectedAt.toISOString() : m.collectedAt,
  })));
});

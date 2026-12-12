import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireApplication, route } from '#lib/server/auth.ts';
import { applicationTrafficTargets, recentTrafficSources } from '#lib/server/traffic-sources.ts';

export const GET: RequestHandler = route(async (event) => {
  const { application } = await requireApplication(event, event.params.id!);
  return json(await recentTrafficSources(applicationTrafficTargets(application)), {
    headers: { 'Cache-Control': 'no-store' },
  });
});

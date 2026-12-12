import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireApplication, requireWorker, route } from '#lib/server/auth.ts';
import { applicationTrafficTargets, recentTrafficSources } from '#lib/server/traffic-sources.ts';

export const GET: RequestHandler = route(async (event) => {
  const { worker } = await requireWorker(event, event.params.id!);
  const applicationId = event.url.searchParams.get('application');
  const targets = applicationId === null
    ? [{ worker }]
    : applicationTrafficTargets((await requireApplication(event, applicationId)).application, worker);
  return json(await recentTrafficSources(targets), { headers: { 'Cache-Control': 'no-store' } });
});

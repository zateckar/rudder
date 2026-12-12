import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireWorker, route } from '#lib/server/auth.ts';
import { networkPolicyView } from '#lib/server/network-access.ts';
import { geographicDataset } from '#lib/server/geoip-policy-data.ts';
import {
  networkApplicationsForWorker, networkPolicyStatus, readNetworkPolicyEdit,
  saveApplicationNetworkPolicy, saveWorkerNetworkPolicy, unresolvedGeographicDenials,
} from '#lib/server/network-access-store.ts';

export const GET: RequestHandler = route(async (event) => {
  const { worker } = await requireWorker(event, event.params.id!);
  const geography = await geographicDataset();
  const applications = networkApplicationsForWorker(worker.id);
  return json({
    worker: networkPolicyView(worker.networkPolicy),
    status: await networkPolicyStatus([worker]),
    geographicDataBuiltAt: geography?.buildTime.toISOString() ?? null,
    geographicDataSource: geography?.source ?? null,
    unresolvedGeographicDenials: unresolvedGeographicDenials([
      worker.networkPolicy, ...applications.flatMap(({ admin, team }) => [admin, team]),
    ]),
    applications: applications.map(({ id, name, admin, team }) => ({
      id, name, admin: networkPolicyView(admin), team: networkPolicyView(team),
    })),
  }, { headers: { 'Cache-Control': 'no-store' } });
});

export const PUT: RequestHandler = route(async (event) => {
  const { worker } = await requireWorker(event, event.params.id!);
  const edit = await readNetworkPolicyEdit(event.request);
  const appId = event.url.searchParams.get('application');
  return json(appId === null
    ? saveWorkerNetworkPolicy(worker.id, edit)
    : saveApplicationNetworkPolicy(appId, edit, { workerId: worker.id }));
});

import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { isAdmin, requireApplication, route } from '#lib/server/auth.ts';
import { networkPolicyView } from '#lib/server/network-access.ts';
import { geographicDataset } from '#lib/server/geoip-policy-data.ts';
import {
  applicationNetworkWorkers, networkPolicyStatus, readNetworkPolicyEdit, saveApplicationNetworkPolicy,
  unresolvedGeographicDenials,
} from '#lib/server/network-access-store.ts';

export const GET: RequestHandler = route(async (event) => {
  const { application: app, ctx } = await requireApplication(event, event.params.id!);
  const geography = await geographicDataset();
  return json({
    team: networkPolicyView(app.teamNetworkPolicy),
    status: await networkPolicyStatus(applicationNetworkWorkers(app)),
    readOnly: isAdmin(ctx),
    geographicDataBuiltAt: geography?.buildTime.toISOString() ?? null,
    geographicDataSource: geography?.source ?? null,
    unresolvedGeographicDenials: unresolvedGeographicDenials([app.teamNetworkPolicy]),
  }, { headers: { 'Cache-Control': 'no-store' } });
});

export const PUT: RequestHandler = route(async (event) => {
  const { application: app, ctx } = await requireApplication(event, event.params.id!);
  if (isAdmin(ctx)) {
    return json({ error: 'Manage administrator rules from the worker’s Network access tab.' }, { status: 403 });
  }
  const edit = await readNetworkPolicyEdit(event.request);
  return json(saveApplicationNetworkPolicy(app.id, edit, { memberId: ctx.user.id }));
});

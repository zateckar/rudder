import { and, asc, eq, exists, inArray, isNotNull, or } from 'drizzle-orm';
import { db } from '#lib/db/index.ts';
import { applications, containers, teamMembers, workers } from '#lib/db/schema.ts';
import { AuthorizationError } from './auth';
import { ValidationError } from './validation';
import { networkPolicyView, parseNetworkPolicy } from './network-access';
import { expectedRoutingHash } from './routing-convergence';
import { availableGeographicDataset, geographicDataset } from './geoip-policy-data';
import { geographicRuleTerms, hasLocation, MAX_GEOGRAPHIC_RULE_TERMS } from './geo-network-policy';
import { CONTROL_PLANE_ROUTING_REQUIRED, hasGeographicRules, type NetworkPolicy, type NetworkPolicyView } from '#lib/network-access.ts';

type App = typeof applications.$inferSelect;
type Worker = typeof workers.$inferSelect;

function belongsToWorker(workerId: string) {
  return or(eq(applications.workerId, workerId), exists(
    db.select({ id: containers.id }).from(containers).where(and(
      eq(containers.applicationId, applications.id), eq(containers.workerId, workerId),
    )),
  ));
}

export function networkApplicationsForWorker(workerId: string) {
  return db.select({
    id: applications.id,
    name: applications.name,
    team: applications.teamNetworkPolicy,
    admin: applications.adminNetworkPolicy,
  }).from(applications).where(belongsToWorker(workerId))
    .orderBy(asc(applications.name), asc(applications.id)).all();
}

export function workerHasNetworkPolicies(worker: Worker): boolean {
  return !!worker.networkPolicy || !!db.select({ id: applications.id }).from(applications)
    .where(and(belongsToWorker(worker.id), or(
      isNotNull(applications.adminNetworkPolicy), isNotNull(applications.teamNetworkPolicy),
    ))).limit(1).get();
}

export function applicationNetworkWorkers(app: Pick<App, 'id' | 'workerId'>): Worker[] {
  const hosted = db.selectDistinct({ id: containers.workerId }).from(containers)
    .where(eq(containers.applicationId, app.id)).all();
  const ids = [...new Set([app.workerId, ...hosted.map(({ id }) => id)])]
    .filter((id): id is string => id != null);
  return ids.length ? db.select().from(workers).where(inArray(workers.id, ids)).all() : [];
}

export function canEnforceNetworkPolicy(targets: Worker[]): boolean {
  return targets.length > 0 && targets.every((worker) => worker.routingMode === 'http');
}

export async function networkPolicyStatus(targets: Worker[]) {
  if (!canEnforceNetworkPolicy(targets)) return 'unavailable' as const;
  const confirmed = await Promise.all(targets.map(async ({ id }) => {
    try {
      const hash = await expectedRoutingHash(id);
      return !!db.select({ id: workers.id }).from(workers).where(and(
        eq(workers.id, id), eq(workers.routingMode, 'http'), eq(workers.configAppliedHash, hash),
      )).get();
    } catch {
      return false;
    }
  }));
  return confirmed.every(Boolean) ? 'applied' as const : 'pending' as const;
}

function checkVersion(current: NetworkPolicy | null, version: string) {
  if (networkPolicyView(current).version !== version) {
    throw new AuthorizationError('These rules changed. Reload them before saving.', 409);
  }
}

function checkGeographicLocations(current: NetworkPolicy | null, next: NetworkPolicy | null) {
  if (!hasGeographicRules(next)) return;
  const existing = new Set([...(current?.allowGeo ?? []), ...(current?.denyGeo ?? [])]);
  const added = [...(next?.allowGeo ?? []), ...(next?.denyGeo ?? [])].filter((code) => !existing.has(code));
  if (!added.length) return;
  const dataset = availableGeographicDataset();
  if (!dataset) throw new AuthorizationError('The geographic database is unavailable. Refresh the status and try again.', 409);
  const unknown = added.find((code) => !hasLocation(dataset.index, code));
  if (unknown) throw new ValidationError(`No IP ranges for ${unknown} in the current geographic database.`);
}

export function unresolvedGeographicDenials(policies: Array<NetworkPolicy | null>) {
  const dataset = availableGeographicDataset();
  if (!dataset) return [];
  return [...new Set(policies.flatMap((policy) => policy?.denyGeo ?? [])
    .filter((code) => !hasLocation(dataset.index, code)))].sort();
}

export async function readNetworkPolicyEdit(request: Request): Promise<NetworkPolicyView> {
  const body = await request.json().catch(() => null);
  if (typeof body?.version !== 'string' || !/^[0-9a-f]{64}$/.test(body.version)) {
    throw new ValidationError('A policy version is required.');
  }
  try {
    const policy = parseNetworkPolicy(body.policy);
    if (policy && hasGeographicRules(policy)) {
      const dataset = await geographicDataset();
      // Compiled outside the save transaction. Without a dataset the location
      // check inside it refuses new codes, and nothing is compiled anyway.
      const terms = dataset ? geographicRuleTerms(policy, dataset.index) : 0;
      if (terms > MAX_GEOGRAPHIC_RULE_TERMS) {
        throw new Error(`These locations compile to ${terms.toLocaleString('en-US')} address rules, more than the ` +
          `${MAX_GEOGRAPHIC_RULE_TERMS.toLocaleString('en-US')} a worker can enforce. Use fewer or broader locations.`);
      }
    }
    return { version: body.version, policy };
  } catch (error) {
    throw new ValidationError((error as Error).message);
  }
}

export function saveWorkerNetworkPolicy(workerId: string, edit: NetworkPolicyView) {
  return db.transaction(() => {
    const worker = db.select().from(workers).where(eq(workers.id, workerId)).get();
    if (!worker) throw new AuthorizationError('Worker not found', 404);
    checkVersion(worker.networkPolicy, edit.version);
    if (edit.policy && worker.routingMode !== 'http') {
      throw new AuthorizationError(CONTROL_PLANE_ROUTING_REQUIRED, 409);
    }
    checkGeographicLocations(worker.networkPolicy, edit.policy);
    const result = networkPolicyView(edit.policy);
    if (result.version !== edit.version) {
      db.update(workers).set({ networkPolicy: edit.policy }).where(eq(workers.id, workerId)).run();
    }
    return result;
  });
}

export function saveApplicationNetworkPolicy(
  appId: string,
  edit: NetworkPolicyView,
  scope: { workerId: string } | { memberId: string },
) {
  return db.transaction(() => {
    const app = db.select().from(applications).where(eq(applications.id, appId)).get();
    if (!app) throw new AuthorizationError('Application not found', 404);
    if ('memberId' in scope && (!app.teamId || !db.select({ userId: teamMembers.userId })
      .from(teamMembers).where(and(eq(teamMembers.teamId, app.teamId),
        eq(teamMembers.userId, scope.memberId))).get())) {
      throw new AuthorizationError('Application not found', 404);
    }
    const targets = applicationNetworkWorkers(app);
    if ('workerId' in scope && !targets.some(({ id }) => id === scope.workerId)) {
      throw new AuthorizationError('Application is not on this worker', 404);
    }
    const field = 'workerId' in scope ? 'adminNetworkPolicy' : 'teamNetworkPolicy';
    checkVersion(app[field], edit.version);
    if (edit.policy && !canEnforceNetworkPolicy(targets)) {
      throw new AuthorizationError(CONTROL_PLANE_ROUTING_REQUIRED, 409);
    }
    checkGeographicLocations(app[field], edit.policy);
    const result = networkPolicyView(edit.policy);
    if (result.version !== edit.version) {
      db.update(applications).set({ [field]: edit.policy }).where(eq(applications.id, appId)).run();
    }
    return result;
  });
}

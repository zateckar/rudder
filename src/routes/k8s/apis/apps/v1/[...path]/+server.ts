/**
 * apps/v1 catch-all: deployments CRUD + scale sub-resource.
 *
 * Paths handled:
 *   GET    deployments                              (all namespaces)
 *   GET    namespaces/:ns/deployments
 *   GET    namespaces/:ns/deployments/:name
 *   POST   namespaces/:ns/deployments               (create + deploy)
 *   PUT    namespaces/:ns/deployments/:name          (update + redeploy)
 *   PATCH  namespaces/:ns/deployments/:name          (update + redeploy)
 *   DELETE namespaces/:ns/deployments/:name
 *   GET    namespaces/:ns/deployments/:name/scale
 *   PUT    namespaces/:ns/deployments/:name/scale
 *   PATCH  namespaces/:ns/deployments/:name/scale
 */

import {
  authenticateK8s,
  k8sError,
  k8sJson,
  resolveTeamBySlug,
  getAccessibleTeams,
} from '#lib/server/k8s/auth.ts';
import type { K8sAuthContext } from '#lib/server/k8s/auth.ts';
import {
  applicationToDeployment,
  replicaCounts,
  deploymentToScale,
  parseDeploymentBody,
  k8sList,
  matchPath,
} from '#lib/server/k8s/mapper.ts';
import { db } from '#lib/db/index.ts';
import {
  applications,
  deployments,
  applicationOperations,
  containers,
  workers,
} from '#lib/db/schema.ts';
import { eq, and, desc, inArray } from 'drizzle-orm';
import { checkDeploymentInput, editedDeployment } from '#lib/server/k8s/edit.ts';
import { applicationTask, launchTask, OperationBusy } from '#lib/server/application-operations.ts';
import { executeApplicationDeploy } from '#lib/server/deploy.ts';
import { deleteApplication } from '#lib/server/application-delete.ts';
import { createApplicationWithQuota } from '#lib/server/quota.ts';
import { buildAppDomain, assertDomainAvailable, withApplicationDomainWrite } from '#lib/server/domains.ts';
import { serializeExposedPorts } from '#lib/server/deploy/plan.ts';
import { serializeAppsecRules } from '#lib/server/appsec.ts';

type App = typeof applications.$inferSelect;

function activeMembers(id: string) {
  return db.select({
    id: containers.id, status: containers.status, labels: containers.labels, generation: containers.generation,
  }).from(containers).where(and(eq(containers.applicationId, id), eq(containers.state, 'active'))).all();
}

// A deployment can fail before creating history (e.g. quota or worker busy).
// Prefer a newer operation result, then the durable deployment record. Never
// echo raw worker failure text into a deployment listing.
function deploymentView(app: App, slug: string, error?: string | null) {
  const history = db.select({
    status: deployments.status, created: deployments.createdAt, manifest: deployments.manifest,
  }).from(deployments).where(eq(deployments.applicationId, app.id))
    .orderBy(desc(deployments.version)).limit(1).get();
  const task = db.select({
    status: applicationOperations.status, created: applicationOperations.createdAt,
  }).from(applicationOperations).where(and(eq(applicationOperations.applicationId, app.id),
    inArray(applicationOperations.kind, ['deploy', 'rollback', 'scale'])))
    .orderBy(desc(applicationOperations.createdAt)).limit(1).get();
  const latest = task && (!history || task.created >= history.created) ? task : history;
  const failed = error || latest?.status === 'failed';
  const pending = !latest || latest.status === 'running' || latest.status === 'pending' ||
    (!!history && history.manifest !== app.manifest);
  return applicationToDeployment(app, slug, activeMembers(app.id),
    failed ? 'Deployment failed. Check deployment history and operations.' : null, pending);
}

// ── GET ────────────────────────────────────────────────────────

export async function GET({
  request,
  params,
}: {
  request: Request;
  params: { path: string };
}) {
  const ctx = await authenticateK8s(request);
  if (!ctx) return k8sError(401, 'Unauthorized');

  const path = params.path;
  let m: Record<string, string> | null;

  // deployments (all namespaces)
  if ((m = matchPath(path, 'deployments')) !== null) {
    const accessibleTeams = await getAccessibleTeams(ctx);
    const items: any[] = [];
    for (const team of accessibleTeams) {
      const teamApps = await db
        .select()
        .from(applications)
        .where(eq(applications.teamId, team.id))
        .all();
      for (const app of teamApps) {
        items.push(deploymentView(app, team.slug));
      }
    }
    return k8sJson(k8sList('DeploymentList', 'apps/v1', items));
  }

  // namespaces/:ns/deployments
  if ((m = matchPath(path, 'namespaces/:ns/deployments')) !== null) {
    const team = await resolveTeamBySlug(ctx, m.ns);
    if (!team) return k8sError(404, `namespaces "${m.ns}" not found`);

    const teamApps = await db
      .select()
      .from(applications)
      .where(eq(applications.teamId, team.id))
      .all();
    const items: any[] = [];
    for (const app of teamApps) {
      items.push(deploymentView(app, team.slug));
    }
    return k8sJson(k8sList('DeploymentList', 'apps/v1', items));
  }

  // namespaces/:ns/deployments/:name
  if ((m = matchPath(path, 'namespaces/:ns/deployments/:name')) !== null) {
    const team = await resolveTeamBySlug(ctx, m.ns);
    if (!team) return k8sError(404, `namespaces "${m.ns}" not found`);

    const app = await findAppByName(team.id, m.name);
    if (!app)
      return k8sError(404, `deployments.apps "${m.name}" not found`);

    return k8sJson(deploymentView(app, team.slug));
  }

  // namespaces/:ns/deployments/:name/scale
  if (
    (m = matchPath(path, 'namespaces/:ns/deployments/:name/scale')) !== null
  ) {
    const team = await resolveTeamBySlug(ctx, m.ns);
    if (!team) return k8sError(404, `namespaces "${m.ns}" not found`);

    const app = await findAppByName(team.id, m.name);
    if (!app)
      return k8sError(404, `deployments.apps "${m.name}" not found`);

    return k8sJson(
      deploymentToScale(app, team.slug, replicaCounts(app, activeMembers(app.id)).count),
    );
  }

  return k8sError(
    404,
    `the server doesn't have a resource type at path /apis/apps/v1/${path}`,
  );
}

// ── POST ───────────────────────────────────────────────────────

export async function POST({
  request,
  params,
}: {
  request: Request;
  params: { path: string };
}) {
  const ctx = await authenticateK8s(request);
  if (!ctx) return k8sError(401, 'Unauthorized');

  const path = params.path;
  let m: Record<string, string> | null;

  // namespaces/:ns/deployments
  if ((m = matchPath(path, 'namespaces/:ns/deployments')) !== null) {
    const team = await resolveTeamBySlug(ctx, m.ns);
    if (!team) return k8sError(404, `namespaces "${m.ns}" not found`);

    let body: any;
    try {
      body = JSON.parse(await request.text());
    } catch {
      return k8sError(400, 'Invalid JSON body');
    }

    let parsed;
    try {
      checkDeploymentInput(body, team.slug);
      if (body.kind !== 'Deployment') throw new Error('Expected kind Deployment.');
      parsed = parseDeploymentBody(body);
    } catch (e: any) {
      return k8sError(422, e.message, 'Invalid');
    }

    // Name uniqueness is per namespace (team), matching how deployments are
    // looked up.  A global check let one team's app name block another's and
    // leaked the existence of applications in teams the caller cannot see.
    const existing = await findAppByName(team.id, parsed.name);
    if (existing) {
      return k8sError(
        409,
        `deployments.apps "${parsed.name}" already exists`,
        'AlreadyExists',
      );
    }


    // Resolve worker
    const worker = await resolveWorker(parsed.workerAnnotation);
    if (!worker) {
      return k8sError(
        400,
        'No available worker. Set annotation rudder.dev/worker to specify one.',
      );
    }

    // Same canonical hostname as every other deployment path: <app>.<baseDomain>.
    // The namespace (team) is not part of the hostname, so the host has to be
    // free globally even though the *name* check above is per-namespace.
    const domain = parsed.domain || buildAppDomain(parsed.name, worker.baseDomain);
    const domainConflict = await assertDomainAvailable(domain);
    if (domainConflict) {
      return k8sError(409, domainConflict, 'AlreadyExists');
    }

    const appId = crypto.randomUUID();

    let quota: ReturnType<typeof createApplicationWithQuota>;
    const reservationConflict = await withApplicationDomainWrite({
      id: appId, name: parsed.name, workerId: worker.id, domain, type: parsed.type,
      manifest: parsed.manifest, environment: parsed.environment, restartPolicy: parsed.restartPolicy,
      exposedPorts: serializeExposedPorts(parsed.exposedPorts),
    }, async () => {
    quota = createApplicationWithQuota({
      id: appId,
      name: parsed.name,
      description: parsed.description || null,
      workerId: worker.id,
      teamId: team.id,
      domain,
      type: parsed.type as 'single' | 'compose' | 'k8s',
      deploymentFormat: 'k8s',
      manifest: parsed.manifest,
      environment: parsed.environment,
      volumes: null,
      restartPolicy: parsed.restartPolicy as 'always' | 'no' | 'on-failure' | 'unless-stopped' | undefined,
      exposedPorts: serializeExposedPorts(parsed.exposedPorts),
      appsecDisabledRules: serializeAppsecRules(parsed.appsecDisabledRules),
      replicas: parsed.replicas,
      // Same reasoning as the import route: a manifest applied with kubectl says
      // nothing about authentication, and the safe reading of that silence is
      // the worker's global OIDC rather than none. It was previously left to
      // the column default, which the deployed databases had as 'none' — so
      // every application created with `kubectl apply` was public.
      authType: 'global',
      createdBy: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    });

    if (reservationConflict) return k8sError(409, reservationConflict, 'AlreadyExists');
    if (!quota!.allowed) return k8sError(403, quota!.message!, 'Forbidden');
    const deployError = await runDeploy(appId, 'create', ctx.apiKeyId);

    const app = await db
      .select()
      .from(applications)
      .where(eq(applications.id, appId))
      .get();
    if (!app) return k8sError(404, 'Application was removed.');
    return k8sJson(
      deploymentView(app, team.slug, deployError),
      201,
    );
  }

  return k8sError(
    405,
    `Method POST not allowed for /apis/apps/v1/${path}`,
    'MethodNotAllowed',
  );
}

// ── PUT ────────────────────────────────────────────────────────

export async function PUT({
  request,
  params,
}: {
  request: Request;
  params: { path: string };
}) {
  const ctx = await authenticateK8s(request);
  if (!ctx) return k8sError(401, 'Unauthorized');

  const path = params.path;
  let m: Record<string, string> | null;

  if ((m = matchPath(path, 'namespaces/:ns/deployments/:name')) !== null) {
    return await handleUpdateDeployment(ctx, request, m.ns, m.name);
  }
  if (
    (m = matchPath(path, 'namespaces/:ns/deployments/:name/scale')) !== null
  ) {
    return await handleUpdateScale(ctx, request, m.ns, m.name);
  }

  return k8sError(
    405,
    `Method PUT not allowed for /apis/apps/v1/${path}`,
    'MethodNotAllowed',
  );
}

// ── PATCH ──────────────────────────────────────────────────────

export async function PATCH({
  request,
  params,
}: {
  request: Request;
  params: { path: string };
}) {
  const ctx = await authenticateK8s(request);
  if (!ctx) return k8sError(401, 'Unauthorized');

  const path = params.path;
  let m: Record<string, string> | null;

  if ((m = matchPath(path, 'namespaces/:ns/deployments/:name')) !== null) {
    return await handleUpdateDeployment(ctx, request, m.ns, m.name);
  }
  if (
    (m = matchPath(path, 'namespaces/:ns/deployments/:name/scale')) !== null
  ) {
    return await handleUpdateScale(ctx, request, m.ns, m.name);
  }

  return k8sError(
    405,
    `Method PATCH not allowed for /apis/apps/v1/${path}`,
    'MethodNotAllowed',
  );
}

// ── DELETE ─────────────────────────────────────────────────────

export async function DELETE({
  request,
  params,
}: {
  request: Request;
  params: { path: string };
}) {
  const ctx = await authenticateK8s(request);
  if (!ctx) return k8sError(401, 'Unauthorized');

  const path = params.path;
  let m: Record<string, string> | null;

  // namespaces/:ns/deployments/:name
  if ((m = matchPath(path, 'namespaces/:ns/deployments/:name')) !== null) {
    const team = await resolveTeamBySlug(ctx, m.ns);
    if (!team) return k8sError(404, `namespaces "${m.ns}" not found`);

    const app = await findAppByName(team.id, m.name);
    if (!app)
      return k8sError(404, `deployments.apps "${m.name}" not found`);

    const result = await deleteApplication(app);
    if (!result.ok) {
      return k8sError(result.status, result.message,
        result.status === 409 ? 'Conflict' : result.status === 502 ? 'ServiceUnavailable' : 'NotFound');
    }

    return k8sJson({
      kind: 'Status',
      apiVersion: 'v1',
      metadata: {},
      status: 'Success',
      details: { name: app.name, group: 'apps', kind: 'deployments' },
      code: 200,
    });
  }

  return k8sError(
    405,
    `Method DELETE not allowed for /apis/apps/v1/${path}`,
    'MethodNotAllowed',
  );
}

// ── Shared helpers ─────────────────────────────────────────────

/**
 * Run a deploy and return the failure message, or null on success.
 *
 * The resource itself is kept either way — that matches Kubernetes, where a
 * failed rollout leaves the Deployment in place — but the caller reports the
 * outcome through the Progressing condition rather than silently succeeding.
 */
async function runDeploy(appId: string, phase: string, apiKeyId: string): Promise<string | null> {
  try {
    const app = db.select().from(applications).where(eq(applications.id, appId)).get();
    if (!app) return 'Application was removed.';
    const result = await launchTask(applicationTask(app, 'deploy', apiKeyId),
      reportProgress => executeApplicationDeploy(appId, null, { reportProgress })).completion;
    if (!result.success) {
      console.error(`[k8s] Deploy failed after ${phase}:`, result.message);
      return result.message;
    }
    return null;
  } catch (e: any) {
    console.error(`[k8s] Deploy threw after ${phase}:`, e.message);
    return e.message || 'Deployment failed';
  }
}

async function findAppByName(teamId: string, name: string) {
  return db
    .select()
    .from(applications)
    .where(and(eq(applications.teamId, teamId), eq(applications.name, name)))
    .get();
}

async function handleUpdateDeployment(
  ctx: K8sAuthContext,
  request: Request,
  ns: string,
  name: string,
) {
  const team = await resolveTeamBySlug(ctx, ns);
  if (!team) return k8sError(404, `namespaces "${ns}" not found`);

  const app = await findAppByName(team.id, name);
  if (!app)
    return k8sError(404, `deployments.apps "${name}" not found`);

  let body: any;
  try {
    body = JSON.parse(await request.text());
  } catch {
    return k8sError(400, 'Invalid JSON body');
  }

  let parsed;
  try {
    if (body?.metadata?.resourceVersion !== undefined &&
        body.metadata.resourceVersion !== String(app.updatedAt.getTime())) {
      return k8sError(409, 'Deployment changed. Refresh before updating.', 'Conflict');
    }
    const patchType = request.method === 'PATCH'
      ? request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() || 'application/json'
      : undefined;
    parsed = parseDeploymentBody(editedDeployment(app, body, ns, patchType));
  } catch (e: any) {
    return k8sError(422, e.message, 'Invalid');
  }

  // Update the application record
  const updates: Record<string, any> = {
    manifest: parsed.manifest,
    replicas: parsed.replicas,
    restartPolicy: parsed.restartPolicy,
    updatedAt: new Date(),
  };
  // The separate Rudder environment (including secret entries) is never part of a Kubernetes edit.
  // Only when the annotation was present. An apply of a manifest that never
  // mentioned it must not clear a declaration set from the UI — that is the same
  // rule `description` and `domain` already follow here.
  if (parsed.exposedPorts !== null && parsed.exposedPorts !== undefined) {
    updates.exposedPorts = serializeExposedPorts(parsed.exposedPorts);
  }
  // Same rule: only when the annotation was present. An apply that omits it
  // leaves the exclusions alone rather than silently re-enabling every rule the
  // application was exempt from.
  if (parsed.appsecDisabledRules !== null && parsed.appsecDisabledRules !== undefined) {
    updates.appsecDisabledRules = serializeAppsecRules(parsed.appsecDisabledRules);
  }
  if (parsed.domain) {
    const domainConflict = await assertDomainAvailable(parsed.domain, app.id);
    if (domainConflict) return k8sError(409, domainConflict, 'AlreadyExists');
    updates.domain = parsed.domain;
  }
  if (parsed.description) updates.description = parsed.description;

  let saved = false;
  const reservationConflict = await withApplicationDomainWrite({ ...app, ...updates }, async () => {
    const current = db.select().from(applications).where(eq(applications.id, app.id)).get();
    if (!current || JSON.stringify(current) !== JSON.stringify(app)) return;
    db.update(applications).set(updates).where(eq(applications.id, app.id)).run();
    saved = true;
  });
  if (reservationConflict) return k8sError(409, reservationConflict, 'AlreadyExists');

  if (!saved) return k8sError(409, 'Application changed. Refresh before editing.', 'Conflict');
  const deployError = await runDeploy(app.id, 'update', ctx.apiKeyId);

  const updated = await db
    .select()
    .from(applications)
    .where(eq(applications.id, app.id))
    .get();
  if (!updated) return k8sError(404, 'Application was removed.');
  return k8sJson(
    deploymentView(updated, team.slug, deployError),
  );
}

async function handleUpdateScale(
  ctx: K8sAuthContext,
  request: Request,
  ns: string,
  name: string,
) {
  const team = await resolveTeamBySlug(ctx, ns);
  if (!team) return k8sError(404, `namespaces "${ns}" not found`);

  const app = await findAppByName(team.id, name);
  if (!app)
    return k8sError(404, `deployments.apps "${name}" not found`);

  let body: any;
  try {
    body = JSON.parse(await request.text());
  } catch {
    return k8sError(400, 'Invalid JSON body');
  }

  if (body?.metadata?.resourceVersion !== undefined && body.metadata.resourceVersion !== String(app.updatedAt.getTime())) {
    return k8sError(409, 'Deployment changed. Refresh before scaling.', 'Conflict');
  }
  const replicas = body?.spec?.replicas;
  if (
    typeof replicas !== 'number' ||
    replicas < 1 ||
    replicas > 10 ||
    !Number.isInteger(replicas)
  ) {
    return k8sError(
      422,
      'spec.replicas must be an integer between 1 and 10',
      'Invalid',
    );
  }

  // The shared operation validates the requested plan before persisting scale.
  try {
    const result = await launchTask(applicationTask(app, 'scale', ctx.apiKeyId),
      reportProgress => executeApplicationDeploy(app.id, null, { replicas, reportProgress })).completion;
    if (!result.success) {
      return k8sError(result.statusCode || 500, `Scale failed: ${result.message}`,
        result.statusCode === 403 ? 'Forbidden' : 'InternalError');
    }
  } catch (error: any) {
    if (error instanceof OperationBusy) return k8sError(409, error.message, 'Conflict');
    return k8sError(500, `Scale failed: ${error.message}`, 'InternalError');
  }

  const updated = await db
    .select()
    .from(applications)
    .where(eq(applications.id, app.id))
    .get();
  if (!updated) return k8sError(404, 'Application was removed.');
  return k8sJson(
    deploymentToScale(updated, team.slug, replicaCounts(updated, activeMembers(updated.id)).count),
  );
}

async function resolveWorker(workerAnnotation?: string) {
  if (workerAnnotation) {
    // Try by ID first, then by name
    let worker = await db
      .select()
      .from(workers)
      .where(eq(workers.id, workerAnnotation))
      .get();
    if (!worker) {
      worker = await db
        .select()
        .from(workers)
        .where(eq(workers.name, workerAnnotation))
        .get();
    }
    return worker || null;
  }
  // Auto-select: prefer online workers
  const allWorkers = await db.select().from(workers).all();
  return allWorkers.find((w) => w.status === 'online') || allWorkers[0] || null;
}

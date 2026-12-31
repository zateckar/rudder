import { redirect, fail } from '@sveltejs/kit';
import { db } from '#lib/db/index.ts';
import { applications, workers, volumes } from '#lib/db/schema.ts';
import { eq, inArray, and } from 'drizzle-orm';
import { selectWorker, getAllEligibleWorkers } from '#lib/server/worker-selector.ts';
import { buildAppDomain, assertDomainAvailable, withApplicationDomainWrite } from '#lib/server/domains.ts';
import { IMAGE_UPDATE_INTERVAL_ERROR, parseImageUpdateFormSettings } from '#lib/image-update-settings.ts';
import { createApplicationWithQuota } from '#lib/server/quota.ts';
import {
  canWriteToTeam,
  currentUser as sessionUser,
  requirePageUser,
  userTeams as allUserTeams,
} from '#lib/server/auth.ts';
import { applicationSettings, validVolumeSelection } from '#lib/server/application-form.ts';

export const load = async (event: { locals: App.Locals }) => {
  const currentUser = requirePageUser(event).user;
  const userTeams = await allUserTeams(event);

  const allEligible = await getAllEligibleWorkers();
  const best = allEligible[0];
  const selection = best?.score > 0 ? best : null;

  // Only volumes belonging to the selected team can be added to a new application.
  const teamIds = userTeams.map(team => team.id);
  const availableVolumes = teamIds.length
    ? db.select({ id: volumes.id, teamId: volumes.teamId, name: volumes.name, containerPath: volumes.containerPath })
        .from(volumes).where(inArray(volumes.teamId, teamIds)).all()
    : [];

  return {
    user: currentUser,
    teams: userTeams,
    volumes: availableVolumes,
    selectedWorker: selection?.worker ?? null,
    workerResources: selection,
    noWorkersAvailable: selection === null,
    allWorkers: allEligible,
  };
};

export const actions = {
  default: async (event: { request: Request; locals: App.Locals }) => {
    const ctx = sessionUser(event);
    if (!ctx) {
      return fail(401, { error: 'Unauthorized' });
    }
    const userId = ctx.user.id;
    const formData = await event.request.formData();
    const imageUpdateSettings = parseImageUpdateFormSettings(formData);
    if (!imageUpdateSettings) return fail(400, { error: IMAGE_UPDATE_INTERVAL_ERROR });

    const name = formData.get('name')?.toString();
    const teamId = formData.get('teamId')?.toString();
    const type = (formData.get('type')?.toString() || 'single') as 'single' | 'compose' | 'k8s';
    if (!name || !teamId) {
      return fail(400, { error: 'Missing required fields (name, team)' });
    }

    // The team is submitted, not derived, and the loader above only scopes the
    // *dropdown*. Without this, any authenticated user could name any team in the
    // installation and have an application created inside it — spending that
    // team's quota, claiming a domain and deploying on their workers.
    if (!(await canWriteToTeam(ctx, teamId))) {
      return fail(403, { error: 'You are not a member of that team' });
    }

    // Validate name format (lowercase, alphanumeric, hyphens only)
    if (!/^[a-z][a-z0-9-]*$/.test(name)) {
      return fail(400, { error: 'Name must start with a lowercase letter and contain only lowercase letters, numbers, and hyphens' });
    }

    // Check for unique name within the same team
    const existingApp = await db.select().from(applications)
      .where(and(eq(applications.name, name), eq(applications.teamId, teamId)))
      .get();
    if (existingApp) {
      return fail(400, { error: `An application named "${name}" already exists in this team` });
    }

    // Worker selection — use form data or auto-select
    const formWorkerId = formData.get('workerId')?.toString();
    let worker;
    if (formWorkerId) {
      worker = await db.select().from(workers).where(eq(workers.id, formWorkerId)).get();
      if (!worker) {
        return fail(400, { error: 'Selected worker not found' });
      }
    } else {
      const selection = await selectWorker();
      if (!selection) {
        return fail(400, { error: 'No workers with sufficient resources available. All workers are above 85% utilization or offline.' });
      }
      worker = selection.worker;
    }

    // Canonical hostname: <app>.<workerBaseDomain> — same for every deployment type.
    const domain = buildAppDomain(name, worker.baseDomain);
    const domainConflict = await assertDomainAvailable(domain);
    if (domainConflict) {
      return fail(400, { error: domainConflict });
    }

    const settings = applicationSettings(formData, name, type);
    if (typeof settings === 'string') return fail(400, { error: settings });
    if (!validVolumeSelection(teamId, settings.volumes)) {
      return fail(400, { error: "A selected volume does not belong to this application's team." });
    }

    const appId = crypto.randomUUID();

    let quota: ReturnType<typeof createApplicationWithQuota>;
    const values = {
      id: appId, name, workerId: worker.id, teamId, domain, type,
      ...settings, ...imageUpdateSettings,
    };
    const reservationConflict = await withApplicationDomainWrite(values, async () => {
      quota = createApplicationWithQuota({
        ...values,
        deploymentFormat: type === 'k8s' ? 'k8s' : 'compose',
        createdBy: userId || undefined,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
    });

    if (reservationConflict) return fail(400, { error: reservationConflict });
    if (!quota!.allowed) return fail(400, { error: quota!.message ?? 'Team quota exceeded' });
    throw redirect(303, `/applications/${appId}`);
  },
};

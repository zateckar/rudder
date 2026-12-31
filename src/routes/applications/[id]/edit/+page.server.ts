import { redirect, fail } from '@sveltejs/kit';
import { db, safeWorkerColumns } from '#lib/db/index.ts';
import { applications, workers, teams, volumes } from '#lib/db/schema.ts';
import { eq, inArray } from 'drizzle-orm';
import {
  canAccessApplication,
  requirePageUser,
  userTeams as allUserTeams,
} from '#lib/server/auth.ts';
import { assertDomainAvailable, withApplicationDomainWrite } from '#lib/server/domains.ts';
import { DEFAULT_HEALTH_TIMEOUT_S } from '#lib/server/generations.ts';
import { IMAGE_UPDATE_INTERVAL_ERROR, parseImageUpdateFormSettings } from '#lib/image-update-settings.ts';
import { SCALE_TO_ZERO_SETTINGS_ERROR, parseScaleToZeroFormSettings } from '#lib/scale-to-zero-policy.ts';
import { decryptField } from '#lib/server/encryption.ts';
import { parseExposedPorts } from '#lib/server/deploy/plan.ts';
import { parseAppsecRules } from '#lib/server/appsec.ts';
import { applicationSettings, referencedVolumeIds, validVolumeSelection } from '#lib/server/application-form.ts';

export const load = async (event: { params: { id: string }; locals: App.Locals; cookies: any }) => {
  const currentUser = requirePageUser(event).user;

  // Membership decides this, not existence. Loading the row on an id alone put
  // another team's manifest, plaintext environment and domain into the SSR
  // payload for anyone who could guess an application id.
  const access = await canAccessApplication(event.cookies, event.params.id);
  if (!access) throw redirect(303, '/applications');
  const app = access.application;

  const userTeams = await allUserTeams(event);

  const allWorkers = await db.select(safeWorkerColumns).from(workers).all();

  // Load available volumes for the volume registry dropdown.
  //
  // This used to include every teamless volume for every member, which listed
  // the names and mount paths of volumes belonging to nobody to anyone who
  // opened any edit form. Teamless volumes are admin-only now (see
  // /api/volumes/[id]), so the only reason to show one to a member is that this
  // application already mounts it — dropping it from the options would silently
  // remove the mount the next time anyone saved the form.
  let availableVolumes;
  if (currentUser?.role === 'admin') {
    availableVolumes = await db.select().from(volumes).all();
  } else {
    const teamIds = userTeams.map((t: { id: string }) => t.id);
    const referencedIds = referencedVolumeIds(app.volumes);

    const candidates =
      teamIds.length > 0
        ? await db.select().from(volumes).where(inArray(volumes.teamId, teamIds)).all()
        : [];
    const known = new Set(candidates.map((v) => v.id));

    const stillReferenced = [...referencedIds].filter((id) => !known.has(id));
    const carriedOver = stillReferenced.length > 0
      ? await db.select().from(volumes).where(inArray(volumes.id, stillReferenced)).all()
      : [];

    availableVolumes = [...candidates, ...carriedOver];
  }

  // Parse the manifest for single containers
  let parsedManifest: {
    image?: string; command?: string; workingDir?: string;
    memoryLimit?: string; cpuLimit?: string;
    ports?: Array<{ containerPort: string; hostPort: string; protocol: string }>;
  } = {};

  if (app.type === 'single' && app.manifest) {
    try {
      parsedManifest = JSON.parse(app.manifest);
    } catch {
      // Legacy plain-text image name
      parsedManifest = { image: app.manifest };
    }
  }

  return {
    user: currentUser,
    // `authConfig` is encrypted at rest and decrypted here, because this form
    // prefills itself from it — the OIDC client secret and session key have to
    // reach the browser for "edit without retyping them" to work at all. This
    // is the one page that legitimately needs them; the list and the dashboard
    // use `safeApplicationColumns`, which drops the column entirely.
    application: { ...app, authConfig: decryptField(app.authConfig) },
    parsedManifest,
    // Decoded here rather than in the component: the column is JSON text and
    // null means undeclared, which the form has to render as an empty box and
    // read back as null.
    exposedPorts: parseExposedPorts(app.exposedPorts),
    appsecDisabledRules: parseAppsecRules(app.appsecDisabledRules),
    workers: allWorkers,
    teams: userTeams,
    volumes: availableVolumes,
  };
};

export const actions = {
  default: async ({
    params,
    request,
    cookies,
  }: {
    params: { id: string };
    request: Request;
    cookies: any;
  }) => {
    // Same rule as the loader: the caller must already have access to this
    // application. Without it any authenticated user could rewrite any
    // application's manifest, environment, domain and worker — and reassign it
    // to a team of their own, which hands them every other permission on it.
    const access = await canAccessApplication(cookies, params.id);
    if (!access) return fail(404, { error: 'Application not found' });
    const { ctx, application: app } = access;

    const formData = await request.formData();
    const imageUpdateSettings = parseImageUpdateFormSettings(formData, app);
    if (!imageUpdateSettings) return fail(400, { error: IMAGE_UPDATE_INTERVAL_ERROR });
    const scaleToZeroSettings = parseScaleToZeroFormSettings(formData);
    if (!scaleToZeroSettings) return fail(400, { error: SCALE_TO_ZERO_SETTINGS_ERROR });
    const requestedIdleMinutes = scaleToZeroSettings.scaleToZeroIdleMinutes;
    const previousIdleMinutes = formData.get('previousScaleToZeroIdleMinutes');
    const scaleToZeroChanged = requestedIdleMinutes !== undefined &&
      previousIdleMinutes !== String(requestedIdleMinutes ?? '');

    const name = formData.get('name')?.toString();
    const workerId = formData.get('workerId')?.toString();
    const teamId = formData.get('teamId')?.toString();
    const domain = formData.get('domain')?.toString() || null;
    if (!name || !workerId || !teamId) {
      return fail(400, { error: 'Missing required fields' });
    }

    // Hostnames are global — two applications sharing one would produce two
    // Traefik routers with the same Host rule and arbitrary routing between them.
    const domainConflict = await assertDomainAvailable(domain, app.id);
    if (domainConflict) {
      return fail(400, { error: domainConflict });
    }

    const settings = applicationSettings(formData, name, app.type, app);
    if (typeof settings === 'string') return fail(400, { error: settings });

    // Deploy behaviour. Both fields are absent from forms that do not offer
    // them, which must leave the stored value alone rather than reset it.
    const healthTimeoutRaw = formData.get('healthTimeoutSeconds');
    const healthTimeoutSeconds =
      healthTimeoutRaw === null
        ? (app.healthTimeoutSeconds ?? null)
        : healthTimeoutRaw.toString().trim()
          ? Math.max(10, Math.min(3600, parseInt(healthTimeoutRaw.toString()) || DEFAULT_HEALTH_TIMEOUT_S))
          : null;

    const retainRaw = formData.get('retainPreviousMinutes');
    const retainPreviousMinutes =
      retainRaw === null
        ? (app.retainPreviousMinutes ?? 0)
        : Math.max(0, Math.min(1440, parseInt(retainRaw.toString()) || 0));

    // Moving an application between teams is an admin action: it transfers
    // every permission on it, so a member being able to do it would be a way to
    // pull another team's workload into their own. The form still submits the
    // field for admins; for everyone else the current owner stands.
    let nextTeamId = app.teamId;
    if (teamId !== app.teamId) {
      if (ctx.user.role !== 'admin') {
        return fail(403, { error: 'Only admins can move an application to another team' });
      }
      const target = await db.select().from(teams).where(eq(teams.id, teamId)).get();
      if (!target) return fail(400, { error: 'Target team not found' });
      nextTeamId = teamId;
    }

    if (!validVolumeSelection(nextTeamId, settings.volumes, app.volumes)) {
      return fail(400, { error: "A selected volume does not belong to this application's team." });
    }

    let scaleToZeroConflict = false;
    const reservationConflict = await withApplicationDomainWrite({
      ...app, name, workerId, domain, ...settings,
    }, async () => db.transaction((tx) => {
    const current = tx.select().from(applications).where(eq(applications.id, params.id)).get();
    if (current && scaleToZeroChanged && previousIdleMinutes !== null &&
        previousIdleMinutes !== String(current.scaleToZeroIdleMinutes ?? '') &&
        requestedIdleMinutes !== current.scaleToZeroIdleMinutes) {
      scaleToZeroConflict = true;
      return;
    }
    tx
      .update(applications)
      .set({
        name,
        workerId,
        teamId: nextTeamId,
        domain,
        ...settings,
        ...imageUpdateSettings,
        healthTimeoutSeconds,
        retainPreviousMinutes,
        ...(scaleToZeroChanged ? scaleToZeroSettings : {}),
        updatedAt: new Date(),
      })
      .where(eq(applications.id, params.id)).run();
    }));
    if (scaleToZeroConflict) {
      return fail(409, { error: 'Scale-to-zero settings changed while you were editing. Reload the page and try again.' });
    }
    if (reservationConflict) return fail(400, { error: reservationConflict });

    throw redirect(303, `/applications/${params.id}`);
  },
};

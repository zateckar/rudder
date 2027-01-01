import { json } from '@sveltejs/kit';
import { db } from '#lib/db/index.ts';
import { applications, containers } from '#lib/db/schema.ts';
import { and, eq } from 'drizzle-orm';
import type { RequestHandler } from './$types';
import { withPodman } from '#lib/server/podman-client.ts';
import { requireContainer, route } from '#lib/server/auth.ts';
import { LockError, withLock, workerDeployLock } from '#lib/server/locks.ts';
import { checkDeployQuota, plannedResources, TeamQuotaBusyError, withTeamDeployQuota } from '#lib/server/quota.ts';

// Keep the historical URL for clients. Resource changes must never destroy
// a container, change its boot intent, or reconstruct a partial runtime spec.
function conservative(a: number | null, b: number | null) {
  return a === null || b === null ? null : Math.max(a, b);
}

export const POST: RequestHandler = route(async (event) => {
  const { container: dbContainer, worker } = await requireContainer(event, event.params.id!);

  const body = await event.request.json().catch(() => null);
  if (!body || typeof body !== 'object' || (body.pullImage !== undefined && body.pullImage !== false)) {
    return json({ error: 'Use an application deployment for image changes.' }, { status: 400 });
  }
  const { memory, cpuQuota, cpuPeriod } = body;
  if ((memory === undefined && cpuQuota === undefined) ||
      (memory !== undefined && (!Number.isSafeInteger(memory) || memory < 0)) ||
      (cpuQuota !== undefined && (!Number.isSafeInteger(cpuQuota) || (cpuQuota !== -1 && cpuQuota < 1000))) ||
      (cpuPeriod !== undefined && (cpuQuota === undefined || !Number.isSafeInteger(cpuPeriod) || cpuPeriod < 1000 || cpuPeriod > 1_000_000))) {
    return json({ error: 'Supply valid memory bytes or CPU quota and period.' }, { status: 400 });
  }
  const rowId = dbContainer.id;
  const owner = dbContainer.applicationId
    ? db.select({ teamId: applications.teamId }).from(applications).where(eq(applications.id, dbContainer.applicationId)).get()
    : null;

  try {
    return await withLock(workerDeployLock(worker.id), {
      operation: `update limits for ${dbContainer.name}`,
      holder: crypto.randomUUID(),
    }, () => withTeamDeployQuota(owner?.teamId ?? null, () => withPodman(worker, async (podmanClient) => {
      // A Stop may have completed while the request body was being read.
      const dbContainer = await db.select().from(containers).where(eq(containers.id, rowId)).get();
      if (!dbContainer) return json({ error: 'Container not found' }, { status: 404 });
      if (dbContainer.workerId !== worker.id || dbContainer.state !== 'active') {
        return json({ error: 'Worker or generation changed. Refresh before changing limits.' }, { status: 409 });
      }
      const app = dbContainer.applicationId
        ? await db.select({ desiredStatus: applications.desiredStatus, teamId: applications.teamId }).from(applications)
            .where(eq(applications.id, dbContainer.applicationId)).get()
        : null;
      if ((app?.teamId ?? null) !== (owner?.teamId ?? null)) {
        return json({ error: 'Team assignment changed; retry the operation' }, { status: 409 });
      }
      const id = dbContainer.containerId;
      const before = await podmanClient.getContainer(id);
      if (before.Id !== id || !before.HostConfig) {
        return json({ error: 'Could not verify container identity and limits.' }, { status: 409 });
      }
      const previous = before.HostConfig;
      const period = cpuPeriod ?? (previous.CpuPeriod || 100_000);
      const resourcePlan = {
        memory: memory ?? previous.Memory,
        cpuPeriod: period,
        cpuQuota: cpuQuota ?? previous.CpuQuota,
      };
      if (dbContainer.applicationId) {
        const quota = await checkDeployQuota(app?.teamId ?? null, dbContainer.applicationId,
          { containers: [resourcePlan] }, { containerId: dbContainer.id });
        if (!quota.allowed) return json({ error: quota.message }, { status: 403 });
      }

      if (memory === 0 || cpuQuota === -1) {
        return json({ error: 'Use the deployment configuration to remove limits.' }, { status: 400 });
      }
      const expected = plannedResources(resourcePlan);
      const current = plannedResources({ memory: previous.Memory, cpuPeriod: previous.CpuPeriod || 100_000,
        cpuQuota: previous.CpuQuota });
      const identity = and(eq(containers.id, rowId), eq(containers.containerId, id));
      // If the process dies after dispatch, charge the larger possible limits.
      db.update(containers).set({
        cpuLimitCores: conservative(current.cpuLimitCores, expected.cpuLimitCores),
        memoryLimitBytes: conservative(current.memoryLimitBytes, expected.memoryLimitBytes),
      }).where(identity).run();
      let rejected = false;
      try {
        await podmanClient.updateResources(id, { memory, cpuQuota, cpuPeriod: period });
      } catch {
        // A lost response can follow a committed update. Read back once, never replay.
        rejected = true;
      }
      const after = await podmanClient.getContainer(id).catch(() => null);
      if (after?.Id !== id || !after.HostConfig) {
        return json({ error: 'Resource update outcome unknown. Verify limits on the worker.' }, { status: 502 });
      }
      const observed = plannedResources({ memory: after.HostConfig.Memory, cpuQuota: after.HostConfig.CpuQuota,
        cpuPeriod: after.HostConfig.CpuPeriod || 100_000 });
      const matches = observed.cpuLimitCores === expected.cpuLimitCores &&
        observed.memoryLimitBytes === expected.memoryLimitBytes;
      if (!matches) {
        // A worker might have applied only part of the change or dropped
        // another bound. Include its observed limits in the reservation.
        db.update(containers).set({
          cpuLimitCores: conservative(observed.cpuLimitCores, conservative(current.cpuLimitCores, expected.cpuLimitCores)),
          memoryLimitBytes: conservative(observed.memoryLimitBytes, conservative(current.memoryLimitBytes, expected.memoryLimitBytes)),
        }).where(identity).run();
        return json({ error: rejected ? 'Worker did not confirm the requested limits. Check Podman update support.' :
          'Worker reported different limits. Verify the container before retrying.' }, { status: 502 });
      }
      db.update(containers).set({ ...observed, updatedAt: new Date() }).where(identity).run();
      return json({ success: true, message: 'Resource limits verified.' });
    })));
  } catch (error) {
    if (error instanceof LockError || error instanceof TeamQuotaBusyError) {
      return json({ error: 'Another operation is running on this worker. Try again when it finishes.' }, { status: 409 });
    }
    throw error;
  }
});

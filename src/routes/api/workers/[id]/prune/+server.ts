import { LockError, withLock, workerDeployLock } from '#lib/server/locks.ts';
import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { withPodman } from '#lib/server/podman-client.ts';
import { requireWorkerWithApi, route } from '#lib/server/auth.ts';

export const POST: RequestHandler = route(async (event) => {
  const { worker } = await requireWorkerWithApi(event, event.params.id!);
  try {
    const result = await withLock(workerDeployLock(worker.id), { operation: 'prune dangling images' },
      () => withPodman(worker, (client) => client.pruneDanglingImages()));
    return json({ success: true, result });
  } catch (error) {
    if (error instanceof LockError) return json({ error: 'Worker busy. Retry later.' }, { status: 409 });
    throw error;
  }
});

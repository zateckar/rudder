import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { buildWorkerDynamicConfig, dashboardRoutes } from '#lib/server/traefik-config.ts';
import { withPodman } from '#lib/server/podman-client.ts';
import { requireWorker, route } from '#lib/server/auth.ts';
import type { PodmanClient } from '#lib/server/podman.ts';

/** Run a command in the Traefik container; empty string on any failure. */
async function restExec(client: PodmanClient, containerId: string, cmd: string[]): Promise<string> {
  try {
    const r = await client.execContainerHttp(containerId, cmd);
    return r.exitCode === 0 ? r.stdout.trim() : '';
  } catch {
    return '';
  }
}

export const GET: RequestHandler = route(async (event) => {
  const workerId = event.params.id!;
  const { worker } = await requireWorker(event, workerId);
  const tailLines = parseInt(event.url.searchParams.get('tail') || '100');

  let traefikInspect: any = null;
  let traefikStatus = 'not_found';
  let traefikLogs = '';
  let traefikStaticConfig = '';
  const traefikDynamicConfigs: Record<string, string> = {};

  // One client for both halves. This used to build a second one for the config
  // reads — a whole extra mTLS handshake to the same worker, in the same
  // request, because the two blocks were written at different times.
  if (worker.podmanApiUrl) {
    await withPodman(worker, async (client) => {
      let traefikId: string | null = null;
      try {
        const allContainers = await client.listContainers(true);
        const traefikC = allContainers.find((c: any) =>
          c.Names?.includes('/traefik') || c.Names?.some((n: string) => n.includes('traefik')),
        );
        if (traefikC) {
          traefikId = traefikC.Id;
          traefikStatus = traefikC.State || 'unknown';
          try { traefikInspect = await client.getContainer(traefikC.Id); } catch {}
          try {
            traefikLogs = await client.getContainerLogs(traefikC.Id, {
              stdout: true,
              stderr: true,
              tail: tailLines,
            });
          } catch {}
        }
      } catch {
        // Unreachable worker: `not_found` is what the tab shows.
      }

      if (!traefikId) return;

      traefikStaticConfig = await restExec(client, 'traefik', ['cat', '/etc/traefik/traefik.yml']);

      // routes.yml, global-oidc.yml and crowdsec.yml can contain credentials.
      // Only request the known management routes for the raw configuration view.
      for (const file of ['routing-admin.yml', 'podman-api.yml', 'metrics.yml']) {
        const content = await restExec(client, 'traefik', ['cat', `/etc/traefik/dynamic/${file}`]);
        if (content) traefikDynamicConfigs[file] = content;
      }
    });
  }

  const routes = dashboardRoutes(await buildWorkerDynamicConfig(workerId));

  // Narrowed for the same reason as the CrowdSec tab: Traefik's Config.Env
  // carries the CrowdSec bouncer key it was provisioned with.
  return json({
    status: traefikStatus,
    image: traefikInspect?.Config?.Image ?? null,
    startedAt: traefikInspect?.State?.StartedAt ?? null,
    logs: traefikLogs,
    staticConfig: traefikStaticConfig,
    dynamicConfigs: traefikDynamicConfigs,
    routes,
  });
});

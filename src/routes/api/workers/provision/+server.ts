import { generateProvisioningScript } from '#lib/server/provisioning/index.ts';
import { restartWorker } from '#lib/server/provisioning/restart.ts';
import { forgetWorkerInfo } from '#lib/server/worker-info-cache.ts';
import { json } from '@sveltejs/kit';
import { db } from '#lib/db/index.ts';
import { workers } from '#lib/db/schema.ts';
import { eq } from 'drizzle-orm';
import { executeSSHCommand, testSSHConnection } from '#lib/server/ssh.ts';
import { packageForInventory, runtimeArchitecture, runtimeInventoryCommand } from '#lib/server/provisioning/worker-runtime-package.ts';
import { env } from '#lib/server/env.ts';
import { randomBytes } from 'crypto';
import { LockError } from '#lib/server/locks.ts';
import { withWorkerMaintenance, recoveryCheck } from '#lib/server/provisioning/maintenance.ts';
import { stageWorkerToken } from '#lib/server/worker-token.ts';
import type { RequestHandler } from './$types';
import { parseJsonBody, schemas } from '#lib/server/validation.ts';
import { requireAdminUser, route } from '#lib/server/auth.ts';
import { encryptField, decryptField } from '#lib/server/encryption.ts';
import { workerTargetError } from '#lib/server/ssh-target.ts';
import { domainFormatError } from '#lib/server/domains.ts';
import { redactProvisioningOutput } from '#lib/server/redaction.ts';
import {
  checkPublicUrlReachable,
  configEndpointUrl,
  appsecEndpointUrl,
} from '#lib/server/worker-config-endpoint.ts';

/** Parse mTLS certificates and bouncer key from provisioning script stdout */
function parseCertsFromOutput(stdout: string): {
  caCert: string | null;
  clientCert: string | null;
  clientKey: string | null;
  bouncerKey: string | null;
} {
  const result = { caCert: null as string | null, clientCert: null as string | null, clientKey: null as string | null, bouncerKey: null as string | null };

  try {
    const caMatch = stdout.match(/^CA_CERT_B64=(.+)$/m);
    const clientCertMatch = stdout.match(/^CLIENT_CERT_B64=(.+)$/m);
    const clientKeyMatch = stdout.match(/^CLIENT_KEY_B64=(.+)$/m);
    const bouncerKeyMatch = stdout.match(/^BOUNCER_KEY=(.+)$/m);

    if (caMatch?.[1]) {
      result.caCert = Buffer.from(caMatch[1].trim(), 'base64').toString('utf-8');
    }
    if (clientCertMatch?.[1]) {
      result.clientCert = Buffer.from(clientCertMatch[1].trim(), 'base64').toString('utf-8');
    }
    if (clientKeyMatch?.[1]) {
      result.clientKey = Buffer.from(clientKeyMatch[1].trim(), 'base64').toString('utf-8');
    }
    if (bouncerKeyMatch?.[1]) {
      result.bouncerKey = bouncerKeyMatch[1].trim();
    }
  } catch (e) {
    console.error('Failed to parse certs from provisioning output:', e);
  }

  return result;
}

/** Outcome of the synchronous routing fetch provisioning performs, if it ran. */
interface RoutingFetchState {
  code: number;
  ok: boolean;
  detail: string;
}

function parseRoutingFetchState(stdout: string): RoutingFetchState | null {
  const match = stdout.match(/^ROUTING_FETCH_STATE=(.+)$/m);
  if (!match?.[1]) return null;
  try {
    const parsed = JSON.parse(match[1].trim());
    return {
      code: Number(parsed.routing_fetch_code) || 0,
      ok: Number(parsed.routing_fetch_ok) === 1,
      detail: typeof parsed.routing_fetch_detail === 'string' ? parsed.routing_fetch_detail : 'unknown',
    };
  } catch {
    return null;
  }
}

/**
 * Say what a failed routing fetch means and what to do about it.
 *
 * Each of these needs a different fix and they are indistinguishable from the
 * control plane, which is the whole reason the worker reports the status.
 */
function describeRoutingFetchFailure(state: RoutingFetchState, endpoint: string): string {
  const prefix = 'Provisioned, but the worker could not fetch its routing configuration';

  if (state.detail === 'transport' || state.code === 0) {
    return (
      `${prefix}: it could not reach ${endpoint} at all. Check DNS, egress from the worker, and that the ` +
      `control plane's TLS certificate is trusted there. Applications stay on their existing routes until ` +
      `the fetch succeeds — do not redeploy them yet.`
    );
  }
  // Checked before the plain 401 branch: both are 401, and this one is not a
  // Rudder problem at all — the request never reached it.
  if (state.detail === 'proxy-auth') {
    return (
      `${prefix}: ${endpoint} is behind something that demands its own credentials, which answered ` +
      `${state.code} before the request reached Rudder. Either exempt the routing endpoint at that proxy — it ` +
      `carries a per-worker bearer token of its own and needs no other authentication — or set the proxy's ` +
      `Basic credentials under Control-plane Basic authentication in the worker's Settings tab and provision ` +
      `again.`
    );
  }
  if (state.code === 401) {
    return (
      `${prefix}: the control plane answered 401. The worker's token does not match the stored one. ` +
        `Re-provision to reissue the token.`
    );
  }
  if (state.detail === 'not-a-document') {
    return (
      `${prefix}: ${endpoint} answered ${state.code} with something that is not a routing document — ` +
      `usually a login redirect or a proxy error page in front of the control plane. The endpoint must be ` +
      `reachable without authentication other than the bearer token.`
    );
  }
  return (
    `${prefix}: the control plane answered ${state.code} (${state.detail}). Applications stay on their ` +
    `existing routes until the fetch succeeds.`
  );
}

export const POST: RequestHandler = route(async (event) => {
  const userId = requireAdminUser(event).user.id;

  const { workerId, sshPrivateKey: adHocKey, applyUpdates, restartVm } = await parseJsonBody(
    event.request,
    schemas.provisionWorker,
  );

  try {
    return await withWorkerMaintenance(
      workerId, userId,
      async () => {
        const worker = await db.select().from(workers).where(eq(workers.id, workerId)).get();
        
        if (!worker) {
          return json({ error: 'Worker not found' }, { status: 404 });
        }

        if (!adHocKey) {
          return json({ error: 'No SSH key provided. Paste the SSH private key in the provisioning dialog.' }, { status: 400 });
        }

        // A worker with no base domain cannot be given an mTLS-protected route
        // to its Podman API: Traefik binds tls.options to a router's SNI, so
        // there is no hostname to require a client certificate for. Provisioning
        // one used to install a catch-all route instead, publishing the
        // root-equivalent Podman API on 443 with no client-certificate check —
        // and then reporting "secured with mTLS". Refuse instead: the control
        // plane would have no way to reach the API afterwards either.
        if (!worker.baseDomain) {
          return json(
            {
              error:
                `Worker "${worker.name}" has no base domain. Set one on the worker before ` +
                `provisioning — it is what gives the Podman API an mTLS-protected hostname ` +
                `(podman-api.<baseDomain>). Without it the API can only be reached from the ` +
                `worker itself, and Rudder could not manage the worker at all.`,
            },
            { status: 400 },
          );
        }

        // The name and base domain are substituted into the script that runs on
        // the worker as root. Rows written before the write-site validation
        // existed can hold anything, so check them here as well — the same
        // reasoning ssh.ts applies to the SSH target.
        const fieldError = workerTargetError(worker) ?? domainFormatError(worker.baseDomain);
        if (fieldError) {
          return json({ error: `Worker cannot be provisioned: ${fieldError}` }, { status: 400 });
        }

        const unreachable = checkPublicUrlReachable();
        if (unreachable) return json({ error: unreachable }, { status: 400 });

        const privateKey = adHocKey;

        // No temp key file is written here. `testSSHConnection` and
        // `executeSSHCommand` each create and delete their own, scoped to the
        // one invocation; the copy this used to make was never passed to
        // anything and simply left the worker's SSH private key in tmpdir for
        // the whole run — which, with the 900 s stdin timeout on the
        // provisioning command, is up to fifteen minutes.
        try {
          const sshTarget = {
            host: worker.hostname,
            port: worker.sshPort,
            username: worker.sshUser,
            privateKey,
          };
          const canConnect = await testSSHConnection(sshTarget);

          console.log('SSH connection test result:', canConnect);

          if (!canConnect) {
            await db.update(workers).set({ status: 'error' }).where(eq(workers.id, workerId));
            return json({ error: 'SSH connection failed' }, { status: 500 });
          }

          const bouncerKey =
            decryptField(worker.crowdsecBouncerKey) || randomBytes(20).toString('hex');

          // Ask first so the script carries one runtime package rather than
          // both. An unknown answer sends none, and the script reports that.
          const machine = await executeSSHCommand(sshTarget, runtimeInventoryCommand).catch(() => null);
          const architecture = machine?.exitCode === 0 ? runtimeArchitecture(machine.stdout.split('\n')[0]) : undefined;
          if (!architecture) {
            console.warn(`[provision] Could not identify a supported architecture for worker ${worker.name}; ` +
              'skipping the app runtime package.');
          }

          const script = generateProvisioningScript(worker.name, {
            baseDomain: worker.baseDomain || undefined,
            bouncerKey,
            sshPort: worker.sshPort,
            controlPlane: {
              endpoint: configEndpointUrl(worker.id, env.PUBLIC_URL),
              appsecEndpoint: appsecEndpointUrl(worker.id, env.PUBLIC_URL),
              token: stageWorkerToken(workerId),
              basicUser: worker.configBasicUser,
              basicPassword: decryptField(worker.configBasicPassword),
            },
            runtimePackage: architecture && machine ? await packageForInventory(machine.stdout) : undefined,
            applyUpdates,
          });

          const result = await executeSSHCommand(sshTarget, `sudo bash -s`, script);

          // The script echoes the mTLS client key and the bouncer key on stdout;
          // logging that tail verbatim wrote a worker's root-equivalent private
          // key into the application log on every provisioning run.
          console.log(
            'SSH exec result - exitCode:', result.exitCode,
            'stdout (last 2000):',
            redactProvisioningOutput(result.stdout.substring(Math.max(0, result.stdout.length - 2000))),
            'stderr:', redactProvisioningOutput(result.stderr.substring(0, 500)),
          );

          if (result.exitCode !== 0) {
            // stderr is redacted for the same reason as stdout, and again on the
            // way out: this string is rendered in the provisioning dialog.
            const failure = redactProvisioningOutput(result.stderr);
            console.error('Provisioning failed:', failure);
            await db.update(workers).set({ status: 'error' }).where(eq(workers.id, workerId));
            return json({ error: 'Provisioning failed: ' + failure }, { status: 500 });
          }

          const certs = parseCertsFromOutput(result.stdout);
          const hasCerts = !!(certs.caCert && certs.clientCert && certs.clientKey);
          const storedBouncerKey = certs.bouncerKey || bouncerKey;

          // Without certificates the control plane cannot reach the Podman API
          // afterwards, so "online" with no credentials is a worker Rudder cannot
          // manage. Fail here instead of reporting success.
          if (!hasCerts) {
            console.error('No mTLS certificates found in provisioning output');
            await db.update(workers).set({ status: 'error' }).where(eq(workers.id, workerId));
            return json(
              {
                error:
                  'Provisioning finished but its mTLS certificates could not be read from the worker, ' +
                  'so Rudder cannot reach the Podman API. Check the provisioning output and provision again.',
              },
              { status: 500 },
            );
          }
          console.log('mTLS certificates obtained from provisioning output');

          if (storedBouncerKey) {
            console.log('CrowdSec bouncer key obtained');
          }

          const newPodmanApiUrl = worker.baseDomain
            ? `https://podman-api.${worker.baseDomain}`
            : `https://${worker.hostname}`;

          await db.update(workers).set({ 
            status: 'online',
            podmanApiUrl: newPodmanApiUrl,
            ...(hasCerts ? {
              podmanCaCert: certs.caCert,
              podmanClientCert: certs.clientCert,
              // Private key material is encrypted at rest; the CA and client
              // certificates are public halves and stay readable.
              podmanClientKey: encryptField(certs.clientKey),
            } : {}),
            crowdsecBouncerKey: encryptField(storedBouncerKey),
            provisionedAt: new Date(),
            lastSeenAt: new Date(),
          }).where(eq(workers.id, workerId));
          forgetWorkerInfo(workerId);

          const routingFetch = parseRoutingFetchState(result.stdout) ??
            { code: 0, ok: false, detail: 'no-state' };
          if (!routingFetch.ok) {
            const endpoint = configEndpointUrl(worker.id, env.PUBLIC_URL);
            await db
              .update(workers)
              .set({
                configFetchStatus: routingFetch.code,
                configFetchDetail: routingFetch.detail,
                configFetchAttemptAt: new Date(),
              })
              .where(eq(workers.id, workerId));

            return json({
              success: true,
              routingFetchFailed: true,
              message: describeRoutingFetchFailure(routingFetch, endpoint) +
                (restartVm ? ' VM restart skipped because routing failed.' : ''),
              mtlsEnabled: hasCerts,
            });
          }

          if (restartVm) {
            const { restarted, recoveryVerified, warning } = await restartWorker((command, timeout) =>
              executeSSHCommand(sshTarget, command, undefined, timeout), recoveryCheck(workerId));
            forgetWorkerInfo(workerId);
            return json({
              success: true,
              mtlsEnabled: hasCerts,
              restarted,
              recoveryVerified,
              message: warning ? `Worker provisioned. ${warning}` : 'Worker provisioned and restarted.',
            });
          }

          // Provisioning no longer imports anything. Containers already on the
          // machine are offered for adoption on the worker's page, where a person
          // chooses which of them Rudder should manage. The counts this used to
          // return were always zero anyway — discovery was deferred to the metrics
          // cycle, so the response reported an import that had not happened yet.
          return json({
            success: true,
            message: 'Worker provisioned successfully',
            mtlsEnabled: hasCerts,
          });
        } catch (error: any) {
          console.error('Provisioning error:', error);
          await db.update(workers).set({ status: 'error' }).where(eq(workers.id, workerId));
          return json({ error: error.message }, { status: 500 });
        }
      }
    );
  } catch (error) {
    if (error instanceof LockError) {
      return json({ error: error.message }, { status: 409 });
    }
    throw error;
  }
});

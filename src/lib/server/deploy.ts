/**
 * Shared deploy logic — used by both the deploy API endpoint and the webhook trigger.
 */
import { db } from '#lib/db/index.ts';
import { applications, workers, containers, teams, volumes, secrets, deployments, auditLogs } from '#lib/db/schema.ts';
import { and, eq, inArray, or, desc } from 'drizzle-orm';
import { getRestPodmanClient } from '#lib/server/podman-client.ts';
import type { ContainerInspect } from '#lib/server/podman.ts';
import type { ReportOperationProgress } from '#lib/application-operations.ts';
import {
  ManifestError,
  routeKey,
  type DeploymentPlan,
  type PlannedFile,
  type PlannedRoute,
} from '#lib/server/deploy/plan.ts';
import { desiredState, type DesiredApp } from '#lib/server/reconcile.ts';
import {
  generateTraefikLabelsForApp,
  usableTokenHeaders,
  usesGlobalOidc,
  type AppMiddlewareOptions,
} from '#lib/server/provisioning/index.ts';
// Shared with the config generator so `labels` and `http` mode workers apply
// exactly the same rate limit, auth mode and health check.
import { buildMiddlewareOpts } from '#lib/server/traefik-config.ts';
import { CONTROL_PLANE_ROUTING_REQUIRED } from '#lib/network-access.ts';
import { InvalidAppOidcConfig } from '#lib/server/oidc.ts';
import { decrypt } from '#lib/server/encryption.ts';
import { ensureAppNetwork, teardownAppNetwork } from '#lib/server/networks.ts';
import { env } from '#lib/server/env.ts';
import { MountPolicyError, realizeMounts, type MountIntent } from '#lib/server/mounts.ts';
import { StorageHandoff, writableSources, writableBinds } from './storage-handoff';
import { assertDeploymentVolumeAccess } from './deployment-volumes';
import { AuthorizationError } from './auth';
// Deploys are serialized per worker; see `workerDeployLock`.
import { LockError, withLock, workerDeployLock } from '#lib/server/locks.ts';
import { commitGenerationCutover, revertGenerationCutover, revertRetainedGenerationCutover, type DeploymentConfiguration } from './lifecycle-cutover';
import { expectedRoutingHash, waitForRoutingAcknowledgement } from './routing-convergence';
import { suppressContainerRestart, restoreContainerRestart } from './runtime-policy';
import {
  parseDigestRecord,
  pinnedImageFor,
  serializeDigestRecord,
} from '#lib/server/image-digests.ts';
import { buildTar, MAX_TAR_NAME } from '#lib/server/tar.ts';
// A failed deploy removes the containers whose logs explain the failure, so the
// logs are taken before that happens and kept on the deployment row.
import {
  captureContainerOutput,
  serializeCapturedOutput,
} from '#lib/server/deploy/failure-logs.ts';
import { pickFreePort } from '#lib/server/ports.ts';
import { claimDeploymentDomains, DomainReservationError, withApplicationDeploymentDomains } from '#lib/server/domains.ts';
import { checkDeployQuota, plannedResources, TeamQuotaBusyError, withTeamDeployQuota } from './quota';
import { imageUpdateConfigurationIsCurrent, imageUpdateIsDue, resolveApplicationImageUpdate } from './image-updates';
// Traefik needs the OIDC client secret in the container's labels; Rudder's own
// database does not, and used to keep a plaintext copy of it there.
import { redactSecretLabels } from '#lib/server/redaction.ts';
import {
  CUTOVER_CONVERGENCE_TIMEOUT_MS,
  DRAIN_GRACE_MS,
  HEALTH_POLL_MS,
  SETTLE_MS,
  declaresFixedHostPorts,
  generationalName,
  healthTimeoutMs,
  nextGeneration,
  retentionExpired,
  retentionMs,
  supportsBlueGreen,
} from '#lib/server/generations.ts';

/**
 * Where file-mode secrets are mounted, following the Docker/Podman convention
 * so images that already read `/run/secrets/<name>` need no change.
 */
const SECRETS_DIR = '/run/secrets';

/**
 * tmpfs, not a bind or an image layer: the values exist in the container's
 * memory and are gone when it stops. `mode=0700` on the directory and 0400 on
 * each file keep them to root inside the container.
 */
const SECRETS_TMPFS_OPTS = 'rw,noexec,nosuid,nodev,size=1m,mode=0700';

interface ResolvedSecrets {
  /** `NAME=value` strings for delivery mode `env`. */
  env: string[];
  /** Name/value pairs for delivery mode `file`. */
  files: Array<{ name: string; value: string }>;
}

/**
 * Resolve secrets from the secrets store for deployment injection.
 *
 * A secret whose value cannot be decrypted is dropped rather than deployed as
 * ciphertext — the same behaviour as before this split env from file delivery.
 */
async function resolveSecrets(teamId: string | null): Promise<ResolvedSecrets> {
  const conditions = [eq(secrets.scope, 'global')];
  if (teamId) {
    conditions.push(eq(secrets.teamId, teamId));
  }

  const rows = await db.select().from(secrets).where(or(...conditions)).all();

  // The API rejects a name that is already injected into the same containers,
  // but databases written before it did can still hold a global and a team
  // secret sharing a name. The team's value wins — the narrower scope is the
  // more specific intent — so injection is deterministic either way.
  const byName = new Map<string, (typeof rows)[number]>();
  for (const s of rows) {
    const seen = byName.get(s.name);
    if (!seen || (seen.scope === 'global' && s.scope !== 'global')) {
      byName.set(s.name, s);
    }
  }

  const resolved: ResolvedSecrets = { env: [], files: [] };
  for (const s of byName.values()) {
    let value: string;
    try {
      value = decrypt(s.value);
    } catch {
      continue;
    }
    if (s.deliveryMode === 'file') {
      resolved.files.push({ name: s.name, value });
    } else {
      resolved.env.push(`${s.name}=${value}`);
    }
  }
  return resolved;
}

/**
 * Write a container's files in before it is started.
 *
 * Uploading before start is deliberate: Podman mounts the container's
 * filesystem to service the archive upload — tmpfs included — so the content is
 * in place the instant the entrypoint runs, with no window where the process is
 * up and its configuration is not.
 *
 * One archive per target directory, because that is what `putArchive` takes.
 */
async function deliverFiles(
  podmanClient: ReturnType<typeof getRestPodmanClient>,
  containerId: string,
  files: readonly PlannedFile[],
): Promise<void> {
  if (files.length === 0) return;

  const byDirectory = new Map<string, PlannedFile[]>();
  for (const file of files) {
    // The secrets API constrains names to /^[A-Z_][A-Z0-9_]*$/ and a ConfigMap
    // key has its own rules, but this is the point where a name becomes a path
    // inside a container, so it is checked again here rather than trusted. A
    // `../` in a name would write outside the target directory; an over-long
    // one would overflow the USTAR name field.
    const usable =
      /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(file.name) &&
      Buffer.byteLength(file.name) <= MAX_TAR_NAME;
    if (!usable) {
      console.error(`[deploy] Refusing to deliver a file with an unusable name: ${file.name}`);
      continue;
    }
    const bucket = byDirectory.get(file.dir) ?? [];
    bucket.push(file);
    byDirectory.set(file.dir, bucket);
  }

  for (const [dir, contents] of byDirectory) {
    const archive = buildTar(
      contents.map((f) => ({ name: f.name, content: f.content, mode: f.mode ?? 0o644 })),
    );
    await podmanClient.putArchive(containerId, dir, archive);
  }
}

// ── Routing ──────────────────────────────────────────────────────────────────

/**
 * Traefik labels for a container's route.
 *
 * Only stamped on `labels`-mode workers. In `http` mode the routing config is
 * served from the control plane, generated from the domain/router/port columns
 * written alongside the container, and doing both would give Traefik two
 * routers with the same `Host()` rule.
 */
function routingLabels(
  routes: readonly PlannedRoute[],
  middlewareOpts: AppMiddlewareOptions | undefined,
  globalOidcEnabled: boolean,
): Record<string, string> {
  const primary = routes[0];
  if (!primary) return {};

  if (!primary.definesRouter) {
    // A replica. It advertises its own address under each shared service name so
    // Traefik load-balances across the set, and defines nothing else. One entry
    // per route: a replica of an application publishing two ports has to join
    // both services, or the second port load-balances across one container while
    // the first balances across all of them.
    const labels: Record<string, string> = { 'traefik.enable': 'true' };
    for (const route of routes) {
      labels[`traefik.http.services.${route.routerName}.loadbalancer.server.url`] =
        `http://127.0.0.1:${route.hostPort}`;
    }
    return labels;
  }

  return generateTraefikLabelsForApp(
    primary.routerName,
    primary.domain,
    routes.map((route, index) => ({
      key: routeKey(index),
      entryPoint: route.entryPoint,
      hostPort: route.hostPort,
    })),
    true, // WebSocket, for terminals
    middlewareOpts,
    globalOidcEnabled,
  );
}

// ── Volumes ──────────────────────────────────────────────────────────────────

/**
 * Look up the registered volumes an application references by id.
 *
 * Separated from building the mount intents so that part stays pure: the
 * registry is the only thing about a single-container application's storage
 * that is not in its own columns.
 */
async function resolveVolumeRegistry(
  raw: string | null | undefined,
): Promise<Map<string, { name: string; containerPath: string }>> {
  const registry = new Map<string, { name: string; containerPath: string }>();
  if (!raw) return registry;

  let referenced: string[] = [];
  try {
    const declared = JSON.parse(raw);
    if (Array.isArray(declared)) {
      referenced = declared
        .map((v: { volumeId?: string }) => v?.volumeId)
        .filter((id): id is string => !!id);
    }
  } catch {
    // Malformed JSON: nothing to look up, and nothing to mount.
  }
  if (referenced.length === 0) return registry;

  const rows = await db.select().from(volumes).where(inArray(volumes.id, referenced)).all();
  for (const row of rows) {
    registry.set(row.id, { name: row.name, containerPath: row.containerPath });
  }
  return registry;
}

// ── Host port allocation ─────────────────────────────────────────────────────

/**
 * Host ports already bound by containers on this worker.
 *
 * `excludeApplicationId` releases the ports held by the application being
 * redeployed, and is only correct on the legacy path, where those containers
 * are torn down earlier in the same deploy. A blue/green deploy must pass
 * nothing: the previous generation is still running on its ports, and reusing
 * one would collide the moment the new container tried to bind it.
 */
async function reservedPortsForWorker(
  workerId: string,
  excludeApplicationId?: string,
): Promise<Set<number>> {
  const rows = await db
    .select({
      applicationId: containers.applicationId,
      exposedPort: containers.exposedPort,
      ports: containers.ports,
    })
    .from(containers)
    .where(eq(containers.workerId, workerId))
    .all();

  const taken = new Set<number>();
  for (const row of rows) {
    if (excludeApplicationId && row.applicationId === excludeApplicationId) continue;
    if (row.exposedPort) taken.add(row.exposedPort);
    if (!row.ports) continue;
    try {
      // Stored as { "80/tcp": [{ hostPort: "31234" }], … }
      const parsed = JSON.parse(row.ports);
      for (const bindings of Object.values(parsed) as any[]) {
        for (const b of bindings ?? []) {
          const port = parseInt(b?.hostPort ?? b?.HostPort);
          if (Number.isInteger(port)) taken.add(port);
        }
      }
    } catch {
      // Unparseable port record — nothing to reserve.
    }
  }
  return taken;
}

// ── Mounts ───────────────────────────────────────────────────────────────────

/**
 * Turn a container's mount intents into the two arguments `createContainer`
 * takes, and add the secrets tmpfs when there are file-mode secrets to deliver.
 *
 * This is the only place the mount policy runs. Every format reaches it, so a
 * denied host path fails identically whether it came from a compose file, a
 * Kubernetes manifest or the application form.
 *
 * The secrets mount is applied last on purpose: a manifest that declares
 * storage at `/run/secrets` does not get to displace it.
 *
 * `appId` is what scopes the policy to one tenant: it is how a manifest naming
 * a volume Rudder generated for a *different* application is refused rather
 * than mounted. See `assertVolumeOwnership`.
 */
function containerMounts(
  intents: readonly MountIntent[],
  hasSecretFiles: boolean,
  appId: string,
): { binds?: string[]; tmpfs?: Record<string, string> } {
  const { binds, tmpfs } = realizeMounts(intents, { owner: appId });
  if (hasSecretFiles) tmpfs[SECRETS_DIR] = SECRETS_TMPFS_OPTS;
  return {
    binds: binds.length > 0 ? binds : undefined,
    tmpfs: Object.keys(tmpfs).length > 0 ? tmpfs : undefined,
  };
}

// ── Blue/green machinery ─────────────────────────────────────────────────────

type PodmanRestClient = ReturnType<typeof getRestPodmanClient>;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * The one Podman call `verifyGeneration` makes.
 *
 * Narrowed from the whole client so the wait can be exercised without a worker:
 * this is the part of a blue/green deploy that decides whether the new version
 * is allowed to take traffic, and it had no tests at all.
 */
export interface VerificationSource {
  getContainer: (id: string) => Promise<ContainerInspect>;
}

/** Time, injected. See `verifyGeneration`. */
export interface VerificationClock {
  now: () => number;
  wait: (ms: number) => Promise<void>;
}

/** A container this deploy created — enough to verify it, or to undo it. */
export interface CreatedContainer {
  /** `containers.id`, the database row. */
  rowId: string;
  /** Podman's container id. */
  containerId: string;
  /** Podman's container name, for messages a human has to act on. */
  name: string;
}

/**
 * Wait until every container of the new generation is serving, or fail.
 *
 * Two signals, in order of strength:
 *
 * 1. **The container's own health check**, when the image or the application
 *    defines one. This is the real answer — the process said it is ready.
 * 2. **Still up after a settle window.** Weaker, and used only when there is no
 *    health check to consult.
 *
 * The plan for this work called for falling back to a TCP connect against the
 * mapped host port. That is not available to the control plane: published ports
 * are bound on the worker's loopback interface and the only thing Rudder can
 * reach on a worker is the mTLS Podman API. Probing them would need a helper on
 * the worker itself. Defining a health check on the application is the way to
 * get a real readiness signal today, and this is the honest fallback when there
 * is none.
 *
 * `RestartCount` is watched throughout, because `restart: always` turns a crash
 * loop into a container that is running again by the next poll.
 */
export async function verifyGeneration(
  client: VerificationSource,
  created: readonly CreatedContainer[],
  timeoutMs: number,
  /**
   * Injected so the wait is testable. The production path passes the real
   * timers; a test passes stubs and drives the clock itself, the same way
   * `applyToContainers` takes its Podman call as a function rather than a
   * client — see deploy/lifecycle.ts for why this repository does that instead
   * of mocking.
   */
  clock: VerificationClock = { now: () => Date.now(), wait: sleep },
): Promise<void> {
  if (created.length === 0) return;

  const deadline = clock.now() + timeoutMs;
  const settledBy = clock.now() + SETTLE_MS;
  const baselineRestarts = new Map<string, number>();
  const waiting = new Map(created.map((c) => [c.containerId, c.name]));

  while (waiting.size > 0) {
    for (const [id, name] of [...waiting]) {
      let inspect;
      try {
        inspect = await client.getContainer(id);
      } catch (e: any) {
        throw new Error(`Container '${name}' vanished while starting: ${e.message}`);
      }

      const restarts = inspect.RestartCount ?? 0;
      const baseline = baselineRestarts.get(id);
      if (baseline === undefined) {
        baselineRestarts.set(id, restarts);
      } else if (restarts > baseline) {
        throw new Error(
          `Container '${name}' is restarting (${restarts} restarts) rather than staying up. ` +
          `Check its logs for why it exits.`,
        );
      }

      const state = inspect.State;
      if (!state.Running) {
        throw new Error(
          `Container '${name}' exited with code ${state.ExitCode} before it could serve traffic.`,
        );
      }

      const health = state.Health?.Status;
      if (health === 'unhealthy') {
        throw new Error(`Container '${name}' started but failed its health check.`);
      }
      if (health === 'healthy') {
        waiting.delete(id);
        continue;
      }
      // No health check defined: accept once it has simply stayed up.
      if (!health && clock.now() >= settledBy) {
        waiting.delete(id);
      }
    }

    if (waiting.size === 0) break;
    if (clock.now() >= deadline) {
      throw new Error(
        `Timed out after ${Math.round(timeoutMs / 1000)}s waiting for ` +
        `${[...waiting.values()].join(', ')} to report healthy.`,
      );
    }
    await clock.wait(HEALTH_POLL_MS);
  }
}

/**
 * Remove containers this deploy created, and their rows.
 *
 * Best-effort by design: this runs while handling a failure, and a second
 * failure here must not replace the original error, which is the one that
 * explains what went wrong.
 */
async function discardGeneration(
  client: PodmanRestClient,
  created: CreatedContainer[],
): Promise<void> {
  for (const c of created) {
    try {
      await client.ensureContainerRemoved(c.containerId, true);
    } catch (e: any) {
      console.warn(`[deploy] Could not remove abandoned container ${c.name}:`, e.message);
      continue; // Keep the row and port reservation until removal is confirmed.
    }
    try {
      await db.delete(containers).where(eq(containers.id, c.rowId));
    } catch (e: any) {
      console.warn(`[deploy] Could not delete row for abandoned container ${c.name}:`, e.message);
    }
  }
}

/** A response timestamp is telemetry; only the installed content hash admits cleanup. */
async function routingReadyForCleanup(worker: typeof workers.$inferSelect): Promise<boolean> {
  if (worker.routingMode !== 'http') return true;
  const hash = await expectedRoutingHash(worker.id);
  const current = db.select({ hash: workers.configAppliedHash }).from(workers)
    .where(eq(workers.id, worker.id)).get();
  return current?.hash === hash;
}

/**
 * Stop and remove containers, and delete their rows. Releases their ports.
 *
 * The row is deleted only once the container is confirmed gone. Deleting it
 * regardless meant a removal that failed — an unreachable worker mid-cutover —
 * took the port out of Rudder's ledger while the container was still bound to
 * it on the host. `reservedPortsForWorker` reads those rows, so the next deploy
 * would be handed the same port and fail to bind, naming a port no tracked
 * container held. Keeping the row is the safe direction to be wrong in: the
 * reconciler reports it, and the next sweep tries the removal again.
 *
 * **"Already gone" is confirmation, not failure.** A container Podman does not
 * have is the goal state, reached by some other route — a manual `podman rm`, a
 * prune, a host that came back without its containers, or this function itself
 * having removed the container and then failed to delete the row. Treating it as
 * an error was a loop that could never terminate: every sweep asked for a
 * container that was not there, kept the row, and tried again on the next cycle.
 * The row held its host port out of the allocator permanently, was offered as a
 * fast-rollback target that could not work, and was invisible to the reconciler
 * because draining rows were excluded from the diff. The only evidence was a
 * warning on stdout. `ensureContainerRemoved` is where that judgement now lives,
 * and it is careful about *which* 404 it accepts.
 *
 * Returns the Podman ids of the containers that are now gone, so a caller
 * holding a container listing from before the sweep can drop them from it.
 */
async function reapContainers(
  client: PodmanRestClient,
  rows: Array<typeof containers.$inferSelect>,
): Promise<string[]> {
  const reaped: string[] = [];
  for (const row of rows) {
    try {
      await client.ensureContainerRemoved(row.containerId, true);
    } catch (e: any) {
      // One exception to "a failed removal keeps the row": a row the fleet sweep
      // has already recorded as `missing`. That word is only ever written after
      // a *successful* full container listing that did not contain this id — a
      // listing that fails sets `observedIsReal` false and writes nothing — so
      // it is better evidence than whatever this one delete just returned.
      //
      // Without this, a Podman whose 404 wording `isMissingContainer` does not
      // recognise puts the row straight back into the trap: unremovable by the
      // sweep, and unremovable by the operator, because the manual endpoint
      // fails the same way.
      if (!isAbsent(row.status)) {
        await recordReapFailure(row, e);
        continue;
      }
      console.warn(
        `[deploy] Removing the record for ${row.name}, which the last container listing ` +
          `did not contain, despite the delete failing:`,
        e?.message ?? e,
      );
    }
    // Outside the try above on purpose: if this throws, the container is gone
    // and the row survives — exactly the state the 404 path now repairs, so the
    // next sweep finishes the job instead of wedging on it.
    await db.delete(containers).where(eq(containers.id, row.id));
    reaped.push(row.containerId);
  }
  return reaped;
}

/**
 * Record that a reap attempt failed, so an unbounded retry becomes reportable.
 *
 * The counter is what `REAP_ATTEMPTS_BEFORE_REPORTING` compares against, and the
 * message is what the reconciler shows the operator — without it, the only
 * account of why a row will not go away is a `console.warn` nobody is reading.
 *
 * Deliberately does not touch `updatedAt`: that column is the retention clock
 * `retentionExpired` measures from, and bumping it here would push the deadline
 * out by one interval on every failure, so a row that kept failing would never
 * be judged expired either.
 */
async function recordReapFailure(
  row: typeof containers.$inferSelect,
  error: any,
): Promise<void> {
  const message = error?.message ?? String(error);
  const attempts = (row.reapAttempts ?? 0) + 1;
  console.warn(
    `[deploy] Could not remove superseded container ${row.name} (attempt ${attempts}):`,
    message,
    '— keeping its row so the host port stays reserved.',
  );
  try {
    await db
      .update(containers)
      .set({ reapAttempts: attempts, reapError: message })
      .where(eq(containers.id, row.id));
  } catch (e: any) {
    console.warn(`[deploy] Could not record the reap failure for ${row.name}:`, e?.message ?? e);
  }
}

/**
 * Remove draining generations whose retention window has passed.
 *
 * Called at the start of each deploy and from the metrics loop, so a retained
 * generation is cleaned up whether or not the application is deployed again.
 *
 * Reports the Podman ids it removed as well as the count. The metrics loop lists
 * every worker's containers *before* calling this and then hands that listing to
 * the reconciler, so without the ids a container this sweep had just removed was
 * still in the reconciler's observed set with its row already deleted — which is
 * precisely the shape of an orphan. Every successful reap raised a spurious
 * orphan finding, and a notification with it.
 */
/** Caller owns this worker's lock; read eligibility here, never before acquisition. */
async function sweepExpiredWithinLock(worker: typeof workers.$inferSelect): Promise<string[]> {
  const candidates = db.select({ container: containers, app: applications })
    .from(containers).innerJoin(applications, eq(containers.applicationId, applications.id))
    .where(and(eq(containers.workerId, worker.id), eq(containers.state, 'draining'))).all();
  const now = new Date();
  const eligible = candidates.filter(({ app, container }) =>
    retentionExpired(app, container.retainedAt ?? container.updatedAt, now)).map((r) => r.container);
  if (!eligible.length || !(await routingReadyForCleanup(worker))) return [];
  if (worker.routingMode === 'http') {
    await sleep(DRAIN_GRACE_MS);
    if (!(await routingReadyForCleanup(worker))) return [];
  }
  const client = getRestPodmanClient(worker);
  try { return await reapContainers(client, eligible); } finally { client.destroy(); }
}

export async function sweepExpiredGenerations(): Promise<{ reaped: number; removedContainerIds: string[] }> {
  const workerIds = db.selectDistinct({ id: containers.workerId }).from(containers)
    .where(eq(containers.state, 'draining')).all();
  const removedContainerIds: string[] = [];
  for (const { id } of workerIds) {
    if (!id) continue;
    try {
      const removed = await withLock(workerDeployLock(id), {
        operation: 'reap expired generations', holder: crypto.randomUUID(),
      }, async () => {
        const worker = db.select().from(workers).where(eq(workers.id, id)).get();
        return worker ? sweepExpiredWithinLock(worker) : [];
      });
      removedContainerIds.push(...removed);
    } catch (error) {
      if (!(error instanceof LockError)) console.warn('[deploy] Expiry sweep failed:', error);
    }
  }
  return { reaped: removedContainerIds.length, removedContainerIds };
}

/**
 * Remove `pending` generations belonging to a deploy that is no longer running.
 *
 * A blue-green deploy writes its container rows as `pending` and promotes them
 * to `active` at cutover. When the deploy fails, its own `catch` discards them.
 * When the *process* dies — SIGKILL, an OOM, a restart in the middle of a
 * deploy — that `catch` never runs, and nothing else ever looked at those rows
 * again: the reconciler does not route to them, no cutover will ever promote
 * them, and `sweepExpiredGenerations` only considers `draining`. They sat
 * there holding their host ports out of `reservedPortsForWorker` permanently,
 * with the containers themselves still on the worker, until somebody noticed
 * and redeployed by hand.
 *
 * The test for "no longer running" is the deployment row, not a timeout: a row
 * is orphaned exactly when its deploy has reached a terminal status, and an
 * in-flight deploy's is `pending` for its whole duration. Nothing here can
 * therefore tear down a generation that is still being built, however long it
 * takes — which a wall-clock threshold could not promise. `recoverInterrupted
 * Deploys` runs at startup and is what turns a killed process's `pending`
 * deployment into `failed`, so its containers become visible to this.
 *
 * Eligibility is read while owning the worker lock, including terminal history
 * status and current generation role. A busy worker is left to the next sweep.
 *
 * Called from the metrics loop, so an unreachable worker is simply retried.
 */
export async function sweepInterruptedGenerations(): Promise<{ reaped: number; removedContainerIds: string[] }> {
  const workerIds = db.selectDistinct({ id: containers.workerId }).from(containers)
    .where(eq(containers.state, 'pending')).all();
  const removedContainerIds: string[] = [];
  for (const { id } of workerIds) {
    if (!id) continue;
    try {
      const removed = await withLock(workerDeployLock(id), {
        operation: 'reap interrupted generations', holder: crypto.randomUUID(),
      }, async () => {
        const worker = db.select().from(workers).where(eq(workers.id, id)).get();
        if (!worker) return [];
        const eligible = db.select({ container: containers, status: deployments.status })
          .from(containers).leftJoin(deployments, eq(containers.deploymentId, deployments.id))
          .where(and(eq(containers.workerId, id), eq(containers.state, 'pending'))).all()
          .filter((r) => r.status == null || ['succeeded', 'failed', 'rolled_back'].includes(r.status))
          .map((r) => r.container);
        if (!eligible.length || !(await routingReadyForCleanup(worker))) return [];
        if (worker.routingMode === 'http') {
          await sleep(DRAIN_GRACE_MS);
          if (!(await routingReadyForCleanup(worker))) return [];
        }
        const client = getRestPodmanClient(worker);
        try { return await reapContainers(client, eligible); } finally { client.destroy(); }
      });
      removedContainerIds.push(...removed);
    } catch (error) {
      if (!(error instanceof LockError)) console.warn('[deploy] Interrupted sweep failed:', error);
    }
  }
  return { reaped: removedContainerIds.length, removedContainerIds };
}

/** Parse CPU string like "0.5", "2" -> cpuQuota (period=100000) */
function parseCpu(cpu: string): { cpuQuota: number; cpuPeriod: number } | undefined {
  if (!cpu) return undefined;
  const val = parseFloat(cpu);
  if (isNaN(val) || val <= 0) return undefined;
  return { cpuQuota: Math.floor(val * 100000), cpuPeriod: 100000 };
}

export interface DeployResult {
  success: boolean;
  message: string;
  error?: string;
  statusCode?: number;
  /**
   * The history row this attempt wrote, when it got as far as writing one.
   *
   * Returned so a caller can point the user straight at it. A failed deploy
   * records the output of the containers it then removed, and that row is the
   * only place it exists — naming it beats asking the reader to work out which
   * entry in the history was theirs.
   */
  deploymentId?: string;
}

/** A deploy failure that throws still names the row that recorded it. */
export interface DeployFailure extends Error {
  deploymentId?: string;
}

/**
 * SSH config for a worker, used by teardownAppNetwork to run the Netavark
 * stale-rule cleanup after a network is removed.
 *
 * Always null: SSH keys live in the browser vault, not on the server, so no
 * deploy path can open an SSH session on its own. Kept as a named seam so the
 * call sites read clearly and can be wired up if server-held keys return.
 */
export async function resolveWorkerSSHConfig(
  _worker: typeof workers.$inferSelect,
): Promise<null> {
  return null;
}

export interface DeployOptions {
  reportProgress?: ReportOperationProgress;
  rollback?: { configuration: DeploymentConfiguration; teamId: string | null };
  /** Scale the plan before validating quotas; persist only after admission. */
  replicas?: number;
  /** Check for changed image tags under the worker lock before deploying. */
  automaticImageUpdate?: boolean;
  /** Corrective deploys must not undo manual application/container stops. */
  respectRuntimeIntent?: boolean;
  /**
   * `deployments.image_digest` from the deployment being restored.
   *
   * Present only for a rollback or a redeploy of a historical version: the
   * containers are then created from those digests instead of whatever the
   * manifest's tags resolve to today, which is the entire point of recording
   * them. A digest the registry no longer has fails the deploy with a message
   * naming it rather than silently running something else.
   */
  pinnedDigests?: string | null;
}

/**
 * Long enough to cover the slowest legitimate deploy, which is a pull plus the
 * application's health timeout, the drain grace and the cutover convergence
 * wait. `withLock` treats a lock older than this as abandoned, so it has to
 * exceed the real worst case or a slow deploy would be overrun by the next one.
 */
function deployLockTtlMs(app: { healthTimeoutSeconds?: number | null }): number {
  return (
    healthTimeoutMs(app) +
    DRAIN_GRACE_MS +
    CUTOVER_CONVERGENCE_TIMEOUT_MS +
    // Headroom for image pulls, which are unbounded and not otherwise counted.
    15 * 60_000
  );
}

/** The refusal a caller sees when another deploy already holds the worker. */
function busyResult(workerName: string): DeployResult {
  return {
    success: false,
    message:
      `Another deploy is already running on worker "${workerName}". Host ports and container ` +
      `names are allocated per worker, so deploys are run one at a time. Try again once it finishes.`,
    statusCode: 409,
  };
}

/**
 * Execute a deploy for the given application.
 *
 * Serialized per worker — see `workerDeployLock`. The application and worker
 * are resolved here so the lock can be keyed before any allocation happens;
 * `deployApplication` looks them up again, which costs two indexed reads and
 * keeps the locking separable from the deploy itself.
 *
 * @param applicationId - the application to deploy
 * @param deployedByUserId - the user who triggered the deploy (null for webhook triggers)
 * @param options - see DeployOptions; rollback supplies the recorded digests
 */
export async function executeApplicationDeploy(
  applicationId: string,
  deployedByUserId: string | null = null,
  options: DeployOptions = {},
): Promise<DeployResult> {
  const target = await db
    .select({ app: applications, worker: workers })
    .from(applications)
    .innerJoin(workers, eq(applications.workerId, workers.id))
    .where(eq(applications.id, applicationId))
    .get();

  // Never fall through to an unlocked deploy: assignment can change while the
  // query above is awaiting, including assigning a worker to an undeployed app.
  if (!target) {
    const app = await db.select({ workerId: applications.workerId }).from(applications)
      .where(eq(applications.id, applicationId)).get();
    if (!app) return { success: false, message: 'Application not found', statusCode: 404 };
    if (!app.workerId) return { success: false, message: 'No worker assigned to this application', statusCode: 400 };
    return { success: false, message: 'Worker not found or assignment changed; retry the deployment', statusCode: 404 };
  }

  try {
    return await withLock(
      workerDeployLock(target.worker.id),
      {
        operation: `deploy ${target.app.name}`,
        holder: `${process.pid}:${crypto.randomUUID()}`,
        ttlMs: deployLockTtlMs(target.app),
      },
      () => withTeamDeployQuota(target.app.teamId,
        () => withApplicationDeploymentDomains(applicationId,
          () => deployApplication(applicationId, deployedByUserId, options, target.worker.id, target.app.teamId),
          options.rollback?.configuration)),
    );
  } catch (e) {
    if (e instanceof TeamQuotaBusyError) return { success: false, message: e.message, statusCode: 409 };
    if (e instanceof LockError) return busyResult(target.worker.name);
    if (e instanceof DomainReservationError) return { success: false, message: e.message, statusCode: 409 };
    if (e instanceof ManifestError) return { success: false, message: e.message, statusCode: 400 };
    throw e;
  }
}

async function deployApplication(
  applicationId: string,
  deployedByUserId: string | null,
  options: DeployOptions,
  lockedWorkerId: string,
  lockedTeamId: string | null,
): Promise<DeployResult> {
  let app = await db.select().from(applications).where(eq(applications.id, applicationId)).get();
  if (!app) return { success: false, message: 'Application not found', statusCode: 404 };
  if (app.workerId !== lockedWorkerId) {
    return { success: false, message: 'Worker assignment changed; retry the deployment', statusCode: 409 };
  }
  if (app.teamId !== lockedTeamId) {
    return { success: false, message: 'Team assignment changed; retry the deployment', statusCode: 409 };
  }
  const rollback = options.rollback;
  if (rollback && rollback.teamId !== app.teamId) {
    return { success: false, message: 'Team assignment changed; retry the rollback', statusCode: 409 };
  }
  const originalConfiguration = { manifest: app.manifest, environment: app.environment, volumes: app.volumes };
  if (rollback) app = { ...app, ...rollback.configuration };
  if (options.replicas !== undefined) {
    if ((app.type !== 'single' && app.type !== 'k8s') || !Number.isInteger(options.replicas) || options.replicas < 1 || options.replicas > 10) {
      return { success: false, message: 'Scaling requires a single container or Kubernetes application and 1–10 replicas', statusCode: 400 };
    }
    app = { ...app, replicas: options.replicas };
    if (app.type === 'k8s' && app.manifest) {
      try {
        const manifest = JSON.parse(app.manifest);
        manifest.spec = { ...manifest.spec, replicas: options.replicas };
        app = { ...app, manifest: JSON.stringify(manifest) };
      } catch { /* YAML keeps its existing representation. */ }
    }
  }
  if (options.respectRuntimeIntent || options.automaticImageUpdate) {
    const stopped = await db.select({ id: containers.id }).from(containers)
      .where(and(eq(containers.applicationId, applicationId), eq(containers.state, 'active'), eq(containers.desiredStatus, 'stopped')))
      .get();
    if (app.desiredStatus === 'stopped' || stopped) {
      return {
        success: false,
        message: 'This application has manually stopped containers. Start them or explicitly deploy the application to resume it.',
        statusCode: 409,
      };
    }
  }
  if (!app.workerId) return { success: false, message: 'No worker assigned to this application', statusCode: 400 };

  const worker = await db.select().from(workers).where(eq(workers.id, app.workerId)).get();
  if (!worker) return { success: false, message: 'Worker not found', statusCode: 404 };
  if (worker.routingMode !== 'http' && (app.adminNetworkPolicy || app.teamNetworkPolicy)) {
    return { success: false, message: CONTROL_PLANE_ROUTING_REQUIRED, statusCode: 409 };
  }

  let middlewareOpts;
  try { middlewareOpts = buildMiddlewareOpts(app); }
  catch (error) {
    if (error instanceof InvalidAppOidcConfig) return { success: false, message: error.message, statusCode: 400 };
    throw error;
  }

  let pinnedDigests = options.pinnedDigests;
  if (options.automaticImageUpdate) {
    if (!imageUpdateIsDue(app) || worker.status !== 'online') {
      return { success: true, message: 'Automatic image check skipped' };
    }
    // Written inside the lock: contention must not postpone a check that never
    // ran. Persist attempts too, so registry failures retry at the chosen rate.
    await db.update(applications).set({ autoUpdateLastCheckedAt: new Date() })
      .where(eq(applications.id, app.id));
    const update = await resolveApplicationImageUpdate(app, worker);
    if (!update) return { success: true, message: 'No new image available' };

    const currentApp = await db.select().from(applications).where(eq(applications.id, app.id)).get();
    const currentWorker = await db.select().from(workers).where(eq(workers.id, worker.id)).get();
    if (!currentApp || !imageUpdateConfigurationIsCurrent(app, currentApp) ||
        !currentWorker || currentWorker.status !== 'online' ||
        currentWorker.routingRevision !== worker.routingRevision ||
        currentWorker.podmanApiUrl !== worker.podmanApiUrl ||
        currentWorker.podmanCaCert !== worker.podmanCaCert ||
        currentWorker.podmanClientCert !== worker.podmanClientCert ||
        currentWorker.podmanClientKey !== worker.podmanClientKey) {
      return { success: true, message: 'Configuration changed during the image check; deployment skipped' };
    }
    pinnedDigests = update.pinnedDigests;
  }

  const globalOidcConfigured = !!(
    worker.oidcEnabled && worker.oidcProviderUrl && worker.oidcClientId &&
    worker.oidcClientSecret && worker.baseDomain
  );

  // In http routing mode the worker fetches the OIDC middleware together with
  // the routers that reference it, so the two can never be out of step and the
  // manual push is gone.
  const httpRouting = worker.routingMode === 'http';

  // Attaching global-oidc@file to a router whose worker has no such middleware
  // makes Traefik drop the router outright — the app 404s instead of asking for
  // a login.  Deploying without it would be worse: the app would silently come
  // back unauthenticated.  Refuse instead, and say what to do.
  if (!httpRouting && globalOidcConfigured && !worker.oidcAppliedAt) {
    return {
      success: false,
      message:
        `Global OIDC is enabled on worker "${worker.name}" but has not been pushed to its Traefik yet. ` +
        `Open the worker's Settings tab and click "Apply to Traefik", then deploy again. ` +
        `Deploying now would either take the application offline or publish it without authentication.`,
      statusCode: 409,
    };
  }

  const globalOidcEnabled = globalOidcConfigured;

  // The per-application OIDC middleware that carries this application's tokens
  // lives in the same pushed file, and is generated from the application row as
  // it stood when the push happened. An edit since then means the file cannot
  // contain it, the router would name a middleware Traefik does not have, and
  // the application 404s — the same failure the check above exists to prevent,
  // reached by editing rather than by never pushing.
  //
  // `http`-mode workers cannot get here: they fetch the middleware and the
  // router together, so there is no window in which one exists without the other.
  if (
    !httpRouting &&
    globalOidcConfigured &&
    usesGlobalOidc(globalOidcEnabled, middlewareOpts) &&
    usableTokenHeaders({
      idTokenHeader: app.oidcIdTokenHeader,
      accessTokenHeader: app.oidcAccessTokenHeader,
    }) &&
    (!worker.oidcAppliedAt || worker.oidcAppliedAt < app.updatedAt)
  ) {
    return {
      success: false,
      message:
        `"${app.name}" forwards its OIDC tokens, and the middleware that does it has not been pushed to ` +
        `worker "${worker.name}" since the setting last changed. Open the worker's Settings tab and click ` +
        `"Apply to Traefik", then deploy again. Deploying now would take the application offline.`,
      statusCode: 409,
    };
  }

  if (!app.manifest) {
    return { success: false, message: 'No manifest found', statusCode: 400 };
  }

  // Blue/green needs somewhere to express "this generation serves traffic and
  // that one does not" without recreating containers, which is exactly what
  // control-plane routing provides — so it turns on with the same per-worker
  // switch. A labels-mode worker keeps the destroy-then-create path.
  //
  // Applications that bind fixed host ports are excluded regardless of routing
  // mode — two generations cannot both hold the same port. Only a
  // single-container application can ask for one; compose and Kubernetes
  // manifests both have their host ports allocated.
  const blueGreen = supportsBlueGreen(worker) && !declaresFixedHostPorts(app);

  // A blue/green deploy onto a worker that has never taken a configuration from
  // us cannot do anything except waste resources.
  //
  // In http routing mode containers are created without `traefik.*` labels —
  // routing comes from the fetched document — so a generation the worker never
  // learns about is not reachable by anything. The cutover then fails to
  // converge, the previous generation is put back into service, and the new one
  // is left running and unroutable. Repeat that per deploy and the generations
  // accumulate without bound: seen in production at g3 with every one of them
  // dead weight holding ports, memory and disk.
  //
  // Refusing costs nothing — the deploy could not have worked — and it says
  // which of the two very different problems this is, because a worker that has
  // never fetched is usually not a Rudder fault at all.
  if (blueGreen && !worker.configFetchedAt) {
    const seen = worker.configFetchStatus;
    const detail = worker.configFetchDetail;
    const because =
      seen == null
        ? 'It has not reported a fetch attempt yet.'
        : seen === 0
          ? 'Its last attempt could not reach the control plane at all.'
          : detail === 'proxy-auth'
            ? `Its last attempt was answered ${seen} by something in front of the control plane that demands its ` +
              `own credentials — the routing endpoint has to be reachable with only its bearer token.`
            : `Its last attempt was answered ${seen}.`;

    return {
      success: false,
      message:
        `Worker "${worker.name}" has never fetched its routing configuration, so a deploy would create ` +
        `containers that nothing can route to and leave the current ones serving. ${because} ` +
        `Fix the worker's routing fetch first — its Settings tab shows the last attempt — or switch it back ` +
        `to container labels to deploy in the meantime.`,
      statusCode: 409,
    };
  }

  // Fetching is not enough any more: a cutover waits for the worker to report,
  // by content hash, that its Traefik has installed the configuration. A worker
  // provisioned before acknowledgements existed fetches every ten seconds and
  // never reports, so it passes the check above and then strands a candidate on
  // every deploy — the cutover times out, the previous generation is put back,
  // and the candidate is kept "until the worker acknowledges its exclusion",
  // which on that worker is never. `sweepInterruptedGenerations` is gated on the
  // same acknowledgement, so nothing reaps them either. Seen in production with
  // one application at ten running generations, one per automatic image check.
  //
  // A healthy worker is normally already converged here; the wait only absorbs a
  // routing change that landed in the last poll interval. 503 rather than 409,
  // because 409 means "busy, retry" to the automatic image checker, which then
  // retries silently — exactly how the pile-up went unnoticed.
  if (blueGreen && !(await waitForRoutingAcknowledgement(worker.id, await expectedRoutingHash(worker.id)))) {
    return {
      success: false,
      message:
        `Worker "${worker.name}" fetches its routing configuration but has not acknowledged installing the ` +
        `current one, so a deploy would start a new version that traffic can never be switched to. This is ` +
        `what a worker provisioned before routing acknowledgements looks like — re-provision it to install ` +
        `the current routing scripts. Nothing was created.`,
      statusCode: 503,
    };
  }

  // Containers already deployed for this application. On the legacy path they
  // are removed before anything new is created; on the blue/green path they go
  // on serving until the new generation is verified.
  const existingContainers = await db
    .select()
    .from(containers)
    .where(eq(containers.applicationId, app.id))
    .all();

  const generation = nextGeneration(existingContainers.map((c) => c.generation));
  /** Only blue/green needs distinct names — see the module comment. */
  const nameFor = (base: string) => (blueGreen ? generationalName(base, generation) : base);
  /** New containers are invisible to the routing config until cutover. */
  const initialState = blueGreen ? 'pending' : 'active';
  /** Everything created by this deploy, so a failure can undo exactly it. */
  const createdContainers: CreatedContainer[] = [];
  /**
   * Plaintext of the secrets this deploy injects.
   *
   * Held only so the failure path can mask them out of captured container
   * output: an application that prints its configuration at startup is exactly
   * the kind that then fails to start. Filled once the secrets are resolved
   * below, and read nowhere else.
   */
  let injectedSecretValues: string[] = [];

  let team: typeof teams.$inferSelect | undefined;
  if (app.teamId) {
    team = await db.select().from(teams).where(eq(teams.id, app.teamId)).get();
  }

  // ── Plan ────────────────────────────────────────────────────────────────
  // Built before the deployment row exists and before anything is torn down,
  // so a manifest Rudder will not deploy costs the application nothing.
  //
  // Ports already held on this worker are excluded from allocation. The
  // application's own are released only on the legacy path, where its
  // containers are removed later in this same deploy; a blue/green deploy
  // leaves the previous generation running on them.
  const takenPorts = await reservedPortsForWorker(worker.id, blueGreen ? undefined : app.id);

  // Intent comes from `desiredState`, which the reconciler also calls. Two
  // definitions of what should be running would eventually disagree, and the
  // disagreement would show up as a reconciler wanting to rebuild a fleet that
  // was already correct.
  const volumeRegistry = await resolveVolumeRegistry(app.volumes);

  const writers = new Set<string>();
  let desired: DesiredApp;
  try {
    desired = desiredState({
      app,
      worker,
      team,
      volumeRegistry,
      takenHostPorts: takenPorts,
      allocatePort: () => {
        const port = pickFreePort(takenPorts);
        takenPorts.add(port);
        return port;
      },
    });
    // Validate and collect normalized sources before teardown. Policy is applied
    // again per container during creation, but by then the legacy path has
    // already removed the previous generation — so a denied host path would
    // take the application down before saying why.
    for (const { planned } of desired.containers) {
      const { binds } = realizeMounts(planned.mounts, { owner: app.id });
      for (const source of writableBinds(binds)) writers.add(source);
    }
  } catch (e: any) {
    // A manifest that cannot be deployed as written. Nothing has been created,
    // nothing torn down, and no deployment row records the attempt.
    if (e instanceof ManifestError || e instanceof MountPolicyError) {
      return { success: false, message: e.message, statusCode: 400 };
    }
    throw e;
  }

  const plan: DeploymentPlan = {
    containers: desired.containers.map((c) => c.planned),
    notes: desired.notes,
  };
  const domainConflict = await claimDeploymentDomains(
    plan.containers.flatMap((container) => container.routes.map((route) => route.domain)), app.id,
  );
  if (domainConflict) return { success: false, message: domainConflict, statusCode: 409 };
  const quota = await checkDeployQuota(app.teamId, app.id, plan, {
    keepInactive: blueGreen,
    keepActive: blueGreen && retentionMs(app) > 0,
  });
  if (!quota.allowed) return { success: false, message: quota.message ?? 'Team quota exceeded', statusCode: 403 };
  if (options.automaticImageUpdate) plan.notes.push('Automatically deployed after detecting a new image digest.');
  // Destroyed in the `finally`: an abandoned client keeps its agent's sockets open
  // for the life of the process, the same leak the deploy client below avoids.
  const volumeClient = getRestPodmanClient(worker);
  try {
    await assertDeploymentVolumeAccess(app, worker, plan, volumeClient, originalConfiguration);
  } catch (error) {
    if (error instanceof AuthorizationError) return { success: false, message: error.message, statusCode: error.statusCode };
    throw error;
  } finally {
    volumeClient.destroy();
  }
  // Keyed by name, not by key: the replicas of a single-container application
  // all share one key and differ only by name.
  const specHashes = new Map(desired.containers.map((c) => [c.name, c.specHash]));

  // ── Record deployment ──────────────────────────────────
  const lastDeployment = await db.select({ version: deployments.version })
    .from(deployments)
    .where(eq(deployments.applicationId, app.id))
    .orderBy(desc(deployments.version))
    .limit(1)
    .get();
  const nextVersion = (lastDeployment?.version ?? 0) + 1;

  // The plan's own answer, not a guess from the manifest column. Reading it
  // back out of the manifest meant a compose file that failed `JSON.parse` was
  // stored here whole — environment block, API keys and all — and shown in the
  // deployment history.
  const deployImage = plan.containers[0]?.image ?? null;

  // Rollback pins the historical bytes; automatic updates pin the bytes just
  // checked. An ordinary deploy resolves the tags fresh.
  const requestedDigests = parseDigestRecord(pinnedDigests);
  // Filled in as containers are created, then written back to this deployment
  // row so the next rollback has something to pin to.
  const deployedDigests = new Map<string, string>();

  const deploymentId = crypto.randomUUID();
  options.reportProgress?.('preparing', deploymentId);
  await db.insert(deployments).values({
    id: deploymentId,
    applicationId: app.id,
    version: nextVersion,
    manifest: app.manifest,
    environment: app.environment,
    volumes: app.volumes,
    image: deployImage,
    status: 'pending',
    deployedBy: deployedByUserId,
    // What this deploy did not do exactly as the manifest asked. Stored on the
    // row rather than logged, so it reaches the person who wrote the manifest.
    notes: plan.notes.length > 0 ? JSON.stringify(plan.notes) : null,
    createdAt: new Date(),
  });

  if (options.automaticImageUpdate) {
    try {
      await db.insert(auditLogs).values({
        id: crypto.randomUUID(),
        teamId: app.teamId,
        action: 'DEPLOY',
        resourceType: 'application',
        resourceId: app.id,
        details: JSON.stringify({ via: 'image_update', deploymentId, imageDigest: pinnedDigests }),
        createdAt: new Date(),
      });
    } catch (error) {
      console.error('[image-updates] Failed to write deployment audit log:', error);
    }
  }

  // Built once and destroyed in the `finally` below. The agent keeps its TLS
  // sockets alive, so abandoning one leaks them for the life of the process —
  // and the failure path used to build a *second* client to discard the failed
  // generation with, leaking that one too.
  let podmanClient: PodmanRestClient | null = null;
  const handoff = new StorageHandoff();
  let released = false;
  let cutoverCommitted = false;
  let previousActive: Array<typeof containers.$inferSelect> = [];

  try {
    podmanClient = getRestPodmanClient(worker);

    // Resolve SSH config once; used for post-teardown Netavark cleanup
    const workerSSHConfig = await resolveWorkerSSHConfig(worker);

    if (blueGreen) {
      // Keep old containers for recovery, including writers stopped at startup.
      //
      // The network is not touched either: both generations attach to the same
      // one. Recreating it between generations is what made the Netavark stale
      // DNAT rules bite, so not doing it removes that failure mode as well.
      //
      // What is cleaned up first is any generation left behind by an earlier
      // deploy's retention window, so its ports come back before this deploy
      // allocates.
      try {
        await sweepExpiredWithinLock(worker);
      } catch (e: any) {
        console.warn('[deploy] Could not sweep expired generations:', e.message);
      }
    } else {
      // ── Legacy path: clean up existing containers before redeploy ──────────
      // Disconnect old containers from their network, then remove it.
      // Pass workerSSHConfig so teardownAppNetwork can run the Netavark iptables
      // cleanup over SSH immediately after the network is deleted, preventing
      // stale DNAT rules from shadowing the new container's port bindings.
      const oldContainerIds = existingContainers.map(c => c.containerId);
      try {
        await teardownAppNetwork(podmanClient, app.id, oldContainerIds, workerSSHConfig);
      } catch (e: any) {
        console.warn('Failed to teardown old network:', e.message);
      }

      for (const existing of existingContainers) {
        // Abort on a real failure. The row is what reserves the container's host
        // port: deleting it while the container still runs leaves a port nothing
        // tracks, and the next create on it fails. Already-gone counts as removed.
        try {
          await podmanClient.ensureContainerRemoved(existing.containerId, true);
        } catch (e: any) {
          throw new Error(`Could not remove previous container ${existing.name}: ${e.message}`);
        }
        await db.delete(containers).where(eq(containers.id, existing.id));
      }
    }

    // ── Execute ───────────────────────────────────────────────────────────
    // One loop, whatever the application was written as. Everything that used
    // to be repeated per format — secrets, digests, labels, rows, start —
    // happens here and only here.
    const networkName = await ensureAppNetwork(podmanClient, app.id);
    const appSecrets = await resolveSecrets(app.teamId);
    injectedSecretValues = [
      ...appSecrets.env.map((entry) => entry.slice(entry.indexOf('=') + 1)),
      ...appSecrets.files.map((f) => f.value),
    ];

    for (const planned of plan.containers) {
      try {
        const digestKey = planned.digestKey ?? planned.key;
        const image = pinnedImageFor(digestKey, requestedDigests, planned.image);

        // A value the manifest sets wins over a secret of the same name: the
        // manifest is the more specific statement of intent.
        const declared = new Set(planned.env.map((e) => e.split('=')[0]));
        const env = [
          ...appSecrets.env.filter((s) => !declared.has(s.split('=')[0])),
          ...planned.env,
        ];

        const labels = { ...planned.labels };
        if (planned.routes.length > 0 && !httpRouting) {
          Object.assign(labels, routingLabels(planned.routes, middlewareOpts, globalOidcEnabled));
        }

        const containerName = nameFor(planned.name);
        const files: PlannedFile[] = [
          ...(planned.files ?? []),
          ...appSecrets.files.map((f) => ({
            dir: SECRETS_DIR,
            name: f.name,
            content: f.value,
            mode: 0o400,
          })),
        ];

        options.reportProgress?.('creating');
        const containerResult = await podmanClient.createContainer({
          name: containerName,
          image,
          env,
          ports: Object.keys(planned.ports).length > 0 ? planned.ports : undefined,
          labels,
          restartPolicy: planned.restartPolicy,
          command: planned.command,
          entrypoint: planned.entrypoint,
          workingDir: planned.workingDir,
          memory: planned.memory,
          cpuQuota: planned.cpuQuota,
          cpuPeriod: planned.cpuPeriod,
          healthcheck: planned.healthcheck,
          networkMode: networkName,
          networkAliases: planned.aliases,
          ...containerMounts(planned.mounts, appSecrets.files.length > 0, app.id),
        });

        // Track the external effect immediately: file delivery, digest lookup,
        // or the FK insert can all fail after Podman has created the container.
        const rowId = crypto.randomUUID();
        createdContainers.push({ rowId, containerId: containerResult.Id, name: containerName });

        await deliverFiles(podmanClient, containerResult.Id, files);

        // Resolved after createContainer, which pulls: this is the digest of
        // what is about to run, not of a stale local copy. Replicas share an
        // image, so it is resolved once.
        if (!deployedDigests.has(digestKey)) {
          const digest = await podmanClient.resolveImageDigest(image);
          if (digest) deployedDigests.set(digestKey, digest);
        }

        await db.insert(containers).values({
          id: rowId,
          applicationId: app.id,
          workerId: worker.id,
          containerId: containerResult.Id,
          name: containerName,
          image,
          status: 'created',
          // Every binding, not just the routed one: `reservedPortsForWorker`
          // reads this column, and a container's second published port has to
          // stay reserved too or a later deploy will be handed it.
          ports: Object.keys(planned.ports).length > 0 ? JSON.stringify(planned.ports) : null,
          exposedPort: planned.routes[0]?.hostPort ?? null,
          domain: planned.routes[0]?.domain ?? null,
          routerName: planned.routes[0]?.routerName ?? null,
          // The whole ordered set, including the one above. Null rather than
          // `[]` when there is nothing to route, so a container with no routes
          // is indistinguishable from one deployed before this column existed —
          // both mean "read the primary columns".
          routes: planned.routes.length > 0 ? JSON.stringify(planned.routes) : null,
          labels: JSON.stringify(redactSecretLabels(labels)),
          generation,
          state: initialState,
          deploymentId,
          // What the reconciler compares against. Recorded from the plan that
          // produced this container, so a later pass computing the same intent
          // reads it as current without needing to inspect the container.
          specHash: specHashes.get(planned.name) ?? null,
          ...plannedResources(planned),
          createdAt: new Date(),
          updatedAt: new Date(),
        });
        options.reportProgress?.('starting');
        if (blueGreen && writers.size && !released) {
          const previous = db.select().from(containers).where(eq(containers.applicationId, app.id)).all()
            .filter(row => row.id !== rowId);
          await handoff.release(podmanClient, previous, writers);
          released = true;
        }
        await handoff.start(podmanClient, containerResult.Id);
        await db.update(containers)
          .set({ status: 'running', updatedAt: new Date() })
          .where(eq(containers.id, rowId));
        if (!blueGreen) {
          const row = db.select().from(containers).where(eq(containers.id, rowId)).get()!;
          await restoreContainerRestart(podmanClient, row);
        }
      } catch (e: any) {
        console.error(`Failed to create container ${planned.name}:`, e);
        // Keep the type: a mount the policy rejects is the user's to fix, and
        // wrapping it in a plain Error turned a 400 into a 500.
        const message = `Container '${planned.key}' failed to deploy: ${e.message}`;
        throw e instanceof MountPolicyError ? new MountPolicyError(message) : new Error(message);
      }
    }

    if (blueGreen) {
      // ── Verify ────────────────────────────────────────────────────────────
      // Nothing routes to the new containers yet. A failure here throws, and
      // the catch below stops candidates and resumes any displaced writers.
      options.reportProgress?.('verifying');
      await verifyGeneration(podmanClient, createdContainers, healthTimeoutMs(app));

      // ── Cut over ──────────────────────────────────────────────────────────
      // One pair of updates moves the traffic. The worker's next fetch sees the
      // new servers and stops seeing the old ones — no container is recreated,
      // which is what makes the switch atomic from Traefik's point of view.
      options.reportProgress?.('routing');
      const newRowIds = new Set(createdContainers.map((c) => c.rowId));
      const superseded = db.select().from(containers).where(eq(containers.applicationId, app.id)).all()
        .filter((c) => !newRowIds.has(c.id));
      previousActive = superseded.filter((c) => c.state === 'active');
      // Durable boot exclusion precedes demotion, including on Podman 4.9.
      for (const row of superseded) await suppressContainerRestart(podmanClient, row);
      commitGenerationCutover(worker.id, [...newRowIds], previousActive.map((c) => c.id), deploymentId, app.id, 'running', rollback?.configuration);
      cutoverCommitted = true;
      // Traffic has already moved to the new generation, so a failure restoring
      // its restart policy must not fail a deploy that is serving. It is logged
      // and boot recovery re-applies the intent; rolling the cutover back here
      // would be the larger harm.
      for (const row of db.select().from(containers).where(inArray(containers.id, [...newRowIds])).all()) {
        try {
          await restoreContainerRestart(podmanClient, row);
        } catch (e: any) {
          console.warn(`[deploy] Restart policy for ${row.name} not restored after cutover:`, e.message);
        }
      }
      const routingHash = await expectedRoutingHash(worker.id);
      if (previousActive.length) db.update(containers).set({ drainConfigHash: routingHash })
        .where(inArray(containers.id, previousActive.map((c) => c.id))).run();

      if (superseded.length > 0) {
        options.reportProgress?.('acknowledging');
        const converged = await waitForRoutingAcknowledgement(worker.id, routingHash);
        if (!converged) {
          options.reportProgress?.('restoring');
          // Missing ACK does not prove the candidate was never installed. Revert
          // roles, then confirm exclusion before destroying a possible backend.
          const candidateRows = db.select().from(containers).where(inArray(containers.id, [...newRowIds])).all();
          for (const row of candidateRows) await suppressContainerRestart(podmanClient, row);
          revertGenerationCutover(worker.id, previousActive.map((c) => c.id), [...newRowIds], deploymentId, app.id, app.desiredStatus, rollback && originalConfiguration);
          await handoff.restore(podmanClient);
          for (const row of previousActive) {
            if ((row.desiredStatus ?? app.desiredStatus) === 'running') await restoreContainerRestart(podmanClient, row);
          }
          const revertedHash = await expectedRoutingHash(worker.id);
          const safeToDiscard = await waitForRoutingAcknowledgement(worker.id, revertedHash);
          cutoverCommitted = !safeToDiscard;
          if (safeToDiscard) {
            await sleep(DRAIN_GRACE_MS);
            await discardGeneration(podmanClient, createdContainers);
          }
          const message = safeToDiscard
            ? 'Routing installation was not acknowledged. The previous generation was restored and the candidate removed.'
            : 'Routing installation was not acknowledged. Previous roles were restored; candidate containers are retained until the worker acknowledges their exclusion.';
          await db.update(deployments).set({ status: 'failed', finishedAt: new Date(), notes: message, errorMessage: message })
            .where(eq(deployments.id, deploymentId));
          return { success: false, message, statusCode: 409, deploymentId };
        } else {
          // Traffic is on the new generation. The old containers are still
          // finishing whatever they had in flight when the routing changed —
          // Traefik does not drain connections, so this wait is what protects
          // those requests.
          options.reportProgress?.('draining');
          await sleep(DRAIN_GRACE_MS);

          if (retentionMs(app) > 0) {
            // Kept for a fast rollback: stopped, so it holds no CPU and serves
            // nothing, but present, so restarting it is seconds rather than a
            // pull and a recreate. Its ports stay reserved for the same reason.
            for (const old of superseded) {
              try {
                if (!handoff.stopped.has(old.containerId)) await podmanClient.stopContainer(old.containerId);
                await db
                  .update(containers)
                  // Podman's word for this, not ours. Writing `stopped` here put
                  // the row permanently at odds with what the fleet sweep reads
                  // back from `/containers/json`, so the very next cycle
                  // "corrected" the status and stamped `updatedAt` — which is the
                  // retention clock, so every retained generation silently got an
                  // extra interval of life.
                  .set({ status: 'exited', updatedAt: new Date() })
                  .where(eq(containers.id, old.id));
              } catch (e: any) {
                console.warn(`[deploy] Could not stop retained container ${old.name}:`, e.message);
              }
            }
          } else {
            await reapContainers(podmanClient, superseded);
          }
        }
      }
    }

    // Mark deployment as succeeded, recording what actually ran. Null when no
    // image reported a digest — an honest "unknown" that rollback falls back
    // from, rather than the tag masquerading as provenance.
    // A scale is written here and nowhere earlier: a deploy that fails must not
    // leave the row saying N replicas while one runs. The k8s manifest carries
    // its own replica count, so it moves with the column.
    const scale = options.replicas !== undefined
      ? { replicas: options.replicas, ...(app.type === 'k8s' ? { manifest: app.manifest } : {}) }
      : {};
    db.transaction((tx) => {
      tx.update(applications).set({ ...rollback?.configuration, ...scale, desiredStatus: 'running', updatedAt: new Date() })
        .where(eq(applications.id, applicationId)).run();
      tx.update(deployments)
        .set({
          status: 'succeeded',
          imageDigest: serializeDigestRecord(deployedDigests),
          finishedAt: new Date(),
        })
        .where(eq(deployments.id, deploymentId)).run();
    });

    return { success: true, message: 'Application deployed', deploymentId };
  } catch (error: any) {
    console.error('Deployment error:', error);
    if (!cutoverCommitted && podmanClient) {
      options.reportProgress?.('cleaning');
      // Disabling boot on old rows may have partially succeeded before cutover.
      for (const old of previousActive) {
        const row = db.select().from(containers).where(eq(containers.id, old.id)).get();
        if (row?.state === 'active' && (row.desiredStatus ?? app.desiredStatus) === 'running') {
          try { await restoreContainerRestart(podmanClient, row); }
          catch (restoreError) { console.warn('[deploy] Boot intent recovery will retry:', restoreError); }
        }
      }
    }

    // What the containers printed, read *before* anything is discarded below.
    //
    // This is the only window in which it can be read at all on the blue/green
    // path: `discardGeneration` removes the containers and their rows, and the
    // logs endpoint needs both. Every failure message that ends "check its logs"
    // used to be pointing at something that no longer existed by the time anyone
    // read it.
    //
    // Best-effort, and never allowed to throw — the error above is the one worth
    // reporting, not whatever the worker says about reading a log.
    let capturedOutput: string | null = null;
    if (podmanClient && createdContainers.length > 0) {
      try {
        capturedOutput = serializeCapturedOutput(
          await captureContainerOutput(podmanClient, createdContainers, {
            mask: injectedSecretValues,
          }),
        );
      } catch (e: any) {
        console.warn('[deploy] Could not capture container output:', e?.message ?? e);
      }
    }

    if (!cutoverCommitted && podmanClient) {
      try { await handoff.restore(podmanClient); }
      catch (restoreError) {
        error = new Error(`${error.message}. Could not restore the previous writers: ${restoreError}`);
      }
    }

    // Undo exactly what this deploy created. Only on the blue/green path: the
    // legacy path has already removed the previous generation, so tearing the
    // new one down would leave the application with nothing running at all,
    // where leaving the partial deploy in place at least keeps some of it up.
    if (!cutoverCommitted && createdContainers.length > 0) {
      try {
        // Reuse the client this deploy already has. Only build one if the
        // failure was `getRestPodmanClient` itself, in which case there is
        // nothing to discard with anyway and this throws into the catch below.
        podmanClient ??= getRestPodmanClient(worker);
        const discarded = blueGreen ? createdContainers : createdContainers.filter((c) =>
          !db.select({ id: containers.id }).from(containers).where(eq(containers.id, c.rowId)).get());
        await discardGeneration(podmanClient, discarded);
      } catch (e: any) {
        console.warn('[deploy] Could not fully discard the failed generation:', e.message);
      }
    }

    // Mark deployment as failed, with the output that explains why. Past the
    // cutover the new containers are the ones serving, so the row says so and
    // records the digests they run; otherwise it reads as though nothing started.
    try {
      await db.update(deployments)
        .set({
          status: 'failed',
          errorMessage: cutoverCommitted
            ? `The new generation was switched to and is serving, but the deploy did not finish: ${error.message}`
            : error.message,
          failureLogs: capturedOutput,
          ...(cutoverCommitted ? { imageDigest: serializeDigestRecord(deployedDigests) } : {}),
          finishedAt: new Date(),
        })
        .where(eq(deployments.id, deploymentId));
    } catch { /* best-effort */ }

    // A rejected mount is a manifest problem, not a server fault — report it
    // as a 400 with the policy message so the user can fix the definition.
    if (error instanceof MountPolicyError) {
      return { success: false, message: error.message, statusCode: 400, deploymentId };
    }

    // Carried on the error rather than returned, because this path rethrows:
    // the endpoint turns it into a 500, and the row named here is where the
    // container output captured above is stored.
    (error as DeployFailure).deploymentId = deploymentId;
    throw error;
  } finally {
    podmanClient?.destroy();
  }
}

// ── Fast rollback ────────────────────────────────────────────────────────────

/**
 * Deployments whose containers are still on the worker, stopped, and can be
 * restarted instead of rebuilt.
 *
 * The application page uses this to say which entries in the history roll back
 * in seconds and which mean a full redeploy — a distinction that matters most
 * at exactly the moment nobody wants to discover it, so it is shown before the
 * user commits rather than implied by how long the button takes.
 */
export async function fastRollbackTargets(applicationId: string): Promise<string[]> {
  const rows = await db
    .select({ deploymentId: containers.deploymentId, status: containers.status })
    .from(containers)
    .where(and(eq(containers.applicationId, applicationId), eq(containers.state, 'draining')))
    .all();

  // A row is not a container. The fleet sweep writes `missing` when Podman has
  // no container with that id, and a row in that state used to be offered here
  // regardless — so the history showed "rolls back in seconds" for a generation
  // that would 404 on the first `startContainer`. A false promise is worst at
  // exactly the moment it gets called in.
  //
  // Rejected per deployment rather than per row: a generation is only rollable
  // if *all* of its containers are still there. Half a generation restarting is
  // not a rollback.
  const absent = new Set(
    rows.filter((r) => isAbsent(r.status)).map((r) => r.deploymentId),
  );
  return [
    ...new Set(
      rows
        .map((r) => r.deploymentId)
        .filter((d): d is string => !!d && !absent.has(d)),
    ),
  ];
}

/**
 * Whether a row's recorded status says its container is not on the worker.
 *
 * The string is written by the fleet sweep in `metrics.ts`, which uses this word
 * for "Podman reported nothing with this id". One cycle stale at worst, which is
 * the same freshness everything else on the application page is read at.
 */
export function isAbsent(status: string | null | undefined): boolean {
  return status === 'missing';
}

/**
 * Restart a retained generation and move traffic back to it.
 *
 * No image is pulled and no container is created: the containers of that
 * deployment are still on the worker, stopped, holding the ports they were
 * given. Starting them and regenerating the routing configuration is the whole
 * operation, which is why it takes seconds.
 *
 * Returns a failure result rather than throwing when the retained generation is
 * not usable, so the caller can fall back to a full redeploy.
 *
 * Takes the same per-worker lock as a deploy: it flips the same `state` column
 * on the same rows, so a rollback racing a deploy would have each reading the
 * other's half-finished cutover.
 */
export async function executeFastRollback(
  applicationId: string,
  targetDeploymentId: string,
  reportProgress?: ReportOperationProgress,
  execution?: { source: typeof deployments.$inferSelect; userId: string | null; teamId: string | null },
): Promise<DeployResult> {
  const app = await db.select().from(applications).where(eq(applications.id, applicationId)).get();
  if (!app?.workerId) return { success: false, message: 'Application not found', statusCode: 404 };

  const worker = await db.select().from(workers).where(eq(workers.id, app.workerId)).get();
  if (!worker) return { success: false, message: 'Worker not found', statusCode: 404 };
  if (!supportsBlueGreen(worker)) {
    return { success: false, message: 'Worker does not use control-plane routing', statusCode: 409 };
  }

  try {
    return await withLock(
      workerDeployLock(worker.id),
      {
        operation: `rollback ${app.name}`,
        holder: `${process.pid}:${crypto.randomUUID()}`,
        ttlMs: deployLockTtlMs(app),
      },
      () => withApplicationDeploymentDomains(applicationId, async () => {
        const currentApp = db.select().from(applications).where(eq(applications.id, applicationId)).get();
        if (!currentApp) return { success: false, message: 'Application not found', statusCode: 404 };
        const teamId = execution ? execution.teamId : app.teamId;
        if (currentApp.workerId !== worker.id || currentApp.teamId !== teamId) {
          return { success: false, message: 'Application assignment changed; retry the rollback', statusCode: 409 };
        }
        try { buildMiddlewareOpts(currentApp); }
        catch (error) {
          if (error instanceof InvalidAppOidcConfig) return { success: false, message: error.message, statusCode: 400 };
          throw error;
        }
        if (!execution) return rollbackWithinLock(currentApp, worker, applicationId, targetDeploymentId, reportProgress);

        const { source, userId } = execution;
        const configuration = { manifest: source.manifest, environment: source.environment, volumes: source.volumes };
        const lastDeployment = db.select({ version: deployments.version }).from(deployments)
          .where(eq(deployments.applicationId, applicationId)).orderBy(desc(deployments.version)).get();
        const deploymentId = crypto.randomUUID();
        db.insert(deployments).values({
          ...configuration, id: deploymentId, applicationId, version: (lastDeployment?.version ?? 0) + 1,
          image: source.image, imageDigest: source.imageDigest, status: 'pending', deployedBy: userId, createdAt: new Date(),
        }).run();
        reportProgress?.('preparing', deploymentId);

        let result: DeployResult;
        try {
          result = await rollbackWithinLock(currentApp, worker, applicationId, targetDeploymentId, reportProgress, configuration, deploymentId);
        } catch (error) {
          const committed = db.select({ cutoverAt: deployments.cutoverAt }).from(deployments)
            .where(eq(deployments.id, deploymentId)).get()?.cutoverAt;
          const message = error instanceof Error ? error.message : String(error);
          db.update(deployments).set({ status: 'failed', errorMessage: message, finishedAt: new Date() })
            .where(eq(deployments.id, deploymentId)).run();
          if (committed) throw Object.assign(new Error(`Rollback switched generations before finalization failed: ${message}`), { deploymentId });
          return { success: false, statusCode: 500, message, deploymentId };
        }
        db.update(deployments).set({
          status: result.success ? 'rolled_back' : 'failed',
          errorMessage: result.success ? null : result.message,
          finishedAt: new Date(),
        }).where(eq(deployments.id, deploymentId)).run();
        return { ...result, deploymentId };
      }, execution && { manifest: execution.source.manifest, environment: execution.source.environment }),
    );
  } catch (e) {
    if (e instanceof LockError) return busyResult(worker.name);
    if (e instanceof DomainReservationError) return { success: false, message: e.message, statusCode: 409 };
    throw e;
  }
}

async function rollbackWithinLock(
  app: typeof applications.$inferSelect,
  worker: typeof workers.$inferSelect,
  applicationId: string,
  targetDeploymentId: string,
  reportProgress?: ReportOperationProgress,
  configuration?: DeploymentConfiguration,
  deploymentId?: string,
): Promise<DeployResult> {
  const retained = await db
    .select()
    .from(containers)
    .where(
      and(
        eq(containers.applicationId, applicationId),
        eq(containers.deploymentId, targetDeploymentId),
        eq(containers.state, 'draining'),
      ),
    )
    .all();
  if (retained.length === 0) {
    return { success: false, message: 'That version is no longer on the worker', statusCode: 409 };
  }

  if (retained.some((row) => retentionExpired(app, row.retainedAt ?? row.updatedAt, new Date()))) {
    return { success: false, message: 'That retained version has expired. Deploy its configuration again.', statusCode: 409 };
  }

  // The rows exist; the containers may not. Checked before anything is started
  // so a partial rollback is not attempted — restarting three containers of a
  // four-container generation leaves the application in a state neither version
  // describes, and the failure path below would then have to unpick it.
  const absent = retained.filter((r) => isAbsent(r.status));
  if (absent.length > 0) {
    return {
      success: false,
      message:
        `That version cannot be restarted: ${absent.length} of its ${retained.length} container(s) ` +
        `are no longer on the worker (${absent.map((r) => r.name).join(', ')}). ` +
        `Deploy that configuration again instead.`,
      statusCode: 409,
    };
  }

  const current = await db
    .select()
    .from(containers)
    .where(and(eq(containers.applicationId, applicationId), eq(containers.state, 'active')))
    .all();

  const podmanClient = getRestPodmanClient(worker);

  // Split so the client is destroyed on every path: the body returns from
  // several places, and a keep-alive agent that is merely dropped holds its
  // sockets open for the life of the process.
  try {
    return await rollbackWithClient(app, worker, applicationId, retained, current, podmanClient, reportProgress, configuration, deploymentId);
  } finally {
    podmanClient.destroy();
  }
}

/**
 * The replica count a retained generation ran with, for a fast rollback to restore.
 *
 * The deployment row does not record one, so it is read from what the generation
 * kept: a single-container generation has one retained container per replica,
 * and a Kubernetes manifest carries `spec.replicas`. Anything else has no record,
 * and the column is left as it is.
 */
export function replicasOfRetainedGeneration(
  app: Pick<typeof applications.$inferSelect, 'type' | 'manifest'>,
  retained: ReadonlyArray<unknown>,
  configuration?: DeploymentConfiguration,
): number | undefined {
  if (app.type === 'single') return retained.length > 0 ? retained.length : undefined;
  if (app.type === 'k8s') {
    try {
      const replicas = JSON.parse(configuration?.manifest ?? app.manifest ?? '')?.spec?.replicas ?? 1;
      return Number.isInteger(replicas) && replicas >= 1 ? replicas : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

async function rollbackWithClient(
  app: typeof applications.$inferSelect,
  worker: typeof workers.$inferSelect,
  applicationId: string,
  retained: Array<typeof containers.$inferSelect>,
  current: Array<typeof containers.$inferSelect>,
  podmanClient: PodmanRestClient,
  reportProgress?: ReportOperationProgress,
  configuration?: DeploymentConfiguration,
  deploymentId?: string,
): Promise<DeployResult> {
  const restarted: CreatedContainer[] = [];
  const replicas = replicasOfRetainedGeneration(app, retained, configuration);
  const restored = replicas === undefined ? configuration : { ...configuration, replicas };
  const suppressed: typeof current = [];
  const handoff = new StorageHandoff();

  try {
    reportProgress?.('starting');
    for (const row of retained) await suppressContainerRestart(podmanClient, row);
    const writers = new Set<string>();
    for (const row of retained) {
      for (const source of writableSources(await podmanClient.getContainer(row.containerId))) writers.add(source);
    }
    await handoff.release(podmanClient, current, writers);
    for (const row of retained) {
      await handoff.start(podmanClient, row.containerId);
      await db
        .update(containers)
        .set({ status: 'running', updatedAt: new Date() })
        .where(eq(containers.id, row.id));
      restarted.push({ rowId: row.id, containerId: row.containerId, name: row.name });
    }

    reportProgress?.('verifying');
    await verifyGeneration(podmanClient, restarted, healthTimeoutMs(app));
    reportProgress?.('routing');
    for (const row of current) {
      suppressed.push(row);
      await suppressContainerRestart(podmanClient, row);
    }
    commitGenerationCutover(worker.id, retained.map((c) => c.id), current.map((c) => c.id), deploymentId, app.id, 'running', restored);
  } catch (error: any) {
    reportProgress?.('cleaning');
    // Stop the rollback target before resuming the current writers.
    for (const row of restarted) {
      try {
        await podmanClient.stopContainer(row.containerId);
        await db
          .update(containers)
          // Podman's vocabulary — see the retention path in the deploy above.
          .set({ status: 'exited', updatedAt: new Date() })
          .where(eq(containers.id, row.rowId));
      } catch { /* best-effort */ }
    }
    await handoff.restore(podmanClient);
    for (const row of suppressed) {
      if ((row.desiredStatus ?? app.desiredStatus) === 'running') await restoreContainerRestart(podmanClient, row);
    }
    return {
      success: false,
      message: `The retained version did not come back up: ${error.message}`,
      statusCode: 500,
    };
  }

  for (const row of retained) await restoreContainerRestart(podmanClient, row);
  const routingHash = await expectedRoutingHash(worker.id);
  if (current.length) db.update(containers).set({ drainConfigHash: routingHash })
    .where(inArray(containers.id, current.map((c) => c.id))).run();

  // Nothing is created here — the retained generation already exists — so a
  // failure to converge cannot accumulate containers the way a deploy can. What
  // it can do is report a rollback that has not actually taken effect.
  let converged = true;

  if (current.length > 0) {
    reportProgress?.('acknowledging');
    converged = await waitForRoutingAcknowledgement(worker.id, routingHash);
    if (!converged) {
      reportProgress?.('restoring');
      // Restore one active generation atomically. The candidate stays running
      // until its exclusion is acknowledged: the worker may have installed it.
      for (const row of retained) await suppressContainerRestart(podmanClient, row);
      // Put back exactly what the cutover overwrote: the configuration when a
      // rollback wrote one, and the replica count when it was restored.
      const originalConfiguration = restored
        ? {
          ...(configuration ? { manifest: app.manifest, environment: app.environment, volumes: app.volumes } : {}),
          ...(replicas !== undefined ? { replicas: app.replicas } : {}),
        }
        : undefined;
      revertRetainedGenerationCutover(worker.id, app.id, app.desiredStatus, current, retained, originalConfiguration, deploymentId);
      await handoff.restore(podmanClient);
      for (const row of current) {
        if ((row.desiredStatus ?? app.desiredStatus) === 'running') await restoreContainerRestart(podmanClient, row);
      }
      const revertedHash = await expectedRoutingHash(worker.id);
      if (await waitForRoutingAcknowledgement(worker.id, revertedHash)) {
        await sleep(DRAIN_GRACE_MS);
        for (const row of retained) {
          try {
            await podmanClient.stopContainer(row.containerId);
            db.update(containers).set({ status: 'exited' }).where(eq(containers.id, row.id)).run();
          } catch (error) { console.warn('[rollback] Could not stop excluded candidate:', error); }
        }
      }
    } else {
      reportProgress?.('draining');
      await sleep(DRAIN_GRACE_MS);
      if (retentionMs(app) > 0) {
        // Retained in turn, so rolling forward again is also fast.
        for (const row of current) {
          try {
            if (!handoff.stopped.has(row.containerId)) await podmanClient.stopContainer(row.containerId);
            await db
              .update(containers)
              // Podman's vocabulary — see the retention path in the deploy above.
              .set({ status: 'exited', updatedAt: new Date() })
              .where(eq(containers.id, row.id));
          } catch (e: any) {
            console.warn(`[rollback] Could not stop ${row.name}:`, e.message);
          }
        }
      } else {
        await reapContainers(podmanClient, current);
      }
    }
  }

  if (!converged) {
    return { success: false, message: 'Routing installation was not acknowledged. Previous generation roles were restored; candidate cleanup waits for acknowledged exclusion.', statusCode: 409 };
  }
  await db.update(applications).set({ desiredStatus: 'running', updatedAt: new Date() }).where(eq(applications.id, applicationId));

  return { success: true, message: 'Rolled back to the retained version' };
}

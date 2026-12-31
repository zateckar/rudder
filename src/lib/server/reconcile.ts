/**
 * Reconciliation: what should be running, what is running, and the difference.
 *
 * Everything before this closed no loop. A deploy pushed containers onto a
 * worker and stopped caring; if one died, or someone removed it by hand, or a
 * deploy failed halfway through its containers, nothing noticed. Drift was
 * discovered by a human looking at a dashboard, or archaeologically, by
 * `app-discovery` reverse-engineering containers back into application records.
 *
 * The three pieces here are deliberately separated by how dangerous they are:
 *
 *   `desiredState`  — pure. Database rows in, intent out.
 *   `observedState` — reads the Podman API. Reads only.
 *   `diff`          — pure. Classifies each difference as data.
 *
 * Deciding and acting is the only part that can destroy anything, and it is
 * kept to the smallest reviewable surface: one function, gated on `apply`,
 * which defaults to false everywhere.
 *
 * ## The ownership rule
 *
 * **A container may only be stopped or removed if it carries
 * `rudder.managed=true`.** Workers are not necessarily single-tenant. A
 * reconciler that garbage-collects containers it does not recognise would
 * destroy a co-tenant's workload the first time it ran, and the co-tenant would
 * have done nothing wrong. `mayRemove` is the single place that decision is
 * made, and every path that could destroy something goes through it.
 *
 * The rule is enforced on the label, not on the presence of a `containers` row,
 * because the label is what travels with the thing being destroyed. A row can be
 * stale, or point at a container id that has since been reused; the label is on
 * the object itself.
 *
 * That has one consequence worth stating plainly: **ownership cannot be
 * backfilled.** Podman fixes a container's labels at creation and offers no way
 * to add one afterwards — `podman container update` does not touch them. So
 * containers deployed before the label became unconditional classify as
 * `foreign` and are reported, never acted on. They pick up the label the next
 * time their application is deployed. This is the safe direction to fail in: the
 * reconciler under-claims rather than over-claims.
 */
import { createHash } from 'crypto';
import { db } from '#lib/db/index.ts';
import {
  alertEvents,
  applications,
  containers,
  notificationChannels,
  reconcileReports,
  teams,
  volumes,
  workers,
  writerTransfers,
} from '#lib/db/schema.ts';
import { eq, isNull } from 'drizzle-orm';
import type { Container, PodmanClient } from './podman';
import { getRestPodmanClient } from './podman-client';
import { sendNotification } from './notifications';
import { buildDeploymentPlan } from './deploy/build';
import {
  ManifestError,
  parseExposedPorts,
  type PlanContext,
  type PlannedContainer,
} from './deploy/plan';
import {
  REAP_ATTEMPTS_BEFORE_REPORTING,
  parseGenerationalName,
  retentionExpired,
} from './generations';
import type { PortAllocator } from './ports';
import { singleMountIntents } from './volumes';
import { workerMutationEpoch, workerSnapshotIsCurrent } from './locks';

export const MANAGED_LABEL = 'rudder.managed';
export const APP_ID_LABEL = 'rudder.app.id';
export const ROLE_LABEL = 'rudder.role';

/**
 * The `rudder.role` of a volume backup/restore/copy helper.
 *
 * Written by `withVolumeHelper` and read here, from one definition, because the
 * two sides disagreeing would reinstate the drift-per-operation noise silently.
 */
export const HELPER_ROLE = 'volume-helper';

/**
 * A container that exists to perform one operation and then be removed, rather
 * than to serve an application.
 *
 * `volume-helper` is the only one: `withVolumeHelper` creates it, mounts a volume
 * into it, does one thing and removes it in a `finally`. It is labelled as
 * Rudder's — it has to be, or `mayRemove` could never clean one up — and it is
 * deliberately absent from the `containers` table, which together is exactly the
 * shape the orphan rule looks for. So every backup, copy and restore that
 * outlived a reconcile cycle raised `orphan` drift against the application whose
 * volume was being worked on, and because each helper has a random name it was a
 * fresh `driftFingerprint` each time: an alert row and a notification to every
 * global channel per volume operation, and a second when it cleared.
 *
 * Skipped rather than reclassified as `foreign`, which would be a lie about
 * ownership. A helper that genuinely leaks is not hidden by this — it surfaces
 * where it actually bites, as Podman's 409 on the next delete of the volume it is
 * holding open, which the delete route relays with `canForce`.
 */
export function isTransientHelper(container: { labels: Record<string, string> }): boolean {
  return mayRemove(container) && container.labels?.[ROLE_LABEL] === HELPER_ROLE;
}

/** A container as the Podman API reports it, reduced to what reconciliation uses. */
export interface ObservedContainer {
  /** Podman container id. */
  id: string;
  /** Podman name, with the leading slash the API sometimes adds removed. */
  name: string;
  image: string;
  /** `running`, `exited`, `created`, … */
  state: string;
  /** Podman's human status string, e.g. `Up 3 hours (healthy)`. */
  status: string;
  /** Parsed out of `status`; null when the container declares no health check. */
  health: 'healthy' | 'unhealthy' | 'starting' | null;
  labels: Record<string, string>;
  /** Host ports this container publishes. */
  hostPorts: number[];
}

/**
 * Whether Rudder is permitted to destroy this container.
 *
 * The single ownership decision in the system. Keep it that way: a second copy
 * of this test is a second chance to get it wrong, and the cost of getting it
 * wrong is someone else's production workload.
 */
export function mayRemove(container: { labels: Record<string, string> }): boolean {
  return container.labels?.[MANAGED_LABEL] === 'true';
}

/** The application a managed container belongs to, or null if it claims none. */
export function ownedAppId(container: { labels: Record<string, string> }): string | null {
  if (!mayRemove(container)) return null;
  const id = container.labels?.[APP_ID_LABEL];
  return id && id.length > 0 ? id : null;
}

/**
 * Filter a set of removal wishes down to the ones that are actually permitted.
 *
 * Callers do not get to skip this. `reconcile` never calls the Podman removal
 * endpoint with anything that did not come out of here, and the returned list is
 * what gets shown to the operator for confirmation — so what is displayed and
 * what could be destroyed are the same set.
 */
export function permittedRemovals<T extends { labels: Record<string, string> }>(
  wanted: readonly T[],
): T[] {
  return wanted.filter(mayRemove);
}

// ── Podman shapes ────────────────────────────────────────────────────────────

/** Strip the leading slash the compat API puts on container names. */
export function podmanName(raw: string | undefined): string {
  return (raw ?? '').replace(/^\//, '');
}

/**
 * Health as Podman reports it in the status string.
 *
 * `/containers/json` does not carry a structured health field — only
 * `Up 2 minutes (healthy)`. Inspecting every container to get `State.Health`
 * would be one API round trip per container per cycle, on every worker, to learn
 * something the list response already contains.
 */
export function healthFromStatus(status: string | undefined): ObservedContainer['health'] {
  if (!status) return null;
  if (/\(healthy\)/i.test(status)) return 'healthy';
  if (/\(unhealthy\)/i.test(status)) return 'unhealthy';
  if (/\(health: starting\)|\(starting\)/i.test(status)) return 'starting';
  return null;
}

/** Reduce a Podman list entry to the fields reconciliation compares. */
export function toObserved(raw: Container): ObservedContainer {
  const hostPorts: number[] = [];
  for (const p of raw.Ports ?? []) {
    if (typeof p?.PublicPort === 'number' && p.PublicPort > 0) hostPorts.push(p.PublicPort);
  }
  return {
    id: raw.Id,
    name: podmanName(raw.Names?.[0]),
    image: raw.Image,
    state: raw.State,
    status: raw.Status,
    health: healthFromStatus(raw.Status),
    labels: raw.Labels ?? {},
    hostPorts,
  };
}

// ── Spec hash ────────────────────────────────────────────────────────────────

/**
 * Hash the parts of a container's intent that can only be changed by recreating
 * it.
 *
 * What is *not* in here matters more than what is. Routing — the domain, the
 * router name, host port, middleware chain, rate limit and auth mode — is
 * fetched separately every ten seconds. Including it would
 * make every rate-limit edit look like a container that needs replacing, which
 * is the redeploy 2-02 existed to abolish.
 *
 * Host ports are excluded for a second, harder reason: they are drawn from an
 * allocator, so recomputing the plan for an unchanged application yields
 * different numbers. A hash containing them would report the whole fleet stale on
 * every pass.
 *
 * `files` is included by content. A changed config file cannot be delivered to a
 * running container — the archive upload happens between create and start — so a
 * change there does require a new generation.
 *
 * One known gap, stated rather than hidden: this hashes the *planned* container,
 * and the executor merges resolved secrets into the environment after planning.
 * Rotating a secret delivered as an environment variable therefore does not make
 * its containers read as stale. Rotation already requires a redeploy for the new
 * value to reach the process, so nothing regresses — but the reconciler will not
 * notice on its own, and should not be relied on to.
 */
export function specHash(planned: PlannedContainer): string {
  const canonical = {
    image: planned.image,
    entrypoint: planned.entrypoint ?? null,
    command: planned.command ?? null,
    workingDir: planned.workingDir ?? null,
    // Order preserved. Podman resolves a repeated variable to its last
    // occurrence, so a reorder can change the effective environment; sorting
    // here would hash two genuinely different environments identically.
    env: planned.env,
    // Sorted, because declaration order of storage has no effect on the
    // container, and the key order within each intent is normalised so an object
    // built field-by-field in a different order does not read as a change.
    mounts: [...planned.mounts]
      .map((m) => JSON.stringify(m, Object.keys(m).sort()))
      .sort(),
    // Identity and user labels affect the container itself. Routing does not.
    labels: Object.keys(planned.labels)
      .sort()
      .map((k) => `${k}=${planned.labels[k]}`),
    aliases: [...planned.aliases].sort(),
    restartPolicy: planned.restartPolicy,
    memory: planned.memory ?? null,
    cpuQuota: planned.cpuQuota ?? null,
    cpuPeriod: planned.cpuPeriod ?? null,
    healthcheck: planned.healthcheck ?? null,
    files: (planned.files ?? [])
      .map((f) => `${f.dir}/${f.name}:${f.mode ?? 0o644}:${sha256(f.content)}`)
      .sort(),
  };
  return sha256(JSON.stringify(canonical));
}

function sha256(input: string): string {
  return createHash('sha256').update(input).digest('hex');
}

// ── Desired state ────────────────────────────────────────────────────────────

/**
 * Everything `desiredState` needs, all of it already loaded.
 *
 * Rows in, intent out, no database. That is what makes desired state testable
 * against a fixture and — more to the point — comparable without touching a
 * worker. The two things that genuinely require I/O are hoisted out to the
 * caller: the volume registry, and the port allocator.
 */
export interface DesiredStateInput {
  app: typeof applications.$inferSelect;
  worker: typeof workers.$inferSelect;
  team?: Pick<typeof teams.$inferSelect, 'id' | 'name' | 'slug'> | null;
  /** Registered volumes the application references, keyed by volume id. */
  volumeRegistry?: Map<string, { name: string; containerPath: string }>;
  /**
   * Draws a free host port on the worker. Supplied by a deploy, which is
   * allocating for real; omitted when reconciling, which is only comparing.
   */
  allocatePort?: PortAllocator;
  /** Host ports other applications hold on the worker; see `PlanContext`. */
  takenHostPorts?: ReadonlySet<number>;
}

export interface DesiredContainer {
  /** Compose service, Kubernetes container, or the application's own name. */
  key: string;
  /** Podman name, before any blue/green generation suffix. */
  name: string;
  planned: PlannedContainer;
  /** @see specHash */
  specHash: string;
}

export interface DesiredApp {
  appId: string;
  desiredStatus: 'running' | 'stopped';
  appName: string;
  workerId: string;
  containers: DesiredContainer[];
  /** What the manifest asked for that this deployment will not do. */
  notes: string[];
  /**
   * True when no allocator was supplied, so every host port in `planned.ports`
   * and `planned.routes` is a placeholder. Reconciliation does not compare ports —
   * they are drawn from an allocator and so differ on every recomputation — but
   * nothing downstream should mistake these for numbers a container will bind.
   */
  portsArePlaceholders: boolean;
}

/**
 * A port number no container will ever be told to bind.
 *
 * Deliberately outside the allocator's 30000–32767 range so a placeholder that
 * escaped into a Podman call would fail loudly on the port rather than quietly
 * bind something plausible.
 */
const PLACEHOLDER_PORT_BASE = 1;

/**
 * What should be running for this application, as a pure function of its rows.
 *
 * This is the same computation a deploy performs, because it *is* the
 * computation a deploy performs: `buildDeploymentPlan` has been the single
 * definition of intent since the three deploy paths were collapsed, and both the
 * deploy and the reconciler reach it through here. Intent with two definitions
 * is intent that will disagree with itself, and the disagreement would surface as
 * a reconciler that wants to rebuild a fleet that is already correct.
 *
 * Throws `ManifestError` for a manifest that cannot be deployed as written. A
 * reconcile pass catches it and reports the application as unreconcilable rather
 * than failing the whole worker: one bad manifest must not blind the operator to
 * drift everywhere else.
 */
export function desiredState(input: DesiredStateInput): DesiredApp {
  const { app, worker, team } = input;
  if (!app.manifest) throw new ManifestError('No manifest found');

  let placeholder = PLACEHOLDER_PORT_BASE;
  const allocatePort = input.allocatePort ?? (() => placeholder++);

  const ctx: PlanContext = {
    appId: app.id,
    appName: app.name,
    appDomain: app.domain,
    baseDomain: process.env.TRAEFIK_BASE_DOMAIN || worker.baseDomain || worker.hostname,
    teamSlug: team?.slug,
    team: team ? { id: team.id, name: team.name } : undefined,
    replicas: app.replicas,
    restartPolicy: app.restartPolicy,
    exposedPorts: parseExposedPorts(app.exposedPorts),
    environment: app.environment,
    healthcheck: app.healthcheck,
    gitRepo: app.gitRepo,
    allocatePort,
    takenHostPorts: input.takenHostPorts,
  };

  const plan = buildDeploymentPlan(
    {
      type: app.type,
      manifest: app.manifest,
      singleMounts: singleMountIntents(app.id, app.volumes, input.volumeRegistry ?? new Map()),
    },
    ctx,
  );

  return {
    appId: app.id,
    appName: app.name,
    workerId: worker.id,
    desiredStatus: app.desiredStatus ?? 'running',
    containers: plan.containers.map((planned) => ({
      key: planned.key,
      name: planned.name,
      planned,
      specHash: specHash(planned),
    })),
    notes: plan.notes,
    portsArePlaceholders: !input.allocatePort,
  };
}

// ── Observed state ───────────────────────────────────────────────────────────

/**
 * Every container on the worker, as Podman reports it.
 *
 * Deliberately *not* filtered to managed containers. The `foreign`
 * classification — present, unmanaged, report only, never touch — is the whole
 * mechanism protecting a co-tenant's workload, and it cannot be produced from a
 * list that has already dropped everything unmanaged. Filtering happens in the
 * diff, where the decision is visible.
 *
 * One call per worker per pass. `all: true` includes stopped containers, which
 * matters: a container that exited is drift, and a list of running ones would
 * report it as missing instead — a different remedy.
 */
export async function observedState(client: PodmanClient): Promise<ObservedContainer[]> {
  const raw = await client.listContainers(true);
  return raw.map(toObserved);
}

// ── Diff ─────────────────────────────────────────────────────────────────────

export type DriftKind =
  | 'missing'
  | 'stale'
  | 'unhealthy'
  | 'unexpected-running'
  | 'orphan'
  | 'foreign'
  | 'retained'
  | 'storage-damaged'
  | 'recovery-required'
  | 'unreaped';

export interface DriftEntry {
  kind: DriftKind;
  /** The application concerned, when one is known. Null for a foreign container. */
  appId: string | null;
  appName: string | null;
  /** Desired name for `missing`; the observed Podman name otherwise. */
  name: string;
  /** Podman id. Absent for `missing`, which is about something that is not there. */
  containerId?: string;
  /** What to tell the operator. One sentence, naming the thing and the reason. */
  detail: string;
}

/** An application whose intent could not be computed, and why. */
export interface UnreconcilableApp {
  appId: string;
  appName: string;
  message: string;
}

export interface DiffInput {
  /** Intent, one entry per application on this worker whose manifest parsed. */
  desired: readonly DesiredApp[];
  /** `containers` rows for this worker — what Rudder believes it created. */
  rows: readonly (typeof containers.$inferSelect)[];
  observed: readonly ObservedContainer[];
  /**
   * Every application assigned to this worker, whether or not its intent could
   * be computed.
   *
   * Separate from `desired` on purpose, and the separation is load-bearing. An
   * application whose manifest stops parsing is absent from `desired`; if orphan
   * detection worked off `desired` alone, that application's perfectly healthy
   * containers would all be proposed for deletion. A parse error must never
   * become a reason to destroy something.
   */
  knownAppIds: ReadonlySet<string>;
  /**
   * Retention settings for the applications on this worker, keyed by id.
   *
   * Only needed to judge a `draining` row: whether a superseded generation is
   * still inside the window it was deliberately kept for, or has overstayed it.
   * Optional so the pure tests that do not care about retention can leave it
   * out; a row whose application is missing from the map is never called
   * `unreaped` on age alone, which fails in the same under-claiming direction
   * the ownership rule does.
   */
  apps?: ReadonlyMap<
    string,
    Pick<typeof applications.$inferSelect, 'name' | 'retainPreviousMinutes'>
  >;
  /** Injected so the retention arithmetic is testable. Defaults to now. */
  now?: Date;
}

export interface DiffResult {
  drift: DriftEntry[];
  /** True when nothing actionable disagrees. */
  clean: boolean;
}

/**
 * Classify every difference between intent and reality. Pure.
 *
 * Nothing here decides anything or touches a worker — it returns the
 * classification as data so the dangerous part downstream stays small enough to
 * read in one sitting.
 *
 * The five kinds, and what each actually means:
 *
 * - `missing`   — intent says run it, and it is not running. Either a deploy
 *                 failed partway through its containers, or something removed it.
 * - `stale`     — running, but built from different intent. Needs a new
 *                 generation, which means a deploy; it cannot be patched in place.
 * - `unhealthy` — running and failing its own health check.
 * - `orphan`    — Rudder's label, but Rudder is not tracking it. Removal
 *                 candidate, never removed without a human saying so.
 * - `foreign`   — not Rudder's. Reported so the operator can see it, and
 *                 otherwise left alone forever.
 * - `retained`  — a superseded generation inside the fast-rollback window it was
 *                 deliberately kept for. Informational: correct, and worth
 *                 saying out loud because it looks identical in the container
 *                 list to one that was left behind.
 * - `unreaped`  — a superseded generation that should be gone and is not. Either
 *                 it has outlived its window, or its removal keeps failing, or
 *                 its row points at a container Podman does not have.
 */
export function diff(input: DiffInput): DiffResult {
  const { desired, rows, observed, knownAppIds } = input;
  const apps = input.apps ?? new Map();
  const now = input.now ?? new Date();
  const drift: DriftEntry[] = [];

  const observedById = new Map(observed.map((c) => [c.id, c]));
  /** Containers Rudder has a row for, so they are not reported as unaccounted for. */
  const trackedIds = new Set(rows.map((r) => r.containerId));
  const trackedNames = new Set(rows.map((r) => podmanName(r.name)));

  for (const app of desired) {
    // Only the generation that is supposed to be serving. A `draining` row is a
    // superseded generation being retained for a fast rollback: present on the
    // worker by design, and absent from intent by design.
    const live = rows.filter(
      (r) => r.applicationId === app.appId && r.state === 'active',
    );
    const claimed = new Set<string>();

    for (const want of app.containers) {
      const row = matchRow(live, want.name, claimed);
      const desiredStatus = row?.desiredStatus ?? app.desiredStatus ?? 'running';
      if (!row) {
        if (desiredStatus === 'stopped') continue;
        drift.push({
          kind: 'missing',
          appId: app.appId,
          appName: app.appName,
          name: want.name,
          detail: `No container recorded for '${want.key}'. A deploy may have failed partway through.`,
        });
        continue;
      }
      claimed.add(row.id);

      const container = observedById.get(row.containerId);
      // A manual stop is intent, not a crash. Even absent or outdated targets
      // must not become a corrective deploy that silently starts them again.
      if (desiredStatus === 'stopped') {
        if (container?.state === 'running' || container?.state === 'paused') {
          drift.push({
            kind: 'unexpected-running',
            appId: app.appId,
            appName: app.appName,
            name: row.name,
            containerId: container.id,
            detail: `Container '${row.name}' is ${container.state} but was manually stopped. Stop it again to apply the desired state.`,
          });
        }
        continue;
      }
      if (!container) {
        drift.push({
          kind: 'missing',
          appId: app.appId,
          appName: app.appName,
          name: row.name,
          detail: `Container '${row.name}' is recorded but not present on the worker.`,
        });
        continue;
      }

      // A null hash is a container deployed before the column existed, or one
      // adopted from a worker. Rudder does not know what intent built it, and
      // guessing that unknown means stale would propose rebuilding the fleet on
      // the first pass after an upgrade.
      if (row.specHash && row.specHash !== want.specHash) {
        drift.push({
          kind: 'stale',
          appId: app.appId,
          appName: app.appName,
          name: row.name,
          containerId: container.id,
          detail: `Container '${row.name}' was built from different configuration. A deploy will replace it.`,
        });
      }

      if (container.health === 'unhealthy') {
        drift.push({
          kind: 'unhealthy',
          appId: app.appId,
          appName: app.appName,
          name: row.name,
          containerId: container.id,
          detail: `Container '${row.name}' is failing its health check (${container.status}).`,
        });
      } else if (container.state !== 'running') {
        drift.push({
          kind: 'missing',
          appId: app.appId,
          appName: app.appName,
          name: row.name,
          containerId: container.id,
          detail: `Container '${row.name}' is present but ${container.state} (${container.status}).`,
        });
      }
    }
  }

  // ── Retained generations ────────────────────────────────────────────────────
  //
  // A `draining` row used to be invisible here, and invisible in a way no single
  // reading of the code revealed: excluded from the loop above, which only
  // matches active rows against intent, *and* excluded from the
  // loop below, which skips anything that has a row at all. So the one state
  // whose whole purpose is to be temporary was the one state nothing could ever
  // report as having outstayed its welcome. A generation left behind by a failed
  // reap sat there holding a host port, offered as a fast rollback that could
  // not work, for as long as the control plane stayed up.
  //
  // Being deliberate and being stuck look the same in the container list. The
  // difference is entirely in how long it has been, which is what this asks.
  for (const row of rows) {
    if (row.state !== 'draining') continue;

    const app = row.applicationId ? apps.get(row.applicationId) : undefined;
    const base = {
      appId: row.applicationId ?? null,
      appName: app?.name ?? null,
      name: row.name,
      containerId: row.containerId,
    };

    // The row outlived its container. Unambiguous regardless of any retention
    // window: there is nothing left to roll back to, the row is still holding
    // its host port out of the allocator, and until removal became idempotent
    // every sweep asked Podman to delete a container that was not there and
    // treated the 404 as a reason to try again next cycle.
    if (!observedById.has(row.containerId)) {
      drift.push({
        ...base,
        kind: 'unreaped',
        detail:
          `Container '${row.name}' is recorded as a retained previous version, but no such ` +
          `container exists on the worker. Its record is holding a host port and cannot be ` +
          `rolled back to; remove it.`,
      });
      continue;
    }

    const attempts = row.reapAttempts ?? 0;
    if (attempts >= REAP_ATTEMPTS_BEFORE_REPORTING) {
      drift.push({
        ...base,
        kind: 'unreaped',
        detail:
          `Container '${row.name}' is a superseded version Rudder has failed to remove ` +
          `${attempts} times${row.reapError ? `: ${row.reapError}` : '.'}`,
      });
      continue;
    }

    // No entry in `apps` means nothing is known about the window, so age is not
    // grounds for a finding. Reported as retained instead: visible, not alarming.
    if (app && retentionExpired(app, row.retainedAt ?? row.updatedAt, now)) {
      drift.push({
        ...base,
        kind: 'unreaped',
        detail:
          `Container '${row.name}' is a superseded version whose retention window has passed. ` +
          `It should have been removed and has not been.`,
      });
      continue;
    }

    drift.push({
      ...base,
      kind: 'retained',
      detail:
        `Container '${row.name}' is the previous version, kept stopped so a rollback can ` +
        `restart it. It will be removed automatically.`,
    });
  }

  for (const container of observed) {
    // Anything Rudder has a row for is accounted for, whether or not it carries
    // the label. Adopted containers are the case that matters: Rudder tracks
    // them and shows them on the application page, so calling them "not managed
    // by Rudder" in the same breath is just wrong. It does not loosen the
    // ownership rule — `mayRemove` still governs every removal, and an unlabelled
    // container still cannot be destroyed.
    const tracked = trackedIds.has(container.id) || trackedNames.has(container.name);
    if (tracked) continue;

    // Mid-operation, by design, and never in the `containers` table. See
    // `isTransientHelper`.
    if (isTransientHelper(container)) continue;

    if (!mayRemove(container)) {
      drift.push({
        kind: 'foreign',
        appId: null,
        appName: null,
        name: container.name,
        containerId: container.id,
        detail: `Container '${container.name}' is not managed by Rudder. Reported only; it will never be modified.`,
      });
      continue;
    }

    const claimsApp = ownedAppId(container);
    drift.push({
      kind: 'orphan',
      appId: claimsApp,
      appName: container.labels.app ?? null,
      name: container.name,
      containerId: container.id,
      detail:
        claimsApp && knownAppIds.has(claimsApp)
          ? `Container '${container.name}' carries Rudder's label for an application that exists, but Rudder has no record of it.`
          : `Container '${container.name}' belongs to an application that no longer exists.`,
    });
  }

  return { drift, clean: actionable(drift).length === 0 };
}

/**
 * Find the row for a desired container.
 *
 * Four rules, in descending confidence:
 *
 * 1. The name matches exactly.
 * 2. The name matches once Podman's leading slash is removed. Rows written by
 *    discovery keep the slash the API sends; rows written by a deploy do not.
 * 3. The name matches once the blue/green generation suffix is stripped. Last
 *    among the name rules, because a compose service legitimately called `g2`
 *    produces a name the suffix pattern also matches, and rule 1 gets that right.
 * 4. Any unclaimed row of this application whose `spec_hash` is null.
 *
 * Rule 4 is what makes an adopted container work. Its name was chosen by whoever
 * created it — `/whoami`, `/demo-postgres-postgres` — and will never look like a
 * name Rudder would have generated, so no name rule can ever match it. Without
 * this, every adopted application reports its running containers as missing
 * forever, and an operator who learns to ignore that panel is worse off than one
 * who never had it.
 *
 * It is restricted to null-hash rows because that is exactly the set Rudder did
 * not build and makes no claim about: a container a deploy created carries a hash
 * and a name one of the first three rules matches. That restriction is also what
 * keeps a mispairing harmless — a null hash never reads as stale, so the worst a
 * wrong pairing can do is attribute a health state to the wrong sibling of the
 * same application.
 */
function matchRow(
  live: readonly (typeof containers.$inferSelect)[],
  wantName: string,
  claimed: ReadonlySet<string>,
): (typeof containers.$inferSelect) | undefined {
  const free = live.filter((r) => !claimed.has(r.id));
  return (
    free.find((r) => r.name === wantName) ??
    free.find((r) => podmanName(r.name) === wantName) ??
    free.find((r) => parseGenerationalName(podmanName(r.name))?.base === wantName) ??
    free.find((r) => !r.specHash)
  );
}

/**
 * Drift that is worth an operator's attention.
 *
 * Two kinds are not. A `foreign` container is a co-tenant's and will never be
 * touched. A `retained` generation is doing exactly what it was asked to do, and
 * counting it here would mean every application with a fast-rollback window
 * spent that window reporting itself as drifted — and a warning that fires
 * during normal operation is a warning people learn to close.
 *
 * Both are still carried in the report, because "why is there a second container"
 * is a question the operator asks at exactly the moment nothing is wrong.
 */
export function actionable(drift: readonly DriftEntry[]): DriftEntry[] {
  return drift.filter((d) => d.kind !== 'foreign' && d.kind !== 'retained');
}

/**
 * A stable identity for a set of findings, so an unchanged problem is reported
 * once rather than every five minutes.
 *
 * Excludes the detail strings — they carry Podman's status text, which contains
 * an uptime that ticks upward. Hashing those would make every cycle look like new
 * drift, which is the notification storm this is here to prevent.
 */
export function driftFingerprint(drift: readonly DriftEntry[]): string {
  const keys = actionable(drift)
    .map((d) => `${d.kind}:${d.appId ?? '-'}:${d.name}`)
    .sort();
  return sha256(keys.join('\n'));
}

/**
 * What could ever be corrected automatically, if `apply` is one day switched on.
 *
 * `missing` and `unhealthy` only — the additive corrections, where the worst case
 * of being wrong is a container that did not need starting. `stale` is excluded
 * because replacing a running container is not additive; `orphan` and `unreaped`
 * because deletion is not; `foreign` because it is not Rudder's; `retained`
 * because there is nothing wrong with it.
 */
export function autoCorrectable(drift: readonly DriftEntry[]): DriftEntry[] {
  return drift.filter((d) => d.kind === 'missing' || d.kind === 'unhealthy');
}

// ── The pass ─────────────────────────────────────────────────────────────────

export interface ReconcileOptions {
  /**
   * Containers already read from this worker, so the pass does not read them
   * again.
   *
   * The background collector lists every worker's containers for its own
   * purposes immediately before reconciling, and this used to make a second
   * identical `listContainers` call — a second mTLS handshake and a second
   * round trip per worker per cycle, to learn something it had just been told.
   *
   * Omit it and the pass fetches its own, which is what the "Re-check" button
   * on an application's page wants: there, being a moment out of date is the
   * whole thing the operator is trying to fix.
   */
  observed?: readonly ObservedContainer[];
  /** Epoch captured before the supplied list was read. Unversioned lists are unsafe. */
  observedEpoch?: number;
  damagedVolume?: string | null;

  /**
   * Whether this pass may correct what it finds.
   *
   * **Wired false everywhere, and it must stay that way for a full release
   * cycle.** The interesting failure mode of this whole component is not a bad
   * correction, it is a bug in `desiredState` that makes a healthy fleet look
   * wrong — and that is a bug you want to discover in a report you are reading,
   * not in a production estate the reconciler is busy rebuilding.
   *
   * Nothing implements it yet. Passing true does not act; it records the
   * intention in the returned report and nothing else, so the wiring can be
   * observed before the acting exists. When it is implemented it will cover
   * `missing` and `unhealthy` only, and orphan removal will stay behind an
   * explicit human confirmation showing the container list — indefinitely.
   * Automatic deletion is not a feature worth its blast radius here.
   */
  apply?: boolean;
}

export interface ObservedSnapshot {
  damagedVolume?: string | null;
  containers: readonly ObservedContainer[];
  mutationEpoch: number;
}

export class StaleWorkerSnapshotError extends Error {
  constructor(workerId: string) {
    super(`Worker ${workerId} changed during observation; retry after its operation completes`);
    this.name = 'StaleWorkerSnapshotError';
  }
}

function requireCurrentSnapshot(workerId: string, epoch: number): void {
  if (!workerSnapshotIsCurrent(workerId, epoch)) throw new StaleWorkerSnapshotError(workerId);
}

export interface ReconcileReport {
  workerId: string;
  workerName: string;
  ranAt: Date;
  drift: DriftEntry[];
  /** Applications whose intent could not be computed. Never a reason to delete. */
  errors: UnreconcilableApp[];
  /** True when nothing actionable disagrees. */
  clean: boolean;
  /** What a correcting pass would have addressed. Always reported, never acted on. */
  correctable: DriftEntry[];
}

/**
 * Reconcile one worker: compute intent, read reality, classify the difference,
 * and record it.
 *
 * Read-only against the worker. The only Podman call is `listContainers`, and
 * there is no code path from here to a create, start, stop or remove — which is
 * what makes the report-only guarantee something you can check by reading rather
 * than something you have to trust.
 */
export async function reconcileWorker(
  worker: typeof workers.$inferSelect,
  options: ReconcileOptions = {},
): Promise<ReconcileReport> {
  const epoch = workerMutationEpoch(worker.id);
  requireCurrentSnapshot(worker.id, epoch);
  if (options.observed && options.observedEpoch !== epoch) {
    throw new StaleWorkerSnapshotError(worker.id);
  }
  const ranAt = new Date();
  const workerApps = await db
    .select()
    .from(applications)
    .where(eq(applications.workerId, worker.id))
    .all();

  // Every application on the worker, whether or not its intent computes. Orphan
  // detection reads this rather than `desired`, so a manifest that stopped
  // parsing cannot turn its own healthy containers into deletion candidates.
  const knownAppIds = new Set(workerApps.map((a) => a.id));

  // Retention settings, for judging how long a superseded generation has been
  // hanging around. Built from the same rows rather than queried again.
  const appsById = new Map(
    workerApps.map((a) => [
      a.id,
      { name: a.name, retainPreviousMinutes: a.retainPreviousMinutes },
    ]),
  );

  const teamRows = await db.select().from(teams).all();
  const teamById = new Map(teamRows.map((t) => [t.id, t]));
  const volumeRows = await db.select().from(volumes).all();
  const volumeById = new Map(
    volumeRows.map((v) => [v.id, { name: v.name, containerPath: v.containerPath }]),
  );

  const desired: DesiredApp[] = [];
  const errors: UnreconcilableApp[] = [];
  for (const app of workerApps) {
    try {
      desired.push(
        desiredState({
          app,
          worker,
          team: app.teamId ? teamById.get(app.teamId) : null,
          volumeRegistry: volumeById,
        }),
      );
    } catch (e: any) {
      // One unparseable manifest must not blind the operator to drift
      // everywhere else on the worker.
      errors.push({ appId: app.id, appName: app.name, message: e?.message ?? String(e) });
    }
  }

  const rows = await db.select().from(containers).where(eq(containers.workerId, worker.id)).all();

  let observed: readonly ObservedContainer[];
  if (options.observed) {
    observed = options.observed;
  } else {
    const client = getRestPodmanClient(worker);
    try {
      observed = await observedState(client);
    } finally {
      client.destroy();
    }
  }

  const { drift, clean } = diff({
    desired,
    rows,
    observed,
    knownAppIds,
    apps: appsById,
    now: ranAt,
  });

  // Storage and transfer evidence is worker-scoped. Do not disclose other
  // tenants' paths, container IDs or volume names in an application's report.
  // A containers-only pass cannot clear previously observed disk damage.
  // Only successful accounting (null) can withdraw that evidence.
  if (options.damagedVolume === undefined) {
    const prior = db.select().from(reconcileReports).where(eq(reconcileReports.workerId, worker.id)).get();
    if (prior) {
      try {
        const saved: DriftEntry[] = JSON.parse(prior.findings);
        drift.push(...saved.filter(entry => entry.kind === 'storage-damaged' && entry.appId === null));
      } catch {
        console.warn('[reconcile] Could not read previous worker storage findings');
      }
    }
  }
  if (options.damagedVolume) drift.push({
    kind: 'storage-damaged', appId: null, appName: null, name: options.damagedVolume,
    detail: 'Podman reports a missing volume data directory. Inspect the worker storage before repair.',
  });
  const pending = db.select().from(writerTransfers).where(eq(writerTransfers.workerId, worker.id)).get();
  if (pending) drift.push({
    kind: 'recovery-required', appId: null, appName: null, name: worker.name,
    detail: 'Interrupted storage transfer awaiting verified writer recovery.',
  });

  const damaged = drift.some(entry => entry.kind === 'storage-damaged');
  const report: ReconcileReport = {
    workerId: worker.id,
    workerName: worker.name,
    ranAt,
    drift,
    errors,
    clean: clean && errors.length === 0 && !damaged && !pending,
    correctable: pending || damaged ? [] : autoCorrectable(drift),
  };

  if (options.apply) {
    // Deliberately inert. See ReconcileOptions.apply.
    console.warn(
      `[reconcile] ${worker.name}: apply was requested but correction is not implemented; ` +
        `reporting ${report.correctable.length} correctable finding(s) instead.`,
    );
  }

  await persistReport(report, epoch);
  return report;
}

/**
 * Store the pass, and notify only when the findings actually changed.
 *
 * The fingerprint comparison is the whole reason this is one function: drift
 * persists until someone fixes it, so a pass that notified on every cycle would
 * page the operator every five minutes about the same dead container until they
 * stopped reading the alerts entirely.
 */
async function persistReport(report: ReconcileReport, epoch: number): Promise<void> {
  // Check and write without yielding the event loop: lifecycle callbacks cannot
  // start between validation and publication in this control-plane process.
  requireCurrentSnapshot(report.workerId, epoch);
  const findings = actionable(report.drift);
  const fingerprint = findings.length > 0 ? driftFingerprint(report.drift) : null;

  const previous = db
    .select()
    .from(reconcileReports)
    .where(eq(reconcileReports.workerId, report.workerId))
    .get();

  db
    .insert(reconcileReports)
    .values({
      workerId: report.workerId,
      ranAt: report.ranAt,
      clean: report.clean,
      findings: JSON.stringify(report.drift),
      errors: report.errors.length > 0 ? JSON.stringify(report.errors) : null,
      fingerprint,
    })
    .onConflictDoUpdate({
      target: reconcileReports.workerId,
      set: {
        ranAt: report.ranAt,
        clean: report.clean,
        findings: JSON.stringify(report.drift),
        errors: report.errors.length > 0 ? JSON.stringify(report.errors) : null,
        fingerprint,
      },
    }).run();

  if (!fingerprint || fingerprint === previous?.fingerprint) return;

  const summary = summarize(findings);
  const message =
    `Worker ${report.workerName} has drifted from its intended state: ${summary}. ` +
    `Nothing has been changed — reconciliation is reporting only.`;

  try {
    db.insert(alertEvents).values({
      id: crypto.randomUUID(),
      // No rule produced this. Drift is not a metric crossing a threshold, and
      // inventing a rule row to point at would put a rule in the UI that nobody
      // configured and nobody can edit.
      ruleId: null,
      resourceType: 'worker',
      resourceId: report.workerId,
      metric: 'drift',
      value: findings.length,
      threshold: 0,
      message,
      acknowledged: false,
      createdAt: report.ranAt,
    }).run();
  } catch (e: any) {
    console.error('[reconcile] Could not record the drift event:', e?.message ?? e);
  }

  // Global channels only. A worker is not owned by a team, so there is no team
  // channel this legitimately belongs to, and broadcasting one worker's drift to
  // every team's channel would leak the estate's shape across tenants.
  const channels = await db
    .select()
    .from(notificationChannels)
    .where(isNull(notificationChannels.teamId))
    .all();

  for (const channel of channels) {
    try {
      await sendNotification(channel, {
        title: `Drift detected on ${report.workerName}`,
        message,
        severity: 'warning',
      });
    } catch (e: any) {
      console.error(`[reconcile] Notification to "${channel.name}" failed:`, e?.message ?? e);
    }
  }
}

/** `2 missing, 1 unhealthy` — counts by kind, in a fixed order. */
export function summarize(findings: readonly DriftEntry[]): string {
  const order: DriftKind[] = [
    'missing',
    'stale',
    'unhealthy',
    'unexpected-running',
    'storage-damaged',
    'recovery-required',
    'unreaped',
    'orphan',
    'retained',
    'foreign',
  ];
  const counts = new Map<DriftKind, number>();
  for (const f of findings) counts.set(f.kind, (counts.get(f.kind) ?? 0) + 1);
  return (
    order
      .filter((k) => counts.has(k))
      .map((k) => `${counts.get(k)} ${k}`)
      .join(', ') || 'nothing'
  );
}

/**
 * Reconcile every online worker.
 *
 * Called from the metrics timer, which already runs a cycle against every worker
 * — reusing it means reconciliation inherits the interval an operator has
 * already tuned, rather than adding a second schedule to reason about.
 *
 * A worker that fails is logged and skipped. Reconciliation is diagnostic; one
 * unreachable machine must not stop the others being examined.
 */
export async function reconcileAllWorkers(
  options: ReconcileOptions & {
    /**
     * Containers already listed per worker id, so this does not list them
     * again. See `ReconcileOptions.observed`; the background collector supplies
     * this from the sweep it has just finished.
     */
    observedByWorker?: ReadonlyMap<string, ObservedSnapshot>;
  } = {},
): Promise<ReconcileReport[]> {
  const online = await db.select().from(workers).where(eq(workers.status, 'online')).all();
  const reports: ReconcileReport[] = [];

  for (const worker of online) {
    try {
      const report = await reconcileWorker(worker, {
        ...options,
        observed: options.observedByWorker?.get(worker.id)?.containers ?? options.observed,
        damagedVolume: options.observedByWorker?.has(worker.id) ? options.observedByWorker.get(worker.id)?.damagedVolume : options.damagedVolume,
        observedEpoch: options.observedByWorker?.get(worker.id)?.mutationEpoch ?? options.observedEpoch,
      });
      reports.push(report);
      if (!report.clean) {
        console.warn(
          `[reconcile] ${worker.name}: ${summarize(actionable(report.drift))}` +
            (report.errors.length > 0 ? `, ${report.errors.length} unreconcilable` : ''),
        );
      }
    } catch (e: any) {
      console.error(`[reconcile] ${worker.name} failed:`, e?.message ?? e);
    }
  }
  return reports;
}

/** The stored findings for one application, for the page that shows them. */
export async function driftForApplication(applicationId: string): Promise<DriftEntry[]> {
  const app = await db.select().from(applications).where(eq(applications.id, applicationId)).get();
  if (!app?.workerId) return [];

  const report = await db
    .select()
    .from(reconcileReports)
    .where(eq(reconcileReports.workerId, app.workerId))
    .get();
  if (!report) return [];

  try {
    const findings: DriftEntry[] = JSON.parse(report.findings);
    if (!Array.isArray(findings)) return [];
    // Foreign containers belong to the worker's page, not an application's — they
    // are not this application's problem and it cannot act on them.
    return findings.filter((f) => f.appId === applicationId && f.kind !== 'foreign');
  } catch {
    return [];
  }
}

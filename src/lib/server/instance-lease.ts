import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { eq } from 'drizzle-orm';
import { db } from '#lib/db/index.ts';
import { instanceLease } from '#lib/db/schema.ts';

/**
 * Rudder must be the only process using its database: deploy locks, rate
 * limits and terminal tokens live in memory, so two processes would each
 * believe they held a worker (README: "Run exactly one instance"). This lease
 * enforces it. The holder renews it every LEASE_HEARTBEAT_MS. Another process
 * may take over only once it is LEASE_STALE_MS old, or immediately when it
 * names a dead process on the same host (including this container's previous
 * run, which has the same hostname and PID but a different owner ID).
 */
export const LEASE_HEARTBEAT_MS = 15_000;
export const LEASE_STALE_MS = 60_000;

const LEASE_ID = 1;

export interface LeaseIdentity {
  owner: string;
  hostname: string;
  pid: number;
}

export type LeaseHolder = typeof instanceLease.$inferSelect;

export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function stale(holder: LeaseHolder, me: LeaseIdentity, now: Date, alive: (pid: number) => boolean): boolean {
  if (now.getTime() - holder.heartbeatAt.getTime() > LEASE_STALE_MS) return true;
  if (holder.hostname !== me.hostname) return false;
  return holder.pid === me.pid || !alive(holder.pid);
}

/**
 * Take or renew the lease. Returns null when this process holds it, or the
 * live holder that prevents it. BEGIN IMMEDIATE serializes this across processes.
 */
export function claimInstanceLease(
  me: LeaseIdentity, now = new Date(), alive: (pid: number) => boolean = processAlive,
): LeaseHolder | null {
  return db.transaction((tx) => {
    const holder = tx.select().from(instanceLease).where(eq(instanceLease.id, LEASE_ID)).get();
    if (holder && holder.owner !== me.owner && !stale(holder, me, now, alive)) return holder;
    const row = { ...me, heartbeatAt: now };
    tx.insert(instanceLease).values({ id: LEASE_ID, ...row })
      .onConflictDoUpdate({ target: instanceLease.id, set: row }).run();
    return null;
  }, { behavior: 'immediate' });
}

/** Lets a replacement start at once after a clean exit. */
export function releaseInstanceLease(owner: string): void {
  db.delete(instanceLease).where(eq(instanceLease.owner, owner)).run();
}

function describe(holder: LeaseHolder): string {
  const age = Math.round((Date.now() - holder.heartbeatAt.getTime()) / 1000);
  return `host ${holder.hostname}, PID ${holder.pid}, heartbeat ${age}s ago`;
}

/**
 * Claim the lease at startup or exit, then keep it. A lease lost to another
 * process means both are running, so this one exits rather than continue.
 */
export async function holdInstanceLease(): Promise<void> {
  const me: LeaseIdentity = { owner: randomUUID(), hostname: hostname(), pid: process.pid };
  let holder: LeaseHolder | null = null;
  for (let attempt = 0; ; attempt++) {
    try {
      holder = claimInstanceLease(me);
      break;
    } catch (error) {
      // SQLITE_BUSY: another process is writing at this moment.
      if (attempt >= 4) throw error;
      await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
    }
  }
  if (holder) {
    console.error(`[startup] Another Rudder process is using this database (${describe(holder)}). ` +
      'Rudder must run as a single instance. Stop the other process, or wait ' +
      `${LEASE_STALE_MS / 1000}s after it stopped uncleanly. Exiting.`);
    process.exit(1);
  }
  process.once('exit', () => {
    try { releaseInstanceLease(me.owner); } catch { /* the next holder waits for staleness */ }
  });
  let renewedAt = performance.now();
  setInterval(() => {
    let taken: LeaseHolder | null;
    try {
      taken = claimInstanceLease(me);
      renewedAt = performance.now();
    } catch (error) {
      if (performance.now() - renewedAt >= LEASE_STALE_MS) {
        console.error('[instance-lease] Renewal deadline exceeded. Exiting.', error);
        process.exit(1);
      }
      console.warn('[instance-lease] Heartbeat failed; retrying:', (error as Error).message);
      return;
    }
    if (taken) {
      console.error(`[instance-lease] Another Rudder process took over this database (${describe(taken)}). ` +
        'Two control planes must not run at once. Exiting.');
      process.exit(1);
    }
  }, LEASE_HEARTBEAT_MS).unref();
}

import { afterAll, beforeAll, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { db } from '#lib/db/index.ts';
import { workerPings, workers } from '#lib/db/schema.ts';
import { pruneOldData } from './metrics';

const workerId = 'metrics-prune-test-worker';
const DAY = 86_400_000;

/** A time `days` ago, `minutes` into its hour, so a group shares one hour. */
function at(days: number, minutes: number): Date {
  const hour = Math.floor((Date.now() - days * DAY) / 3_600_000) * 3_600_000;
  return new Date(hour + minutes * 60_000);
}

beforeAll(() => {
  db.insert(workers).values({ id: workerId, name: workerId, hostname: 'localhost', sshUser: 'root',
    podmanApiUrl: 'https://localhost:1', createdAt: new Date() }).run();
  const ping = (pingedAt: Date) => ({ id: crypto.randomUUID(), workerId, pingedAt, status: 'online' as const });
  db.insert(workerPings).values([
    // Past the 30-day default retention: deleted outright.
    ping(at(40, 5)),
    // Two hours inside the downsampled range: one sample kept from each.
    ping(at(10, 1)), ping(at(10, 2)), ping(at(10, 3)),
    ping(at(20, 1)), ping(at(20, 2)),
    // Recent: kept at full resolution.
    ping(at(2, 1)), ping(at(2, 2)),
  ]).run();
});

afterAll(() => {
  db.delete(workerPings).where(eq(workerPings.workerId, workerId)).run();
  db.delete(workers).where(eq(workers.id, workerId)).run();
});

test('keeps one sample per hour between the retention cutoff and seven days ago', async () => {
  await pruneOldData();
  const kept = db.select({ pingedAt: workerPings.pingedAt }).from(workerPings)
    .where(eq(workerPings.workerId, workerId)).all()
    .map(({ pingedAt }) => pingedAt.getTime()).sort();

  expect(kept).toEqual([at(20, 2), at(10, 3), at(2, 1), at(2, 2)].map((d) => d.getTime()).sort());
});

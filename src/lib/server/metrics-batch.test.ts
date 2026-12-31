import { afterEach, expect, test } from 'bun:test';
import { sweepWorker } from './metrics';
import { evictPodmanClient } from './podman-client';
import { workerMutationEpoch, withLock, workerDeployLock } from './locks';

const workerId = 'metrics-batch-test';
const id = (n: number) => n.toString(16).padStart(64, '0');
const batch = '/v4.0.0/libpod/containers/stats';
const one = (n: number) => `/containers/${id(n)}/stats`;

function native(n: number) {
  return {
    ContainerID: id(n), CPU: 50, CPUNano: 1e9, SystemNano: 1.75e18, MemUsage: 1024, MemLimit: 8192,
    Network: { eth0: { RxBytes: 16, TxBytes: 10 }, eth1: { RxBytes: 36, TxBytes: 16 } },
    BlockInput: 57, BlockOutput: 68,
  };
}

const docker = {
  cpu_stats: { cpu_usage: { total_usage: 300 }, system_cpu_usage: 1200, online_cpus: 2 },
  precpu_stats: { cpu_usage: { total_usage: 100 }, system_cpu_usage: 400 },
  memory_stats: { usage: 1024, limit: 8192 },
  networks: { eth0: { rx_bytes: 52, tx_bytes: 26 } },
  blkio_stats: { io_service_bytes_recursive: [
    { op: 'Read', value: 55 }, { op: 'read', value: 2 }, { op: 'Write', value: 68 },
  ] },
};

let server: ReturnType<typeof Bun.serve>;
afterEach(() => {
  evictPodmanClient(workerId);
  server.stop(true);
});

function worker(count: number, reply: (path: string) => Response | Promise<Response>) {
  const calls: string[] = [];
  const rows = Array.from({ length: count }, (_, n) =>
    ({ id: 'row-' + n, name: 'app-' + n, status: 'running', containerId: id(n) }));
  server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname;
    if (path === '/_ping') return new Response('OK');
    if (path === '/info' || path.endsWith('/system/df')) return Response.json({});
    if (path === '/containers/json') return Response.json(rows.map(row =>
      ({ Id: row.containerId, Names: [row.name], State: row.status, Labels: {} })));
    calls.push(url.search === '?stream=false' ? path : path + '?unexpected');
    return reply(path);
  } });
  const w = { id: workerId, name: workerId, podmanApiUrl: server.url.origin };
  const sweep = () => sweepWorker(w as Parameters<typeof sweepWorker>[0],
    rows, workerMutationEpoch(workerId));
  return { calls, rows, sweep };
}

test('Libpod 4 and 5 match Docker units and exact full IDs, falling back only for missing rows', async () => {
  const { Network, ...flat } = native(1);
  const { calls, rows, sweep } = worker(4, path => path === batch ? Response.json({ Error: null, Stats: [
    native(99), native(3), { ...flat, NetInput: 52, NetOutput: 26 }, { ...native(0), MemUsage: 2048 },
  ] }) : Response.json(docker));
  rows[3].status = 'exited';
  const result = await sweep();
  expect(calls).toEqual([batch, one(2)]);
  expect(result.podmanCalls).toBe(6);
  expect(result.containerMetrics.map(r => r.containerId)).toEqual(['row-0', 'row-1', 'row-2']);
  expect(result.containerMetrics[0]).toMatchObject({ memUsageBytes: 2048, memPercent: 25 });
  for (const row of result.containerMetrics.slice(1)) {
    expect(row).toMatchObject({ cpuPercent: 50, memUsageBytes: 1024, memLimitBytes: 8192, memPercent: 12.5,
      netRxBytes: 52, netTxBytes: 26, blockReadBytes: 57, blockWriteBytes: 68 });
  }
});

test('one running container uses one compatibility call, none skips stats', async () => {
  const { calls, rows, sweep } = worker(1, () => Response.json(docker));
  expect((await sweep()).containerMetrics[0].cpuPercent).toBe(50);
  rows[0].status = 'exited';
  expect((await sweep()).containerMetrics).toBeEmpty();
  expect(calls).toEqual([one(0)]);
});

test('bad, ambiguous and truncated ids retry individually, invalid replies never become zero samples', async () => {
  const { calls, sweep } = worker(5, path => path === batch ? Response.json({ Stats: [
    native(0), native(0), { ...native(1), ContainerID: id(1).slice(0, 12) },
    { ...native(2), MemUsage: null }, { ...native(3), Network: { eth0: {} } }, native(4),
  ] }) : Response.json(path === one(1) ? {} : docker));
  const result = await sweep();
  expect(result.containerMetrics.map(r => r.containerId)).toEqual(['row-0', 'row-2', 'row-3', 'row-4']);
  expect(calls.sort()).toEqual([batch, one(0), one(1), one(2), one(3)].sort());
});

test('unsupported bulk endpoint keeps bounded per-container fallback', async () => {
  let active = 0, peak = 0;
  const { calls, sweep } = worker(25, async path => {
    if (path === batch) return new Response('unsupported', { status: 404 });
    peak = Math.max(peak, ++active);
    await Bun.sleep(2);
    --active;
    return Response.json(docker);
  });
  expect((await sweep()).containerMetrics.length).toBe(25);
  expect((await sweep()).containerMetrics.length).toBe(25);
  expect(calls.length).toBe(51);
  expect(peak).toBeLessThanOrEqual(4);
});

test('CPU follows consecutive counters, resets on restart, eviction and concurrent mutations', async () => {
  const stat = native(0);
  let mutate = false;
  const { sweep } = worker(2, async path => {
    if (path !== batch) return Response.json(docker);
    if (mutate) await withLock(workerDeployLock(workerId), { operation: 'test', holder: 'batch' }, async () => {});
    return Response.json({ Stats: [stat, native(1)] });
  });
  const cpu = async (total: number) => {
    stat.SystemNano += 1e9;
    stat.CPUNano = total;
    return (await sweep()).containerMetrics[0].cpuPercent;
  };
  expect(await cpu(1e9)).toBe(50);
  expect(await cpu(2.5e9)).toBe(150);
  expect(await cpu(2.5e9)).toBe(0);
  expect(await cpu(1e9)).toBe(50);
  evictPodmanClient(workerId);
  expect(await cpu(3e9)).toBe(50);
  mutate = true;
  await cpu(4e9);
  mutate = false;
  expect(await cpu(5e9)).toBe(50);
});

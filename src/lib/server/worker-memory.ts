/** Podman can legitimately report either zero free bytes or zero used bytes. */
export function workerMemory({ memTotal, memFree }: { memTotal?: number; memFree?: number }) {
  const total = memTotal != null && memTotal > 0 ? memTotal : null;
  const used = total != null && memFree != null && memFree >= 0 && memFree <= total
    ? total - memFree : null;
  return {
    memTotal: total,
    memUsed: used,
    memPercent: total != null && used != null ? Math.round((used / total) * 10000) / 100 : null,
  };
}

// The collector downsamples older readings, losing evidence of continuous breaches.
export const maxAlertDurationSeconds = 7 * 86400;

const workerMetrics = ['cpu_percent', 'mem_percent', 'disk_percent', 'mem_usage_bytes', 'disk_usage_bytes',
  'containers_running', 'containers_total', 'updates_pending', 'updates_security', 'reboot_required'];
const containerMetrics = ['cpu_percent', 'mem_percent', 'mem_usage_bytes', 'net_rx_bytes', 'net_tx_bytes'];

export function alertMetrics(resource: string) {
  return resource === 'worker' ? workerMetrics : containerMetrics;
}

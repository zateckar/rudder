/**
 * Whether this process runs the jobs that act on workers and outside services:
 * metrics collection (Podman calls, runtime-intent markers, generation sweeps),
 * alert notifications, scheduled backups and automatic image updates.
 *
 * Off by default under the Vite dev server. A developer who points it at a copy
 * of a production database would otherwise drive that database's real workers,
 * notification channels and backup storage from a laptop, with stale intent.
 * `RUDDER_BACKGROUND_JOBS=on` or `off` overrides the default in either mode.
 */
export function backgroundJobsEnabled(setting: string | undefined, devServer: boolean): boolean {
  const value = setting?.trim().toLowerCase();
  if (value === 'on') return true;
  if (value === 'off') return false;
  if (value) throw new Error(`RUDDER_BACKGROUND_JOBS must be "on" or "off", not "${setting}".`);
  return !devServer;
}

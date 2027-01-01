type Run = (command: string, timeoutMs: number) => Promise<{ exitCode: number; stdout: string }>;

const services = [
  'rudder-container-boot.service', 'podman-api-tcp.service',
  'crowdsec-container.service', 'traefik-container.service',
];
const ready = services.map(unit => `systemctl is-active --quiet ${unit}`).join(' && ');
const probe = `${ready} && cat /proc/sys/kernel/random/boot_id`;
const inventory = `cat /proc/sys/kernel/random/boot_id && ${ready} && sudo -n podman ps --all --no-trunc --format '{{.ID}} {{.State}} {{.Status}}'`;
const preflight = services.map(unit => `systemctl is-enabled --quiet ${unit}`).join(' && ');
const bootId = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

/** Call only after credentials have been saved and routing has succeeded. */
export async function restartWorker(
  run: Run,
  verify: (boot: string, inventory: string) => Promise<string | null>,
  sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)),
  now = () => performance.now(),
): Promise<{ restarted: boolean; recoveryVerified: boolean; warning: string | null }> {
  const before = await run(`${preflight} && ${probe}`, 15000);
  const previous = before.stdout.trim();
  if (before.exitCode !== 0 || !bootId.test(previous)) {
    return { restarted: false, recoveryVerified: false,
      warning: 'Restart skipped. Check the boot ID and that container recovery, Podman, CrowdSec and Traefik are active and enabled.' };
  }

  // Give SSH time to acknowledge the request before shutdown. Never repeat
  // this command on a lost response, which could reboot the VM twice.
  const request = await run(
    'sudo -n systemd-run --on-active=5s --timer-property=AccuracySec=1s --unit=rudder-reboot /usr/bin/systemctl reboot',
    15000,
  ).catch(() => null);

  // Loss of the reply can mean reboot is already in progress. Keep the
  // mutation lock while observing it, exactly as for an acknowledged request.
  let restarted = false;
  let detail = 'worker services or Podman inventory unavailable';
  const deadline = now() + 300000;
  while (now() < deadline) {
    await sleep(Math.min(5000, deadline - now()));
    const remaining = Math.floor(deadline - now());
    if (remaining <= 0) break;
    const after = await run(inventory, Math.min(10000, remaining)).catch(() => null);
    if (!after) continue;
    const [current, ...rows] = after.stdout.trim().split(/\r?\n/);
    if (!bootId.test(current) || current === previous) continue;
    restarted = true;
    if (after.exitCode !== 0) {
      detail = 'worker services or Podman inventory unavailable';
      continue;
    }
    const issue = await verify(current, rows.join('\n')).catch(() => 'recovery verification failed');
    if (issue === null) return { restarted: true, recoveryVerified: true, warning: null };
    detail = issue;
  }
  const requestStatus = request?.exitCode === 0 ? 'Restart requested.' : 'Restart request was not acknowledged.';
  return { restarted, recoveryVerified: false, warning: restarted
    ? `VM restarted. Recovery is unverified after five minutes (${detail}). Check the worker.`
    : `${requestStatus} Could not verify a new boot within five minutes. Check the VM and rudder-reboot.timer before retrying.` };
}

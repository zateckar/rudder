import { expect, test } from 'bun:test';
import { schemas } from '../validation';
import { restartWorker } from './restart';

test('restart consent is a strict, independent, default-off boolean', () => {
  const input = { workerId: crypto.randomUUID(), sshPrivateKey: 'fixture' };
  expect(schemas.provisionWorker.parse(input).restartVm).toBe(false);
  expect(schemas.provisionWorker.safeParse({ ...input, restartVm: 'false' }).success).toBe(false);
  expect(schemas.provisionWorker.parse({ ...input, restartVm: true, applyUpdates: false }).restartVm).toBe(true);
});

const original = { exitCode: 0, stdout: crypto.randomUUID() + '\n' };
const failed = { exitCode: 255, stdout: '' };
const accepted = { exitCode: 0, stdout: '' };

async function simulate(...responses: typeof original[]) {
  const commands: string[] = [];
  let time = 0;
  const result = await restartWorker(async command => {
    commands.push(command);
    return responses.shift() ?? failed;
  }, async (_, rows) => rows === 'unready' ? 'missing container' : null,
    async ms => { time += ms; }, () => time);
  return { ...result, commands, time };
}

test('preflight failure or malformed boot ID prevents scheduling', async () => {
  for (const result of [failed, { exitCode: 0, stdout: 'invalid' }]) {
    const { warning, commands } = await simulate(result);
    expect(warning).toContain('skipped');
    expect(commands).toHaveLength(1);
    expect(commands[0]).toContain('is-enabled --quiet rudder-container-boot.service');
    expect(commands[0]).not.toContain('systemd-run');
  }
});

test('an unacknowledged request is never retried', async () => {
  const { warning, commands } = await simulate(original, failed);
  expect(warning).toContain('not acknowledged');
  expect(commands.filter(c => c.includes('systemctl reboot'))).toHaveLength(1);
  expect(commands.length).toBeGreaterThan(2);
});

test('a lost scheduling reply can still be followed by verified recovery', async () => {
  const result = await simulate(original, failed, failed, { exitCode: 0, stdout: crypto.randomUUID() });
  expect(result).toMatchObject({ restarted: true, recoveryVerified: true, warning: null });
});

test('a new boot and active services do not hide failed recovery', async () => {
  const result = await simulate(original, accepted, { exitCode: 0, stdout: crypto.randomUUID() + '\nunready' });
  expect(result).toMatchObject({ restarted: true, recoveryVerified: false, time: 300000 });
  expect(result.warning).toContain('missing container');
});

test('waits through the old boot, SSH outage and failed services for a healthy new boot', async () => {
  const next = { exitCode: 0, stdout: crypto.randomUUID() };
  const { warning, commands } = await simulate(original, accepted, original, failed, { ...next, exitCode: 1 }, next);
  expect(warning).toBeNull();
  expect(commands).toHaveLength(6);
  expect(commands.filter(c => c.includes('systemctl reboot'))).toHaveLength(1);
  expect(commands[5]).toContain('is-active --quiet traefik-container.service');
});

test('a worker that stays unreachable yields a bounded warning', async () => {
  const { warning, time } = await simulate(original, accepted);
  expect(warning).toContain('Could not verify');
  expect(time).toBe(300000);
});

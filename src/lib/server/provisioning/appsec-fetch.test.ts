import { expect, test } from 'bun:test';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { routingHash } from '../routing-convergence';

const bash = process.platform === 'win32'
  ? ['D:/UTL/Scoop/apps/git/current/bin/bash.exe', 'C:/Program Files/Git/bin/bash.exe'].find(existsSync)
  : Bun.which('bash');

test.skipIf(!bash)('AppSec reuses verified bytes, repairs drift and retries failed restarts without replacing the inode', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rudder-appsec-'));
  const target = join(dir, 'appsec/rudder-exclusions.yaml');
  let body = 'name: rudder/exclusions\non_load: []\n';
  const codes: number[] = [];
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(request) {
    if (request.headers.get('authorization') !== 'Bearer test') return new Response(null, { status: 401 });
    const tag = '"' + routingHash(body) + '"';
    const status = request.headers.get('if-none-match') === tag ? 304 : 200;
    codes.push(status);
    return new Response(status === 304 ? null : body, { status, headers: { ETag: tag } });
  } });
  try {
    mkdirSync(join(dir, 'appsec'));
    writeFileSync(target, body);
    const inode = statSync(target).ino;
    writeFileSync(join(dir, 'appsec-config.env'), 'APPSEC_ENDPOINT=' + server.url.origin + '\nAPPSEC_TOKEN=test\n');
    const script = readFileSync('src/lib/server/provisioning/shell/scripts/rudder-appsec-config.sh', 'utf8')
      .replaceAll('/etc/rudder', '.');
    const run = async (fail = false) => {
      const proc = Bun.spawn([bash!, '-c', [
        'flock() { return 0; }',
        'systemctl() { if [ "$1" = restart ]; then echo restart >> restarts; return ' + Number(fail) + '; fi; }',
        script,
      ].join('\n')], { cwd: dir, stdout: 'pipe', stderr: 'pipe' });
      const code = await proc.exited;
      expect(code, await new Response(proc.stderr).text()).toBe(fail ? 1 : 0);
    };
    await run();
    expect(existsSync(join(dir, 'restarts'))).toBe(false);
    writeFileSync(target, 'damaged');
    await run(true);
    expect(readFileSync(target, 'utf8')).toBe(body);
    await run();
    await run();
    body += '# changed\n';
    await run();
    expect(codes).toEqual([304, 200, 200, 304, 200]);
    expect(statSync(target).ino).toBe(inode);
    expect(readFileSync(target, 'utf8')).toBe(body);
    expect(readFileSync(join(dir, 'restarts'), 'utf8').trim().split('\n')).toHaveLength(3);
  } finally {
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});

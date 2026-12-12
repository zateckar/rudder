import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { withPodman } from '#lib/server/podman-client.ts';
import { requireContainer, route } from '#lib/server/auth.ts';

const SHELL = '/bin/sh';
/** Output returned from one command run through this route. */
const USER_EXEC_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

/**
 * The shell named as a whole path, not as the beginning of a longer one.
 *
 * A plain substring test matched `/bin/shx` as well, so `cat /bin/shx` — an
 * ordinary command failing for an ordinary reason — was read as "this image has
 * no shell", ran a second time as argv, and reported `shell: null` for an image
 * that has one. The path may be quoted or followed by a colon, so the boundary
 * is "not another path character".
 */
const SHELL_PATH = /\/bin\/sh(?![\w./-])/;

/**
 * Whether the shell itself was what could not be executed.
 *
 * Podman reports a missing executable in the exec's output with a non-zero exit
 * rather than as a transport error, so the only way to tell "this image has no
 * shell" from "your command failed" is to read the message back and check that
 * the thing it could not find is the shell.
 */
function shellIsMissing(result: { stdout: string; stderr: string; exitCode: number }): boolean {
  if (result.exitCode === 0) return false;
  // Both streams: the runtime reports this on stderr, but a TTY-less exec that
  // answered without frame headers lands in stdout.
  const output = `${result.stdout}\n${result.stderr}`;
  // A line beginning `sh:` or `/bin/sh:` is the shell itself talking, which
  // proves it is there: `/bin/sh: 1: /app/start: not found` means the script is
  // missing, not the interpreter. Re-running that as argv would execute the
  // command a second time to no purpose.
  if (/(?:^|\n)\s*(?:\/bin\/)?sh:/.test(output)) return false;
  if (!SHELL_PATH.test(output)) return false;
  return /executable file .*not found|no such file or directory/i.test(output);
}

export const POST: RequestHandler = route(async (event) => {
  const { container, worker } = await requireContainer(event, event.params.id!);

  const { command } = await event.request.json();

  if (!command || typeof command !== 'string') {
    return json({ error: 'Command required' }, { status: 400 });
  }

  return withPodman(worker, async (client) => {
    // Run through a shell, because that is what the terminal claims to be and
    // what anyone typing `grep x | wc -l` expects. Splitting on whitespace and
    // exec'ing argv directly passed `&&`, `|` and `>` to the program as literal
    // arguments, which fails silently and confusingly.
    // A team member's command, so the tighter cap: its output is returned whole
    // in one JSON response.
    const limits = { maxOutputBytes: USER_EXEC_MAX_OUTPUT_BYTES };
    let result = await client.execContainerHttp(container.containerId, [SHELL, '-c', command], limits);
    let shell: string | null = SHELL;

    // Distroless and scratch images have no shell at all. Fall back to argv, so
    // those containers keep working, and say so rather than leaving the user to
    // wonder why their pipe did nothing.
    if (shellIsMissing(result)) {
      shell = null;
      result = await client.execContainerHttp(
        container.containerId,
        command.trim().split(/\s+/),
        limits,
      );
    }

    return json({
      stdout: result.stdout,
      stderr: result.stderr,
      exitCode: result.exitCode,
      shell,
      // Output past the control plane's cap was dropped; say so rather than
      // presenting a cut-off log as the whole of it.
      truncated: result.truncated,
    });
  });
});

/**
 * Interactive terminals do not run through this route.
 *
 * This handler used to return a bare 101, which SvelteKit passes through as an
 * ordinary response — no upgrade ever happened and the socket was never
 * connected. The working path is `/api/terminal/ws`, whose upgrade is handled
 * on the HTTP server; see `src/lib/server/ws/registry.ts`.
 */
export const GET: RequestHandler = route(async (event) => {
  await requireContainer(event, event.params.id!);

  return json(
    {
      error:
        'Interactive terminals use /api/terminal/ws. Obtain a token from ' +
        'POST /api/terminal/token and connect there.',
    },
    { status: 410 },
  );
});

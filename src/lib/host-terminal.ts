export interface CommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

/** One command at a time per terminal, including pasted lines. */
export function hostCommands(
  execute: (command: string, signal: AbortSignal) => Promise<CommandResult>,
  write: (text: string) => void,
  prompt: () => void,
) {
  const pending: string[] = [];
  let running: AbortController | undefined;
  let closed = false;

  async function drain() {
    if (running || closed) return;
    while (pending.length && !closed) {
      const command = pending.shift()!;
      if (command === 'clear') {
        write('\x1b[2J\x1b[H');
        continue;
      }
      const controller = new AbortController();
      running = controller;
      try {
        const result = await execute(command, controller.signal);
        if (controller.signal.aborted) return;
        if (result.stdout) write(result.stdout.replace(/\r?\n/g, '\r\n'));
        if (result.stderr) write('\x1b[31m' + result.stderr.replace(/\r?\n/g, '\r\n') + '\x1b[0m');
        if (result.exitCode !== 0) write('\r\n\x1b[31mExit code ' + result.exitCode + '\x1b[0m\r\n');
      } catch (error) {
        if (controller.signal.aborted) return;
        pending.length = 0;
        write('\r\nError: ' + String(error) + '. Remaining commands discarded.\r\n');
      } finally {
        if (running === controller) running = undefined;
      }
    }
    if (!closed) prompt();
  }

  function stop() {
    pending.length = 0;
    running?.abort();
    running = undefined;
  }

  return {
    submit(command: string) {
      if (closed) return;
      if (command.length > 10_000 || pending.length >= 32) {
        write('\r\nCommand too long or queue full. Command rejected.\r\n');
        if (!running) prompt();
        return;
      }
      if (command) pending.push(command);
      void drain();
    },
    interrupt() {
      if (closed) return;
      write(running ? '^C\r\nStopped waiting. Remote command may still be running. Queue cleared.\r\n' : '^C\r\n');
      stop();
      prompt();
    },
    close() {
      closed = true;
      stop();
    },
  };
}

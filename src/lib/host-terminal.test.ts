import { test, expect } from 'bun:test';
import { hostCommands } from './host-terminal';

const result = { stdout: 'done', stderr: '', exitCode: 7 };

test('host commands are isolated and ordered, with visible nonzero exits', async () => {
  const waiting = Promise.withResolvers<void>();
  const calls: string[] = [];
  let output = '';
  const session = hostCommands(async command => {
    calls.push(command);
    await waiting.promise;
    return result;
  }, text => output += text, () => output += '$ ');
  session.submit('one');
  session.submit('two');
  expect(calls).toEqual(['one']);
  waiting.resolve();
  await Bun.sleep(0);
  expect(calls).toEqual(['one', 'two']);
  expect(output.match(/Exit code 7/g)).toHaveLength(2);
  expect(output.endsWith('$ ')).toBe(true);
});

test('interrupt and disconnect discard queued commands and ignore stale results', async () => {
  const waiting = Promise.withResolvers<void>();
  const calls: string[] = [];
  const signals: AbortSignal[] = [];
  let output = '';
  const session = hostCommands(async (command, signal) => {
    calls.push(command);
    signals.push(signal);
    await waiting.promise;
    return result;
  }, text => output += text, () => output += '$ ');
  session.submit('one');
  session.submit('two');
  session.interrupt();
  expect(output).toContain('may still be running');
  session.submit('three');
  session.submit('four');
  session.close();
  session.submit('five');
  waiting.resolve();
  await Bun.sleep(0);
  expect(calls).toEqual(['one', 'three']);
  expect(signals.every(signal => signal.aborted)).toBe(true);
  expect(output).not.toContain('done');
});

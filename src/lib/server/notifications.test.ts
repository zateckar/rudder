import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { channelConfigError, channelTypeError, sendNotification, webhookUrlError } from './notifications';

const payload = { title: 't', message: 'm', severity: 'critical' as const };

function channel(type: string, config: Record<string, unknown>) {
  return { id: 'c', name: 'test-channel', type, config: JSON.stringify(config), enabled: true } as any;
}

describe('channel validation', () => {
  test('only webhook and slack can be created; email says why it is refused', () => {
    expect(channelTypeError('webhook')).toBeNull();
    expect(channelTypeError('slack')).toBeNull();
    expect(channelTypeError('email')).toContain('not available yet');
    expect(channelTypeError('carrier-pigeon')).toBe('type must be webhook or slack');
  });

  test('webhook URLs must be http or https', () => {
    expect(webhookUrlError('https://hooks.example.com/abc')).toBeNull();
    expect(webhookUrlError('http://10.0.0.5:8080/notify')).toBeNull();
    expect(webhookUrlError('file:///etc/passwd')).toContain('http or https');
    expect(webhookUrlError('javascript:alert(1)')).toContain('http or https');
    expect(webhookUrlError('ftp://example.com/x')).toContain('http or https');
    expect(webhookUrlError('not a url')).toContain('not a valid URL');
    expect(webhookUrlError('')).toContain('required');
    expect(webhookUrlError(undefined)).toContain('required');
  });

  test('a channel reads its URL from the field its type uses', () => {
    expect(channelConfigError('webhook', { url: 'https://a.example.com' })).toBeNull();
    expect(channelConfigError('webhook', { webhookUrl: 'https://a.example.com' })).toContain('required');
    expect(channelConfigError('slack', { webhookUrl: 'https://hooks.slack.com/x' })).toBeNull();
    expect(channelConfigError('slack', { webhookUrl: 'file:///x' })).toContain('http or https');
    expect(channelConfigError('webhook', null)).toContain('required');
  });
});

describe('sendNotification', () => {
  let server: ReturnType<typeof Bun.serve>;
  let hits: string[] = [];
  let base: string;
  const originalError = console.error;
  const originalLog = console.log;

  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      fetch(request) {
        const path = new URL(request.url).pathname;
        hits.push(path);
        if (path === '/redirect') {
          return new Response(null, { status: 302, headers: { Location: `${base}/landing` } });
        }
        if (path === '/fail') {
          return new Response('x'.repeat(5000), { status: 500 });
        }
        return new Response('ok', { status: 200 });
      },
    });
    base = `http://127.0.0.1:${server.port}`;
  });

  afterAll(() => {
    server.stop(true);
    console.error = originalError;
    console.log = originalLog;
  });

  test('a redirect is a failure, and the redirect target is never contacted', async () => {
    hits = [];
    const logged: string[] = [];
    console.error = (...args: unknown[]) => { logged.push(args.map(String).join(' ')); };
    console.log = () => {};
    const sent = await sendNotification(channel('webhook', { url: `${base}/redirect` }), payload);
    console.error = originalError;
    console.log = originalLog;

    expect(sent).toBe(false);
    expect(hits).toEqual(['/redirect']);
    expect(logged.join('\n')).toContain('redirects are not followed');
  });

  test('a failing response is logged with at most 300 characters of its body', async () => {
    const logged: string[] = [];
    console.error = (...args: unknown[]) => { logged.push(args.map(String).join(' ')); };
    console.log = () => {};
    const sent = await sendNotification(channel('webhook', { url: `${base}/fail` }), payload);
    console.error = originalError;
    console.log = originalLog;

    expect(sent).toBe(false);
    const line = logged.find((entry) => entry.includes('returned 500'))!;
    expect(line).toBeDefined();
    expect(line.length).toBeLessThan(400);
  });

  test('a stored URL with a non-http scheme is refused at send time, without a request', async () => {
    const sent = await sendNotification(channel('webhook', { url: 'file:///etc/passwd' }), payload);
    expect(sent).toBe(false);
  });

  test('a successful webhook is delivered', async () => {
    hits = [];
    console.log = () => {};
    const sent = await sendNotification(channel('webhook', { url: `${base}/ok` }), payload);
    console.log = originalLog;
    expect(sent).toBe(true);
    expect(hits).toEqual(['/ok']);
  });
});

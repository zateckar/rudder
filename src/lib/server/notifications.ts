/**
 * Notification sending service.
 * Dispatches alerts to webhook, Slack, or email channels.
 */

import type { InferSelectModel } from 'drizzle-orm';
import type { notificationChannels } from '#lib/db/schema.ts';

type NotificationChannel = InferSelectModel<typeof notificationChannels>;

interface NotificationPayload {
  title: string;
  message: string;
  severity: 'info' | 'warning' | 'critical';
}

const SEVERITY_COLORS: Record<string, string> = {
  info: '#2196F3',
  warning: '#FF9800',
  critical: '#F44336',
};

const SEVERITY_EMOJI: Record<string, string> = {
  info: 'ℹ️',
  warning: '⚠️',
  critical: '🚨',
};

/**
 * How long a channel gets to accept a notification.
 *
 * This is not a nicety. `evaluateAlerts` is awaited inside the metrics
 * collection cycle, and that cycle holds a `running` flag which is released only
 * when the collection *actually* finishes — the four-minute race in `runLoop`
 * reports a hang, it cannot cancel one. `fetch` has no default timeout, so a
 * webhook host that accepts the connection and never answers left this promise
 * pending for the life of the process: metrics collection, reconciliation and
 * alert evaluation all stopped, and the only symptom was "Previous collection
 * still running, skipping this cycle" once a minute.
 *
 * Ten seconds is generous for an endpoint whose whole job is to accept a small
 * JSON body, and it keeps the worst case for a fleet of channels well inside the
 * collection interval.
 */
const SEND_TIMEOUT_MS = 10_000;

/**
 * Channel types a user may create or switch to. Email is not listed: nothing
 * delivers it, and a channel that cannot deliver must not claim to.
 */
export const CREATABLE_CHANNEL_TYPES = ['webhook', 'slack'] as const;

/** Why a channel type cannot be used, or null when it can. */
export function channelTypeError(type: unknown): string | null {
  if (CREATABLE_CHANNEL_TYPES.includes(type as any)) return null;
  return type === 'email'
    ? 'Email notifications are not available yet — Rudder has no SMTP support. Use a webhook or Slack channel.'
    : 'type must be webhook or slack';
}

/**
 * Why a URL cannot be posted to, or null when it can. Only the scheme is
 * checked. Channels are admin-configured and internal webhook hosts are
 * legitimate, so private addresses are deliberately allowed.
 */
export function webhookUrlError(url: unknown): string | null {
  if (typeof url !== 'string' || !url.trim()) return 'A webhook URL is required.';
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return 'The webhook URL is not a valid URL.';
  }
  return parsed.protocol === 'http:' || parsed.protocol === 'https:'
    ? null
    : 'The webhook URL must use http or https.';
}

/**
 * Why a channel's config cannot work, or null. Slack keeps its URL under
 * `webhookUrl`, webhooks under `url`. Other types are not checked, because they
 * cannot be delivered anyway.
 */
export function channelConfigError(type: string, config: unknown): string | null {
  if (type !== 'webhook' && type !== 'slack') return null;
  const fields = config && typeof config === 'object' ? config as Record<string, unknown> : {};
  return webhookUrlError(type === 'slack' ? fields.webhookUrl : fields.url);
}

/** How much of a failed response body reaches the log. Enough to read an error, not a dump of whatever an endpoint returns. */
const LOG_BODY_LIMIT = 300;

/** The status and the start of the body of a failed response, for the log. */
async function failureDetail(res: Response): Promise<string> {
  const text = await res.text().catch(() => '');
  const excerpt = text.length > LOG_BODY_LIMIT ? `${text.slice(0, LOG_BODY_LIMIT)}…` : text;
  // A redirect is refused rather than followed. Say so, or it reads as a mystery.
  const redirect = res.status >= 300 && res.status < 400 ? ' (redirects are not followed)' : '';
  return `${res.status}${redirect}: ${excerpt}`;
}

/** `fetch` that cannot outlive the collection cycle it runs inside. */
async function postJson(url: string, headers: Record<string, string>, body: unknown) {
  // Checked again at send time: rows written before the routes validated URLs
  // still exist, and fetch would otherwise accept any scheme it knows.
  const problem = webhookUrlError(url);
  if (problem) throw new Error(problem);

  return fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    // Manual, so a redirect is a failure. Following one would send the payload,
    // and the headers the channel was configured with, to a host nobody chose.
    redirect: 'manual',
    signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
  });
}

/**
 * Send a notification through the given channel.
 * Errors are logged but never thrown — callers should not break on notification failures.
 */
export async function sendNotification(
  channel: NotificationChannel,
  payload: NotificationPayload,
): Promise<boolean> {
  if (!channel.enabled) {
    console.log(`[notifications] Channel "${channel.name}" is disabled, skipping`);
    return false;
  }

  let config: Record<string, any>;
  try {
    config = JSON.parse(channel.config);
  } catch (e) {
    console.error(`[notifications] Invalid config JSON for channel "${channel.name}":`, e);
    return false;
  }

  try {
    switch (channel.type) {
      case 'webhook':
        return await sendWebhook(channel.name, config, payload);
      case 'slack':
        return await sendSlack(channel.name, config, payload);
      case 'email':
        return sendEmail(channel.name, config, payload);
      default:
        console.warn(`[notifications] Unknown channel type "${channel.type}" for "${channel.name}"`);
        return false;
    }
  } catch (e) {
    console.error(`[notifications] Failed to send via channel "${channel.name}" (${channel.type}):`, e);
    return false;
  }
}

async function sendWebhook(
  channelName: string,
  config: Record<string, any>,
  payload: NotificationPayload,
): Promise<boolean> {
  const url = config.url;
  if (!url) {
    console.error(`[notifications] Webhook channel "${channelName}" has no URL configured`);
    return false;
  }

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(config.headers || {}),
  };

  const res = await postJson(url, headers, {
    title: payload.title,
    message: payload.message,
    severity: payload.severity,
    timestamp: new Date().toISOString(),
  });

  if (!res.ok) {
    console.error(`[notifications] Webhook "${channelName}" returned ${await failureDetail(res)}`);
    return false;
  }

  console.log(`[notifications] Webhook "${channelName}" sent successfully`);
  return true;
}

async function sendSlack(
  channelName: string,
  config: Record<string, any>,
  payload: NotificationPayload,
): Promise<boolean> {
  const webhookUrl = config.webhookUrl;
  if (!webhookUrl) {
    console.error(`[notifications] Slack channel "${channelName}" has no webhookUrl configured`);
    return false;
  }

  const color = SEVERITY_COLORS[payload.severity] || SEVERITY_COLORS.info;
  const emoji = SEVERITY_EMOJI[payload.severity] || '';

  const slackPayload = {
    text: `${emoji} *${payload.title}*`,
    attachments: [
      {
        color,
        text: payload.message,
        footer: `Rudder Alert • ${payload.severity.toUpperCase()}`,
        ts: Math.floor(Date.now() / 1000),
      },
    ],
  };

  const res = await postJson(
    webhookUrl,
    { 'Content-Type': 'application/json' },
    slackPayload,
  );

  if (!res.ok) {
    console.error(`[notifications] Slack "${channelName}" returned ${await failureDetail(res)}`);
    return false;
  }

  console.log(`[notifications] Slack "${channelName}" sent successfully`);
  return true;
}

/**
 * Email is not implemented, and says so.
 *
 * This used to log the message and return `true`, so an alert routed to an email
 * channel was recorded as delivered and reported as sent. The one thing a
 * notification channel must never do is claim to have notified someone: an
 * operator who configures email alerts and sees them succeed has no reason to go
 * looking, and finds out during the incident the alert was for.
 *
 * Returning false is not the whole fix — the channel type should not be
 * offerable until there is an SMTP path behind it, which is why
 * `/api/notifications` now refuses to create one — but it is what makes the
 * existing rows honest.
 */
function sendEmail(
  channelName: string,
  config: Record<string, any>,
  payload: NotificationPayload,
): boolean {
  console.error(
    `[notifications] Channel "${channelName}" is an email channel, and Rudder cannot send ` +
      `email — there is no SMTP support yet. "${payload.title}" was NOT delivered to ` +
      `${config.to || '(no recipient configured)'}. Route this rule to a webhook or Slack channel.`,
  );
  return false;
}

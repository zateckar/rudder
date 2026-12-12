/**
 * Notification channels.
 *
 * Admin-only, matching `/settings/notifications`, which is where they are
 * managed. Two reasons rather than one: `config` holds the webhook URL, Slack
 * hook or SMTP credentials, and a channel created with no `teamId` is *global*
 * — the previous membership check only fired when a `teamId` was supplied, so
 * any member could create a channel the whole installation would notify
 * through.
 *
 * The rows stay team-scopable in the schema. When section N is finished, the
 * per-team surface belongs here — with the team taken from the caller's
 * membership, not from whatever the body asks for.
 */
import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { db } from '#lib/db/index.ts';
import { notificationChannels } from '#lib/db/schema.ts';
import { requireAdminUser, route } from '#lib/server/auth.ts';
import { channelConfigError, channelTypeError } from '#lib/server/notifications.ts';

export const GET: RequestHandler = route(async (event) => {
  requireAdminUser(event);

  const rows = await db.select().from(notificationChannels).all();

  const result = rows.map(ch => ({
    ...ch,
    createdAt: ch.createdAt instanceof Date ? ch.createdAt.toISOString() : new Date(ch.createdAt as any).toISOString(),
    updatedAt: ch.updatedAt instanceof Date ? ch.updatedAt.toISOString() : new Date(ch.updatedAt as any).toISOString(),
  }));

  return json(result);
});

export const POST: RequestHandler = route(async (event) => {
  const userId = requireAdminUser(event).user.id;

  const body = await event.request.json();
  const { name, type, config, teamId } = body;

  if (!name || !type || !config) {
    return json({ error: 'name, type, and config are required' }, { status: 400 });
  }

  // `email` is deliberately not creatable. See `channelTypeError`, which is
  // shared with PATCH so the two cannot disagree about it.
  const typeError = channelTypeError(type);
  if (typeError) return json({ error: typeError }, { status: 400 });

  // Validate config is valid JSON (or already an object)
  let configStr: string;
  let parsedConfig: unknown;
  if (typeof config === 'string') {
    try {
      parsedConfig = JSON.parse(config);
      configStr = config;
    } catch {
      return json({ error: 'config must be valid JSON' }, { status: 400 });
    }
  } else {
    parsedConfig = config;
    configStr = JSON.stringify(config);
  }

  // Refused here rather than discovered at the first alert, which is when a
  // channel with no URL would otherwise say so.
  const configError = channelConfigError(type, parsedConfig);
  if (configError) return json({ error: configError }, { status: 400 });

  const now = new Date();
  const id = crypto.randomUUID();

  await db.insert(notificationChannels).values({
    id,
    name,
    type,
    config: configStr,
    enabled: true,
    teamId: teamId || null,
    createdBy: userId,
    createdAt: now,
    updatedAt: now,
  });

  return json({ id, name, type }, { status: 201 });
});

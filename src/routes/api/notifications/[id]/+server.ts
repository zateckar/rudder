/** One notification channel. Admin-only, like the collection endpoint. */
import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { db } from '#lib/db/index.ts';
import { notificationChannels, alertRules, alertEvents } from '#lib/db/schema.ts';
import { and, eq, isNotNull } from 'drizzle-orm';
import { requireAdminUser, route } from '#lib/server/auth.ts';
import { channelConfigError, channelTypeError } from '#lib/server/notifications.ts';

export const PATCH: RequestHandler = route(async ({ params, request, locals }) => {
  requireAdminUser({ locals });

  const id = params.id!;
  const existing = await db.select().from(notificationChannels)
    .where(eq(notificationChannels.id, id))
    .get();
  if (!existing) return json({ error: 'Channel not found' }, { status: 404 });

  const body = await request.json();
  const updates: Record<string, any> = { updatedAt: new Date() };

  if (body.name !== undefined) updates.name = body.name;
  // Same check as POST. This route used to accept `email`, so a channel could be
  // switched to a type that nothing delivers.
  if (body.type !== undefined) {
    const typeError = channelTypeError(body.type);
    if (typeError) return json({ error: typeError }, { status: 400 });
    updates.type = body.type;
  }
  if (body.config !== undefined) {
    if (typeof body.config === 'string') {
      try { JSON.parse(body.config); } catch {
        return json({ error: 'config must be valid JSON' }, { status: 400 });
      }
      updates.config = body.config;
    } else {
      updates.config = JSON.stringify(body.config);
    }
  }
  if (body.enabled !== undefined) updates.enabled = body.enabled;

  // A type or config change must leave a channel that has somewhere to post.
  // Checked against the row as it will be, since either field may come from
  // what is already stored.
  if (body.type !== undefined || body.config !== undefined) {
    let effectiveConfig: unknown = null;
    try {
      effectiveConfig = JSON.parse(updates.config ?? existing.config);
    } catch { /* a legacy row that is not JSON cannot post either */ }
    const configError = channelConfigError(updates.type ?? existing.type, effectiveConfig);
    if (configError) return json({ error: configError }, { status: 400 });
  }

  db.transaction(tx => {
    tx.update(notificationChannels).set(updates).where(eq(notificationChannels.id, id)).run();
    if (body.type !== undefined || body.config !== undefined || body.enabled === false) {
      tx.update(alertEvents).set({ deliveryDueAt: null }).where(and(
        eq(alertEvents.deliveryChannelId, id), isNotNull(alertEvents.deliveryDueAt),
      )).run();
    }
  });

  return json({ success: true });
});

export const DELETE: RequestHandler = route(async ({ params, locals }) => {
  requireAdminUser({ locals });

  const id = params.id!;
  const existing = await db.select().from(notificationChannels)
    .where(eq(notificationChannels.id, id))
    .get();
  if (!existing) return json({ error: 'Channel not found' }, { status: 404 });

  db.transaction(tx => {
    tx.update(alertRules).set({ channelId: null }).where(eq(alertRules.channelId, id)).run();
    tx.delete(notificationChannels).where(eq(notificationChannels.id, id)).run();
  });

  return json({ success: true });
});

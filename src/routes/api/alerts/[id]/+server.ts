/**
 * One alert rule. Admin-only: these handlers checked that a session existed and
 * nothing else, so any member could retune or delete any rule in the fleet —
 * including switching one to a channel belonging to another team.
 */
import { alertMetrics } from '#lib/alert-metrics.ts';
import { parseJsonBody, schemas } from '#lib/server/validation.ts';
import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { db } from '#lib/db/index.ts';
import { alertRules, alertEvents, notificationChannels } from '#lib/db/schema.ts';
import { and, eq, isNotNull } from 'drizzle-orm';
import { requireAdminUser, route } from '#lib/server/auth.ts';

export const PATCH: RequestHandler = route(async ({ params, request, locals }) => {
  requireAdminUser({ locals });

  const id = params.id!;
  const existing = await db.select().from(alertRules)
    .where(eq(alertRules.id, id))
    .get();
  if (!existing) return json({ error: 'Rule not found' }, { status: 404 });

  const body = await parseJsonBody(request, schemas.alertRule.omit({ teamId: true }).partial());
  if ((body.metric || body.resourceType) &&
      !alertMetrics(body.resourceType ?? existing.resourceType).includes(body.metric ?? existing.metric)) {
    return json({ error: 'Metric unavailable for this resource type' }, { status: 400 });
  }
  if (body.channelId && !db.select().from(notificationChannels).where(eq(notificationChannels.id, body.channelId)).get()) {
    return json({ error: 'Notification channel not found' }, { status: 400 });
  }
  const updates = { ...body, updatedAt: new Date() };
  if (updates.channelId === '') updates.channelId = null;
  if (updates.resourceId === '') updates.resourceId = null;

  db.transaction(tx => {
    tx.update(alertRules).set(updates).where(eq(alertRules.id, id)).run();
    if (body.channelId !== undefined || body.enabled === false) {
      tx.update(alertEvents).set({ deliveryDueAt: null }).where(and(
        eq(alertEvents.ruleId, id), isNotNull(alertEvents.deliveryDueAt),
      )).run();
    }
  });

  return json({ success: true });
});

export const DELETE: RequestHandler = route(async ({ params, locals }) => {
  requireAdminUser({ locals });

  const id = params.id!;
  const existing = await db.select().from(alertRules)
    .where(eq(alertRules.id, id))
    .get();
  if (!existing) return json({ error: 'Rule not found' }, { status: 404 });

  db.transaction(tx => {
    tx.update(alertEvents).set({ ruleId: null }).where(eq(alertEvents.ruleId, id)).run();
    tx.delete(alertRules).where(eq(alertRules.id, id)).run();
  });

  return json({ success: true });
});

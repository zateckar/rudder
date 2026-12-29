/**
 * Alert rules. Admin-only for the same reasons as the channels they point at:
 * a rule describes the whole fleet, and one created with no `teamId` is global
 * — which the previous membership check, being conditional on `teamId` being
 * present, did nothing to prevent.
 */
import { alertMetrics } from '#lib/alert-metrics.ts';
import { parseJsonBody, schemas } from '#lib/server/validation.ts';
import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { db } from '#lib/db/index.ts';
import { alertRules, notificationChannels } from '#lib/db/schema.ts';
import { eq } from 'drizzle-orm';
import { requireAdminUser, route } from '#lib/server/auth.ts';

export const GET: RequestHandler = route(async (event) => {
  requireAdminUser(event);

  const rows = await db.select().from(alertRules).all();

  const result = rows.map(r => ({
    ...r,
    lastTriggeredAt: r.lastTriggeredAt ? (r.lastTriggeredAt instanceof Date ? r.lastTriggeredAt.toISOString() : new Date(r.lastTriggeredAt as any).toISOString()) : null,
    createdAt: r.createdAt instanceof Date ? r.createdAt.toISOString() : new Date(r.createdAt as any).toISOString(),
    updatedAt: r.updatedAt instanceof Date ? r.updatedAt.toISOString() : new Date(r.updatedAt as any).toISOString(),
  }));

  return json(result);
});

export const POST: RequestHandler = route(async (event) => {
  requireAdminUser(event);

  const { name, resourceType, resourceId, metric, operator, threshold, duration, channelId, teamId } =
    await parseJsonBody(event.request, schemas.alertRule);
  if (!alertMetrics(resourceType).includes(metric)) {
    return json({ error: 'Metric unavailable for this resource type' }, { status: 400 });
  }

  // Validate channelId exists if provided
  if (channelId) {
    const channel = await db.select().from(notificationChannels)
      .where(eq(notificationChannels.id, channelId))
      .get();
    if (!channel) {
      return json({ error: 'Notification channel not found' }, { status: 400 });
    }
  }

  const now = new Date();
  const id = crypto.randomUUID();

  await db.insert(alertRules).values({
    id,
    name,
    resourceType,
    resourceId: resourceId || null,
    metric,
    operator: operator || 'gt',
    threshold: Number(threshold),
    duration: duration ? Number(duration) : null,
    channelId: channelId || null,
    enabled: true,
    teamId: teamId || null,
    lastTriggeredAt: null,
    createdAt: now,
    updatedAt: now,
  });

  return json({ id, name }, { status: 201 });
});

import { json, redirect, type RequestHandler } from '@sveltejs/kit';
import { getSessionIdFromCookies, destroySession, deleteSessionCookie } from '#lib/auth/index.ts';

export const POST: RequestHandler = async ({ cookies, request }) => {
  const sessionId = getSessionIdFromCookies(cookies);
  
  if (sessionId) {
    await destroySession(sessionId);
    deleteSessionCookie(cookies);
  }
  
  if (request.headers.get('accept')?.includes('text/html')) throw redirect(303, '/login');
  return json({ success: true, redirect: '/login' });
};

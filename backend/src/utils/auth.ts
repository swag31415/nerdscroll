import type { Context } from 'hono';
import { deleteCookie, setCookie } from 'hono/cookie';
import { env } from '../config';

export function sessionExpiryDate() {
  return new Date(Date.now() + env.sessionTtlHours * 60 * 60 * 1000);
}

export function readSessionId(request: Request) {
  const cookieHeader = request.headers.get('cookie');
  if (!cookieHeader) {
    return null;
  }

  const cookies = cookieHeader.split(';').map((entry) => entry.trim());
  for (const cookie of cookies) {
    if (cookie.startsWith(`${env.sessionCookieName}=`)) {
      return decodeURIComponent(cookie.slice(env.sessionCookieName.length + 1));
    }
  }

  return null;
}

export function setSessionCookie(c: Context, sessionId: string, expiresAt: Date) {
  setCookie(c, env.sessionCookieName, sessionId, {
    httpOnly: true,
    sameSite: 'Lax',
    secure: false,
    path: '/',
    expires: expiresAt,
  });
}

export function clearSessionCookie(c: Context) {
  deleteCookie(c, env.sessionCookieName, {
    path: '/',
  });
}

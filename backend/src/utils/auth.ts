import type { Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { parse } from 'hono/utils/cookie';
import { env } from '../config';

const DEVICE_COOKIE = 'nerdscroll_device';
const DEVICE_TTL_SECONDS = 365 * 24 * 60 * 60;

export function sessionExpiryDate() {
  return new Date(Date.now() + env.sessionTtlHours * 60 * 60 * 1000);
}

export function readSessionId(request: Request) {
  return parse(request.headers.get('cookie') || '', env.sessionCookieName)[env.sessionCookieName] || null;
}

function cookieOptions() {
  return { httpOnly: true, sameSite: 'Lax', secure: env.cookieSecure, path: '/' } as const;
}

export function setSessionCookie(c: Context, sessionId: string, expiresAt: Date) {
  setCookie(c, env.sessionCookieName, sessionId, { ...cookieOptions(), expires: expiresAt });
}

export function clearSessionCookie(c: Context) {
  deleteCookie(c, env.sessionCookieName, cookieOptions());
}

/** Only relaxes login limits for this browser. It never signs anyone in. */
export function setDeviceCookie(c: Context, token: string) {
  setCookie(c, DEVICE_COOKIE, token, { ...cookieOptions(), path: '/api', maxAge: DEVICE_TTL_SECONDS });
}

export function readDeviceToken(c: Context) {
  return getCookie(c, DEVICE_COOKIE);
}

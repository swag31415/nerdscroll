import type { Context, Next } from 'hono';
import { getCurrentUser } from '../services/auth';
import type { AuthenticatedUser } from '../types';
import { ApiError } from '../utils/http';

declare module 'hono' {
  interface ContextVariableMap {
    user: AuthenticatedUser | null;
  }
}

export async function authMiddleware(c: Context, next: Next) {
  c.set('user', getCurrentUser(c.req.raw));
  await next();
}

/** The only source of a user id in routes; request input never names a user. */
export function requireAuth(c: Context) {
  const user = c.get('user');
  if (!user) throw new ApiError(401, 'AUTH_REQUIRED', 'Authentication required');
  return user;
}

export function requireAdmin(c: Context) {
  const user = requireAuth(c);
  if (user.role !== 'admin') throw new ApiError(403, 'ADMIN_REQUIRED', 'Admin access required');
  return user;
}

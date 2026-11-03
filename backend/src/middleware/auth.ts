import type { Context, Next } from 'hono';
import { getCurrentUser } from '../services/auth';
import type { AuthenticatedUser } from '../types';

declare module 'hono' {
  interface ContextVariableMap {
    user: AuthenticatedUser | null;
  }
}

export async function authMiddleware(c: Context, next: Next) {
  const user = await getCurrentUser(c.req.raw);
  c.set('user', user);
  await next();
}

export function requireAuth(c: Context) {
  const user = c.get('user');
  if (!user) {
    c.status(401);
    return c.json({ error: 'Authentication required', code: 'AUTH_REQUIRED' });
  }

  return user;
}

export function requireAdmin(c: Context) {
  const user = requireAuth(c);
  if (!(user instanceof Response) && user.role !== 'admin') {
    c.status(403);
    return c.json({ error: 'Admin access required', code: 'ADMIN_REQUIRED' });
  }

  return user;
}

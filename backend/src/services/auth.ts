import { env } from '../config';
import { readSessionId, sessionExpiryDate } from '../utils/auth';
import { db, nowIso, toIsoTimestamp } from '../utils/db';
import { parseJsonValue } from '../utils/json';
import type { AuthenticatedUser, UserRole } from '../types';

function normalizeEmail(email: string) {
  return email.trim().toLowerCase();
}

function roleForEmail(email: string): UserRole {
  return env.adminEmails.includes(normalizeEmail(email)) ? 'admin' : 'user';
}

export async function registerUser(email: string, password: string) {
  const normalizedEmail = normalizeEmail(email);
  const existing = db.query<{ id: string }, [string]>(`
    select id from users where email = ?
  `).all(normalizedEmail);
  if (existing.length > 0) {
    throw new Error('EMAIL_ALREADY_EXISTS');
  }

  const id = crypto.randomUUID();
  const passwordHash = await Bun.password.hash(password);
  const role = roleForEmail(normalizedEmail);

  db.transaction(() => {
    db.query(`
      insert into users (id, email, password_hash, role)
      values (?, ?, ?, ?)
    `).run(id, normalizedEmail, passwordHash, role);
    db.query(`
      insert into user_profiles (user_id)
      values (?)
    `).run(id);
  })();

  return createSession(id);
}

export async function loginUser(email: string, password: string) {
  const normalizedEmail = normalizeEmail(email);
  const user = db.query<{
    id: string;
    email: string;
    password_hash: string;
    role: UserRole;
    onboarding_topics: unknown;
  }, [string]>(`
    select u.id, u.email, u.password_hash, u.role, p.onboarding_topics
    from users u
    left join user_profiles p on p.user_id = u.id
    where u.email = ?
    limit 1
  `).get(normalizedEmail);

  if (!user) {
    throw new Error('INVALID_CREDENTIALS');
  }

  const valid = await Bun.password.verify(password, user.password_hash);
  if (!valid) {
    throw new Error('INVALID_CREDENTIALS');
  }

  db.query(`update users set last_active_at = ? where id = ?`).run(nowIso(), user.id);
  return createSession(user.id);
}

export async function logoutSession(sessionId: string | null) {
  if (!sessionId) {
    return;
  }

  db.query(`delete from sessions where id = ?`).run(sessionId);
}

async function createSession(userId: string) {
  const sessionId = crypto.randomUUID();
  const expiresAt = sessionExpiryDate();

  db.query(`
    insert into sessions (id, user_id, expires_at, created_at)
    values (?, ?, ?, ?)
  `).run(sessionId, userId, toIsoTimestamp(expiresAt), nowIso());

  return { sessionId, expiresAt };
}

export async function getCurrentUser(request: Request): Promise<AuthenticatedUser | null> {
  const sessionId = readSessionId(request);
  if (!sessionId) {
    return null;
  }

  const user = db.query<{
    id: string;
    email: string;
    role: UserRole;
    onboarding_topics: string;
  }, [string, string]>(`
    select u.id, u.email, u.role, coalesce(p.onboarding_topics, '[]') as onboarding_topics
    from sessions s
    join users u on u.id = s.user_id
    left join user_profiles p on p.user_id = u.id
    where s.id = ?
      and s.expires_at > ?
    limit 1
  `).get(sessionId, nowIso());

  if (!user) {
    return null;
  }

  return {
    id: user.id,
    email: user.email,
    role: user.role,
    hasOnboarding: parseJsonValue<string[]>(user.onboarding_topics, []).length > 0,
  };
}

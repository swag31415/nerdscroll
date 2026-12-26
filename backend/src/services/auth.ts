import { env } from '../config';
import type { AuthenticatedUser, UserRole } from '../types';
import { readSessionId, sessionExpiryDate } from '../utils/auth';
import { db, nowIso, toIsoTimestamp } from '../utils/db';
import { ApiError } from '../utils/http';
import { consumeInvite, inviteIsValid } from './invites';
import { enforce, refund, type Limit } from './rateLimit';

const QUARTER_HOUR = 15 * 60;
const HOUR = 60 * 60;
const DAY = 24 * HOUR;
const DEVICES_PER_USER = 10;

export function normalizeEmail(email: string) {
  return email.trim().toLowerCase();
}

export function isEmail(email: string) {
  return email.length <= 254 && /^[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']+$/.test(email);
}

// --- Accounts -----------------------------------------------------------------

function insertUser(email: string, passwordHash: string, role: UserRole, name: string | null = null) {
  const id = crypto.randomUUID();
  const inserted = db.query('insert into users (id, email, password_hash, role, name) values (?, ?, ?, ?, ?) on conflict (email) do nothing')
    .run(id, email, passwordHash, role, name).changes > 0;
  if (!inserted) return null;
  db.query('insert into user_profiles (user_id) values (?)').run(id);
  return id;
}

const emailTaken = () => new ApiError(409, 'EMAIL_ALREADY_EXISTS', 'This email cannot be registered');
const inviteInvalid = () => new ApiError(403, 'INVITE_INVALID', 'This invite code is not valid');

export async function registerUser(input: { name: string | null; email: string; password: string; inviteCode: string; client: string }) {
  if (env.registrationMode === 'closed') throw new ApiError(403, 'REGISTRATION_CLOSED', 'Registration is closed');
  enforce({ key: `register:${input.client}`, max: 10, windowSeconds: HOUR });

  const invited = inviteIsValid(input.inviteCode);
  // Checked before the email, so strangers cannot probe which accounts exist.
  if (env.registrationMode === 'invite' && !invited) throw inviteInvalid();
  const email = normalizeEmail(input.email);
  // Reserved addresses are created only on the server (scripts/create-admin.ts).
  // The answer matches an existing account, so it does not reveal the difference.
  if (env.adminEmails.includes(email) || db.query('select 1 from users where email = ?').get(email)) throw emailTaken();

  // Counts accounts, not tries. The site-wide cap bounds sign-ups from many
  // addresses at once; people with an invite still get in when it is reached.
  const limits: Limit[] = [{ key: `accounts:${input.client}`, max: 10, windowSeconds: DAY }];
  if (!invited) limits.push({ key: 'accounts:site', max: 200, windowSeconds: DAY });
  enforce(...limits); // Charged before the slow hash, so parallel sign-ups cannot slip through.
  try {
    const passwordHash = await Bun.password.hash(input.password);
    const userId = db.transaction(() => {
      const id = insertUser(email, passwordHash, 'user', input.name);
      if (!id) throw emailTaken();
      if (invited && !consumeInvite(input.inviteCode, id)) throw inviteInvalid();
      return id;
    })();
    return { ...createSession(userId), deviceToken: trustDevice(userId) };
  } catch (error) {
    limits.forEach(refund);
    throw error;
  }
}

export function renameUser(userId: string, name: string | null) {
  db.query('update users set name = ? where id = ?').run(name, userId);
}

/** For the server-side script only; there is no route to this. */
export async function createAdmin(email: string, password: string) {
  const normalized = normalizeEmail(email);
  if (!env.adminEmails.includes(normalized)) throw new Error('The address must be listed in ADMIN_EMAILS');
  if (password.length < 8) throw new Error('The password needs at least 8 characters');
  const passwordHash = await Bun.password.hash(password);
  const id = db.transaction(() => insertUser(normalized, passwordHash, 'admin'))();
  if (!id) throw new Error('An account with this address already exists');
  return id;
}

// --- Trusted devices -------------------------------------------------------------

export function hashToken(token: string) {
  return new Bun.CryptoHasher('sha256').update(token).digest('hex');
}

export function randomToken() {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
}

export function trustDevice(userId: string) {
  const token = randomToken();
  db.transaction(() => {
    db.query('insert into trusted_devices (token_hash, user_id) values (?, ?)').run(hashToken(token), userId);
    db.query(`
      delete from trusted_devices where user_id = ? and token_hash not in (
        select token_hash from trusted_devices where user_id = ? order by created_at desc, rowid desc limit ${DEVICES_PER_USER}
      )
    `).run(userId, userId);
  })();
  return token;
}

export function deviceIsTrusted(userId: string, token: string | undefined) {
  return Boolean(token) && db.query('select 1 from trusted_devices where token_hash = ? and user_id = ?').get(hashToken(token!), userId) !== null;
}

// --- Login ---------------------------------------------------------------------------

let decoyHash: Promise<string> | null = null;

/**
 * Guessing is limited per client, per client and account, and per account. The
 * account-wide limit alone would let anyone lock out the owner, so a browser
 * that has signed in before carries a device token and gets its own limit.
 */
export async function loginUser(input: { email: string; password: string; client: string; deviceToken?: string }) {
  const email = normalizeEmail(input.email);
  const user = db.query<{ id: string; password_hash: string }, [string]>('select id, password_hash from users where email = ?').get(email);
  const trusted = user !== null && deviceIsTrusted(user.id, input.deviceToken);
  const limits: Limit[] = trusted
    ? [{ key: `login:device:${hashToken(input.deviceToken!)}`, max: 10, windowSeconds: QUARTER_HOUR }]
    : [
      { key: `login:pair:${input.client}:${email}`, max: 5, windowSeconds: QUARTER_HOUR },
      { key: `login:client:${input.client}`, max: 20, windowSeconds: QUARTER_HOUR },
      { key: `login:account:${email}`, max: 50, windowSeconds: HOUR },
    ];
  // Charged before the slow hash check, so parallel guesses cannot slip through.
  enforce(...limits);

  // Unknown accounts do the same work, so timing does not reveal them.
  decoyHash ??= Bun.password.hash(crypto.randomUUID());
  const valid = await Bun.password.verify(input.password, user?.password_hash ?? await decoyHash);
  if (!user || !valid) throw new ApiError(401, 'INVALID_CREDENTIALS', 'Invalid credentials');

  // Undo only this attempt. Clearing the counters would let someone reset the
  // client limit by signing in to their own account between guesses.
  limits.forEach(refund);
  db.query('update users set last_active_at = ? where id = ?').run(nowIso(), user.id);
  return { ...createSession(user.id), deviceToken: trusted ? null : trustDevice(user.id) };
}

// --- Sessions ---------------------------------------------------------------------------

function createSession(userId: string) {
  const sessionId = crypto.randomUUID();
  const expiresAt = sessionExpiryDate();
  db.query('insert into sessions (id, user_id, expires_at, created_at) values (?, ?, ?, ?)')
    .run(sessionId, userId, toIsoTimestamp(expiresAt), nowIso());
  return { sessionId, expiresAt };
}

export function logoutSession(sessionId: string | null) {
  if (sessionId) db.query('delete from sessions where id = ?').run(sessionId);
}

export function getCurrentUser(request: Request): AuthenticatedUser | null {
  const sessionId = readSessionId(request);
  if (!sessionId) return null;
  const user = db.query<{ id: string; email: string; name: string | null; role: UserRole; created_at: string; topics: number }, [string, string]>(`
    select u.id, u.email, u.name, u.role, u.created_at, (select count(*) from user_topics ut where ut.user_id = u.id) as topics
    from sessions s join users u on u.id = s.user_id
    where s.id = ? and s.expires_at > ?
  `).get(sessionId, nowIso());
  return user && { id: user.id, email: user.email, name: user.name, role: user.role, createdAt: user.created_at, hasOnboarding: user.topics > 0 };
}

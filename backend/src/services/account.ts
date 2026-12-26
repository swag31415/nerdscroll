import type { UserRole } from '../types';
import { db, nowIso, toIsoTimestamp, toJson } from '../utils/db';
import { ApiError, invalid } from '../utils/http';
import { parseJsonValue } from '../utils/json';
import { hashToken, normalizeEmail, randomToken } from './auth';
import { getWildRate } from './decks';
import { learningSince } from './taste';
import { enforce, refund } from './rateLimit';

const RESET_HOURS = 24;
const HOUR = 3600;

export function checkNewPassword(password: string) {
  if (password.length < 8 || password.length > 1024) throw invalid('The new password must be 8-1024 characters');
}

async function confirmPassword(userId: string, password: string) {
  const limit = { key: `confirm:${userId}`, max: 5, windowSeconds: 900 };
  enforce(limit);
  const user = db.query<{ password_hash: string }, [string]>('select password_hash from users where id = ?').get(userId);
  if (!user || !(await Bun.password.verify(password, user.password_hash))) {
    throw new ApiError(403, 'WRONG_PASSWORD', 'The current password is not right');
  }
  refund(limit);
}

/** Every new password ends all sign-ins, so a stolen session or device cannot outlive it. */
function setPassword(userId: string, hash: string, keepSession: string | null) {
  db.query('update users set password_hash = ? where id = ?').run(hash, userId);
  db.query('delete from password_resets where user_id = ?').run(userId);
  signOutEverywhere(userId, keepSession);
}

export async function changePassword(userId: string, sessionId: string | null, current: string, next: string) {
  checkNewPassword(next);
  await confirmPassword(userId, current);
  const hash = await Bun.password.hash(next);
  db.transaction(() => setPassword(userId, hash, sessionId))();
}

export function signOutEverywhere(userId: string, keepSession: string | null = null) {
  db.query('delete from sessions where user_id = ? and id is not ?').run(userId, keepSession);
  db.query('delete from trusted_devices where user_id = ?').run(userId);
}

// --- Reset links --------------------------------------------------------------------
// There is no mail service, so an admin makes a link and passes it on.

/** The token is returned once and stored only as a hash. A newer link replaces older ones. */
export function createResetLink(userId: string) {
  if (!db.query('select 1 from users where id = ?').get(userId)) throw new ApiError(404, 'MEMBER_NOT_FOUND', 'No such member');
  const token = randomToken();
  const expiresAt = toIsoTimestamp(new Date(Date.now() + RESET_HOURS * HOUR * 1000));
  db.transaction(() => {
    db.query('delete from password_resets where user_id = ?').run(userId);
    db.query('insert into password_resets (token_hash, user_id, expires_at) values (?, ?, ?)').run(hashToken(token), userId, expiresAt);
  })();
  // After "#", so the token never reaches server or proxy logs.
  return { path: `/#reset=${token}`, expiresAt };
}

export function createResetLinkByEmail(email: string) {
  const user = db.query<{ id: string }, [string]>('select id from users where email = ?').get(normalizeEmail(email));
  if (!user) throw new Error('No account with this address');
  return createResetLink(user.id);
}

export async function resetPassword(client: string, token: string, password: string) {
  enforce({ key: `reset:${client}`, max: 10, windowSeconds: HOUR });
  checkNewPassword(password);
  const find = () => db.query<{ user_id: string }, [string, string]>(
    'select user_id from password_resets where token_hash = ? and expires_at > ?',
  ).get(hashToken(token), nowIso());
  const refused = () => new ApiError(403, 'RESET_INVALID', 'This reset link is not valid any more');
  if (!find()) throw refused();
  const hash = await Bun.password.hash(password);
  db.transaction(() => {
    const reset = find(); // Again: hashing is slow, and the link works once.
    if (!reset) throw refused();
    setPassword(reset.user_id, hash, null);
  })();
}

// --- Members, export and deletion ------------------------------------------------------

export function listMembers() {
  return db.query<{ id: string; email: string; name: string | null; role: UserRole; createdAt: string }, []>(`
    select id, email, name, role, created_at as createdAt from users order by created_at, id
  `).all();
}

/** Everything stored about one reader, except password, session and device secrets. */
export function exportAccount(userId: string) {
  const rows = (sql: string) => db.query<Record<string, unknown>, [string]>(sql).all(userId);
  return {
    exportedAt: nowIso(),
    account: rows('select email, name, role, created_at as createdAt, last_active_at as lastActiveAt from users where id = ?')[0],
    wildRate: getWildRate(userId),
    learningSince: learningSince(userId) || null,
    decks: rows(`
      select t.key, coalesce(ut.label, t.label) as label, ut.weight, ut.created_at as createdAt
      from user_topics ut join topics t on t.id = ut.topic_id where ut.user_id = ? order by ut.rowid
    `),
    mutes: rows(`
      select coalesce(t.label, m.category) as label, m.created_at as createdAt, m.until
      from mutes m left join topics t on t.id = m.topic_id where m.user_id = ? order by m.created_at
    `),
    articles: rows(`
      select ci.id, ci.title, ci.canonical_url as url, s.first_viewed_at as firstViewedAt, s.last_viewed_at as lastViewedAt,
        s.visible_ms as visibleMs, s.opened_at as openedAt, s.liked_at as likedAt, s.saved_at as savedAt,
        s.dismissed_at as dismissedAt, s.dismiss_reason as dismissReason, s.read_at as readAt, s.read_ms as readMs
      from user_article_states s join content_items ci on ci.id = s.content_item_id where s.user_id = ? order by ci.title
    `),
    readingSessions: rows(`
      select r.content_item_id as articleId, r.started_at as startedAt, r.active_ms as activeMs
      from reading_sessions r where r.user_id = ? order by r.started_at
    `),
    queue: rows('select content_item_id as articleId, created_at as createdAt from feed_queue where user_id = ? order by created_at'),
    events: rows(`
      select event_type as type, content_item_id as articleId, dwell_seconds as seconds, metadata, created_at as createdAt
      from user_events where user_id = ? order by created_at
    `).map((row) => ({ ...row, metadata: parseJsonValue(row.metadata as string, {}) })),
    recommendations: rows(`
      select content_item_id as articleId, rank_position as position, final_score as score, explanation, created_at as createdAt
      from recommendation_impressions where user_id = ? order by created_at
    `).map((row) => ({ ...row, explanation: parseJsonValue(row.explanation as string, {}) })),
    feedSessions: rows(`
      select f.created_at as createdAt, f.last_used_at as lastUsedAt, (
        select json_group_array(content_item_id) from (
          select content_item_id from feed_session_items where session_id = f.id order by position)
      ) as articleIds from feed_sessions f where f.user_id = ? order by f.created_at
    `).map((row) => ({ ...row, articleIds: parseJsonValue(row.articleIds as string, []) })),
  };
}

/** Removes the account and everything about it. Shared collections move to another admin. */
export async function deleteAccount(userId: string, password: string) {
  await confirmPassword(userId, password);
  db.transaction(() => {
    const { role } = db.query<{ role: UserRole }, [string]>('select role from users where id = ?').get(userId)!;
    const heir = db.query<{ id: string }, [string]>(`select id from users where role = 'admin' and id <> ? order by created_at limit 1`).get(userId);
    if (role === 'admin' && !heir) throw new ApiError(409, 'LAST_ADMIN', 'The only admin account cannot be deleted');
    if (heir) {
      for (const table of ['seed_collections', 'seed_collection_items', 'collection_sources']) {
        db.query(`update ${table} set created_by = ? where created_by = ?`).run(heir.id, userId);
      }
    }
    const custom = db.query<{ id: string }, [string]>(`
      select t.id from user_topics ut join topics t on t.id = ut.topic_id where ut.user_id = ? and t.starter = 0
    `).all(userId).map((row) => row.id);
    const touched = db.query<{ id: string }, [string]>('select content_item_id as id from user_article_states where user_id = ?').all(userId).map((row) => row.id);
    db.query('delete from users where id = ?').run(userId);

    // Their own topics, and articles only they had, would otherwise still show what they read.
    const orphans = [...touched, ...db.query<{ id: string }, [string]>(`
      select content_item_id as id from topic_articles where topic_id in (select value from json_each(?))
    `).all(toJson(custom)).map((row) => row.id)];
    db.query(`
      delete from topics where id in (select value from json_each(?)) and not exists (select 1 from user_topics ut where ut.topic_id = topics.id)
    `).run(toJson(custom));
    db.query(`
      delete from jobs where type = 'ingest_topic' and not exists (select 1 from topics t where t.id = json_extract(jobs.payload, '$.topicId'))
    `).run();
    db.query(`
      delete from content_items where id in (select value from json_each(?))
        and not exists (select 1 from topic_articles x where x.content_item_id = content_items.id)
        and not exists (select 1 from seed_collection_items x where x.content_item_id = content_items.id)
        and not exists (select 1 from user_article_states x where x.content_item_id = content_items.id)
        and not exists (select 1 from feed_session_items x where x.content_item_id = content_items.id)
        and not exists (select 1 from recommendation_impressions x where x.content_item_id = content_items.id)
        and not exists (select 1 from user_events x where x.content_item_id = content_items.id)
    `).run(toJson(orphans));
  })();
}

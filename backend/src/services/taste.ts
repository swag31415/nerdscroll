import { db, nowIso, toIsoTimestamp } from '../utils/db';
import { parseJsonValue } from '../utils/json';
import { isUsefulCategory } from './categories';

/**
 * What a reader likes, worked out from their current saves, reads and
 * dismissals each time. Nothing is accumulated, so undoing an action undoes its
 * effect completely.
 */
export const READ_THRESHOLD_MS = 30_000;
const FULL_READ_MS = 300_000;
const SIGNAL_LIMIT = 500;
const PASSED_DAYS = 30;
const POINTS = { saved: 3, liked: 2 };

export interface Signal {
  type: 'saved' | 'read' | 'liked';
  articleId: string;
  title: string;
  at: string;
  points: number;
  readMs?: number;
}

export interface Interest {
  label: string;
  strength: number;
  signals: Signal[];
}

export interface Taste {
  liked: Map<string, Interest>;
  passed: Map<string, { label: string; articles: Array<{ articleId: string; title: string }> }>;
}

/** 1 point at 30 seconds, rising to 2 at five minutes: always less than a save. */
function readPoints(readMs: number) {
  const progress = (readMs - READ_THRESHOLD_MS) / (FULL_READ_MS - READ_THRESHOLD_MS);
  return Math.round((1 + Math.max(0, Math.min(1, progress))) * 100) / 100;
}

/** When the reader last reset learning, or '' if never. */
export function learningSince(userId: string) {
  return db.query<{ at: string }, [string]>('select learning_since as at from user_profiles where user_id = ?').get(userId)?.at ?? '';
}

export function resetLearning(userId: string) {
  const now = nowIso();
  db.query(`
    insert into user_profiles (user_id, learning_since) values (?, ?)
    on conflict (user_id) do update set learning_since = excluded.learning_since, updated_at = excluded.learning_since
  `).run(userId, now);
  return now;
}

export function loadTaste(userId: string): Taste {
  const since = learningSince(userId);
  const taste: Taste = { liked: new Map(), passed: new Map() };
  const rows = db.query<{
    id: string; title: string; categories: string; saved_at: string | null; liked_at: string | null;
    read_at: string | null; last_read_at: string | null; read_ms: number;
  }, [string]>(`
    select ci.id, ci.title, coalesce(cf.topics, '[]') as categories, s.saved_at, s.liked_at, s.read_at, s.last_read_at, s.read_ms
    from user_article_states s
    join content_items ci on ci.id = s.content_item_id
    left join content_features cf on cf.content_item_id = ci.id
    where s.user_id = ? and s.dismissed_at is null and (s.saved_at is not null or s.liked_at is not null or s.read_at is not null)
    order by max(coalesce(s.saved_at, ''), coalesce(s.liked_at, ''), coalesce(s.last_read_at, '')) desc
    limit ${SIGNAL_LIMIT}
  `).all(userId);
  for (const row of rows) {
    const about = { articleId: row.id, title: row.title };
    const signals: Signal[] = [];
    if (row.saved_at && row.saved_at > since) signals.push({ type: 'saved', ...about, at: row.saved_at, points: POINTS.saved });
    if (row.liked_at && row.liked_at > since) signals.push({ type: 'liked', ...about, at: row.liked_at, points: POINTS.liked });
    if (row.read_at) {
      const readMs = since ? readSince(userId, row.id, since) : row.read_ms;
      if (readMs >= READ_THRESHOLD_MS) signals.push({ type: 'read', ...about, at: row.last_read_at || row.read_at, points: readPoints(readMs), readMs });
    }
    if (signals.length === 0) continue;
    for (const label of usefulCategories(row.categories)) {
      const interest = taste.liked.get(label.toLowerCase()) ?? { label, strength: 0, signals: [] };
      interest.signals.push(...signals);
      interest.strength += signals.reduce((sum, signal) => sum + signal.points, 0);
      taste.liked.set(label.toLowerCase(), interest);
    }
  }

  // Only a plain "not for me" is about the subject. The other reasons have their own effects.
  const passed = db.query<{ id: string; title: string; categories: string }, [string, string]>(`
    select ci.id, ci.title, coalesce(cf.topics, '[]') as categories
    from user_article_states s
    join content_items ci on ci.id = s.content_item_id
    left join content_features cf on cf.content_item_id = ci.id
    where s.user_id = ? and s.dismissed_at > ? and s.dismiss_reason = ''
    order by s.dismissed_at desc limit ${SIGNAL_LIMIT}
  `).all(userId, [since, toIsoTimestamp(new Date(Date.now() - PASSED_DAYS * 86_400_000))].sort()[1]);
  for (const row of passed) {
    for (const label of usefulCategories(row.categories)) {
      const entry = taste.passed.get(label.toLowerCase()) ?? { label, articles: [] };
      entry.articles.push({ articleId: row.id, title: row.title });
      taste.passed.set(label.toLowerCase(), entry);
    }
  }
  return taste;
}

/** Only openings after a reset count, so old reading cannot come back with a new visit. */
function readSince(userId: string, articleId: string, since: string) {
  return db.query<{ total: number }, [string, string, string]>(`
    select coalesce(sum(active_ms), 0) as total from reading_sessions where user_id = ? and content_item_id = ? and started_at > ?
  `).get(userId, articleId, since)!.total;
}

export function usefulCategories(json: string) {
  return parseJsonValue<string[]>(json, []).filter(isUsefulCategory);
}

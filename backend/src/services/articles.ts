import { db, nowIso, toJson } from '../utils/db';
import { ApiError, decodeCursor, encodeCursor, invalid } from '../utils/http';
import { parseJsonValue } from '../utils/json';
import { ELIGIBLE } from './ingestion';
import type { Why } from './feed';
import { muteTopicOf, removeMutesCausedBy } from './mutes';
import { popularityPercentile } from './popularity';
import { READ_THRESHOLD_MS } from './taste';
import { httpUrl } from './wikipedia';

const MAX_VISIBLE_MS = 600_000;
const MAX_READ_MS = 3_600_000;
/** Source bytes, with markup and references, per minute of reading. The reader counts real words. */
const BYTES_PER_MINUTE = 2_700;

/**
 * topic_now mutes the deck for a week, too_niche hides very obscure articles
 * for a month, known and poor_article only hide the card. No reason ('') also
 * counts against similar cards.
 */
export const DISMISS_REASONS = ['topic_now', 'known', 'too_niche', 'poor_article'] as const;
export type DismissReason = (typeof DISMISS_REASONS)[number] | '';

// --- What a reader may touch ---------------------------------------------------

/**
 * Articles this reader's feed may draw on: their own topics, starter topics and
 * published collections. Another reader's custom topics are never included.
 * Binds one user id.
 */
export const VISIBLE_TO_READER = `(
  exists (
    select 1 from topic_articles ta join topics t on t.id = ta.topic_id
    where ta.content_item_id = ci.id
      and (t.starter = 1 or exists (select 1 from user_topics ut where ut.topic_id = t.id and ut.user_id = ?))
  )
  or exists (
    select 1 from seed_collection_items sci join seed_collections sc on sc.id = sci.collection_id
    where sci.content_item_id = ci.id and sc.active = 1
  )
)`;

/** Includes articles already served or acted on, even if a topic was removed since. */
export function accessibleArticles(userId: string, ids: string[]) {
  return new Set(db.query<{ id: string }, [string, string, string, string]>(`
    select ci.id from content_items ci
    where ci.id in (select value from json_each(?)) and (
      (${ELIGIBLE} and ${VISIBLE_TO_READER})
      or exists (select 1 from user_article_states s where s.content_item_id = ci.id and s.user_id = ?)
      or exists (
        select 1 from feed_session_items i join feed_sessions f on f.id = i.session_id
        where i.content_item_id = ci.id and f.user_id = ?
      )
    )
  `).all(toJson(ids), userId, userId, userId).map((row) => row.id));
}

// --- Article payloads ------------------------------------------------------------

export const TEXT_LICENSE = { name: 'CC BY-SA 4.0', url: 'https://creativecommons.org/licenses/by-sa/4.0/' };

export const ARTICLE_COLUMNS = `
  ci.id, ci.title, ci.canonical_url, ci.summary, ci.thumbnail, ci.image_width, ci.image_height, ci.image_license,
  ci.image_license_url, ci.image_artist, ci.image_credit, ci.image_source_url, ci.monthly_views, ci.views_checked_at,
  ci.grade, ci.body_bytes, ci.fetched_at,
  coalesce((select topics from content_features cf where cf.content_item_id = ci.id), '[]') as categories,
  (select json_group_array(name) from (
    select sc.name from seed_collection_items sci join seed_collections sc on sc.id = sci.collection_id
    where sci.content_item_id = ci.id and sc.active = 1 order by sc.name
  )) as collections,
  s.first_viewed_at, s.last_viewed_at, s.opened_at, s.liked_at, s.saved_at, s.dismissed_at, s.read_at,
  coalesce(s.read_ms, 0) as read_ms`;

export interface ArticleRow {
  id: string;
  title: string;
  canonical_url: string;
  summary: string;
  thumbnail: string;
  image_width: number | null;
  image_height: number | null;
  image_license: string;
  image_license_url: string;
  image_artist: string;
  image_credit: string;
  image_source_url: string;
  monthly_views: number | null;
  views_checked_at: string | null;
  grade: string;
  body_bytes: number | null;
  fetched_at: string;
  categories: string;
  collections: string;
  first_viewed_at: string | null;
  last_viewed_at: string | null;
  opened_at: string | null;
  liked_at: string | null;
  saved_at: string | null;
  dismissed_at: string | null;
  read_at: string | null;
  read_ms: number;
}

export function toArticle(row: ArticleRow) {
  const imageUrl = row.image_license ? httpUrl(row.thumbnail) : '';
  return {
    id: row.id,
    title: row.title,
    summary: row.summary,
    url: httpUrl(row.canonical_url) || `https://en.wikipedia.org/?curid=${encodeURIComponent(row.id)}`,
    textLicense: TEXT_LICENSE,
    image: imageUrl ? {
      url: imageUrl,
      width: row.image_width,
      height: row.image_height,
      license: row.image_license,
      licenseUrl: httpUrl(row.image_license_url) || null,
      artist: row.image_artist || null,
      credit: row.image_credit || null,
      sourceUrl: httpUrl(row.image_source_url) || null,
    } : null,
    categories: parseJsonValue<string[]>(row.categories, []).slice(0, 5),
    collections: parseJsonValue<string[]>(row.collections, []),
    grade: row.grade || null,
    readMinutes: row.body_bytes ? Math.max(1, Math.round(row.body_bytes / BYTES_PER_MINUTE)) : null,
    popularity: { percentile: popularityPercentile(row.monthly_views), monthlyViews: row.monthly_views, checkedAt: row.views_checked_at },
    addedAt: row.fetched_at,
    state: {
      viewed: row.first_viewed_at !== null,
      opened: row.opened_at !== null,
      liked: row.liked_at !== null,
      saved: row.saved_at !== null,
      dismissed: row.dismissed_at !== null,
      read: row.read_at !== null,
      readMs: row.read_ms,
    },
  };
}

// --- Reader state --------------------------------------------------------------------

interface ArticleState {
  first_viewed_at: string | null;
  last_viewed_at: string | null;
  opened_at: string | null;
  liked_at: string | null;
  saved_at: string | null;
  dismissed_at: string | null;
  dismiss_reason: string;
  visible_ms: number;
  read_ms: number;
  read_at: string | null;
  last_read_at: string | null;
}

/** Total active reading time. Each opening reports its own running total. */
function recordReading(userId: string, articleId: string, readId: string, activeMs: number, now: string) {
  db.query(`
    insert into reading_sessions (user_id, id, content_item_id, active_ms, started_at) values (?, ?, ?, ?, ?)
    on conflict (user_id, content_item_id, id) do update set active_ms = max(active_ms, excluded.active_ms)
  `).run(userId, readId, articleId, Math.min(activeMs, MAX_READ_MS), now);
  return db.query<{ total: number }, [string, string]>(`
    select coalesce(sum(active_ms), 0) as total from reading_sessions where user_id = ? and content_item_id = ?
  `).get(userId, articleId)!.total;
}

/** How a seen card was dealt. It outlives the feed session. */
interface Impression {
  kind: Why['deal']['kind'];
  deck: { id: string; label: string } | null;
}

/** The first real view, open or like of a served card becomes its impression. */
function recordImpression(userId: string, articleId: string) {
  if (db.query('select 1 from recommendation_impressions where user_id = ? and content_item_id = ?').get(userId, articleId)) return;
  const served = db.query<{ session_id: string; position: number; score: number; why: string }, [string, string]>(`
    select i.session_id, i.position, i.score, i.why
    from feed_session_items i join feed_sessions f on f.id = i.session_id
    where f.user_id = ? and i.content_item_id = ? order by i.created_at desc limit 1
  `).get(userId, articleId);
  if (!served) return;
  const why = JSON.parse(served.why) as Why;
  db.query(`
    insert into recommendation_impressions (
      id, user_id, content_item_id, request_id, rank_position, final_score, explanation, score_breakdown, model_version, created_at
    ) values (?, ?, ?, ?, ?, ?, ?, ?, 'content-v2', ?)
  `).run(
    crypto.randomUUID(), userId, articleId, served.session_id, served.position + 1, served.score,
    toJson({ kind: why.deal.kind, deck: why.deal.deck && { id: why.deal.deck.id, label: why.deal.deck.label } } satisfies Impression), toJson(why.terms), nowIso(),
  );
}

export type ArticleAction =
  | { type: 'viewed'; visibleMs: number }
  | { type: 'read'; readId: string; activeMs: number }
  | { type: 'opened' | 'like' | 'unlike' | 'save' | 'unsave' | 'undismiss' }
  | { type: 'dismiss'; reason: DismissReason };

/** Applies one action in one transaction. The caller has checked access. */
export function applyAction(userId: string, articleId: string, action: ArticleAction) {
  return db.transaction(() => {
    const now = nowIso();
    db.query('insert into user_article_states (user_id, content_item_id) values (?, ?) on conflict do nothing').run(userId, articleId);
    const before = db.query<ArticleState, [string, string]>(`
      select * from user_article_states where user_id = ? and content_item_id = ?
    `).get(userId, articleId)!;
    const after = { ...before };

    switch (action.type) {
      case 'viewed':
        after.first_viewed_at ??= now;
        after.last_viewed_at = now;
        after.visible_ms = Math.max(before.visible_ms, Math.min(action.visibleMs, MAX_VISIBLE_MS));
        break;
      case 'read':
        after.read_ms = recordReading(userId, articleId, action.readId, action.activeMs, now);
        if (after.read_ms > before.read_ms) after.last_read_at = now;
        // Shorter visits are remembered but teach nothing.
        if (after.read_ms >= READ_THRESHOLD_MS) after.read_at ??= now;
        after.first_viewed_at ??= now;
        after.last_viewed_at = now;
        break;
      case 'opened':
        after.opened_at ??= now;
        after.first_viewed_at ??= now;
        after.last_viewed_at = now;
        break;
      case 'like':
        after.liked_at ??= now;
        after.dismissed_at = null;
        after.dismiss_reason = '';
        removeMutesCausedBy(userId, articleId);
        break;
      case 'unlike': after.liked_at = null; break;
      case 'save': after.saved_at ??= now; break;
      case 'unsave': after.saved_at = null; break;
      case 'dismiss':
        after.dismissed_at ??= now;
        after.dismiss_reason = action.reason;
        after.liked_at = null;
        removeMutesCausedBy(userId, articleId);
        if (action.reason === 'topic_now') muteTopicOf(userId, articleId);
        break;
      case 'undismiss':
        after.dismissed_at = null;
        after.dismiss_reason = '';
        removeMutesCausedBy(userId, articleId);
        break;
    }

    db.query(`
      update user_article_states set
        first_viewed_at = ?, last_viewed_at = ?, opened_at = ?, liked_at = ?, saved_at = ?, dismissed_at = ?,
        dismiss_reason = ?, visible_ms = ?, read_ms = ?, read_at = ?, last_read_at = ?
      where user_id = ? and content_item_id = ?
    `).run(
      after.first_viewed_at, after.last_viewed_at, after.opened_at, after.liked_at, after.saved_at, after.dismissed_at,
      after.dismiss_reason, after.visible_ms, after.read_ms, after.read_at, after.last_read_at, userId, articleId,
    );
    if (['viewed', 'opened', 'read', 'dismiss'].includes(action.type)) {
      db.query('delete from feed_queue where user_id = ? and content_item_id = ?').run(userId, articleId);
    }

    if (after.first_viewed_at || after.liked_at) recordImpression(userId, articleId);
    db.query('update recommendation_impressions set clicked = ?, liked = ? where user_id = ? and content_item_id = ?')
      .run(after.opened_at ? 1 : 0, after.liked_at ? 1 : 0, userId, articleId);

    // The log keeps state changes only, so retries do not inflate it.
    const changed = (['first_viewed_at', 'opened_at', 'liked_at', 'saved_at', 'dismissed_at', 'read_at'] as const)
      .some((field) => (before[field] === null) !== (after[field] === null));
    if (changed) {
      const names: Partial<Record<ArticleAction['type'], string>> = { viewed: 'view', opened: 'click' };
      db.query(`
        insert into user_events (id, user_id, content_item_id, event_type, dwell_seconds, metadata, created_at)
        values (?, ?, ?, ?, ?, ?, ?)
      `).run(
        crypto.randomUUID(), userId, articleId, names[action.type] || action.type, Math.floor((action.type === 'read' ? after.read_ms : after.visible_ms) / 1000),
        toJson(action.type === 'dismiss' ? { reason: action.reason } : {}), now,
      );
    }
    return {
      viewed: after.first_viewed_at !== null,
      opened: after.opened_at !== null,
      liked: after.liked_at !== null,
      saved: after.saved_at !== null,
      dismissed: after.dismissed_at !== null,
      read: after.read_at !== null,
      readMs: after.read_ms,
    };
  })();
}

export function requireArticle(userId: string, articleId: string) {
  if (!accessibleArticles(userId, [articleId]).has(articleId)) {
    throw new ApiError(404, 'ARTICLE_NOT_FOUND', 'Article not found');
  }
}

export function getArticle(userId: string, articleId: string) {
  requireArticle(userId, articleId);
  return toArticle(db.query<ArticleRow, [string, string]>(`
    select ${ARTICLE_COLUMNS} from content_items ci
    left join user_article_states s on s.content_item_id = ci.id and s.user_id = ? where ci.id = ?
  `).get(userId, articleId)!);
}

export function applyToArticle(userId: string, articleId: string, action: ArticleAction) {
  requireArticle(userId, articleId);
  return applyAction(userId, articleId, action);
}

// --- History -------------------------------------------------------------------------

export function listHistory(userId: string, count: number, cursor?: string) {
  const [before, beforeId] = cursor ? decodeCursor(cursor, ['string', 'string']) as [string, string] : ['9999', ''];
  const rows = db.query<ArticleRow & { at: string; dismiss_reason: string; dealt: string | null }, [string, string, string, string, number]>(`
    select ${ARTICLE_COLUMNS}, s.last_viewed_at as at, s.dismiss_reason,
      (select explanation from recommendation_impressions r
        where r.user_id = s.user_id and r.content_item_id = ci.id order by r.created_at desc limit 1) as dealt
    from user_article_states s join content_items ci on ci.id = s.content_item_id
    where s.user_id = ? and s.last_viewed_at is not null
      and (s.last_viewed_at < ? or (s.last_viewed_at = ? and ci.id < ?))
    order by s.last_viewed_at desc, ci.id desc limit ?
  `).all(userId, before, before, beforeId, count + 1);
  const page = rows.slice(0, count);
  const last = page.at(-1);
  return {
    items: page.map((row) => {
      const { kind = null, deck = null } = parseJsonValue<Partial<Impression>>(row.dealt, {});
      return { ...toArticle(row), viewedAt: row.at, kind, deck, dismissReason: row.dismissed_at ? row.dismiss_reason : null };
    }),
    nextCursor: rows.length > count && last ? encodeCursor([last.at, last.id]) : null,
    hasMore: rows.length > count,
  };
}

// --- Saved list ------------------------------------------------------------------------

/** Each sort is an ascending key; ties go newest first. */
const SAVED_SORTS = {
  newest: `''`,
  quality: `printf('%.3f', 1 - ci.quality_score)`,
  deck: `coalesce(d.deck_label, char(0x10ffff))`, // Saves from no current deck go last.
} as const;
export type SavedSort = keyof typeof SAVED_SORTS;
export const SAVED_SORT_NAMES = Object.keys(SAVED_SORTS) as SavedSort[];

export function listSaved(userId: string, options: { count: number; cursor?: string; sort: SavedSort; search: string; deckId: string }) {
  const { count, cursor, sort, search, deckId } = options;
  let after: [string, string, string, string] = [sort, '', '9999', ''];
  if (cursor) {
    after = decodeCursor(cursor, ['string', 'string', 'string', 'string']) as typeof after;
    if (after[0] !== sort) throw invalid('This cursor belongs to a different sort order');
  }
  const [, key, savedAt, id] = after;
  const pattern = `%${search.replace(/[\\%_]/g, '\\$&')}%`;
  const matching = `
    with decks as (
      select ta.content_item_id, min(lower(coalesce(ut.label, t.label))) as deck_label,
        json_group_array(json_object('id', t.id, 'label', coalesce(ut.label, t.label))) as decks,
        max(t.id = ?) as in_deck
      from user_article_states mine
      join topic_articles ta on ta.content_item_id = mine.content_item_id
      join user_topics ut on ut.topic_id = ta.topic_id and ut.user_id = mine.user_id
      join topics t on t.id = ta.topic_id
      where mine.user_id = ? and mine.saved_at is not null
      group by ta.content_item_id
    ), saved as (
      select ${ARTICLE_COLUMNS}, s.saved_at as at, ${SAVED_SORTS[sort]} as k, coalesce(d.decks, '[]') as decks
      from user_article_states s
      join content_items ci on ci.id = s.content_item_id
      left join decks d on d.content_item_id = ci.id
      where s.user_id = ? and s.saved_at is not null
        and (? = '' or d.in_deck = 1)
        and (ci.title like ? escape '\\' or ci.summary like ? escape '\\')
    )`;
  const filters = [deckId, userId, userId, deckId, pattern, pattern];
  const { total } = db.query<{ total: number }, any[]>(`${matching} select count(*) as total from saved`).get(...filters)!;
  const rows = db.query<ArticleRow & { at: string; k: string; decks: string }, any[]>(`${matching}
    select * from saved
    where k > ? or (k = ? and (at < ? or (at = ? and id < ?)))
    order by k, at desc, id desc limit ?
  `).all(...filters, key, key, savedAt, savedAt, id, count + 1);
  const page = rows.slice(0, count);
  const last = page.at(-1);
  return {
    total,
    items: page.map((row) => ({ ...toArticle(row), savedAt: row.at, decks: JSON.parse(row.decks) as Array<{ id: string; label: string }> })),
    nextCursor: rows.length > count && last ? encodeCursor([sort, last.k, last.at, last.id]) : null,
    hasMore: rows.length > count,
  };
}

/** Ids that are not saved are ignored, so a repeated request is harmless. */
export function unsaveMany(userId: string, articleIds: string[]) {
  return db.transaction(() => {
    const saved = db.query<{ id: string }, [string, string]>(`
      select content_item_id as id from user_article_states
      where user_id = ? and saved_at is not null and content_item_id in (select value from json_each(?))
    `).all(userId, toJson(articleIds)).map((row) => row.id);
    for (const id of saved) applyAction(userId, id, { type: 'unsave' });
    return saved;
  })();
}

/** Articles first seen, saved (and still saved) and first read since a moment. */
export function countActivity(userId: string, since: string) {
  return db.query<{ seen: number; saved: number; read: number }, [string, string, string, string]>(`
    select count(*) filter (where first_viewed_at >= ?) as seen, count(*) filter (where saved_at >= ?) as saved,
      count(*) filter (where read_at >= ?) as read
    from user_article_states where user_id = ?
  `).get(since, since, since, userId)!;
}

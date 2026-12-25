import type { WeightMap } from '../types';
import { db, nowIso, toJson } from '../utils/db';
import { ApiError, decodeCursor, encodeCursor } from '../utils/http';
import { parseJsonValue } from '../utils/json';
import { ELIGIBLE } from './ingestion';
import type { Why } from './ranking';
import { ensureProfile } from './topics';
import { httpUrl } from './wikipedia';

const MAX_VISIBLE_MS = 600_000;
const MAX_LEARNED_WEIGHTS = 500;

export const DISMISS_REASONS = ['not_interested', 'already_know', 'low_quality', 'other'] as const;
export type DismissReason = (typeof DISMISS_REASONS)[number];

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

export const ARTICLE_COLUMNS = `
  ci.id, ci.title, ci.canonical_url, ci.summary, ci.thumbnail, ci.image_width, ci.image_height, ci.image_license,
  ci.image_license_url, ci.image_artist, ci.image_credit, ci.image_source_url, ci.monthly_views, ci.views_checked_at,
  ci.popularity_percentile, ci.fetched_at,
  coalesce((select topics from content_features cf where cf.content_item_id = ci.id), '[]') as categories,
  (select json_group_array(name) from (
    select sc.name from seed_collection_items sci join seed_collections sc on sc.id = sci.collection_id
    where sci.content_item_id = ci.id and sc.active = 1 order by sc.name
  )) as collections,
  s.first_viewed_at, s.last_viewed_at, s.opened_at, s.liked_at, s.saved_at, s.dismissed_at`;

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
  popularity_percentile: number | null;
  fetched_at: string;
  categories: string;
  collections: string;
  first_viewed_at: string | null;
  last_viewed_at: string | null;
  opened_at: string | null;
  liked_at: string | null;
  saved_at: string | null;
  dismissed_at: string | null;
}

export function toArticle(row: ArticleRow) {
  const imageUrl = row.image_license ? httpUrl(row.thumbnail) : '';
  return {
    id: row.id,
    title: row.title,
    summary: row.summary,
    url: httpUrl(row.canonical_url) || `https://en.wikipedia.org/?curid=${encodeURIComponent(row.id)}`,
    textLicense: { name: 'CC BY-SA 4.0', url: 'https://creativecommons.org/licenses/by-sa/4.0/' },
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
    popularity: { percentile: row.popularity_percentile, monthlyViews: row.monthly_views, checkedAt: row.views_checked_at },
    addedAt: row.fetched_at,
    state: {
      viewed: row.first_viewed_at !== null,
      opened: row.opened_at !== null,
      liked: row.liked_at !== null,
      saved: row.saved_at !== null,
      dismissed: row.dismissed_at !== null,
    },
  };
}

// --- Reader state and learning ------------------------------------------------------

interface ArticleState {
  first_viewed_at: string | null;
  last_viewed_at: string | null;
  opened_at: string | null;
  liked_at: string | null;
  saved_at: string | null;
  dismissed_at: string | null;
  dismiss_reason: string;
  visible_ms: number;
  applied_signal: number;
}

/**
 * How much this article says about the reader's taste. It depends only on the
 * current state, so repeating an action changes nothing and undoing it reverses it.
 */
export function signalFor(state: ArticleState) {
  if (state.dismissed_at) return state.dismiss_reason === 'not_interested' ? -2 : -0.5;
  return (state.liked_at ? 1.5 : 0) + (state.saved_at ? 1 : 0) + (state.opened_at ? 0.75 : 0)
    + 0.5 * Math.min(state.visible_ms / 60_000, 1);
}

function adjust(weights: WeightMap, names: string[], delta: number) {
  const next = { ...weights };
  for (const name of names) next[name] = (next[name] || 0) + delta;
  return Object.fromEntries(
    Object.entries(next)
      .filter(([, weight]) => Math.abs(weight) > 0.01)
      .sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]))
      .slice(0, MAX_LEARNED_WEIGHTS),
  );
}

function learn(userId: string, articleId: string, delta: number) {
  ensureProfile(userId);
  const profile = db.query<{ topic_weights: string; keyword_weights: string }, [string]>(`
    select topic_weights, keyword_weights from user_profiles where user_id = ?
  `).get(userId)!;
  const features = db.query<{ topics: string; keywords: string }, [string]>(`
    select topics, keywords from content_features where content_item_id = ?
  `).get(articleId);
  db.query('update user_profiles set topic_weights = ?, keyword_weights = ?, updated_at = ? where user_id = ?').run(
    toJson(adjust(parseJsonValue(profile.topic_weights, {}), parseJsonValue(features?.topics, []), delta)),
    toJson(adjust(parseJsonValue(profile.keyword_weights, {}), parseJsonValue(features?.keywords, []), delta / 2)),
    nowIso(), userId,
  );
  db.query(`
    update user_topics set learned = learned + ?
    where user_id = ? and topic_id in (select topic_id from topic_articles where content_item_id = ?)
  `).run(delta, userId, articleId);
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
    toJson({ pick: why.pick, matchedTopics: why.topics.map((topic) => topic.label) }), toJson(why.components), nowIso(),
  );
}

export type ArticleAction =
  | { type: 'viewed' | 'dwell'; visibleMs: number }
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
      case 'dwell':
        after.visible_ms = Math.max(before.visible_ms, Math.min(action.visibleMs, MAX_VISIBLE_MS));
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
        break;
      case 'unlike': after.liked_at = null; break;
      case 'save': after.saved_at ??= now; break;
      case 'unsave': after.saved_at = null; break;
      case 'dismiss':
        after.dismissed_at ??= now;
        after.dismiss_reason = action.reason;
        after.liked_at = null;
        break;
      case 'undismiss':
        after.dismissed_at = null;
        after.dismiss_reason = '';
        break;
    }

    after.applied_signal = signalFor(after);
    db.query(`
      update user_article_states set
        first_viewed_at = ?, last_viewed_at = ?, opened_at = ?, liked_at = ?, saved_at = ?, dismissed_at = ?,
        dismiss_reason = ?, visible_ms = ?, applied_signal = ?
      where user_id = ? and content_item_id = ?
    `).run(
      after.first_viewed_at, after.last_viewed_at, after.opened_at, after.liked_at, after.saved_at, after.dismissed_at,
      after.dismiss_reason, after.visible_ms, after.applied_signal, userId, articleId,
    );
    const delta = after.applied_signal - before.applied_signal;
    if (Math.abs(delta) > 1e-9) learn(userId, articleId, delta);

    if (action.type === 'viewed' || action.type === 'opened' || action.type === 'like') recordImpression(userId, articleId);
    db.query('update recommendation_impressions set clicked = ?, liked = ? where user_id = ? and content_item_id = ?')
      .run(after.opened_at ? 1 : 0, after.liked_at ? 1 : 0, userId, articleId);

    // The log keeps state changes only, so retries do not inflate it.
    const changed = (['first_viewed_at', 'opened_at', 'liked_at', 'saved_at', 'dismissed_at'] as const)
      .some((field) => (before[field] === null) !== (after[field] === null));
    if (changed) {
      const names: Partial<Record<ArticleAction['type'], string>> = { viewed: 'view', opened: 'click' };
      db.query(`
        insert into user_events (id, user_id, content_item_id, event_type, dwell_seconds, metadata, created_at)
        values (?, ?, ?, ?, ?, ?, ?)
      `).run(
        crypto.randomUUID(), userId, articleId, names[action.type] || action.type, Math.floor(after.visible_ms / 1000),
        toJson(action.type === 'dismiss' ? { reason: action.reason } : {}), now,
      );
    }
    return {
      viewed: after.first_viewed_at !== null,
      opened: after.opened_at !== null,
      liked: after.liked_at !== null,
      saved: after.saved_at !== null,
      dismissed: after.dismissed_at !== null,
    };
  })();
}

export function applyToArticle(userId: string, articleId: string, action: ArticleAction) {
  if (!accessibleArticles(userId, [articleId]).has(articleId)) {
    throw new ApiError(404, 'ARTICLE_NOT_FOUND', 'Article not found');
  }
  return applyAction(userId, articleId, action);
}

// --- Saved list and history --------------------------------------------------------------

export function listArticles(userId: string, list: 'saved' | 'history', count: number, cursor?: string) {
  const column = list === 'saved' ? 'saved_at' : 'last_viewed_at';
  const [before, beforeId] = cursor ? decodeCursor(cursor, ['string', 'string']) as [string, string] : ['9999', ''];
  const rows = db.query<ArticleRow & { at: string }, [string, string, string, string, number]>(`
    select ${ARTICLE_COLUMNS}, s.${column} as at
    from user_article_states s join content_items ci on ci.id = s.content_item_id
    where s.user_id = ? and s.${column} is not null and (s.${column} < ? or (s.${column} = ? and ci.id < ?))
    order by s.${column} desc, ci.id desc limit ?
  `).all(userId, before, before, beforeId, count + 1);
  const page = rows.slice(0, count);
  const last = page.at(-1);
  return {
    items: page.map((row) => ({ ...toArticle(row), [list === 'saved' ? 'savedAt' : 'viewedAt']: row.at })),
    nextCursor: rows.length > count && last ? encodeCursor([last.at, last.id]) : null,
    hasMore: rows.length > count,
  };
}

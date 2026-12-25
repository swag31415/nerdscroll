import type { WeightMap } from '../types';
import { db, nowIso } from '../utils/db';
import { ApiError, decodeCursor, encodeCursor } from '../utils/http';
import { parseJsonValue } from '../utils/json';
import { ARTICLE_COLUMNS, toArticle, VISIBLE_TO_READER, type ArticleRow } from './articles';
import { refillCollections } from './collections';
import { ELIGIBLE } from './ingestion';
import { draw, rank, type Candidate, type MatchedTopic, type PickKind, type Reader, type Why } from './ranking';
import { ensureProfile, fillingStatus, getUserTopics, refillUserTopics } from './topics';

const CANDIDATE_LIMIT = 3_000;
const REPETITION_WINDOW = 8;
const SESSIONS_PER_READER = 10;
const LOW_WATER = 30;

function loadReader(userId: string) {
  ensureProfile(userId);
  const profile = db.query<{ topic_weights: string; keyword_weights: string; surprise: number }, [string]>(`
    select topic_weights, keyword_weights, surprise from user_profiles where user_id = ?
  `).get(userId)!;
  const topics = getUserTopics(userId);
  const reader: Reader = {
    categoryWeights: parseJsonValue<WeightMap>(profile.topic_weights, {}),
    keywordWeights: parseJsonValue<WeightMap>(profile.keyword_weights, {}),
    surprise: profile.surprise,
    maxTopicWeight: Math.max(0, ...topics.map((topic) => topic.weight)),
  };
  return { reader, topics };
}

/** Unseen articles for this reader that the session does not hold yet. */
function loadCandidates(userId: string, sessionId: string, topics: ReturnType<typeof getUserTopics>): Candidate[] {
  const bySource = new Map<string, Set<string>>();
  for (const link of db.query<{ topic_id: string; content_item_id: string }, [string]>(`
    select ta.topic_id, ta.content_item_id from topic_articles ta join user_topics ut on ut.topic_id = ta.topic_id where ut.user_id = ?
  `).all(userId)) {
    const ids = bySource.get(link.content_item_id) || new Set();
    ids.add(link.topic_id);
    bySource.set(link.content_item_id, ids);
  }

  // Own topics first, so the limit can only cut discovery candidates.
  const rows = db.query<{
    id: string; quality_score: number; popularity_percentile: number | null; monthly_views: number | null;
    fetched_at: string; categories: string; keywords: string;
  }, [string, string, string, string]>(`
    select ci.id, ci.quality_score, ci.popularity_percentile, ci.monthly_views, ci.fetched_at,
      coalesce(cf.topics, '[]') as categories, coalesce(cf.keywords, '[]') as keywords
    from content_items ci left join content_features cf on cf.content_item_id = ci.id
    where ${ELIGIBLE} and ${VISIBLE_TO_READER}
      and not exists (
        select 1 from user_article_states s where s.user_id = ? and s.content_item_id = ci.id
          and (s.first_viewed_at is not null or s.liked_at is not null or s.saved_at is not null or s.dismissed_at is not null)
      )
      and not exists (select 1 from feed_session_items i where i.session_id = ? and i.content_item_id = ci.id)
    order by exists (
      select 1 from topic_articles ta join user_topics ut on ut.topic_id = ta.topic_id
      where ta.content_item_id = ci.id and ut.user_id = ?
    ) desc, ci.quality_score desc, ci.id
    limit ${CANDIDATE_LIMIT}
  `).all(userId, userId, sessionId, userId);

  return rows.map((row) => {
    const categories = parseJsonValue<string[]>(row.categories, []);
    const matched = topics.flatMap<MatchedTopic>((topic) => {
      const { id, label, weight } = topic;
      if (bySource.get(row.id)?.has(id)) return [{ id, label, weight, match: 'source' }];
      return categories.includes(label.toLowerCase()) ? [{ id, label, weight, match: 'category' }] : [];
    });
    return {
      id: row.id,
      topics: matched.sort((a, b) => b.weight - a.weight),
      categories,
      keywords: parseJsonValue<string[]>(row.keywords, []),
      quality: row.quality_score,
      popularityPercentile: row.popularity_percentile,
      monthlyViews: row.monthly_views,
      addedAt: row.fetched_at,
    };
  });
}

/** Appends ranked items until the session holds `length`, or nothing is left. */
function extendSession(userId: string, sessionId: string, length: number) {
  const held = db.query<{ n: number }, [string]>('select count(*) as n from feed_session_items where session_id = ?').get(sessionId)!.n;
  if (held >= length) return;

  const { reader, topics } = loadReader(userId);
  const candidates = loadCandidates(userId, sessionId, topics);
  const onTopic = new Map(candidates.filter((item) => item.topics.length > 0).map((item) => [item.id, item]));
  const others = new Map(candidates.filter((item) => item.topics.length === 0).map((item) => [item.id, item]));
  const recentTopicIds = db.query<{ topic_id: string | null }, [string]>(`
    select json_extract(why, '$.topics[0].id') as topic_id from feed_session_items
    where session_id = ? order by position desc limit ${REPETITION_WINDOW}
  `).all(sessionId).flatMap((row) => row.topic_id ?? []).reverse();
  const now = Date.now();
  const createdAt = nowIso();
  const insert = db.query(`
    insert into feed_session_items (session_id, position, content_item_id, score, why, created_at) values (?, ?, ?, ?, ?, ?)
  `);

  for (let position = held; position < length; position += 1) {
    let pick: PickKind;
    if (topics.length > 0 && others.size > 0 && draw(`${sessionId}:${position}`) < reader.surprise) pick = 'surprise';
    else if (onTopic.size > 0) pick = 'topic';
    // With surprise at 0, a reader with topics only ever gets those topics.
    else if (others.size > 0 && (topics.length === 0 || reader.surprise > 0)) pick = 'library';
    else break;

    const pool = pick === 'topic' ? onTopic : others;
    let best: { id: string; why: Why } | null = null;
    for (const candidate of pool.values()) {
      const why = rank(candidate, reader, { pick, recentTopicIds, seed: sessionId, now });
      if (!best || why.score > best.why.score) best = { id: candidate.id, why };
    }
    pool.delete(best!.id);
    insert.run(sessionId, position, best!.id, best!.why.score, JSON.stringify(best!.why), createdAt);
    if (pick === 'topic') {
      recentTopicIds.push(best!.why.topics[0].id);
      if (recentTopicIds.length > REPETITION_WINDOW) recentTopicIds.shift();
    }
  }
}

function createSession(userId: string) {
  const id = crypto.randomUUID();
  const now = nowIso();
  db.query('insert into feed_sessions (id, user_id, created_at, last_used_at) values (?, ?, ?, ?)').run(id, userId, now, now);
  db.query(`
    delete from feed_sessions where user_id = ? and id not in (
      select id from feed_sessions where user_id = ? order by last_used_at desc, rowid desc limit ${SESSIONS_PER_READER}
    )
  `).run(userId, userId);
  return id;
}

/**
 * A session is an append-only ranked list. Pages are slices of it, so a cursor
 * always returns the same cards; new articles only ever join at the end.
 * Reading never marks anything as seen.
 */
export function getFeed(userId: string, count: number, cursor?: string) {
  const { sessionId, ...page } = db.transaction(() => {
    let sessionId: string;
    let offset = 0;
    if (cursor) {
      [sessionId, offset] = decodeCursor(cursor, ['string', 'number']) as [string, number];
      const owned = db.query('update feed_sessions set last_used_at = ? where id = ? and user_id = ?').run(nowIso(), sessionId, userId);
      if (owned.changes === 0) throw new ApiError(410, 'CURSOR_EXPIRED', 'This feed has expired; request it again without a cursor');
    } else {
      sessionId = createSession(userId);
    }

    const held = db.query<{ n: number }, [string]>('select count(*) as n from feed_session_items where session_id = ?').get(sessionId)!.n;
    if (offset > held) throw new ApiError(400, 'INVALID_CURSOR', 'cursor is not valid');
    // One extra item answers hasMore without a second ranking pass.
    extendSession(userId, sessionId, offset + count + 1);
    const rows = db.query<ArticleRow & { why: string; position: number }, [string, string, number, number]>(`
      select ${ARTICLE_COLUMNS}, i.why, i.position
      from feed_session_items i
      join content_items ci on ci.id = i.content_item_id
      left join user_article_states s on s.content_item_id = ci.id and s.user_id = ?
      where i.session_id = ? and i.position >= ?
      order by i.position limit ?
    `).all(userId, sessionId, offset, count + 1);
    const served = rows.slice(0, count);
    return {
      sessionId,
      items: served
        .filter((row) => row.dismissed_at === null)
        .map((row) => ({ ...toArticle(row), why: JSON.parse(row.why) as Why })),
      nextCursor: encodeCursor([sessionId, offset + served.length]),
      hasMore: rows.length > count,
    };
  })();

  refillUserTopics(userId, sessionId, LOW_WATER);
  if (!page.hasMore) refillCollections();
  return { ...page, status: fillingStatus(userId) };
}

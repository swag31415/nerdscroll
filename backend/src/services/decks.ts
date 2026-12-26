import { env } from '../config';
import { db, nowIso, toJson } from '../utils/db';
import { ApiError, invalid } from '../utils/http';
import { ELIGIBLE } from './ingestion';
import { PRIORITY } from './jobs';
import { activeMutes } from './mutes';
import { nicheFloor } from './popularity';
import { loadTaste } from './taste';
import { findOrCreateTopic, parseTopic, requestArticles, restockStatus, topUp, type Topic } from './topics';

/** A deck is a topic one reader follows, with that reader's own name and weight for it. */
export const MAX_DECKS = 20;
export const DECK_WEIGHT = { min: 0.25, max: 3, step: 1.5 };
const REFILL_STEP = 40;
const LOW_WATER = 30;

type DeckRow = Topic & { own_label: string | null; weight: number; muted_until: string | null };

function deckRows(userId: string) {
  return db.query<DeckRow, [string, string]>(`
    select t.*, ut.label as own_label, ut.weight, m.until as muted_until
    from user_topics ut
    join topics t on t.id = ut.topic_id
    left join mutes m on m.user_id = ut.user_id and m.topic_id = t.id and m.until > ?
    where ut.user_id = ? order by ut.rowid
  `).all(nowIso(), userId);
}

export function ensureProfile(userId: string) {
  db.query('insert into user_profiles (user_id) values (?) on conflict (user_id) do nothing').run(userId);
}

export function getWildRate(userId: string) {
  ensureProfile(userId);
  return db.query<{ wild_rate: number }, [string]>('select wild_rate from user_profiles where user_id = ?').get(userId)!.wild_rate;
}

export function setWildRate(userId: string, rate: number) {
  ensureProfile(userId);
  db.query('update user_profiles set wild_rate = ?, updated_at = ? where user_id = ?').run(rate, nowIso(), userId);
}

export function getDecks(userId: string) {
  return deckRows(userId).map((row) => ({
    id: row.id, key: row.key, label: row.own_label ?? row.label, topicLabel: row.label, weight: row.weight, muted: row.muted_until !== null,
  }));
}

const percent = (value: number) => Math.round(value * 1000) / 10;

export function describeDecks(userId: string) {
  const counts = new Map(db.query<{ topic_id: string; articles: number; unread: number; saved: number }, [string, string]>(`
    select ut.topic_id, count(ci.id) as articles, count(s.saved_at) as saved,
      count(ci.id) filter (where s.first_viewed_at is null and s.liked_at is null and s.saved_at is null and s.dismissed_at is null) as unread
    from user_topics ut
    join topic_articles ta on ta.topic_id = ut.topic_id
    join content_items ci on ci.id = ta.content_item_id and ${ELIGIBLE}
    left join user_article_states s on s.content_item_id = ci.id and s.user_id = ?
    where ut.user_id = ? group by ut.topic_id
  `).all(userId, userId).map((row) => [row.topic_id, row]));
  const rows = deckRows(userId);
  const deals = (row: DeckRow) => row.muted_until === null && (counts.get(row.id)?.unread ?? 0) > 0;
  const totalWeight = rows.filter(deals).reduce((sum, row) => sum + row.weight, 0);
  const deckShare = 1 - getWildRate(userId);
  return rows.map((row) => {
    const { articles, unread, saved } = counts.get(row.id) ?? { articles: 0, unread: 0, saved: 0 };
    const { status, isActive, job } = restockStatus(row.id, articles);
    return {
      id: row.id,
      key: row.key,
      label: row.own_label ?? row.label,
      starter: row.starter === 1,
      weight: row.weight,
      sharePercent: deals(row) ? percent((row.weight / totalWeight) * deckShare) : 0,
      mutedUntil: row.muted_until,
      status,
      articleCount: articles,
      targetCount: isActive ? row.target_count : articles,
      unreadCount: unread,
      savedCount: saved,
      nextAttemptAt: status === 'retrying' ? job!.run_at : null,
    };
  });
}

export function fillingStatus(userId: string) {
  const topics = describeDecks(userId);
  return { filling: topics.some((topic) => ['queued', 'filling', 'retrying'].includes(topic.status)), topics };
}

// --- Changing decks -----------------------------------------------------------------

function follow(userId: string, topic: Topic) {
  db.query('insert into user_topics (user_id, topic_id) values (?, ?) on conflict do nothing').run(userId, topic.id);
  requestArticles(topic, env.topicInitialArticles, PRIORITY.reader);
}

/** Replaces all decks. Ones that stay keep their name and weight. */
export function replaceDecks(userId: string, inputs: unknown, min: number, max: number) {
  if (!Array.isArray(inputs) || inputs.length > 100) throw invalid(`topics must be an array of ${min}-${max} topics`);
  const references = [...new Map(inputs.map(parseTopic).map((topic) => [topic.key, topic])).values()];
  if (references.length < min || references.length > max) throw invalid(`Choose ${min}-${max} different topics`);
  db.transaction(() => {
    ensureProfile(userId);
    const topics = references.map(findOrCreateTopic);
    db.query(`
      delete from user_topics where user_id = ? and topic_id not in (select value from json_each(?))
    `).run(userId, toJson(topics.map((topic) => topic.id)));
    for (const topic of topics) follow(userId, topic);
  })();
}

export function addDeck(userId: string, input: unknown) {
  const reference = parseTopic(input);
  return db.transaction(() => {
    ensureProfile(userId);
    const current = deckRows(userId);
    if (!current.some((deck) => deck.key === reference.key) && current.length >= MAX_DECKS) {
      throw new ApiError(409, 'TOPIC_LIMIT', `You can follow at most ${MAX_DECKS} topics`);
    }
    const topic = findOrCreateTopic(reference);
    follow(userId, topic);
    return topic.id;
  })();
}

const deckMissing = () => new ApiError(404, 'TOPIC_NOT_FOUND', 'You do not follow this topic');

export function requireDeck(userId: string, deckId: string) {
  const deck = getDecks(userId).find(({ id }) => id === deckId);
  if (!deck) throw deckMissing();
  return deck;
}

export function updateDeck(userId: string, deckId: string, change: { label?: string; weight?: number; adjust?: 'more' | 'fewer' }) {
  let { weight } = requireDeck(userId, deckId);
  if (change.weight !== undefined) weight = change.weight;
  if (change.adjust === 'more') weight *= DECK_WEIGHT.step;
  if (change.adjust === 'fewer') weight /= DECK_WEIGHT.step;
  weight = Math.round(Math.max(DECK_WEIGHT.min, Math.min(DECK_WEIGHT.max, weight)) * 100) / 100;
  db.query('update user_topics set weight = ? where user_id = ? and topic_id = ?').run(weight, userId, deckId);
  if (change.label !== undefined) {
    // An empty name goes back to the topic's own.
    db.query('update user_topics set label = ? where user_id = ? and topic_id = ?').run(change.label || null, userId, deckId);
  }
}

export function removeDeck(userId: string, deckId: string) {
  db.transaction(() => {
    if (db.query('delete from user_topics where user_id = ? and topic_id = ?').run(userId, deckId).changes === 0) throw deckMissing();
    db.query('delete from mutes where user_id = ? and topic_id = ?').run(userId, deckId);
  })();
}

// --- Restocking ------------------------------------------------------------------------

/** Tops up decks that are running out of cards this reader could still be dealt. */
export function refillDecks(userId: string, sessionId: string) {
  const rows = db.query<Topic & { fresh: number; held: number }, [number, string, string, string, string]>(`
    select t.*,
      count(ci.id) as held,
      count(ci.id) filter (
        where s.content_item_id is null and i.content_item_id is null and coalesce(ci.monthly_views, 1e18) >= ?
      ) as fresh
    from user_topics ut
    join topics t on t.id = ut.topic_id
    left join topic_articles ta on ta.topic_id = t.id
    left join content_items ci on ci.id = ta.content_item_id and ${ELIGIBLE}
    left join user_article_states s on s.content_item_id = ci.id and s.user_id = ?
    left join feed_session_items i on i.content_item_id = ci.id and i.session_id = ?
    where ut.user_id = ?
      and not exists (select 1 from mutes m where m.user_id = ut.user_id and m.topic_id = t.id and m.until > ?)
    group by t.id
  `).all(nicheFloor(userId)?.minMonthlyViews ?? 0, userId, sessionId, userId, nowIso());
  for (const row of rows) {
    if (row.fresh < LOW_WATER) topUp(row, Math.max(row.held + REFILL_STEP, env.topicInitialArticles), PRIORITY.refill);
  }
}

// --- Learned topics -----------------------------------------------------------------------

/**
 * Categories the reader keeps coming back to and has no deck for. One article is
 * not a pattern, so each needs two. `key` can be sent to POST /api/decks as is.
 */
export function learnedTopics(userId: string) {
  const known = new Set(getDecks(userId).flatMap((deck) => [deck.topicLabel.toLowerCase(), deck.label.toLowerCase()]));
  for (const category of activeMutes(userId).categories) known.add(category);
  return [...loadTaste(userId).liked.values()]
    .filter((interest) => !known.has(interest.label.toLowerCase()))
    .map((interest) => ({
      key: `category:${interest.label}`,
      label: interest.label,
      strength: Math.round(interest.strength * 100) / 100,
      articleCount: new Set(interest.signals.map((signal) => signal.articleId)).size,
      evidence: [...interest.signals].sort((a, b) => b.points - a.points || b.at.localeCompare(a.at)).slice(0, 5),
    }))
    .filter((topic) => topic.articleCount >= 2)
    .sort((a, b) => b.strength - a.strength || a.label.localeCompare(b.label))
    .slice(0, 12);
}

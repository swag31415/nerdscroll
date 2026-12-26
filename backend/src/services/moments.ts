import { db, nowIso, toIsoTimestamp, toJson } from '../utils/db';
import { ARTICLE_COLUMNS, toArticle, type ArticleRow } from './articles';
import type { Dealer } from './dealer';
import { getDecks } from './decks';
import { usefulCategories } from './taste';

/**
 * Pauses between cards: a recap after every 20th card, and a saved but unread
 * card brought back after the 10th, 30th and so on. They are stored with the
 * session, so a cursor always returns the same ones.
 */
const EVERY = 20;
const RESURFACE_DAYS = 14;
const RECAP_HOURS = 24;

type RecapPayload = {
  topic: { type: 'category' | 'deck'; label: string; key: string };
  reads: Array<{ articleId: string; title: string; readMs: number }>;
};

function insertMoment(sessionId: string, position: number, kind: 'recap' | 'resurface', articleId: string | null, payload: object) {
  db.query('insert into feed_session_moments (session_id, position, kind, content_item_id, payload) values (?, ?, ?, ?, ?)')
    .run(sessionId, position, kind, articleId, toJson(payload));
}

function addRecap(userId: string, sessionId: string, position: number, dealer: Dealer) {
  const reads = db.query<{ id: string; title: string; read_ms: number; categories: string }, [string, string]>(`
    select ci.id, ci.title, s.read_ms, coalesce((select topics from content_features where content_item_id = ci.id), '[]') as categories
    from user_article_states s join content_items ci on ci.id = s.content_item_id
    where s.user_id = ? and s.read_at is not null and s.last_read_at > ? order by s.last_read_at desc limit ${EVERY}
  `).all(userId, toIsoTimestamp(new Date(Date.now() - RECAP_HOURS * 3_600_000)));
  const used = new Set(db.query<{ key: string }, [string]>(`
    select json_extract(payload, '$.topic.key') as key from feed_session_moments where session_id = ? and kind = 'recap'
  `).all(sessionId).map((row) => row.key));

  const groups = new Map<string, RecapPayload>();
  const add = (topic: RecapPayload['topic'], read: (typeof reads)[number]) => {
    const group = groups.get(topic.key) ?? { topic, reads: [] };
    group.reads.push({ articleId: read.id, title: read.title, readMs: read.read_ms });
    groups.set(topic.key, group);
  };
  const decks = getDecks(userId);
  const inDeck = db.query<{ topic_id: string }, [string]>('select topic_id from topic_articles where content_item_id = ?');
  for (const read of reads) {
    for (const label of usefulCategories(read.categories)) add({ type: 'category', label, key: `category:${label}` }, read);
    const ids = new Set(inDeck.all(read.id).map((row) => row.topic_id));
    for (const deck of decks) if (ids.has(deck.id)) add({ type: 'deck', label: deck.label, key: deck.key }, read);
  }
  // A shared category says more than a shared deck, so decks are the fallback.
  const shared = [...groups.values()].filter((group) => group.reads.length >= 2 && !used.has(group.topic.key));
  const best = (type: string) => shared.filter((group) => group.topic.type === type).sort((a, b) => b.reads.length - a.reads.length)[0];
  const recap = best('category') ?? best('deck');
  if (!recap) return;
  const deck = decks.find(({ key }) => key === recap.topic.key);
  const deeper = dealer.suggest(recap.topic.type === 'deck' && deck ? { deckId: deck.id } : { category: recap.topic.label });
  insertMoment(sessionId, position, 'recap', deeper, recap);
}

function addResurfaced(userId: string, sessionId: string, position: number) {
  const cutoff = toIsoTimestamp(new Date(Date.now() - RESURFACE_DAYS * 86_400_000));
  const saved = db.query<{ id: string }, [string, string, string]>(`
    select content_item_id as id from user_article_states
    where user_id = ? and saved_at < ? and read_at is null and dismissed_at is null
      and (resurfaced_at is null or resurfaced_at < ?)
    order by coalesce(resurfaced_at, ''), saved_at limit 1
  `).get(userId, cutoff, cutoff);
  if (!saved) return;
  db.query('update user_article_states set resurfaced_at = ? where user_id = ? and content_item_id = ?').run(nowIso(), userId, saved.id);
  insertMoment(sessionId, position, 'resurface', saved.id, {});
}

/** Call after dealing the card at `position` (0-based). */
export function addMoments(userId: string, sessionId: string, position: number, dealer: Dealer) {
  const cards = position + 1;
  if (cards % EVERY === 0) addRecap(userId, sessionId, position, dealer);
  else if (cards % EVERY === EVERY / 2) addResurfaced(userId, sessionId, position);
}

export type Moment = { position: number } & (
  | { type: 'resurface'; savedAt: string; article: ReturnType<typeof toArticle> }
  | ({ type: 'recap'; goDeeper: ReturnType<typeof toArticle> | null } & RecapPayload)
);

/** Moments after the cards at positions `from` up to, not including, `to`. */
export function listMoments(userId: string, sessionId: string, from: number, to: number) {
  return db.query<{ position: number; kind: string; payload: string; content_item_id: string | null }, [string, number, number]>(`
    select position, kind, payload, content_item_id from feed_session_moments
    where session_id = ? and position >= ? and position < ? order by position
  `).all(sessionId, from, to).flatMap<Moment>((row) => {
    const found = row.content_item_id && db.query<ArticleRow, [string, string]>(`
      select ${ARTICLE_COLUMNS} from content_items ci
      left join user_article_states s on s.content_item_id = ci.id and s.user_id = ? where ci.id = ?
    `).get(userId, row.content_item_id);
    const article = found && !found.dismissed_at ? toArticle(found) : null;
    if (row.kind === 'resurface') {
      return article?.state.saved && !article.state.read
        ? [{ position: row.position, type: 'resurface', savedAt: (found as ArticleRow).saved_at!, article }] : [];
    }
    const { topic, reads } = JSON.parse(row.payload) as RecapPayload;
    return [{ position: row.position, type: 'recap', topic, reads, goDeeper: article }];
  });
}

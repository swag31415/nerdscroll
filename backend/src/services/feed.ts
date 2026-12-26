import { env } from '../config';
import { db, nowIso } from '../utils/db';
import { ApiError, decodeCursor, encodeCursor } from '../utils/http';
import { ARTICLE_COLUMNS, getArticle, requireArticle, toArticle, type ArticleRow } from './articles';
import { refillCollections } from './collections';
import { createDealer, type Why } from './dealer';
import { fillingStatus, refillDecks } from './decks';
import { addMoments, listMoments } from './moments';
import { topUpStarterTopics } from './topics';

export type { Why } from './dealer';

const SESSIONS_PER_READER = 10;
const QUEUE_LIMIT = 50;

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

function heldCount(sessionId: string) {
  return db.query<{ n: number }, [string]>('select count(*) as n from feed_session_items where session_id = ?').get(sessionId)!.n;
}

/** Deals until the session holds `length` cards, or nothing is left. */
function extendSession(userId: string, sessionId: string, held: number, length: number) {
  const dealer = createDealer(userId, sessionId);
  const insert = db.query(`
    insert into feed_session_items (session_id, position, content_item_id, score, deck_id, why, created_at) values (?, ?, ?, ?, ?, ?, ?)
  `);
  for (let position = held; position < length; position += 1) {
    const card = dealer.next(position);
    if (!card) break;
    insert.run(sessionId, position, card.id, card.why.score, card.why.deal.deck?.id ?? null, JSON.stringify(card.why), nowIso());
    addMoments(userId, sessionId, position, dealer);
  }
  return { hasMore: dealer.hasNext(), startersAreLow: dealer.startersAreLow() };
}

/**
 * A session is an append-only list of dealt cards. Pages are slices of it, so a
 * cursor always returns the same cards. Cards are dealt only when a page needs
 * them, so mutes, weights and "next card" apply from the very next page.
 * Reading never marks anything as seen.
 */
export function getFeed(userId: string, count: number, cursor?: string) {
  const { sessionId, startersAreLow, ...page } = db.transaction(() => {
    let sessionId: string;
    let offset = 0;
    if (cursor) {
      [sessionId, offset] = decodeCursor(cursor, ['string', 'number']) as [string, number];
      const owned = db.query('update feed_sessions set last_used_at = ? where id = ? and user_id = ?').run(nowIso(), sessionId, userId);
      if (owned.changes === 0) throw new ApiError(410, 'CURSOR_EXPIRED', 'This feed has expired; request it again without a cursor');
    } else {
      sessionId = createSession(userId);
    }

    const held = heldCount(sessionId);
    if (offset > held) throw new ApiError(400, 'INVALID_CURSOR', 'cursor is not valid');
    const end = offset + count;
    const { hasMore, startersAreLow } = held > end
      ? { hasMore: true, startersAreLow: false }
      : extendSession(userId, sessionId, held, end);
    const rows = db.query<ArticleRow & { why: string; position: number }, [string, string, number, number]>(`
      select ${ARTICLE_COLUMNS}, i.why, i.position
      from feed_session_items i
      join content_items ci on ci.id = i.content_item_id
      left join user_article_states s on s.content_item_id = ci.id and s.user_id = ?
      where i.session_id = ? and i.position >= ?
      order by i.position limit ?
    `).all(userId, sessionId, offset, count);
    const shown = rows.filter((row) => row.dismissed_at === null);
    return {
      sessionId,
      startersAreLow,
      items: shown.map((row) => ({ ...toArticle(row), why: JSON.parse(row.why) as Why })),
      moments: listMoments(userId, sessionId, offset, offset + rows.length).map(({ position, ...moment }) => ({
        ...moment, afterArticleId: shown.filter((row) => row.position <= position).at(-1)?.id ?? null,
      })),
      nextCursor: encodeCursor([sessionId, offset + rows.length]),
      hasMore,
    };
  })();

  refillDecks(userId, sessionId);
  if (startersAreLow && env.starterSeedArticles > 0) topUpStarterTopics();
  if (!page.hasMore) refillCollections();
  return { ...page, status: fillingStatus(userId) };
}

// --- "Add as next card" ----------------------------------------------------------------

export function listQueue(userId: string) {
  return db.query<ArticleRow, [string, string]>(`
    select ${ARTICLE_COLUMNS} from feed_queue q join content_items ci on ci.id = q.content_item_id
    left join user_article_states s on s.content_item_id = ci.id and s.user_id = ?
    where q.user_id = ? order by q.created_at, q.rowid
  `).all(userId, userId).map(toArticle);
}

/** Queued cards are dealt first on the next page, and stay queued until seen. */
export function queueArticle(userId: string, articleId: string) {
  requireArticle(userId, articleId);
  const article = getArticle(userId, articleId);
  if (article.state.read) throw new ApiError(409, 'ALREADY_READ', 'You have already read this article');
  if (article.state.dismissed) throw new ApiError(409, 'ALREADY_DISMISSED', 'You said this article is not for you; undo that first');
  const inFeed = db.query(`
    select 1 from feed_session_items where content_item_id = ? and session_id = (
      select id from feed_sessions where user_id = ? order by last_used_at desc, rowid desc limit 1
    )
  `).get(articleId, userId);
  if (inFeed) throw new ApiError(409, 'ALREADY_DEALT', 'This article is already in your current feed');
  if (listQueue(userId).length >= QUEUE_LIMIT) throw new ApiError(409, 'QUEUE_FULL', `At most ${QUEUE_LIMIT} articles can wait`);
  db.query('insert into feed_queue (user_id, content_item_id, created_at) values (?, ?, ?) on conflict do nothing').run(userId, articleId, nowIso());
  return article;
}

export function unqueueArticle(userId: string, articleId: string) {
  return db.query('delete from feed_queue where user_id = ? and content_item_id = ?').run(userId, articleId).changes > 0;
}

// --- Offline ---------------------------------------------------------------------------------

/** The latest cards dealt to this reader, newest first, without the parts only a live feed needs. */
export function offlineCards(userId: string, count: number) {
  return db.query<ArticleRow & { why: string }, [string, string, number]>(`
    select ${ARTICLE_COLUMNS}, latest.why
    from (
      select i.content_item_id, i.why, i.created_at, i.position,
        row_number() over (partition by i.content_item_id order by i.created_at desc) as copy
      from feed_session_items i join feed_sessions f on f.id = i.session_id where f.user_id = ?
    ) latest
    join content_items ci on ci.id = latest.content_item_id
    left join user_article_states s on s.content_item_id = ci.id and s.user_id = ?
    where latest.copy = 1 and s.dismissed_at is null
    order by latest.created_at desc, latest.position desc limit ?
  `).all(userId, userId, count).map((row) => {
    const { id, title, summary, url, image, grade, state } = toArticle(row);
    const { deal } = JSON.parse(row.why) as Why;
    return { id, title, summary, url, image, grade, saved: state.saved, read: state.read, deck: deal.deck?.label ?? null, kind: deal.kind };
  });
}

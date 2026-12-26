import { db, nowIso, toIsoTimestamp } from '../utils/db';
import { parseJsonValue } from '../utils/json';
import { usefulCategories } from './taste';

export const MUTE_DAYS = 7;

export function listMutes(userId: string) {
  return db.query<{ id: string; deckId: string | null; label: string; until: string }, [string, string]>(`
    select m.id, m.topic_id as deckId, coalesce(ut.label, t.label, m.category) as label, m.until
    from mutes m
    left join topics t on t.id = m.topic_id
    left join user_topics ut on ut.topic_id = m.topic_id and ut.user_id = m.user_id
    where m.user_id = ? and m.until > ? order by m.until, m.rowid
  `).all(userId, nowIso());
}

/** Topic ids and lower-case categories this reader does not want to see now. */
export function activeMutes(userId: string) {
  const rows = db.query<{ topic_id: string | null; category: string | null }, [string, string]>(
    'select topic_id, category from mutes where user_id = ? and until > ?',
  ).all(userId, nowIso());
  return {
    topics: new Set(rows.flatMap((row) => row.topic_id ?? [])),
    categories: new Set(rows.flatMap((row) => row.category?.toLowerCase() ?? [])),
  };
}

export function mute(userId: string, target: { topicId: string } | { category: string }, days = MUTE_DAYS, articleId: string | null = null) {
  const now = nowIso();
  const until = toIsoTimestamp(new Date(Date.now() + days * 86_400_000));
  const [topicId, category] = 'topicId' in target ? [target.topicId, null] : [null, target.category];
  db.query('delete from mutes where user_id = ? and until <= ?').run(userId, now);
  // An existing mute keeps its own cause, so undoing a later dismissal leaves it alone.
  db.query(`
    insert into mutes (id, user_id, topic_id, category, article_id, created_at, until) values (?, ?, ?, ?, ?, ?, ?)
    on conflict do update set until = max(until, excluded.until)
  `).run(crypto.randomUUID(), userId, topicId, category, articleId, now, until);
}

export function unmute(userId: string, id: string) {
  return db.query('delete from mutes where user_id = ? and id = ?').run(userId, id).changes > 0;
}

export function unmuteDeck(userId: string, topicId: string) {
  return db.query('delete from mutes where user_id = ? and topic_id = ?').run(userId, topicId).changes > 0;
}

export function unmuteCategory(userId: string, category: string) {
  db.query('delete from mutes where user_id = ? and category = ?').run(userId, category);
}

export function removeMutesCausedBy(userId: string, articleId: string) {
  db.query('delete from mutes where user_id = ? and article_id = ?').run(userId, articleId);
}

/** "Not this topic now" mutes the deck that dealt the card, or its main category if no deck did. */
export function muteTopicOf(userId: string, articleId: string) {
  const served = db.query<{ deck_id: string | null; categories: string | null }, [string, string]>(`
    select (
      select i.deck_id from feed_session_items i join feed_sessions f on f.id = i.session_id
      where f.user_id = ? and i.content_item_id = ci.id order by i.created_at desc limit 1
    ) as deck_id, (select topics from content_features where content_item_id = ci.id) as categories
    from content_items ci where ci.id = ?
  `).get(userId, articleId);
  if (served?.deck_id && db.query('select 1 from topics where id = ?').get(served.deck_id)) {
    mute(userId, { topicId: served.deck_id }, MUTE_DAYS, articleId);
    return;
  }
  const categories = served?.categories || '[]';
  const category = usefulCategories(categories)[0] ?? parseJsonValue<string[]>(categories, [])[0];
  if (category) mute(userId, { category }, MUTE_DAYS, articleId);
}

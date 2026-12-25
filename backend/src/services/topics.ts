import { env } from '../config';
import { db, nowIso, toIsoTimestamp, toJson } from '../utils/db';
import { ApiError, invalid } from '../utils/http';
import { cached } from '../utils/redis';
import { logger } from '../utils/logger';
import { advanceSource, ELIGIBLE } from './ingestion';
import { enqueueJob, latestJob, PRIORITY, registerJob } from './jobs';
import { STARTER_TOPICS } from './starterTopics';
import { suggestTopics, plainSearch, UpstreamError, type SourceKind, type UpstreamSuggestions } from './wikipedia';

const REFILL_STEP = 40;
const RETRY_FAILED_AFTER_MS = 3_600_000;
const RECHECK_EXHAUSTED_DAYS = 30;

export interface Topic {
  id: string;
  key: string;
  label: string;
  kind: SourceKind;
  value: string;
  group_name: string;
  starter: number;
  cursor: string | null;
  exhausted_at: string | null;
  target_count: number;
  article_total: number | null;
}

type TopicReference = Pick<Topic, 'key' | 'label' | 'kind' | 'value'>;

/** Strips a "Category:" prefix and normalises to Wikipedia's title form. */
export function normalizeCategory(input: string) {
  const name = input.normalize('NFC').replace(/^\s*category\s*:/i, '').replace(/[_\s]+/g, ' ').trim();
  if (name.length < 2 || name.length > 100 || /[#<>[\]|{}\u0000-\u001f]/.test(name)) {
    throw invalid('Category names must be 2-100 characters without # < > [ ] | { }');
  }
  return name[0].toUpperCase() + name.slice(1);
}

/**
 * Accepts a suggestion key ("starter:physics", "category:Roman law",
 * "search:black holes") or plain text. Plain text that names a starter topic
 * selects it; anything else becomes a search topic.
 */
export function parseTopic(input: unknown): TopicReference {
  if (typeof input !== 'string') throw invalid('Topics must be strings');
  const text = input.normalize('NFC').replace(/\s+/g, ' ').trim();
  if (/^category\s*:/i.test(text)) {
    const value = normalizeCategory(text);
    return { key: `category:${value}`, label: value, kind: 'category', value };
  }
  const slug = /^starter:(.*)$/i.exec(text)?.[1];
  const name = text.replace(/^search:/i, '').trim();
  const starter = STARTER_TOPICS.find((topic) => (
    slug !== undefined ? topic.slug === slug.toLowerCase() : name === text && topic.label.toLowerCase() === text.toLowerCase()
  ));
  if (starter) return { key: `starter:${starter.slug}`, label: starter.label, kind: 'articletopic', value: starter.value };
  if (slug !== undefined) throw invalid(`Unknown starter topic: ${slug.slice(0, 60)}`);
  if (name.length < 2 || name.length > 100 || /[\u0000-\u001f]/.test(name) || !plainSearch(name)) {
    throw invalid('Topics must be 2-100 characters and contain letters or numbers');
  }
  return { key: `search:${name.toLowerCase()}`, label: name, kind: 'search', value: name };
}

function findOrCreateTopic(reference: TopicReference) {
  db.query(`
    insert into topics (id, key, label, kind, value) values (?, ?, ?, ?, ?) on conflict (key) do nothing
  `).run(crypto.randomUUID(), reference.key, reference.label, reference.kind, reference.value);
  return db.query<Topic, [string]>('select * from topics where key = ?').get(reference.key)!;
}

// --- Ingestion ---------------------------------------------------------------------

function topicJobKey(topicId: string) {
  return `topic:${topicId}`;
}

function linkedCount(topicId: string) {
  return db.query<{ n: number }, [string]>(`
    select count(*) as n from topic_articles ta join content_items ci on ci.id = ta.content_item_id
    where ta.topic_id = ? and ${ELIGIBLE}
  `).get(topicId)!.n;
}

/** Queues ingestion until the topic holds `target` articles. */
function requestArticles(topic: Topic, target: number, priority: number) {
  if (topic.exhausted_at && topic.exhausted_at > toIsoTimestamp(new Date(Date.now() - RECHECK_EXHAUSTED_DAYS * 86_400_000))) return;
  db.query('update topics set target_count = max(target_count, ?), exhausted_at = null where id = ?').run(target, topic.id);
  if (linkedCount(topic.id) >= target) return;
  enqueueJob('ingest_topic', topicJobKey(topic.id), { topicId: topic.id }, priority);
}

registerJob('ingest_topic', async ({ topicId }: { topicId: string }, previous: { linked?: number; skipped?: number }) => {
  const topic = db.query<Topic, [string]>('select * from topics where id = ?').get(topicId);
  const wanted = topic && (topic.starter === 1 || db.query('select 1 from user_topics where topic_id = ? limit 1').get(topicId));
  if (!wanted) return { result: { ...previous, abandoned: true } };

  const step = await advanceSource({
    kind: topic.kind,
    value: topic.value,
    cursor: topic.cursor,
    isLinked: (id) => Boolean(db.query('select 1 from topic_articles where topic_id = ? and content_item_id = ?').get(topicId, id)),
    link: (id) => db.query('insert or ignore into topic_articles (topic_id, content_item_id) values (?, ?)').run(topicId, id),
    saveCursor: (cursor, exhausted) => db.query(`
      update topics set cursor = ?, exhausted_at = ? where id = ?
    `).run(cursor, exhausted ? nowIso() : null, topicId),
  });
  if (step.total !== null) db.query('update topics set article_total = ? where id = ?').run(step.total, topicId);

  const { target_count: target } = db.query<{ target_count: number }, [string]>('select target_count from topics where id = ?').get(topicId)!;
  return {
    again: !step.exhausted && linkedCount(topicId) < target,
    result: {
      linked: (previous.linked || 0) + step.linked,
      skipped: (previous.skipped || 0) + step.skipped,
      exists: step.exists,
    },
  };
});

/** Idempotent: adds missing starter topics and queues only those never filled. */
export function seedStarterTopics() {
  db.transaction(() => {
    for (const topic of STARTER_TOPICS) {
      db.query(`
        insert into topics (id, key, label, kind, value, group_name, starter) values (?, ?, ?, 'articletopic', ?, ?, 1)
        on conflict (key) do update set
          label = excluded.label, value = excluded.value, group_name = excluded.group_name, starter = 1
      `).run(crypto.randomUUID(), `starter:${topic.slug}`, topic.label, topic.value, topic.group);
    }
  })();
  if (env.starterSeedArticles === 0) return;
  for (const topic of db.query<Topic, []>('select * from topics where starter = 1 and target_count = 0').all()) {
    requestArticles(topic, env.starterSeedArticles, PRIORITY.starter);
  }
}

// --- Reader topics --------------------------------------------------------------------

/** Explicit choice counts as 1; feedback moves it between 0.2 and 2. */
export function topicWeight(learned: number) {
  return Math.max(0.2, Math.min(2, 1 + learned * 0.1));
}

export function ensureProfile(userId: string) {
  db.query('insert into user_profiles (user_id) values (?) on conflict (user_id) do nothing').run(userId);
}

type UserTopicRow = Topic & { learned: number };

function userTopicRows(userId: string) {
  return db.query<UserTopicRow, [string]>(`
    select t.*, ut.learned from user_topics ut join topics t on t.id = ut.topic_id
    where ut.user_id = ? order by ut.rowid
  `).all(userId);
}

export function getUserTopics(userId: string) {
  return userTopicRows(userId).map((topic) => ({
    id: topic.id, key: topic.key, label: topic.label, weight: topicWeight(topic.learned),
  }));
}

export type TopicStatus = 'queued' | 'filling' | 'retrying' | 'ready' | 'empty' | 'failed';

export function describeUserTopics(userId: string) {
  return userTopicRows(userId).map((topic) => {
    const articleCount = linkedCount(topic.id);
    const job = latestJob(topicJobKey(topic.id));
    const isActive = job?.status === 'queued' || job?.status === 'running';
    let status: TopicStatus = 'ready';
    if (isActive && job.last_error) status = 'retrying';
    else if (isActive) status = job.status === 'running' || articleCount > 0 ? 'filling' : 'queued';
    else if (articleCount === 0) status = job?.status === 'failed' ? 'failed' : 'empty';
    return {
      id: topic.id,
      key: topic.key,
      label: topic.label,
      starter: topic.starter === 1,
      weight: topicWeight(topic.learned),
      status,
      articleCount,
      targetCount: isActive ? topic.target_count : articleCount,
      nextAttemptAt: status === 'retrying' ? job!.run_at : null,
    };
  });
}

export function fillingStatus(userId: string) {
  const topics = describeUserTopics(userId);
  return {
    filling: topics.some((topic) => ['queued', 'filling', 'retrying'].includes(topic.status)),
    topics,
  };
}

function syncProfile(userId: string) {
  const labels = toJson(userTopicRows(userId).map((topic) => topic.label));
  db.query(`
    insert into user_profiles (user_id, onboarding_topics, explicit_interests, updated_at) values (?, ?, ?, ?)
    on conflict (user_id) do update set
      onboarding_topics = excluded.onboarding_topics, explicit_interests = excluded.explicit_interests,
      updated_at = excluded.updated_at
  `).run(userId, labels, labels, nowIso());
}

/** Replaces the reader's topics, keeping what was learned about the ones that stay. */
export function setUserTopics(userId: string, inputs: unknown, min: number, max: number) {
  if (!Array.isArray(inputs) || inputs.length > 100) throw invalid(`topics must be an array of ${min}-${max} topics`);
  const references = [...new Map(inputs.map(parseTopic).map((topic) => [topic.key, topic])).values()];
  if (references.length < min || references.length > max) throw invalid(`Choose ${min}-${max} different topics`);

  db.transaction(() => {
    const topics = references.map(findOrCreateTopic);
    db.query(`
      delete from user_topics where user_id = ? and topic_id not in (select value from json_each(?))
    `).run(userId, toJson(topics.map((topic) => topic.id)));
    for (const topic of topics) {
      db.query('insert into user_topics (user_id, topic_id) values (?, ?) on conflict do nothing').run(userId, topic.id);
      requestArticles(topic, env.topicInitialArticles, PRIORITY.reader);
    }
    syncProfile(userId);
  })();
}

export function addUserTopic(userId: string, input: unknown, max: number) {
  const current = userTopicRows(userId).map((topic) => topic.key);
  const reference = parseTopic(input);
  if (!current.includes(reference.key) && current.length >= max) {
    throw new ApiError(409, 'TOPIC_LIMIT', `You can follow at most ${max} topics`);
  }
  db.transaction(() => {
    const topic = findOrCreateTopic(reference);
    db.query('insert into user_topics (user_id, topic_id) values (?, ?) on conflict do nothing').run(userId, topic.id);
    requestArticles(topic, env.topicInitialArticles, PRIORITY.reader);
    syncProfile(userId);
  })();
}

export function removeUserTopic(userId: string, topicId: string) {
  return db.transaction(() => {
    const removed = db.query('delete from user_topics where user_id = ? and topic_id = ?').run(userId, topicId).changes > 0;
    if (removed) syncProfile(userId);
    return removed;
  })();
}

/** Tops up this reader's topics that are running out of articles for this feed session. */
export function refillUserTopics(userId: string, sessionId: string, lowWater: number) {
  const rows = db.query<Topic & { fresh: number; held: number }, [string, string, string]>(`
    select t.*,
      count(ci.id) as held,
      count(ci.id) filter (where s.content_item_id is null and i.content_item_id is null) as fresh
    from user_topics ut
    join topics t on t.id = ut.topic_id
    left join topic_articles ta on ta.topic_id = t.id
    left join content_items ci on ci.id = ta.content_item_id and ${ELIGIBLE}
    left join user_article_states s on s.content_item_id = ci.id and s.user_id = ?
    left join feed_session_items i on i.content_item_id = ci.id and i.session_id = ?
    where ut.user_id = ?
    group by t.id
  `).all(userId, sessionId, userId);
  for (const row of rows) {
    if (row.fresh >= lowWater) continue;
    const job = latestJob(topicJobKey(row.id));
    if (job?.status === 'queued' || job?.status === 'running') continue;
    if (job?.status === 'failed' && Date.parse(job.updated_at) > Date.now() - RETRY_FAILED_AFTER_MS) continue;
    requestArticles(row, Math.max(row.held + REFILL_STEP, env.topicInitialArticles), PRIORITY.refill);
  }
}

// --- Discovery ----------------------------------------------------------------------------

export function listStarterTopics() {
  return db.query<{ key: string; label: string; group: string; articleCount: number | null }, []>(`
    select key, label, group_name as "group", article_total as articleCount from topics where starter = 1 order by rowid
  `).all();
}

export async function searchTopics(text: string) {
  const needle = text.toLowerCase();
  const starters = listStarterTopics()
    .filter((topic) => topic.label.toLowerCase().includes(needle))
    .map((topic) => ({ key: topic.key, label: topic.label, type: 'starter' as const, articleCount: topic.articleCount, subcategoryCount: null as number | null }));

  let upstream: UpstreamSuggestions;
  try {
    upstream = await cached(`topic-search:v1:${needle}`, 86_400, () => suggestTopics(text));
  } catch (error) {
    if (!(error instanceof UpstreamError)) throw error;
    logger.warn('Topic search is degraded', { message: error.message });
    return { suggestions: starters, partial: true };
  }
  return {
    suggestions: [
      ...starters,
      ...upstream.categories
        .sort((a, b) => Number(b.name.toLowerCase() === needle) - Number(a.name.toLowerCase() === needle))
        .map((category) => ({
          key: `category:${category.name}`, label: category.name, type: 'category' as const,
          articleCount: category.articleCount as number | null, subcategoryCount: category.subcategoryCount as number | null,
        })),
      ...(upstream.searchHits > 0
        ? [{ key: `search:${text}`, label: text, type: 'search' as const, articleCount: upstream.searchHits as number | null, subcategoryCount: null }]
        : []),
    ],
    partial: false,
  };
}

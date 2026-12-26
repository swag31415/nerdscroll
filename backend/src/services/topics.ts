import { env } from '../config';
import { db, nowIso, toIsoTimestamp, toJson } from '../utils/db';
import { invalid } from '../utils/http';
import { cached } from '../utils/redis';
import { logger } from '../utils/logger';
import { addSkips, advanceSource, ELIGIBLE, type SkipCounts } from './ingestion';
import { enqueueJob, latestJob, PRIORITY, registerJob, type Job } from './jobs';
import { STARTER_TOPICS } from './starterTopics';
import { suggestTopics, plainSearch, UpstreamError, type SourceKind, type UpstreamSuggestions } from './wikipedia';

const STARTER_STEP = 20;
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
  skipped: string;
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

export function findOrCreateTopic(reference: TopicReference) {
  db.query(`
    insert into topics (id, key, label, kind, value) values (?, ?, ?, ?, ?) on conflict (key) do nothing
  `).run(crypto.randomUUID(), reference.key, reference.label, reference.kind, reference.value);
  return db.query<Topic, [string]>('select * from topics where key = ?').get(reference.key)!;
}

// --- Ingestion ---------------------------------------------------------------------

function topicJobKey(topicId: string) {
  return `topic:${topicId}`;
}

export function linkedCount(topicId: string) {
  return db.query<{ n: number }, [string]>(`
    select count(*) as n from topic_articles ta join content_items ci on ci.id = ta.content_item_id
    where ta.topic_id = ? and ${ELIGIBLE}
  `).get(topicId)!.n;
}

/** Queues ingestion until the topic holds `target` articles. */
export function requestArticles(topic: Topic, target: number, priority: number) {
  if (topic.exhausted_at && topic.exhausted_at > toIsoTimestamp(new Date(Date.now() - RECHECK_EXHAUSTED_DAYS * 86_400_000))) return;
  db.query('update topics set target_count = max(target_count, ?), exhausted_at = null where id = ?').run(target, topic.id);
  if (linkedCount(topic.id) >= target) return;
  enqueueJob('ingest_topic', topicJobKey(topic.id), { topicId: topic.id }, priority);
}

/** Like requestArticles, but leaves busy topics alone and rests failed ones for an hour. */
export function topUp(topic: Topic, target: number, priority: number) {
  const job = latestJob(topicJobKey(topic.id));
  if (job?.status === 'queued' || job?.status === 'running') return;
  if (job?.status === 'failed' && Date.parse(job.updated_at) > Date.now() - RETRY_FAILED_AFTER_MS) return;
  requestArticles(topic, target, priority);
}

registerJob('ingest_topic', async ({ topicId }: { topicId: string }, previous: { linked?: number; skipped?: SkipCounts }) => {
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
  db.query('update topics set article_total = coalesce(?, article_total), skipped = ? where id = ?')
    .run(step.total, toJson(addSkips(JSON.parse(topic.skipped), step.skipped)), topicId);

  const { target_count: target } = db.query<{ target_count: number }, [string]>('select target_count from topics where id = ?').get(topicId)!;
  return {
    again: !step.exhausted && linkedCount(topicId) < target,
    result: {
      linked: (previous.linked || 0) + step.linked,
      skipped: addSkips(previous.skipped || {}, step.skipped),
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

export type TopicStatus = 'queued' | 'filling' | 'retrying' | 'ready' | 'empty' | 'failed';

export function restockStatus(topicId: string, articleCount: number): { status: TopicStatus; isActive: boolean; job: Job | null } {
  const job = latestJob(topicJobKey(topicId));
  const isActive = job?.status === 'queued' || job?.status === 'running';
  let status: TopicStatus = 'ready';
  if (isActive && job!.last_error) status = 'retrying';
  else if (isActive) status = job!.status === 'running' || articleCount > 0 ? 'filling' : 'queued';
  else if (articleCount === 0) status = job?.status === 'failed' ? 'failed' : 'empty';
  return { status, isActive, job };
}

/** Restocks every starter deck alike, so the refill does not show whose reading caused it. */
export function topUpStarterTopics() {
  for (const topic of db.query<Topic, []>('select * from topics where starter = 1').all()) {
    topUp(topic, linkedCount(topic.id) + STARTER_STEP, PRIORITY.starter);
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

import { env } from '../config';
import { db, nowIso } from '../utils/db';
import { ApiError } from '../utils/http';
import { addSkips, advanceSource, ingestArticle, type SkipCounts } from './ingestion';
import { enqueueJob, getJob, latestJob, PRIORITY, registerJob, toPublicJob } from './jobs';
import { normalizeCategory } from './topics';
import { categoryExists, lookupArticle } from './wikipedia';

type CollectionRow = { id: string; name: string; description: string; active: number };

const notFound = () => new ApiError(404, 'COLLECTION_NOT_FOUND', 'Collection not found');

function toCollection<T extends { active: number }>(row: T) {
  return { ...row, active: row.active === 1 };
}

export function createCollection(input: { name: string; description: string; createdBy: string }) {
  const row = db.query<CollectionRow, [string, string, string, string, string]>(`
    insert into seed_collections (id, name, description, active, created_by, created_at) values (?, ?, ?, 1, ?, ?)
    on conflict (name) do nothing
    returning id, name, description, active
  `).get(crypto.randomUUID(), input.name, input.description, input.createdBy, nowIso());
  if (!row) throw new ApiError(409, 'COLLECTION_NAME_TAKEN', 'A collection with this name already exists');
  return toCollection(row);
}

export function listCollections() {
  return db.query<CollectionRow & { item_count: number }, []>(`
    select c.id, c.name, c.description, c.active, count(i.id) as item_count
    from seed_collections c left join seed_collection_items i on i.collection_id = c.id
    group by c.id order by c.created_at desc
  `).all().map(toCollection);
}

export function setCollectionPublished(id: string, active: boolean) {
  const row = db.query<{ id: string; active: number }, [number, string]>(`
    update seed_collections set active = ? where id = ? returning id, active
  `).get(active ? 1 : 0, id);
  if (!row) throw notFound();
  return toCollection(row);
}

function linkArticle(collectionId: string, articleId: string, seedType: 'article' | 'category', seedValue: string, createdBy: string) {
  const now = nowIso();
  db.query(`
    insert into seed_collection_items (
      id, collection_id, content_item_id, seed_type, seed_value, seed_label, created_by, created_at, updated_at
    ) values (?, ?, ?, ?, ?, ?, ?, ?, ?) on conflict do nothing
  `).run(crypto.randomUUID(), collectionId, articleId, seedType, seedValue, seedValue, createdBy, now, now);
}

/** Checks the seed with Wikipedia, then queues the ingestion itself. */
export async function queueSeed(input: { collectionId: string; seedType: 'article' | 'category'; seedValue: string; createdBy: string }) {
  if (!db.query('select 1 from seed_collections where id = ?').get(input.collectionId)) throw notFound();

  let jobId: string;
  if (input.seedType === 'article') {
    const article = await lookupArticle(input.seedValue);
    if (!article) throw new ApiError(404, 'ARTICLE_NOT_FOUND', 'Wikipedia has no such article');
    const { id: articleId, title } = article;
    jobId = enqueueJob(
      'ingest_collection_article', `collection:${input.collectionId}:article:${articleId}`,
      { collectionId: input.collectionId, articleId, title, createdBy: input.createdBy }, PRIORITY.collection,
    );
  } else {
    const category = normalizeCategory(input.seedValue);
    if (!(await categoryExists(category))) throw new ApiError(404, 'CATEGORY_NOT_FOUND', 'Wikipedia has no such category, or it is empty');
    db.query(`
      insert into collection_sources (collection_id, category, created_by) values (?, ?, ?) on conflict do nothing
    `).run(input.collectionId, category, input.createdBy);
    jobId = queueCategory(input.collectionId, category, env.categorySeedFetchLimit, PRIORITY.collection);
  }
  return toPublicJob(getJob(jobId)!);
}

function categoryJobKey(collectionId: string, category: string) {
  return `collection:${collectionId}:category:${category}`;
}

function queueCategory(collectionId: string, category: string, wanted: number, priority: number) {
  return enqueueJob('ingest_collection_category', categoryJobKey(collectionId, category), { collectionId, category, wanted }, priority);
}

registerJob('ingest_collection_article', async (payload: { collectionId: string; articleId: string; title: string; createdBy: string }) => {
  if (!db.query('select 1 from seed_collections where id = ?').get(payload.collectionId)) return { result: { linked: 0 } };
  const skipped = await ingestArticle(payload.articleId, () => (
    linkArticle(payload.collectionId, payload.articleId, 'article', payload.title, payload.createdBy)
  ));
  return { result: { linked: skipped ? 0 : 1, skipped: skipped ?? {} } };
});

registerJob('ingest_collection_category', async (
  { collectionId, category, wanted }: { collectionId: string; category: string; wanted: number },
  previous: { linked?: number; skipped?: SkipCounts },
) => {
  const source = db.query<{ cursor: string | null; created_by: string }, [string, string]>(`
    select cursor, created_by from collection_sources where collection_id = ? and category = ?
  `).get(collectionId, category);
  if (!source) return { result: { ...previous, abandoned: true } };

  const step = await advanceSource({
    kind: 'category',
    value: category,
    cursor: source.cursor,
    isLinked: (id) => Boolean(db.query('select 1 from seed_collection_items where collection_id = ? and content_item_id = ?').get(collectionId, id)),
    link: (id) => linkArticle(collectionId, id, 'category', category, source.created_by),
    saveCursor: (cursor, exhausted) => db.query(`
      update collection_sources set cursor = ?, exhausted_at = ? where collection_id = ? and category = ?
    `).run(cursor, exhausted ? nowIso() : null, collectionId, category),
  });
  const linked = (previous.linked || 0) + step.linked;
  return {
    again: !step.exhausted && linked < wanted,
    result: { linked, skipped: addSkips(previous.skipped || {}, step.skipped), exhausted: step.exhausted },
  };
});

/** Tops up active category collections for a reader who is running out. */
export function refillCollections() {
  const sources = db.query<{ collection_id: string; category: string }, []>(`
    select cs.collection_id, cs.category from collection_sources cs
    join seed_collections sc on sc.id = cs.collection_id
    where sc.active = 1 and cs.exhausted_at is null
  `).all();
  for (const { collection_id: collectionId, category } of sources) {
    const job = latestJob(categoryJobKey(collectionId, category));
    // Failed sources wait for an admin retry; busy ones are already on it.
    if (!job || job.status === 'done') queueCategory(collectionId, category, env.categorySeedFetchLimit, PRIORITY.refill);
  }
}

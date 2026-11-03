import { env } from '../config';
import type { ContentRecord } from '../types';
import { db, nowIso, toJson } from '../utils/db';
import { parseJsonValue } from '../utils/json';
import { fetchAndCacheArticleBatch, fetchCategoryArticles, fetchWithRetry } from './wikipedia';
import { redis } from '../utils/redis';

const STOP_WORDS = new Set([
  'about', 'after', 'also', 'among', 'been', 'being', 'from', 'into', 'over', 'that', 'their',
  'there', 'these', 'this', 'those', 'were', 'which', 'with', 'within', 'would', 'have', 'such',
  'than', 'then', 'they', 'them', 'when', 'where', 'while', 'whose', 'your', 'history', 'article',
]);

function normalizeToken(token: string) {
  return token.trim().toLowerCase();
}

export function extractKeywords(summary: string) {
  const counts = new Map<string, number>();

  for (const rawToken of summary.split(/[^a-zA-Z]+/)) {
    const token = normalizeToken(rawToken);
    if (token.length < 4 || STOP_WORDS.has(token)) {
      continue;
    }
    counts.set(token, (counts.get(token) || 0) + 1);
  }

  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 10)
    .map(([token]) => token);
}

function qualityFlagsForArticle(article: {
  title: string;
  summary: string;
  thumbnail: string;
}) {
  const flags: string[] = [];
  if (!article.summary || article.summary.length < 80) {
    flags.push('thin-summary');
  }
  if (!article.thumbnail) {
    flags.push('missing-thumbnail');
  }
  if (article.title.includes('(disambiguation)') || article.title.startsWith('List of')) {
    flags.push('low-signal-title');
  }
  return flags;
}

function qualityScoreForArticle(article: {
  summary: string;
  thumbnail: string;
  qualityFlags: string[];
}) {
  let score = Math.min(article.summary.length / 240, 1);
  if (article.thumbnail) {
    score += 0.2;
  }
  score -= article.qualityFlags.length * 0.15;
  return Math.max(0, Math.min(score, 1));
}

async function resolveArticleTitle(seedValue: string) {
  const title = seedValue.includes('/wiki/')
    ? decodeURIComponent(seedValue.split('/wiki/')[1].replace(/_/g, ' '))
    : seedValue.trim();

  const url = new URL('https://en.wikipedia.org/w/api.php');
  url.searchParams.set('action', 'query');
  url.searchParams.set('titles', title);
  url.searchParams.set('prop', 'info');
  url.searchParams.set('inprop', 'url');
  url.searchParams.set('format', 'json');

  const response = await fetchWithRetry(url.toString());
  const data = await response.json();
  const page = Object.values(data.query?.pages || {})[0] as any;
  if (!page || page.missing) {
    throw new Error('ARTICLE_NOT_FOUND');
  }

  return {
    pageId: String(page.pageid),
    title: page.title as string,
  };
}

async function hydrateContentFromCache(pageIds: string[]) {
  if (pageIds.length === 0) {
    return [] as Array<{
      id: string;
      title: string;
      summary: string;
      thumbnail: string;
      categories: string[];
      canonicalUrl: string;
    }>;
  }

  await fetchAndCacheArticleBatch(pageIds);

  const rows = await Promise.all(
    pageIds.map(async (pageId) => {
      const article = await redis.hgetall(`article:${pageId}`);
      if (!article.id || !article.title) {
        return null;
      }

      return {
        id: article.id,
        title: article.title,
        summary: article.extract || '',
        thumbnail: article.thumb || '',
        categories: JSON.parse(article.categories || '[]') as string[],
        canonicalUrl: `https://en.wikipedia.org/?curid=${article.id}`,
      };
    }),
  );

  return rows.filter(Boolean) as Array<{
    id: string;
    title: string;
    summary: string;
    thumbnail: string;
    categories: string[];
    canonicalUrl: string;
  }>;
}

function upsertContentItem(
  content: {
    pageId: string;
    title: string;
    summary: string;
    thumbnail: string;
    categories: string[];
    collectionName: string;
  },
) {
  const qualityFlags = qualityFlagsForArticle(content);
  const qualityScore = qualityScoreForArticle({
    summary: content.summary,
    thumbnail: content.thumbnail,
    qualityFlags,
  });
  const keywords = extractKeywords(content.summary);
  const topics = [...new Set(content.categories.map((category) => normalizeToken(category)))].slice(0, 20);
  const now = nowIso();

  db.query(`
    insert into content_items (
      id,
      wikipedia_page_id,
      title,
      canonical_url,
      summary,
      thumbnail,
      quality_flags,
      quality_score,
      fetched_at,
      last_refreshed_at
    )
    values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    on conflict (id) do update set
      title = excluded.title,
      canonical_url = excluded.canonical_url,
      summary = excluded.summary,
      thumbnail = excluded.thumbnail,
      quality_flags = excluded.quality_flags,
      quality_score = excluded.quality_score,
      last_refreshed_at = excluded.last_refreshed_at
  `).run(
    content.pageId,
    Number.parseInt(content.pageId, 10),
    content.title,
    `https://en.wikipedia.org/?curid=${content.pageId}`,
    content.summary,
    content.thumbnail,
    toJson(qualityFlags),
    qualityScore,
    now,
    now,
  );

  // Postgres used `jsonb || jsonb`; concatenate the two arrays element-wise instead.
  db.query(`
    insert into content_features (
      content_item_id,
      topics,
      keywords,
      collections,
      recency_score,
      quality_score,
      updated_at
    )
    values (?, ?, ?, ?, ?, ?, ?)
    on conflict (content_item_id) do update set
      topics = excluded.topics,
      keywords = excluded.keywords,
      collections = (
        select json_group_array(value)
        from (
          select value from json_each(content_features.collections)
          union all
          select value from json_each(excluded.collections)
        )
      ),
      recency_score = excluded.recency_score,
      quality_score = excluded.quality_score,
      updated_at = excluded.updated_at
  `).run(
    content.pageId,
    toJson(topics),
    toJson(keywords),
    toJson([content.collectionName]),
    1,
    qualityScore,
    now,
  );
}

type CollectionRow = {
  id: string;
  name: string;
  description: string;
  active: number;
};

function toCollection<T extends { active: number }>(row: T) {
  return { ...row, active: row.active === 1 };
}

export async function createCollection(input: {
  name: string;
  description?: string;
  createdBy: string;
}) {
  const id = crypto.randomUUID();
  const row = db.query<CollectionRow, [string, string, string, string, string]>(`
    insert into seed_collections (id, name, description, active, created_by, created_at)
    values (?, ?, ?, 1, ?, ?)
    returning id, name, description, active
  `).get(id, input.name.trim(), input.description?.trim() || '', input.createdBy, nowIso());

  return toCollection(row!);
}

export async function listCollections() {
  return db.query<CollectionRow & { item_count: number }, []>(`
    select
      c.id,
      c.name,
      c.description,
      c.active,
      count(i.id) as item_count
    from seed_collections c
    left join seed_collection_items i on i.collection_id = c.id
    group by c.id
    order by c.created_at desc
  `).all().map(toCollection);
}

export async function setCollectionPublished(collectionId: string, active: boolean) {
  const row = db.query<{
    id: string;
    active: number;
  }, [number, string]>(`
    update seed_collections
    set active = ?
    where id = ?
    returning id, active
  `).get(active ? 1 : 0, collectionId);

  if (!row) {
    throw new Error('COLLECTION_NOT_FOUND');
  }

  return toCollection(row);
}

export async function ingestSeed(input: {
  collectionId: string;
  seedType: 'article' | 'category';
  seedValue: string;
  createdBy: string;
}) {
  const collection = db.query<{ name: string }, [string]>(`
    select name from seed_collections where id = ? limit 1
  `).get(input.collectionId);
  if (!collection) {
    throw new Error('COLLECTION_NOT_FOUND');
  }

  const collectionName = collection.name;

  let pageIds: string[] = [];
  let seedLabel = input.seedValue;
  if (input.seedType === 'article') {
    const article = await resolveArticleTitle(input.seedValue);
    pageIds = [article.pageId];
    seedLabel = article.title;
  } else {
    pageIds = await fetchCategoryArticles(input.seedValue, env.categorySeedFetchLimit);
  }

  const hydrated = await hydrateContentFromCache(pageIds);

  db.transaction(() => {
    for (const article of hydrated) {
      upsertContentItem({
        pageId: article.id,
        title: article.title,
        summary: article.summary,
        thumbnail: article.thumbnail,
        categories: article.categories,
        collectionName,
      });

      const now = nowIso();
      db.query(`
        insert into seed_collection_items (
          id,
          collection_id,
          content_item_id,
          seed_type,
          seed_value,
          seed_label,
          created_by,
          created_at,
          updated_at
        )
        values (?, ?, ?, ?, ?, ?, ?, ?, ?)
        on conflict do nothing
      `).run(
        crypto.randomUUID(),
        input.collectionId,
        article.id,
        input.seedType,
        input.seedValue.trim(),
        seedLabel,
        input.createdBy,
        now,
        now,
      );
    }
  })();

  return {
    count: hydrated.length,
    items: hydrated.map((article) => ({
      id: article.id,
      title: article.title,
      canonicalUrl: article.canonicalUrl,
    })),
  };
}

type CategoryRefillSeed = {
  collection_id: string;
  collection_name: string;
  seed_value: string;
  created_by: string;
};

/**
 * Refill an active category-backed collection only after a reader has run out
 * of unseen items. Article-only collections are deliberately not expanded:
 * curation remains explicit for those seeds.
 */
export async function refillCategoryCollections(targetCount: number, knownEligibleIds: Set<string>) {
  const seeds = db.query<CategoryRefillSeed, []>(`
    select distinct
      sci.collection_id,
      sc.name as collection_name,
      sci.seed_value,
      sci.created_by
    from seed_collection_items sci
    join seed_collections sc on sc.id = sci.collection_id
    where sc.active = 1 and sci.seed_type = 'category'
    order by sci.created_at asc
  `).all();

  if (seeds.length === 0) {
    return { attempted: false, added: 0, pending: false };
  }

  const lockKey = 'nerdscroll:category-refill-lock';
  const lockToken = crypto.randomUUID();
  const acquired = await redis.set(lockKey, lockToken, 'EX', 60, 'NX');
  if (acquired !== 'OK') {
    return { attempted: true, added: 0, pending: true };
  }

  try {

  let added = 0;
  for (const seed of seeds) {
    if (added >= targetCount) break;
    const pageIds = await fetchCategoryArticles(
      seed.seed_value,
      Math.min(env.categorySeedFetchLimit, targetCount - added),
      `collection:${seed.collection_id}:${seed.seed_value}`,
    );
    const hydrated = await hydrateContentFromCache(pageIds);

    db.transaction(() => {
      for (const article of hydrated) {
        upsertContentItem({
          pageId: article.id,
          title: article.title,
          summary: article.summary,
          thumbnail: article.thumbnail,
          categories: article.categories,
          collectionName: seed.collection_name,
        });
        const link = db.query(`
          insert into seed_collection_items (
            id, collection_id, content_item_id, seed_type, seed_value,
            seed_label, created_by, created_at, updated_at
          ) values (?, ?, ?, 'category', ?, ?, ?, ?, ?)
          on conflict do nothing
        `).run(
          crypto.randomUUID(),
          seed.collection_id,
          article.id,
          seed.seed_value,
          seed.seed_value,
          seed.created_by,
          nowIso(),
          nowIso(),
        );
        // A title that was already eligible cannot replenish this reader's
        // inventory, even if it is newly linked to this collection.
        if (link.changes > 0 && !knownEligibleIds.has(article.id)) {
          added += 1;
        }
      }
    })();
  }

  return { attempted: seeds.length > 0, added, pending: false };
  } finally {
    await redis.eval(
      "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) end return 0",
      1,
      lockKey,
      lockToken,
    );
  }
}

export async function getEligibleContent() {
  return db.query<{
    id: string;
    title: string;
    canonical_url: string;
    summary: string;
    thumbnail: string;
    quality_score: number;
    topics: string;
    keywords: string;
    collections: string;
  }, []>(`
    select
      ci.id,
      ci.title,
      ci.canonical_url,
      ci.summary,
      ci.thumbnail,
      ci.quality_score,
      coalesce(cf.topics, '[]') as topics,
      coalesce(cf.keywords, '[]') as keywords,
      coalesce(cf.collections, '[]') as collections
    from content_items ci
    join content_features cf on cf.content_item_id = ci.id
    where ci.is_published = 1
      and exists (
        select 1
        from seed_collection_items sci
        join seed_collections sc on sc.id = sci.collection_id
        where sci.content_item_id = ci.id
          and sc.active = 1
      )
    order by ci.last_refreshed_at desc
  `).all();
}

export function toContentRecord(row: Awaited<ReturnType<typeof getEligibleContent>>[number]): ContentRecord {
  return {
    id: row.id,
    title: row.title,
    canonicalUrl: row.canonical_url,
    summary: row.summary,
    thumbnail: row.thumbnail,
    qualityScore: row.quality_score,
    topics: parseJsonValue<string[]>(row.topics, []),
    keywords: parseJsonValue<string[]>(row.keywords, []),
    collections: parseJsonValue<string[]>(row.collections, []),
  };
}

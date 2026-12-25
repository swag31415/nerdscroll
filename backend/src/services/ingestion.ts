import { env } from '../config';
import { db, nowIso, toIsoTimestamp, toJson } from '../utils/db';
import {
  BATCH_SIZE, fetchArticles, fetchImageLicences, fetchMonthlyViews, fetchSourceBatch,
  type ArticleDetails, type ImageLicence, type SourceKind,
} from './wikipedia';

const MIN_SUMMARY_LENGTH = 40;
const MIN_PERCENTILE_POPULATION = 20;
const VIEWS_REFRESH_DAYS = 30;
const MAX_BATCHES_PER_STEP = 4;

/** Articles that may appear in feeds. Rows with no summary wait for repair. */
export const ELIGIBLE = `ci.is_published = 1 and ci.summary <> ''`;

const STOP_WORDS = new Set([
  'about', 'after', 'also', 'among', 'been', 'being', 'from', 'into', 'over', 'that', 'their',
  'there', 'these', 'this', 'those', 'were', 'which', 'with', 'within', 'would', 'have', 'such',
  'than', 'then', 'they', 'them', 'when', 'where', 'while', 'whose', 'your', 'history', 'article',
]);

export function extractKeywords(summary: string) {
  const counts = new Map<string, number>();
  for (const token of summary.toLowerCase().split(/[^\p{L}]+/u)) {
    if (token.length >= 4 && !STOP_WORDS.has(token)) counts.set(token, (counts.get(token) || 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 10)
    .map(([token]) => token);
}

function quality(article: ArticleDetails, hasImage: boolean) {
  const flags = [
    ...(article.summary.length < 80 ? ['thin-summary'] : []),
    ...(hasImage ? [] : ['missing-thumbnail']),
  ];
  const score = Math.min(article.summary.length / 240, 1) + (hasImage ? 0.2 : 0) - flags.length * 0.15;
  return { flags, score: Math.max(0, Math.min(score, 1)) };
}

export function isUsable(article: ArticleDetails) {
  return !article.missing && !article.disambiguation && article.summary.length >= MIN_SUMMARY_LENGTH;
}

function saveArticle(article: ArticleDetails, licence: ImageLicence | undefined) {
  // Without a known licence there is nothing valid to credit, so no image.
  const image = licence && article.thumbnail ? licence : null;
  const { flags, score } = quality(article, image !== null);
  const now = nowIso();
  db.query(`
    insert into content_items (
      id, wikipedia_page_id, title, canonical_url, summary, thumbnail, quality_flags, quality_score,
      fetched_at, last_refreshed_at, details_checked_at, image_file, image_width, image_height,
      image_license, image_license_url, image_artist, image_credit, image_source_url
    ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    on conflict (id) do update set
      title = excluded.title, canonical_url = excluded.canonical_url, summary = excluded.summary,
      thumbnail = excluded.thumbnail, quality_flags = excluded.quality_flags, quality_score = excluded.quality_score,
      last_refreshed_at = excluded.last_refreshed_at, details_checked_at = excluded.details_checked_at,
      image_file = excluded.image_file, image_width = excluded.image_width, image_height = excluded.image_height,
      image_license = excluded.image_license, image_license_url = excluded.image_license_url,
      image_artist = excluded.image_artist, image_credit = excluded.image_credit,
      image_source_url = excluded.image_source_url
  `).run(
    article.id, Number(article.id), article.title, article.url, article.summary, image ? article.thumbnail : '',
    toJson(flags), score, now, now, now, image ? article.imageFile : '',
    image ? article.thumbnailWidth : null, image ? article.thumbnailHeight : null,
    image?.license || '', image?.licenseUrl || '', image?.artist || '', image?.credit || '', image?.sourceUrl || '',
  );
  const topics = [...new Set(article.categories.map((name) => name.trim().toLowerCase()))].slice(0, 20);
  db.query(`
    insert into content_features (content_item_id, topics, keywords, recency_score, quality_score, updated_at)
    values (?, ?, ?, 1, ?, ?)
    on conflict (content_item_id) do update set
      topics = excluded.topics, keywords = excluded.keywords,
      quality_score = excluded.quality_score, updated_at = excluded.updated_at
  `).run(article.id, toJson(topics), toJson(extractKeywords(article.summary)), score, now);
}

/** Fetches articles that are not stored yet. Returns the usable ids, in order. */
async function prepareArticles(ids: string[]) {
  const stored = new Set(db.query<{ id: string }, [string]>(`
    select ci.id from content_items ci
    where ci.id in (select value from json_each(?)) and ${ELIGIBLE} and ci.details_checked_at is not null
  `).all(toJson(ids)).map((row) => row.id));
  const articles = (await fetchArticles(ids.filter((id) => !stored.has(id)))).filter(isUsable);
  const licences = await fetchImageLicences(articles.map((article) => article.imageFile));
  return {
    save: () => articles.forEach((article) => saveArticle(article, licences.get(article.imageFile))),
    usable: ids.filter((id) => stored.has(id) || articles.some((article) => article.id === id)),
  };
}

export interface SourceStep {
  linked: number;
  skipped: number;
  total: number | null;
  exists: boolean;
  exhausted: boolean;
}

/**
 * Advances a source until it yields at least one new article. Articles, links
 * and the cursor commit together, so a crash repeats a batch but never skips one.
 */
export async function advanceSource(input: {
  kind: SourceKind;
  value: string;
  cursor: string | null;
  isLinked: (id: string) => boolean;
  link: (id: string) => void;
  saveCursor: (cursor: string | null, exhausted: boolean) => void;
}): Promise<SourceStep> {
  const step: SourceStep = { linked: 0, skipped: 0, total: null, exists: true, exhausted: false };
  let cursor = input.cursor;
  for (let batch = 0; batch < MAX_BATCHES_PER_STEP && step.linked === 0 && !step.exhausted; batch += 1) {
    const page = await fetchSourceBatch(input.kind, input.value, cursor);
    const ids = page.ids.filter((id) => !input.isLinked(id));
    const { save, usable } = await prepareArticles(ids);
    cursor = page.nextCursor;
    step.total ??= page.total;
    step.exists = page.exists;
    step.exhausted = cursor === null;
    step.skipped += ids.length - usable.length;
    db.transaction(() => {
      save();
      for (const id of usable) input.link(id);
      input.saveCursor(cursor, step.exhausted);
    })();
    step.linked += usable.length;
  }
  return step;
}

export async function ingestArticle(id: string, link: () => void) {
  const { save, usable } = await prepareArticles([id]);
  if (usable.length === 0) return false;
  db.transaction(() => {
    save();
    link();
  })();
  return true;
}

// --- Repair and refresh --------------------------------------------------------

function daysAgo(days: number) {
  return toIsoTimestamp(new Date(Date.now() - days * 86_400_000));
}

function dueForRefresh() {
  return db.query<{ id: string }, [string]>(`
    select id from content_items
    where source_type = 'wikipedia' and is_published = 1 and wikipedia_page_id is not null
      and (details_checked_at is null or details_checked_at < ?)
    order by details_checked_at limit ${BATCH_SIZE}
  `).all(daysAgo(env.contentRefreshDays)).map((row) => row.id);
}

export function refreshIsDue() {
  return dueForRefresh().length > 0;
}

/** Repairs rows from the old ingester and keeps stored articles current. */
export async function refreshArticles() {
  const ids = dueForRefresh();
  if (ids.length === 0) return { again: false, result: { refreshed: 0 } };
  const articles = await fetchArticles(ids);
  const licences = await fetchImageLicences(articles.filter(isUsable).map((article) => article.imageFile));
  const byId = new Map(articles.map((article) => [article.id, article]));
  let refreshed = 0;
  db.transaction(() => {
    for (const id of ids) {
      const article = byId.get(id);
      if (article && isUsable(article)) {
        saveArticle(article, licences.get(article.imageFile));
        refreshed += 1;
        continue;
      }
      // Keep any stored summary. Unpublish pages that no longer exist.
      db.query(`
        update content_items set details_checked_at = ?, is_published = case when ? then 0 else is_published end where id = ?
      `).run(nowIso(), !article || article.missing ? 1 : 0, id);
    }
  })();
  return { again: refreshIsDue(), result: { refreshed } };
}

// --- Popularity ------------------------------------------------------------------

function dueForViews() {
  return db.query<{ id: string }, [string]>(`
    select ci.id from content_items ci
    where ${ELIGIBLE} and ci.wikipedia_page_id is not null and (ci.views_checked_at is null or ci.views_checked_at < ?)
    order by ci.views_checked_at limit ${BATCH_SIZE}
  `).all(daysAgo(VIEWS_REFRESH_DAYS)).map((row) => row.id);
}

export function viewsAreDue() {
  return dueForViews().length > 0;
}

/**
 * Percentile rank (0-100, ties share the midpoint) of 30-day reader views among
 * feed-eligible articles in this library that have view data. It is not a rank
 * across all of Wikipedia. Articles without data, and libraries with fewer than
 * 20 counted articles, get null.
 */
export function recomputePercentiles() {
  db.transaction(() => {
    db.run('update content_items set popularity_percentile = null where popularity_percentile is not null');
    db.run(`
      update content_items set popularity_percentile = round(100.0 * (ranked.below + ranked.ties / 2.0) / ranked.total, 2)
      from (
        select ci.id, rank() over (order by ci.monthly_views) - 1 as below,
          count(*) over (partition by ci.monthly_views) as ties, count(*) over () as total
        from content_items ci where ${ELIGIBLE} and ci.monthly_views is not null
      ) ranked
      where ranked.id = content_items.id and ranked.total >= ${MIN_PERCENTILE_POPULATION}
    `);
  })();
}

export async function refreshViews() {
  const ids = dueForViews();
  if (ids.length > 0) {
    const views = await fetchMonthlyViews(ids);
    const now = nowIso();
    db.transaction(() => {
      for (const id of ids) {
        db.query('update content_items set monthly_views = ?, views_checked_at = ? where id = ?').run(views.get(id) ?? null, now, id);
      }
    })();
  }
  recomputePercentiles();
  return { again: viewsAreDue(), result: { checked: ids.length } };
}

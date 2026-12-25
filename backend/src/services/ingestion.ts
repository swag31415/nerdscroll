import { env } from '../config';
import { db, nowIso, toIsoTimestamp, toJson } from '../utils/db';
import {
  BATCH_SIZE, fetchArticles, fetchImageLicences, fetchMonthlyViews, fetchSourceBatch,
  type ArticleDetails, type ImageLicence, type SourceKind,
} from './wikipedia';

const MIN_SUMMARY_LENGTH = 80;
const MIN_BODY_BYTES = 4_000;
const MIN_RATED_STUB_BYTES = 8_000; // Stub ratings are often out of date, so length can overrule them.
const VIEWS_REFRESH_DAYS = 30;
const MAX_BATCHES_PER_STEP = 4;

/** Articles that may appear in feeds. Rows with no summary wait for repair. */
export const ELIGIBLE = `ci.is_published = 1 and ci.summary <> '' and ci.skip_reason = ''`;

export type SkipReason = 'missing' | 'disambiguation' | 'no_summary' | 'stub';
export type SkipCounts = Partial<Record<SkipReason, number>>;

/** Why an article is kept out of feeds, or null when it is good enough. */
export function skipReason(article: ArticleDetails): SkipReason | null {
  if (article.missing) return 'missing';
  if (article.disambiguation) return 'disambiguation';
  if (article.summary.length < MIN_SUMMARY_LENGTH) return 'no_summary';
  if (article.bodyBytes < MIN_BODY_BYTES || (article.grade === 'Stub' && article.bodyBytes < MIN_RATED_STUB_BYTES)) return 'stub';
  return null;
}

export function addSkips(total: SkipCounts, more: SkipCounts) {
  const sum = { ...total };
  for (const [reason, count] of Object.entries(more) as Array<[SkipReason, number]>) sum[reason] = (sum[reason] || 0) + count;
  return sum;
}

/** Orders the saved list by Wikipedia's own ratings. */
const GRADE_SCORES: Record<string, number> = { FA: 1, FL: 1, GA: 0.8, A: 0.7, B: 0.6, C: 0.5, List: 0.4, '': 0.35, Start: 0.3, Stub: 0.1 };

function saveArticle(article: ArticleDetails, licence: ImageLicence | undefined) {
  // Without a known licence there is nothing valid to credit, so no image.
  const image = licence && article.thumbnail ? licence : null;
  const score = GRADE_SCORES[article.grade] ?? 0;
  const now = nowIso();
  db.query(`
    insert into content_items (
      id, wikipedia_page_id, title, canonical_url, summary, thumbnail, quality_flags, quality_score,
      fetched_at, last_refreshed_at, details_checked_at, image_file, image_width, image_height,
      image_license, image_license_url, image_artist, image_credit, image_source_url, grade, body_bytes, skip_reason
    ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    on conflict (id) do update set
      title = excluded.title, canonical_url = excluded.canonical_url, summary = excluded.summary,
      thumbnail = excluded.thumbnail, quality_flags = excluded.quality_flags, quality_score = excluded.quality_score,
      last_refreshed_at = excluded.last_refreshed_at, details_checked_at = excluded.details_checked_at,
      image_file = excluded.image_file, image_width = excluded.image_width, image_height = excluded.image_height,
      image_license = excluded.image_license, image_license_url = excluded.image_license_url,
      image_artist = excluded.image_artist, image_credit = excluded.image_credit,
      image_source_url = excluded.image_source_url, grade = excluded.grade, body_bytes = excluded.body_bytes,
      skip_reason = excluded.skip_reason
  `).run(
    article.id, Number(article.id), article.title, article.url, article.summary, image ? article.thumbnail : '',
    toJson(image ? [] : ['missing-thumbnail']), score, now, now, now, image ? article.imageFile : '',
    image ? article.thumbnailWidth : null, image ? article.thumbnailHeight : null,
    image?.license || '', image?.licenseUrl || '', image?.artist || '', image?.credit || '', image?.sourceUrl || '',
    article.grade, article.bodyBytes, skipReason(article) || '',
  );
  const categories = [...new Set(article.categories)].slice(0, 20);
  db.query(`
    insert into content_features (content_item_id, topics, quality_score, updated_at) values (?, ?, ?, ?)
    on conflict (content_item_id) do update set
      topics = excluded.topics, quality_score = excluded.quality_score, updated_at = excluded.updated_at
  `).run(article.id, toJson(categories), score, now);
}

/** Fetches articles that are not stored yet. Returns the usable ids, in order. */
async function prepareArticles(ids: string[]) {
  const stored = new Set(db.query<{ id: string }, [string]>(`
    select ci.id from content_items ci
    where ci.id in (select value from json_each(?)) and ${ELIGIBLE} and ci.details_checked_at is not null
  `).all(toJson(ids)).map((row) => row.id));
  const fetched = await fetchArticles(ids.filter((id) => !stored.has(id)));
  const articles = fetched.filter((article) => skipReason(article) === null);
  const licences = await fetchImageLicences(articles.map((article) => article.imageFile));
  return {
    save: () => articles.forEach((article) => saveArticle(article, licences.get(article.imageFile))),
    usable: ids.filter((id) => stored.has(id) || articles.some((article) => article.id === id)),
    skipped: fetched.reduce<SkipCounts>((counts, article) => {
      const reason = skipReason(article);
      return reason ? addSkips(counts, { [reason]: 1 }) : counts;
    }, {}),
  };
}

export interface SourceStep {
  linked: number;
  skipped: SkipCounts;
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
  const step: SourceStep = { linked: 0, skipped: {}, total: null, exists: true, exhausted: false };
  let cursor = input.cursor;
  for (let batch = 0; batch < MAX_BATCHES_PER_STEP && step.linked === 0 && !step.exhausted; batch += 1) {
    const page = await fetchSourceBatch(input.kind, input.value, cursor);
    const ids = page.ids.filter((id) => !input.isLinked(id));
    const { save, usable, skipped } = await prepareArticles(ids);
    cursor = page.nextCursor;
    step.total ??= page.total;
    step.exists = page.exists;
    step.exhausted = cursor === null;
    step.skipped = addSkips(step.skipped, skipped);
    db.transaction(() => {
      save();
      for (const id of usable) input.link(id);
      input.saveCursor(cursor, step.exhausted);
    })();
    step.linked += usable.length;
  }
  return step;
}

export async function ingestArticle(id: string, link: () => void): Promise<SkipCounts | null> {
  const { save, usable, skipped } = await prepareArticles([id]);
  if (usable.length === 0) return skipped;
  db.transaction(() => {
    save();
    link();
  })();
  return null;
}

/** Stores one article a reader opened by name. It need not be good enough for feeds. */
export async function storeArticle(id: string) {
  if (db.query('select 1 from content_items where id = ? and details_checked_at is not null').get(id)) return true;
  const [article] = await fetchArticles([id], true);
  if (!article || article.missing || !article.summary) return false;
  const licences = await fetchImageLicences([article.imageFile], true);
  db.transaction(() => saveArticle(article, licences.get(article.imageFile)))();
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
  const licences = await fetchImageLicences(articles.filter((article) => !article.missing && article.summary).map((article) => article.imageFile));
  const byId = new Map(articles.map((article) => [article.id, article]));
  let refreshed = 0;
  db.transaction(() => {
    for (const id of ids) {
      const article = byId.get(id);
      if (article && !article.missing && article.summary) {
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
  return { again: viewsAreDue(), result: { checked: ids.length } };
}

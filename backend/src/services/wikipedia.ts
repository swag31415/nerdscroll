import { env } from '../config';
import { logger } from '../utils/logger';
import { isMaintenanceCategory } from './categories';

export const BATCH_SIZE = 20; // prop=extracts returns at most 20 intros per request.
const MAX_CONTINUES = 20;
const MAX_SEARCH_OFFSET = 9_980; // The search API stops at 10,000 results.
const CATEGORY_DEPTH = 2;
const CATEGORY_QUEUE_LIMIT = 200;
const SUMMARY_LENGTH = 700;

export type SourceKind = 'category' | 'search' | 'articletopic';

export class UpstreamError extends Error {
  constructor(
    readonly kind: 'rate_limited' | 'unavailable' | 'rejected',
    message: string,
    readonly retryAfterMs = 0,
  ) {
    super(message);
  }
}

// --- Request budget ----------------------------------------------------------
// Every Wikimedia call shares one sliding one-minute budget. Background work may
// use 70% of it and two of three connections, so topic search stays responsive.

const sent: number[] = [];
let active = 0;
let pausedUntil = 0;
let consecutiveLimits = 0;
let lastLimitedAt = 0;

async function acquire(interactive: boolean) {
  const limit = env.wikimediaRequestsPerMinute;
  const budget = interactive ? limit : Math.max(1, Math.floor(limit * 0.7));
  const deadline = Date.now() + 4_000;
  for (;;) {
    const now = Date.now();
    if (now < pausedUntil) {
      throw new UpstreamError('rate_limited', 'Wikimedia asked us to slow down', pausedUntil - now);
    }
    while (sent.length > 0 && sent[0] <= now - 60_000) sent.shift();
    if (active < (interactive ? 3 : 2) && sent.length < budget) {
      sent.push(now);
      active += 1;
      return;
    }
    if (interactive && now >= deadline) {
      throw new UpstreamError('rate_limited', 'The Wikipedia request budget is in use', 10_000);
    }
    await Bun.sleep(100);
  }
}

function retryAfterMs(response: Response) {
  const header = response.headers.get('retry-after') || '';
  const seconds = /^\d+$/.test(header) ? Number(header) : (Date.parse(header) - Date.now()) / 1000;
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 0;
}

function pause(response: Response) {
  const backoff = 5_000 * 2 ** Math.min(consecutiveLimits, 8);
  consecutiveLimits += 1;
  lastLimitedAt = Date.now();
  const wait = Math.min(Math.max(retryAfterMs(response), backoff), 15 * 60_000);
  pausedUntil = Math.max(pausedUntil, Date.now() + wait);
  logger.warn('Wikimedia rate limit; pausing requests', { seconds: Math.round(wait / 1000) });
  return new UpstreamError('rate_limited', 'Wikimedia asked us to slow down', wait);
}

export function resetUpstreamPause() {
  pausedUntil = 0;
  consecutiveLimits = 0;
  sent.length = 0;
}

export function upstreamState() {
  return { paused: Date.now() < pausedUntil, requestsLastMinute: sent.filter((at) => at > Date.now() - 60_000).length };
}

/** More detail than the public health check shows. */
export function upstreamDetails() {
  return {
    ...upstreamState(),
    requestsPerMinute: env.wikimediaRequestsPerMinute,
    contactConfigured: env.wikimediaContact !== '',
    pausedUntil: Date.now() < pausedUntil ? new Date(pausedUntil).toISOString() : null,
    lastLimitedAt: lastLimitedAt ? new Date(lastLimitedAt).toISOString() : null,
  };
}

export function userAgent(contact = env.wikimediaContact) {
  return `NerdScrollBot/1.0 (${contact || 'self-hosted; no contact configured'}) Bun/${Bun.version}`;
}

type Params = Record<string, string | number>;

async function query(params: Params, interactive = false): Promise<any> {
  const url = new URL(env.wikipediaApiUrl);
  const all: Params = { action: 'query', format: 'json', formatversion: 2, ...params };
  if (!interactive) all.maxlag = 5;
  for (const [key, value] of Object.entries(all)) url.searchParams.set(key, String(value));

  await acquire(interactive);
  try {
    const response = await fetch(url, {
      headers: { 'User-Agent': userAgent(), Accept: 'application/json' },
      signal: AbortSignal.timeout(interactive ? 6_000 : 20_000),
    });
    if (response.status === 429 || response.status === 503) throw pause(response);
    if (!response.ok) throw new UpstreamError('unavailable', `Wikipedia returned HTTP ${response.status}`);
    const data = await response.json() as any;
    if (['maxlag', 'ratelimited', 'readonly'].includes(data.error?.code)) throw pause(response);
    if (data.error) throw new UpstreamError('rejected', `Wikipedia rejected the request: ${data.error.code}`);
    consecutiveLimits = 0;
    return data;
  } catch (error) {
    if (error instanceof UpstreamError) throw error;
    throw new UpstreamError('unavailable', `Wikipedia request failed: ${(error as Error).message}`);
  } finally {
    active -= 1;
  }
}

/** Follows `continue` to the end and merges the partial pages it returns. */
async function queryPages(params: Params, key: 'pageid' | 'title', interactive = false): Promise<any[]> {
  const pages = new Map<string | number, any>();
  let next: Params = {};
  for (let round = 0; round < MAX_CONTINUES; round += 1) {
    const data = await query({ ...params, ...next }, interactive);
    for (const page of data.query?.pages || []) {
      const known = pages.get(page[key]) || {};
      const categories = [...(known.categories || []), ...(page.categories || [])];
      const pageassessments = { ...known.pageassessments, ...page.pageassessments };
      pages.set(page[key], { ...known, ...page, categories, pageassessments });
    }
    // Asked about a single file, imageinfo goes on to list its old versions. Popular
    // files have dozens, and only the current one matters here.
    if (!data.continue || data.continue.iistart) return [...pages.values()];
    next = data.continue;
  }
  throw new UpstreamError('unavailable', 'Wikipedia kept continuing past the safety limit');
}

// --- Text helpers ------------------------------------------------------------

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

/** Attribution arrives as HTML. The result is plain text, not safe markup. */
export function htmlToText(html: string) {
  return html
    .replace(/<(style|script)\b[\s\S]*?<\/\1>/gi, '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (whole, name: string) => {
      if (!name.startsWith('#')) return ENTITIES[name.toLowerCase()] ?? whole;
      const code = /^#x/i.test(name) ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1));
      return code > 31 && code <= 0x10ffff ? String.fromCodePoint(code) : ' ';
    })
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);
}

export function httpUrl(value: unknown) {
  if (typeof value !== 'string' || !value) return '';
  try {
    const url = new URL(value.startsWith('//') ? `https:${value}` : value);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.toString() : '';
  } catch {
    return '';
  }
}

export function trimSummary(text: string) {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= SUMMARY_LENGTH) return clean;
  const cut = clean.slice(0, SUMMARY_LENGTH);
  const sentence = cut.lastIndexOf('. ');
  return sentence > 200 ? cut.slice(0, sentence + 1) : `${cut.slice(0, cut.lastIndexOf(' '))}…`;
}

/** Drops CirrusSearch operators so reader text can only be a plain word search. */
export function plainSearch(text: string) {
  return text.replace(/[^\p{L}\p{N}\p{M}'’.&+-]+/gu, ' ').replace(/(^|\s)[-+&.]+/g, '$1').replace(/\s+/g, ' ').trim()
    .replace(/\b(AND|OR|NOT)\b/g, (word) => word.toLowerCase());
}

function isLowSignalTitle(title: string) {
  return /\(disambiguation\)$/.test(title) || /^(List|Lists|Index|Outline|Timeline|Glossary) of /.test(title);
}

// --- Articles ----------------------------------------------------------------

export interface ArticleDetails {
  id: string;
  title: string;
  url: string;
  summary: string;
  thumbnail: string;
  thumbnailWidth: number | null;
  thumbnailHeight: number | null;
  imageFile: string;
  categories: string[];
  grade: string;
  bodyBytes: number;
  missing: boolean;
  disambiguation: boolean;
}

const GRADES = ['FA', 'FL', 'GA', 'A', 'B', 'C', 'Start', 'Stub', 'List'];

/**
 * Projects rate an article separately. Featured and Good status is site-wide, so
 * one mention is enough; otherwise the most common rating wins.
 */
export function gradeOf(assessments: Record<string, { class?: string }> = {}) {
  const ratings = Object.values(assessments).map((entry) => entry.class || '').filter((name) => GRADES.includes(name));
  const status = ['FA', 'FL', 'GA'].find((name) => ratings.includes(name));
  if (status) return status;
  const count = (name: string) => ratings.filter((rating) => rating === name).length;
  return GRADES.filter((name) => ratings.includes(name)).sort((a, b) => count(b) - count(a))[0] || '';
}

export async function fetchArticles(ids: string[], interactive = false): Promise<ArticleDetails[]> {
  const articles: ArticleDetails[] = [];
  for (let start = 0; start < ids.length; start += BATCH_SIZE) {
    const pages = await queryPages({
      pageids: ids.slice(start, start + BATCH_SIZE).join('|'),
      prop: 'extracts|pageimages|categories|info|pageprops|pageassessments',
      exintro: 1,
      explaintext: 1,
      exlimit: 'max',
      piprop: 'thumbnail|name',
      pithumbsize: 500,
      pilimit: 50,
      cllimit: 'max',
      clshow: '!hidden',
      inprop: 'url',
      ppprop: 'disambiguation',
      palimit: 'max',
    }, 'pageid', interactive);
    for (const page of pages) {
      const title = String(page.title || '');
      articles.push({
        id: String(page.pageid),
        title,
        url: httpUrl(page.canonicalurl || page.fullurl) || `https://en.wikipedia.org/?curid=${page.pageid}`,
        summary: trimSummary(page.extract || ''),
        thumbnail: httpUrl(page.thumbnail?.source),
        thumbnailWidth: page.thumbnail?.width ?? null,
        thumbnailHeight: page.thumbnail?.height ?? null,
        imageFile: typeof page.pageimage === 'string' ? page.pageimage.replace(/_/g, ' ') : '',
        categories: page.categories
          .map((category: { title: string }) => category.title.replace(/^Category:/, ''))
          .filter((name: string) => name.length <= 100),
        grade: gradeOf(page.pageassessments),
        bodyBytes: Number(page.length || 0),
        missing: Boolean(page.missing) || page.ns !== 0,
        disambiguation: page.pageprops?.disambiguation !== undefined || isLowSignalTitle(title),
      });
    }
  }
  return articles;
}

export interface ImageLicence {
  license: string;
  licenseUrl: string;
  artist: string;
  credit: string;
  sourceUrl: string;
}

/** Keyed by file name with spaces and no "File:" prefix. */
export async function fetchImageLicences(files: string[], interactive = false) {
  const licences = new Map<string, ImageLicence>();
  const unique = [...new Set(files.filter((file) => file && !file.includes('|')))];
  for (let start = 0; start < unique.length; start += BATCH_SIZE) {
    const pages = await queryPages({
      titles: unique.slice(start, start + BATCH_SIZE).map((file) => `File:${file}`).join('|'),
      prop: 'imageinfo',
      iiprop: 'extmetadata|url',
      iiextmetadatafilter: 'LicenseShortName|LicenseUrl|Artist|Credit|NonFree',
    }, 'title', interactive);
    for (const page of pages) {
      const info = page.imageinfo?.[0];
      const text = (name: string) => htmlToText(String(info?.extmetadata?.[name]?.value || ''));
      // Fair-use files are allowed on Wikipedia itself, not here.
      if (!info || !text('LicenseShortName') || text('NonFree') === 'true') continue;
      licences.set(page.title.replace(/^File:/, ''), {
        license: text('LicenseShortName'),
        licenseUrl: httpUrl(info.extmetadata.LicenseUrl?.value),
        artist: text('Artist'),
        credit: text('Credit'),
        sourceUrl: httpUrl(info.descriptionurl),
      });
    }
  }
  return licences;
}

/** Reader views over the trailing 30 days; null when Wikimedia has no data. */
export async function fetchMonthlyViews(ids: string[]) {
  const views = new Map<string, number | null>();
  for (let start = 0; start < ids.length; start += BATCH_SIZE) {
    const pages = await queryPages({
      pageids: ids.slice(start, start + BATCH_SIZE).join('|'), prop: 'pageviews', pvipdays: 30,
    }, 'pageid');
    for (const page of pages) {
      const days = Object.values(page.pageviews || {}).filter((value): value is number => typeof value === 'number');
      views.set(String(page.pageid), days.length > 0 ? days.reduce((sum, value) => sum + value, 0) : null);
    }
  }
  return views;
}

/** Uniformly random articles, for measuring how popular a typical one is. */
export async function fetchRandomIds() {
  const data = await query({ list: 'random', rnnamespace: 0, rnlimit: BATCH_SIZE });
  return (data.query?.random || []).map((page: { id: number }) => String(page.id)) as string[];
}

// --- Sources: the ordered article streams behind topics ------------------------

export interface SourceBatch {
  ids: string[];
  nextCursor: string | null;
  total: number | null;
  /** False when Wikipedia has no such category. */
  exists: boolean;
}

type CategoryCursor = { queue: Array<[title: string, depth: number]>; next: string | null; seen: string[] };

async function fetchCategoryBatch(category: string, cursor: string | null): Promise<SourceBatch> {
  const state: CategoryCursor = cursor
    ? JSON.parse(cursor)
    : { queue: [[category, 0]], next: null, seen: [category] };
  const [title, depth] = state.queue[0];
  const data = await query({
    list: 'categorymembers',
    cmtitle: `Category:${title}`,
    cmtype: 'page|subcat',
    cmprop: 'ids|title|type',
    cmlimit: BATCH_SIZE,
    ...(state.next ? { cmcontinue: state.next } : {}),
    ...(cursor ? {} : { prop: 'categoryinfo', titles: `Category:${title}` }),
  });

  const members = (data.query?.categorymembers || []) as Array<{ pageid: number; ns: number; title: string; type: string }>;
  for (const member of members) {
    const name = member.title.replace(/^Category:/, '');
    if (
      member.type === 'subcat' && depth < CATEGORY_DEPTH && state.seen.length < CATEGORY_QUEUE_LIMIT &&
      !state.seen.includes(name) && !isMaintenanceCategory(name)
    ) {
      state.seen.push(name);
      state.queue.push([name, depth + 1]);
    }
  }
  state.next = data.continue?.cmcontinue || null;
  if (!state.next) state.queue.shift();

  const info = data.query?.pages?.[0]?.categoryinfo;
  return {
    ids: members
      .filter((member) => member.type === 'page' && member.ns === 0 && !isLowSignalTitle(member.title))
      .map((member) => String(member.pageid)),
    nextCursor: state.queue.length > 0 ? JSON.stringify(state) : null,
    total: info?.pages ?? null,
    exists: cursor !== null || Boolean(info) || members.length > 0,
  };
}

async function searchArticles(srsearch: string, limit: number, extra: Params) {
  const data = await query({ list: 'search', srnamespace: 0, srsearch, srlimit: limit, srprop: '', srinfo: 'totalhits', ...extra });
  return {
    ids: (data.query?.search || [])
      .filter((hit: { title: string }) => !isLowSignalTitle(hit.title))
      .map((hit: { pageid: number }) => String(hit.pageid)) as string[],
    total: (data.query?.searchinfo?.totalhits ?? null) as number | null,
    nextOffset: data.continue?.sroffset as number | undefined,
  };
}

/** One batch of at most 20 article ids. A null `nextCursor` means the end. */
export async function fetchSourceBatch(kind: SourceKind, value: string, cursor: string | null): Promise<SourceBatch> {
  if (kind === 'category') return fetchCategoryBatch(value, cursor);

  const search = kind === 'articletopic' ? `articletopic:${value}` : plainSearch(value);
  if (!search) return { ids: [], nextCursor: null, total: 0, exists: true };
  // Broad topics rank famous articles first. Mix in a random slice of the same
  // topic so obscure articles reach the library too.
  const randomCount = kind === 'articletopic' ? 6 : 0;
  const ranked = await searchArticles(search, BATCH_SIZE - randomCount, { sroffset: cursor ? Number(cursor) : 0 });
  const random = randomCount > 0 ? await searchArticles(search, randomCount, { srsort: 'random' }) : { ids: [] };
  const next = ranked.nextOffset && ranked.nextOffset <= MAX_SEARCH_OFFSET ? String(ranked.nextOffset) : null;
  return { ids: [...new Set([...ranked.ids, ...random.ids])], nextCursor: next, total: ranked.total, exists: true };
}

// --- Interactive lookups -------------------------------------------------------

export interface UpstreamSuggestions {
  categories: Array<{ name: string; articleCount: number; subcategoryCount: number }>;
  searchHits: number;
}

export async function suggestTopics(text: string): Promise<UpstreamSuggestions> {
  const search = plainSearch(text);
  if (!search) return { categories: [], searchHits: 0 };
  const data = await query({
    generator: 'search', gsrnamespace: 14, gsrsearch: search, gsrlimit: 10, prop: 'categoryinfo',
    list: 'search', srnamespace: 0, srsearch: search, srlimit: 1, srprop: '', srinfo: 'totalhits',
  }, true);
  const pages = (data.query?.pages || []) as any[];
  return {
    categories: pages
      .sort((a, b) => a.index - b.index)
      .map((page) => ({
        name: String(page.title).replace(/^Category:/, ''),
        articleCount: Number(page.categoryinfo?.pages || 0),
        subcategoryCount: Number(page.categoryinfo?.subcats || 0),
        hidden: Boolean(page.categoryinfo?.hidden),
      }))
      .filter((entry) => !entry.hidden && entry.articleCount + entry.subcategoryCount > 0 && !isMaintenanceCategory(entry.name))
      .map(({ hidden: _hidden, ...entry }) => entry),
    searchHits: Number(data.query?.searchinfo?.totalhits || 0),
  };
}

export async function lookupArticle(titleOrUrl: string) {
  let title = titleOrUrl;
  if (titleOrUrl.includes('/wiki/')) {
    try {
      title = decodeURIComponent(titleOrUrl.split('/wiki/')[1].split(/[?#]/)[0]);
    } catch {
      return null;
    }
  }
  const data = await query({ titles: title.replace(/\|/g, ' ').replace(/_/g, ' '), redirects: 1 }, true);
  const page = data.query?.pages?.[0];
  if (!page?.pageid || page.missing || page.ns !== 0) return null;
  return { id: String(page.pageid), title: String(page.title) };
}

export async function categoryExists(name: string) {
  const data = await query({ titles: `Category:${name.replace(/\|/g, ' ')}`, prop: 'categoryinfo' }, true);
  const info = data.query?.pages?.[0]?.categoryinfo;
  return Boolean(info && info.size > 0);
}

/** The rendered HTML of an article. It is untrusted: pass it through services/readerHtml. */
export async function fetchArticleHtml(id: string) {
  const data = await query({
    action: 'parse', pageid: id, prop: 'text|revid|displaytitle', disableeditsection: 1, disabletoc: 1, disablelimitreport: 1,
  }, true);
  if (typeof data.parse?.text !== 'string') throw new UpstreamError('rejected', 'Wikipedia returned no article text');
  return { html: data.parse.text as string, revisionId: Number(data.parse.revid) || null };
}

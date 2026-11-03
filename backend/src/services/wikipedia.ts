import PQueue from 'p-queue';
import { logger } from '../utils/logger';
import { redis } from '../utils/redis';
import { shuffle } from '../utils/shuffle';
import type { CategoryValidationResult } from '../types';

export const wikipediaQueue = new PQueue({
  concurrency: parseInt(process.env.WIKIPEDIA_QUEUE_CONCURRENCY || '10'),
  interval: 1000,
  intervalCap: 10
});

export async function fetchWithRetry(url: string, maxRetries = 3): Promise<Response> {
  let lastError;

  for (let i = 0; i < maxRetries; i++) {
    try {
      const response = await fetch(url, {
        headers: {
          'User-Agent': 'nerdscroll/1.0 (https://github.com/YOUR_USERNAME/nerdscroll; nerdscroll@example.com)',
          'Accept': 'application/json'
        }
      });

      if (response.status === 429) {
        const retryAfter = parseInt(response.headers.get('Retry-After') || '5');
        logger.warn(`Wikipedia rate limited, waiting ${retryAfter}s`);
        await new Promise(resolve => setTimeout(resolve, retryAfter * 1000));
        continue;
      }

      if (!response.ok) {
        throw new Error(`HTTP ${response.status}: ${response.statusText}`);
      }

      return response;
    } catch (err) {
      lastError = err;
      const delay = Math.min(1000 * Math.pow(2, i), 10000);
      logger.warn(`Retry ${i + 1}/${maxRetries} after ${delay}ms`);
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }

  throw lastError;
}

export async function validateCategories(categories: string[]): Promise<CategoryValidationResult> {
  const titles = categories.map(c => `Category:${c}`).join('|');

  const url = new URL('https://en.wikipedia.org/w/api.php');
  url.searchParams.set('action', 'query');
  url.searchParams.set('titles', titles);
  url.searchParams.set('format', 'json');

  try {
    const response = await wikipediaQueue.add(() => fetchWithRetry(url.toString()));
    const data = await response.json();
    const pages = data.query?.pages || {};

    const existingTitles = new Set<string>();
    for (const page of Object.values(pages) as any[]) {
      if (!page.missing) {
        existingTitles.add(page.title.replace('Category:', ''));
      }
    }

    const valid = categories.filter(c => existingTitles.has(c));
    const invalid = categories.filter(c => !existingTitles.has(c));
    return { valid, invalid };
  } catch (err) {
    logger.error('Failed to validate categories:', err);
    // On failure, accept all and let fetching fail gracefully later
    return { valid: categories, invalid: [] };
  }
}

export async function fetchCategoryArticles(
  category: string,
  limit: number,
  userId?: string
): Promise<string[]> {
  const url = new URL('https://en.wikipedia.org/w/api.php');
  url.searchParams.set('action', 'query');
  url.searchParams.set('list', 'categorymembers');
  url.searchParams.set('cmtitle', `Category:${category}`);
  url.searchParams.set('cmlimit', Math.min(limit * 3, 500).toString());
  url.searchParams.set('cmtype', 'page');
  url.searchParams.set('cmnamespace', '0');
  url.searchParams.set('format', 'json');

  // Resume from saved continuation token so refills get fresh articles
  if (userId) {
    const continueToken = await redis.get(`user:${userId}:cmcontinue:${category}`);
    if (continueToken) {
      url.searchParams.set('cmcontinue', continueToken);
    }
  }

  const response = await fetchWithRetry(url.toString());
  const data = await response.json();

  // Save continuation token for next fetch
  if (userId && data.continue?.cmcontinue) {
    await redis.set(
      `user:${userId}:cmcontinue:${category}`,
      data.continue.cmcontinue,
      'EX', 30 * 24 * 60 * 60
    );
  } else if (userId) {
    // Reached end of category, clear token to wrap around from the start
    await redis.del(`user:${userId}:cmcontinue:${category}`);
  }

  const members = data.query?.categorymembers || [];

  const filtered = (members as any[])
    .filter((m: any) => {
      const title = m.title || '';
      return !title.includes('(disambiguation)') &&
             !title.startsWith('List of') &&
             !title.startsWith('Index of');
    })
    .map((m: any) => m.pageid.toString()) as string[];

  return shuffle(filtered).slice(0, limit);
}

export async function fetchRandomArticles(count: number): Promise<string[]> {
  const url = new URL('https://en.wikipedia.org/w/api.php');
  url.searchParams.set('action', 'query');
  url.searchParams.set('list', 'random');
  url.searchParams.set('rnnamespace', '0');
  url.searchParams.set('rnlimit', Math.min(count, 500).toString());
  url.searchParams.set('format', 'json');

  const response = await fetchWithRetry(url.toString());
  const data = await response.json();

  return data.query?.random?.map((r: any) => r.id.toString()) || [];
}

export async function fetchCategoryAncestors(
  category: string,
  maxDepth: number = 3
): Promise<string[]> {
  const cacheKey = `catancestors:${category}`;
  const cached = await redis.get(cacheKey);
  if (cached) {
    return JSON.parse(cached);
  }

  const ancestors = new Set<string>();
  const queue: Array<{ name: string; depth: number }> = [{ name: category, depth: 0 }];
  const visited = new Set<string>();

  while (queue.length > 0) {
    const current = queue.shift()!;
    if (current.depth >= maxDepth || visited.has(current.name)) continue;
    visited.add(current.name);

    const url = new URL('https://en.wikipedia.org/w/api.php');
    url.searchParams.set('action', 'query');
    url.searchParams.set('titles', `Category:${current.name}`);
    url.searchParams.set('prop', 'categories');
    url.searchParams.set('cllimit', '10');
    url.searchParams.set('clshow', '!hidden');
    url.searchParams.set('format', 'json');

    try {
      const response = await wikipediaQueue.add(() => fetchWithRetry(url.toString()));
      const data = await response.json();
      const pages = data.query?.pages || {};
      const page = Object.values(pages)[0] as any;
      const parentCats = page?.categories || [];

      for (const cat of parentCats) {
        const name = cat.title.replace('Category:', '');
        // Skip meta/maintenance categories
        if (name.startsWith('Articles') || name.startsWith('All ') ||
            name.startsWith('Pages') || name.startsWith('Wikipedia') ||
            name.startsWith('Webarchive') || name.startsWith('CS1') ||
            name.includes('stub')) continue;
        ancestors.add(name);
        if (current.depth + 1 < maxDepth) {
          queue.push({ name, depth: current.depth + 1 });
        }
      }
    } catch (err) {
      logger.error(`Failed to fetch ancestors for ${current.name}:`, err);
    }
  }

  const result = Array.from(ancestors);
  await redis.set(cacheKey, JSON.stringify(result), 'EX', 7 * 24 * 60 * 60);
  return result;
}

export async function buildCategoryAncestorMap(
  userId: string,
  userCategories: string[]
): Promise<Map<string, string>> {
  // Check per-user cache first (ancestors rarely change, user categories change on engagement)
  const cacheKey = `user:${userId}:ancestormap`;
  const cached = await redis.get(cacheKey);
  if (cached) {
    return new Map(JSON.parse(cached));
  }

  const ancestorMap = new Map<string, string>();

  // User categories themselves are direct matches
  for (const cat of userCategories) {
    ancestorMap.set(cat, cat);
  }

  const ancestorPromises = userCategories.map(async (cat) => {
    const ancestors = await fetchCategoryAncestors(cat).catch(() => [] as string[]);
    return { cat, ancestors };
  });
  const results = await Promise.all(ancestorPromises);

  for (const { cat, ancestors } of results) {
    for (const ancestor of ancestors) {
      // First user category to claim an ancestor wins (avoids ambiguity)
      if (!ancestorMap.has(ancestor)) {
        ancestorMap.set(ancestor, cat);
      }
    }
  }

  // Cache for 1 hour (short enough to pick up engagement-driven category changes)
  await redis.set(cacheKey, JSON.stringify(Array.from(ancestorMap)), 'EX', 3600);
  return ancestorMap;
}

export async function fetchAndCacheArticleBatch(
  articleIds: string[],
  sourceCategoryMap?: Map<string, string>
): Promise<void> {
  const url = new URL('https://en.wikipedia.org/w/api.php');
  url.searchParams.set('action', 'query');
  url.searchParams.set('pageids', articleIds.join('|'));
  url.searchParams.set('prop', 'extracts|pageimages|categories');
  url.searchParams.set('exintro', '1');
  url.searchParams.set('explaintext', '1');
  url.searchParams.set('exsentences', '3');
  url.searchParams.set('pithumbsize', '500');
  url.searchParams.set('cllimit', '50');
  url.searchParams.set('clshow', '!hidden');
  url.searchParams.set('format', 'json');

  const response = await fetchWithRetry(url.toString());
  const data = await response.json();
  const pages = data.query?.pages || {};

  const cachePipeline = redis.multi();
  for (const [pageId, page] of Object.entries(pages) as [string, any][]) {
    if (page.missing) continue;

    const categories = (page.categories || [])
      .map((c: any) => c.title.replace('Category:', ''))
      .filter((name: string) => name.length < 100);

    cachePipeline.hset(`article:${pageId}`, {
      id: pageId,
      title: page.title,
      extract: page.extract || '',
      thumb: page.thumbnail?.source || '',
      categories: JSON.stringify(categories),
      sourceCategory: sourceCategoryMap?.get(pageId) || '',
      fetchedAt: Date.now().toString()
    });
    cachePipeline.expire(`article:${pageId}`, 30 * 24 * 60 * 60);
  }

  await cachePipeline.exec();
}

export async function batchFetchAndCacheArticles(
  articleIds: string[],
  sourceCategoryMap?: Map<string, string>
): Promise<void> {
  if (articleIds.length === 0) return;

  // Check which IDs are already cached
  const multi = redis.multi();
  for (const id of articleIds) {
    multi.exists(`article:${id}`);
  }
  const existsResults = await multi.exec();

  const uncachedIds = articleIds.filter((_, i) => {
    const [err, exists] = existsResults![i];
    return !err && !exists;
  });

  if (uncachedIds.length === 0) return;

  // Split into batches of 50
  const BATCH_SIZE = parseInt(process.env.WIKIPEDIA_BATCH_SIZE || '50');
  const batches: string[][] = [];
  for (let i = 0; i < uncachedIds.length; i += BATCH_SIZE) {
    batches.push(uncachedIds.slice(i, i + BATCH_SIZE));
  }

  const batchPromises = batches.map(batch =>
    wikipediaQueue.add(() => fetchAndCacheArticleBatch(batch, sourceCategoryMap))
      .catch(err => {
        logger.error('Failed to fetch article batch:', err);
      })
  );

  await Promise.all(batchPromises);
}

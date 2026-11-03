import { redis, refreshUserTTL } from '../utils/redis';
import { logger } from '../utils/logger';
import {
  validateCategories,
  fetchCategoryArticles,
  fetchRandomArticles,
  batchFetchAndCacheArticles,
  fetchCategoryAncestors,
  wikipediaQueue
} from './wikipedia';
import { addCandidates } from './cache';

export async function initializeUser(userId: string, categories: string[]): Promise<number> {
  // 0. Guard: if user already has categories, clear old state first (prevents stale data on re-init)
  const existingCategories = await redis.zcard(`user:${userId}:categories`);
  if (existingCategories > 0) {
    const multi = redis.multi();
    multi.del(`user:${userId}:categories`);
    multi.del(`user:${userId}:candidates`);
    multi.del(`user:${userId}:seen`);
    multi.del(`user:${userId}:ancestormap`);
    await multi.exec();
    logger.info(`Cleared existing state for re-initializing user ${userId}`);
  }

  // 1. Validate categories exist in Wikipedia (single batched call)
  const { valid, invalid } = await validateCategories(categories);

  if (valid.length < 3) {
    throw new Error(`Need at least 3 valid categories. Invalid: ${invalid.join(', ')}`);
  }

  const useCategories = valid.slice(0, 10);

  // 2. Update profile with initial categories
  await redis.hset(`user:${userId}:profile`, {
    initialCategories: JSON.stringify(useCategories)
  });

  // 3. Initialize category scores
  const multi = redis.multi();
  for (const category of useCategories) {
    multi.zadd(`user:${userId}:categories`, 100, category);
  }
  const txResult = await multi.exec();
  if (!txResult || txResult.some(([err]) => err)) {
    throw new Error('Failed to initialize user data');
  }

  // 4. Fetch articles in parallel via queue
  const categoryFetchSize = parseInt(process.env.CATEGORY_FETCH_SIZE || '30');
  const randomFetchSize = parseInt(process.env.RANDOM_FETCH_SIZE || '100');

  const fetchPromises = [
    ...useCategories.map((cat: string) =>
      wikipediaQueue.add(() => fetchCategoryArticles(cat, categoryFetchSize, userId))
        .catch(err => {
          logger.error(`Failed to fetch category ${cat}:`, err);
          return [];
        })
    ),
    wikipediaQueue.add(() => fetchRandomArticles(randomFetchSize))
      .catch(err => {
        logger.error('Failed to fetch random articles:', err);
        return [];
      })
  ];

  const fetchResults = await Promise.all(fetchPromises);

  // 5. Collect all article IDs with their source categories
  const candidateIds = new Set<string>();
  const sourceCategoryMap = new Map<string, string>(); // articleId -> sourceCategory

  for (let i = 0; i < useCategories.length; i++) {
    for (const id of fetchResults[i]) {
      const idStr = id.toString();
      candidateIds.add(idStr);
      sourceCategoryMap.set(idStr, useCategories[i]);
    }
  }
  // Random articles (last batch) have no source category
  const randomResults = fetchResults[fetchResults.length - 1];
  for (const id of randomResults) {
    candidateIds.add(id.toString());
  }

  if (candidateIds.size === 0) {
    throw new Error('Failed to fetch any articles. Please try again.');
  }

  // 6. Batch cache article metadata
  await batchFetchAndCacheArticles(Array.from(candidateIds), sourceCategoryMap);

  // 7. Add to candidate pool (with size cap)
  const added = await addCandidates(userId, Array.from(candidateIds));

  // 8. Pre-resolve category ancestors in background
  for (const cat of useCategories) {
    fetchCategoryAncestors(cat).catch(() => {});
  }

  await refreshUserTTL(userId);
  logger.info(`Initialized user ${userId} with ${added} candidates`);
  return added;
}

export async function refillCandidates(userId: string): Promise<void> {
  logger.info(`Starting refill for user ${userId}`);

  // 1. Get top 5 categories by score
  const topCategories = await redis.zrevrange(`user:${userId}:categories`, 0, 4);

  if (topCategories.length === 0) {
    logger.error(`No categories found for user ${userId}`);
    return;
  }

  // 2. Fetch articles in parallel via queue
  const categoryFetchSize = parseInt(process.env.CATEGORY_FETCH_SIZE || '40');
  const randomFetchSize = parseInt(process.env.RANDOM_FETCH_SIZE || '100');

  const fetchPromises = [
    ...topCategories.map((cat: string) =>
      wikipediaQueue.add(() => fetchCategoryArticles(cat, categoryFetchSize, userId))
        .catch(err => {
          logger.error(`Failed to fetch category ${cat}:`, err);
          return [];
        })
    ),
    wikipediaQueue.add(() => fetchRandomArticles(randomFetchSize))
      .catch(err => {
        logger.error('Failed to fetch random articles:', err);
        return [];
      })
  ];

  const results = await Promise.all(fetchPromises);

  // 3. Collect all IDs with source categories
  const candidateIds = new Set<string>();
  const sourceCategoryMap = new Map<string, string>();

  for (let i = 0; i < topCategories.length; i++) {
    for (const id of results[i]) {
      const idStr = id.toString();
      candidateIds.add(idStr);
      sourceCategoryMap.set(idStr, topCategories[i]);
    }
  }
  const randomResults = results[results.length - 1];
  for (const id of randomResults) {
    candidateIds.add(id.toString());
  }

  // 4. Filter out seen articles using Redis SDIFF (avoids loading full seen set into memory)
  const tempKey = `temp:${userId}:refill:${Date.now()}`;
  const candidateArray = Array.from(candidateIds);
  if (candidateArray.length > 0) {
    await redis.sadd(tempKey, ...candidateArray);
  }
  const newCandidates = candidateArray.length > 0
    ? await redis.sdiff(tempKey, `user:${userId}:seen`)
    : [];
  await redis.del(tempKey);

  // 5. Batch cache article metadata
  await batchFetchAndCacheArticles(newCandidates, sourceCategoryMap);

  // 6. Add to candidate pool with size cap
  const added = await addCandidates(userId, newCandidates);

  logger.info(`Refilled ${added} candidates for user ${userId}`);
}

export async function tryRefillCandidates(userId: string): Promise<void> {
  const lockKey = `user:${userId}:refilling`;
  const acquired = await redis.set(lockKey, Date.now().toString(), 'EX', 60, 'NX');

  if (!acquired) return;

  refillCandidates(userId)
    .catch(err => {
      logger.error(`Background refill failed for user ${userId}:`, err);
    })
    .finally(() => {
      redis.del(lockKey).catch(() => {});
    });
}

import { redis, refreshUserTTL } from '../utils/redis';
import { logger } from '../utils/logger';
import type { Article } from '../types';
import { batchGetArticles } from './cache';
import { buildCategoryAncestorMap } from './wikipedia';
import { tryRefillCandidates, refillCandidates } from './candidates';

function scoreArticle(
  article: Article,
  categoryScores: Map<string, number>,
  ancestorMap: Map<string, string>
): number {
  let score = 10; // Base score so everything has a chance

  // 1. Direct source category match (strongest signal)
  if (article.sourceCategory && categoryScores.has(article.sourceCategory)) {
    score += Math.max(0, categoryScores.get(article.sourceCategory)!);
  }

  // 2. Hierarchy match: check article categories against ancestor map
  //    ancestorMap maps ancestor names back to the user category they belong to
  const articleCategories: string[] = JSON.parse(article.categories || '[]');
  let bestAncestorScore = 0;

  for (const cat of articleCategories) {
    const userCat = ancestorMap.get(cat);
    if (userCat && categoryScores.has(userCat)) {
      const catScore = Math.max(0, categoryScores.get(userCat)!);
      bestAncestorScore = Math.max(bestAncestorScore, catScore);
    }
  }
  score += bestAncestorScore * 0.5; // Ancestor matches worth half

  // 3. Exploration bonus (random factor for diversity)
  score += Math.random() * 50;

  return score;
}

function weightedRandomSelect(
  scoredArticles: Array<{ article: Article; score: number }>
): { article: Article; score: number } {
  const totalScore = scoredArticles.reduce((sum, item) => sum + item.score, 0);

  if (totalScore === 0) {
    return scoredArticles[Math.floor(Math.random() * scoredArticles.length)];
  }

  let random = Math.random() * totalScore;
  for (const item of scoredArticles) {
    random -= item.score;
    if (random <= 0) return item;
  }

  return scoredArticles[scoredArticles.length - 1];
}

export async function getNextPosts(userId: string, count: number = 20): Promise<Article[]> {
  const batchMaxSize = parseInt(process.env.BATCH_MAX_SIZE || '50');
  count = Math.min(count, batchMaxSize);

  // 1. Check if refill needed (async, non-blocking, with lock)
  const candidateMinSize = parseInt(process.env.CANDIDATE_MIN_SIZE || '300');
  const candidateCount = await redis.scard(`user:${userId}:candidates`);
  if (candidateCount < candidateMinSize) {
    tryRefillCandidates(userId); // Fire and forget
  }

  // 2. If pool is empty, do synchronous refill
  if (candidateCount === 0) {
    logger.warn(`Empty candidate pool for user ${userId}, doing sync refill`);
    await refillCandidates(userId);
  }

  // 3. Atomically pop candidates from pool (prevents race between concurrent requests)
  const sampleSize = Math.min(100, candidateCount);
  if (sampleSize === 0) {
    throw new Error('No candidates available. Please select categories again.');
  }

  const candidateIds = await redis.spop(`user:${userId}:candidates`, sampleSize);
  if (!candidateIds || candidateIds.length === 0) {
    throw new Error('No candidates available. Please select categories again.');
  }

  // 4. Batch fetch article metadata from cache
  const articles = await batchGetArticles(candidateIds);
  const validArticles = articles.filter(a => a && a.id);

  if (validArticles.length === 0) {
    // Put candidates back since we can't serve them (stale metadata)
    await redis.sadd(`user:${userId}:candidates`, ...candidateIds);
    throw new Error('No valid articles available');
  }

  // 5. Load user category scores once
  const userCategoriesRaw = await redis.zrevrange(
    `user:${userId}:categories`, 0, 99, 'WITHSCORES'
  );
  const categoryScores = new Map<string, number>();
  for (let i = 0; i < userCategoriesRaw.length; i += 2) {
    categoryScores.set(userCategoriesRaw[i], parseFloat(userCategoriesRaw[i + 1]));
  }

  // 6. Build ancestor map for hierarchy matching (cached per user)
  const userCatNames = Array.from(categoryScores.keys());
  const ancestorMap = await buildCategoryAncestorMap(userId, userCatNames);

  // 7. Score each article
  const scoredArticles = validArticles.map(article => {
    const score = scoreArticle(article, categoryScores, ancestorMap);
    return { article, score };
  });

  // 8. Select batch using weighted random
  const selected: Article[] = [];
  const remaining = [...scoredArticles];

  for (let i = 0; i < count && remaining.length > 0; i++) {
    const item = weightedRandomSelect(remaining);
    selected.push(item.article);
    const idx = remaining.indexOf(item);
    if (idx > -1) remaining.splice(idx, 1);
  }

  // 9. Put unselected candidates back into the pool, mark selected as seen
  const selectedIdSet = new Set(selected.map(a => a.id));
  const rejects = candidateIds.filter(id => !selectedIdSet.has(id));

  const multi = redis.multi();
  if (rejects.length > 0) {
    multi.sadd(`user:${userId}:candidates`, ...rejects);
  }
  if (selected.length > 0) {
    multi.sadd(`user:${userId}:seen`, ...selected.map(a => a.id));
  }
  await multi.exec();

  await refreshUserTTL(userId);
  logger.info(`Served ${selected.length} posts to user ${userId} (pool: ${candidateCount})`);
  return selected;
}

export async function recordEngagement(
  userId: string,
  postId: string,
  action: 'like' | 'click',
  timeSpent: number
): Promise<void> {
  // 1. Get article info
  const article = await redis.hgetall(`article:${postId}`);
  if (!article || !article.categories) {
    throw new Error('Article not found');
  }

  const categories: string[] = JSON.parse(article.categories);

  // 2. Calculate score boost (positive only)
  let scoreBoost = 0;
  switch (action) {
    case 'like':
      scoreBoost = 50;
      break;
    case 'click':
      scoreBoost = 40;
      break;
  }

  // Time spent multiplier (1.0 to 2.0)
  const timeMultiplier = 1 + Math.min(timeSpent, 60) / 60;
  scoreBoost *= timeMultiplier;

  // 3. Boost category scores (including sourceCategory if present)
  const categoriesToBoost = [...categories];
  if (article.sourceCategory && !categoriesToBoost.includes(article.sourceCategory)) {
    categoriesToBoost.push(article.sourceCategory);
  }

  const multi = redis.multi();
  const categoryKey = `user:${userId}:categories`;
  for (const category of categoriesToBoost) {
    multi.zincrby(categoryKey, scoreBoost, category);
  }
  const txResult = await multi.exec();
  if (!txResult || txResult.some(([err]) => err)) {
    logger.error(`Failed to record engagement for user ${userId}`);
    throw new Error('Failed to record engagement');
  }

  // 4. Periodically normalize scores (~5% chance per engagement)
  if (Math.random() < 0.05) {
    await normalizeCategoryScores(userId);
  }

  // 5. Invalidate ancestor map cache (category scores changed, scoring needs fresh map)
  await redis.del(`user:${userId}:ancestormap`);

  await refreshUserTTL(userId);
  logger.info(`Recorded ${action} for user ${userId} on post ${postId} (boost: ${scoreBoost.toFixed(1)})`);
}

async function normalizeCategoryScores(userId: string): Promise<void> {
  const categoryKey = `user:${userId}:categories`;
  const all = await redis.zrevrange(categoryKey, 0, -1, 'WITHSCORES');
  if (all.length === 0) return;

  let maxScore = 0;
  const entries: Array<{ name: string; score: number }> = [];
  for (let i = 0; i < all.length; i += 2) {
    const score = parseFloat(all[i + 1]);
    entries.push({ name: all[i], score });
    maxScore = Math.max(maxScore, score);
  }

  if (maxScore <= 200) return; // No normalization needed

  const scale = 200 / maxScore;
  const multi = redis.multi();
  for (const entry of entries) {
    multi.zadd(categoryKey, entry.score * scale, entry.name);
  }
  await multi.exec();
  logger.info(`Normalized category scores for user ${userId} (scale: ${scale.toFixed(2)})`);
}

import { redis, refreshUserTTL } from '../utils/redis';
import { logger } from '../utils/logger';
import type { Article } from '../types';

export async function addCandidates(userId: string, articleIds: string[]): Promise<number> {
  if (articleIds.length === 0) return 0;

  const poolKey = `user:${userId}:candidates`;

  // SADD returns the number of members actually added (excludes duplicates)
  const added = await redis.sadd(poolKey, ...articleIds);

  // Check size and trim if needed
  const size = await redis.scard(poolKey);
  const maxSize = parseInt(process.env.CANDIDATE_MAX_SIZE || '10000');
  if (size > maxSize) {
    const toRemove = size - maxSize;
    await redis.spop(poolKey, toRemove);
    logger.info(`Trimmed ${toRemove} candidates for user ${userId}`);
  }

  return added;
}

export async function batchGetArticles(ids: string[]): Promise<Article[]> {
  if (ids.length === 0) return [];
  const multi = redis.multi();
  for (const id of ids) {
    multi.hgetall(`article:${id}`);
  }
  const results = await multi.exec();
  if (!results) return [];

  const articles: Article[] = [];
  for (const [err, data] of results) {
    if (!err && data && (data as any).id) {
      articles.push(data as Article);
    }
  }
  return articles;
}

export async function registerUser(userId: string): Promise<void> {
  const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  if (!uuidRegex.test(userId)) {
    throw new Error('Invalid UUID format');
  }

  const exists = await redis.exists(`user:${userId}:profile`);
  if (exists) {
    return; // Already registered
  }

  await redis.hset(`user:${userId}:profile`, {
    createdAt: Date.now().toString(),
    registered: 'true'
  });
  await refreshUserTTL(userId);

  logger.info(`Registered new user: ${userId}`);
}

export async function isUserRegistered(userId: string): Promise<boolean> {
  const exists = await redis.exists(`user:${userId}:profile`);
  return exists === 1;
}

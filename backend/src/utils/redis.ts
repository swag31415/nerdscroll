import Redis from 'ioredis';
import { logger } from './logger';

const redisUrl = process.env.REDIS_URL || 'redis://localhost:6379';
const redisPassword = process.env.REDIS_PASSWORD || '';

export const redis = new Redis(redisUrl, {
  password: redisPassword || undefined,
  retryStrategy(times: number) {
    const delay = Math.min(times * 50, 2000);
    logger.warn(`Redis connection retry attempt ${times}, waiting ${delay}ms`);
    return delay;
  },
  maxRetriesPerRequest: 3,
});

redis.on('connect', () => {
  logger.info('Redis connected successfully');
});

redis.on('error', (err) => {
  logger.error('Redis connection error:', err);
});

redis.on('close', () => {
  logger.warn('Redis connection closed');
});

const TTL_90_DAYS = 90 * 24 * 60 * 60;

export async function refreshUserTTL(userId: string): Promise<void> {
  const keys = [
    `user:${userId}:profile`,
    `user:${userId}:candidates`,
    `user:${userId}:seen`,
    `user:${userId}:categories`
  ];
  const multi = redis.multi();
  for (const key of keys) {
    multi.expire(key, TTL_90_DAYS);
  }
  await multi.exec();
}

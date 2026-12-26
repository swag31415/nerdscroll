import Redis from 'ioredis';
import { env } from '../config';
import { logger } from './logger';

// Redis is only a cache for topic search. Commands fail fast when it is down so
// requests fall through to the source instead of waiting for a reconnect.
export const redis = new Redis(env.redisUrl, {
  password: env.redisPassword || undefined,
  retryStrategy: (attempt) => Math.min(attempt * 200, 10_000),
  maxRetriesPerRequest: 1,
  enableOfflineQueue: false,
  commandTimeout: 1000,
});

let reportedDown = false;
redis.on('ready', () => {
  reportedDown = false;
  logger.info('Redis connected');
});
redis.on('error', (error) => {
  if (!reportedDown) logger.warn('Redis unavailable; continuing without cache', { message: error.message });
  reportedDown = true;
});

export async function cached<T>(key: string, ttlSeconds: number, load: () => Promise<T>): Promise<T> {
  try {
    const hit = await redis.get(key);
    if (hit) return JSON.parse(hit) as T;
  } catch {
    // Cache miss.
  }
  const value = await load();
  redis.set(key, JSON.stringify(value), 'EX', ttlSeconds).catch(() => {});
  return value;
}

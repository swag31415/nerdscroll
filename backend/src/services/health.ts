import { env } from '../config';
import { wikipediaQueue } from './wikipedia';
import { redis } from '../utils/redis';
import { db } from '../utils/db';
import { logger } from '../utils/logger';

export async function getSystemHealth() {
  let redisOk = false;
  let databaseOk = false;
  let wikipediaOk = false;

  try {
    await redis.ping();
    redisOk = true;
  } catch (error) {
    logger.error('Redis health check failed', error);
  }

  try {
    db.query('select 1 as ok').get();
    databaseOk = true;
  } catch (error) {
    logger.error('Database health check failed', error);
  }

  try {
    const response = await fetch('https://en.wikipedia.org/wiki/Special:Random');
    wikipediaOk = response.ok;
  } catch (error) {
    logger.error('Wikipedia health check failed', error);
  }

  return {
    status: redisOk && databaseOk && wikipediaOk ? 'ok' : 'degraded',
    redis: redisOk,
    database: databaseOk,
    databaseOk,
    wikipedia: wikipediaOk,
    queueSize: wikipediaQueue.size,
    uptime: process.uptime(),
    frontendOrigin: env.frontendOrigin,
  };
}

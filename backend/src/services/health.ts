import { db } from '../utils/db';
import { redis } from '../utils/redis';
import { jobCounts } from './jobs';
import { upstreamState } from './wikipedia';

/** Makes no outside call. Only a broken database makes the service unhealthy. */
export async function getSystemHealth() {
  let database = false;
  let jobs = null;
  try {
    db.query('select 1').get();
    jobs = jobCounts();
    database = true;
  } catch {
    // Reported below.
  }
  const redisOk = await redis.ping().then(() => true, () => false);
  return {
    status: !database ? 'error' : redisOk ? 'ok' : 'degraded',
    database,
    redis: redisOk,
    jobs,
    wikimedia: upstreamState(),
    uptimeSeconds: Math.floor(process.uptime()),
  };
}

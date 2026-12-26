import { app } from './app';
import { env } from './config';
import { startWorker, stopWorker } from './services/jobs';
import { startMaintenance, stopMaintenance } from './services/maintenance';
import { seedStarterTopics } from './services/topics';
import { db, initializeSchema } from './utils/db';
import { logger } from './utils/logger';
import { redis } from './utils/redis';

initializeSchema();
seedStarterTopics();
if (!env.wikimediaContact) {
  logger.warn(`WIKIMEDIA_CONTACT is not set; Wikimedia calls are held to ${env.wikimediaRequestsPerMinute} per minute`);
}

const server = Bun.serve({ port: env.port, fetch: app.fetch, idleTimeout: 30 });
if (env.jobWorkerEnabled) startWorker();
startMaintenance();
logger.info(`NerdScroll is listening on port ${server.port}`);

async function shutdown() {
  stopWorker();
  stopMaintenance();
  await Promise.race([server.stop(), Bun.sleep(5_000)]);
  redis.disconnect();
  // Jobs still running are recovered on the next start.
  db.close();
  process.exit(0);
}

process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);

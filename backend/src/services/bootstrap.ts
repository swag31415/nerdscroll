import { initializeSchema } from '../utils/db';
import { logger } from '../utils/logger';

let initialized = false;

export async function initializeDatabase() {
  if (initialized) {
    return;
  }

  await initializeSchema();
  initialized = true;
  logger.info('Database schema initialized');
}

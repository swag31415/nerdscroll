import { env } from '../config';
import { logger } from './logger';
import { applySchema } from './schema';
import { openDatabase } from './sqlite';

export { nowIso, openDatabase, toIsoTimestamp, toJson } from './sqlite';

function openAppDatabase() {
  try {
    return openDatabase(env.sqlitePath);
  } catch (error) {
    logger.error(`Failed to open SQLite database at ${env.sqlitePath}: ${(error as Error).message}`);
    process.exit(1);
  }
}

export const db = openAppDatabase();

export async function initializeSchema() {
  applySchema(db);
}

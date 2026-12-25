import { chmodSync, rmSync } from 'node:fs';
import { env } from '../config';
import { logger } from './logger';
import { applySchema, needsMigration, SCHEMA_VERSION } from './schema';
import { openDatabase } from './sqlite';
import type { Database } from 'bun:sqlite';

export { nowIso, openDatabase, toIsoTimestamp, toJson } from './sqlite';

function openAppDatabase() {
  try {
    return openDatabase(env.sqlitePath);
  } catch (error) {
    logger.error(`Failed to open the SQLite database: ${(error as Error).message}`);
    process.exit(1);
  }
}

export const db = openAppDatabase();

/**
 * Migrates in one transaction, after writing a consistent snapshot next to the
 * database. Older app versions refuse a newer schema, so that snapshot is the
 * rollback path. A failed migration rolls back and removes its own snapshot.
 */
export function migrateDatabase(database: Database, path: string) {
  let snapshot: string | null = null;
  if (needsMigration(database)) {
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+/, '');
    snapshot = `${path}.pre-v${SCHEMA_VERSION}-${stamp}.bak`;
    database.query('vacuum into ?').run(snapshot);
    chmodSync(snapshot, 0o600);
  }
  try {
    applySchema(database);
  } catch (error) {
    if (snapshot) rmSync(snapshot, { force: true });
    throw error;
  }
  if (snapshot) logger.info('Schema migrated; pre-migration snapshot written', { snapshot });
  return snapshot;
}

export function initializeSchema() {
  return migrateDatabase(db, env.sqlitePath);
}

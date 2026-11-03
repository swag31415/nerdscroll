import { Database } from 'bun:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

// Kept separate from utils/db so the importer and tests can open connections
// without instantiating the app singleton.
export function openDatabase(path: string) {
  if (path !== ':memory:') {
    mkdirSync(dirname(path), { recursive: true });
  }

  const database = new Database(path, { create: true, strict: true });
  database.run('pragma journal_mode = WAL');
  database.run('pragma foreign_keys = ON');
  database.run('pragma busy_timeout = 5000');
  database.run('pragma synchronous = NORMAL');
  return database;
}

export function toIsoTimestamp(date: Date) {
  // JS dates carry milliseconds; storage uses microseconds so values sort lexicographically.
  return date.toISOString().replace(/\.(\d{3})Z$/, '.$1000Z');
}

export function nowIso() {
  return toIsoTimestamp(new Date());
}

export function toJson(value: unknown) {
  return JSON.stringify(value);
}

import { Database } from 'bun:sqlite';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { SCHEMA_VERSION } from '../utils/schema';

const NAME = /^nerdscroll-\d{4}-\d{2}-\d{2}\.sqlite$/;

/** Opens read-only and throws unless the file is a sound NerdScroll database. */
export function verifyDatabase(path: string) {
  const database = new Database(path, { readonly: true });
  try {
    const integrity = database.query('pragma integrity_check').all() as Array<{ integrity_check: string }>;
    if (integrity.length !== 1 || integrity[0].integrity_check !== 'ok') throw new Error('integrity_check failed');
    if (database.query('pragma foreign_key_check').all().length > 0) throw new Error('foreign_key_check failed');
    const { user_version: version } = database.query('pragma user_version').get() as { user_version: number };
    if (version < 1 || version > SCHEMA_VERSION) throw new Error(`unsupported schema version ${version}`);
    const { users } = database.query('select count(*) as users from users').get() as { users: number };
    return { version, users };
  } finally {
    database.close();
  }
}

export function isBackupName(name: string) {
  return NAME.test(name);
}

export function backupName(date: Date) {
  return `nerdscroll-${date.toISOString().slice(0, 10)}.sqlite`;
}

/**
 * VACUUM INTO writes a consistent, compact copy while the app keeps running.
 * Copying the live file instead could miss changes still in the WAL. The copy is
 * verified before it takes its final name and before older ones are pruned.
 */
export function createBackup(database: Database, directory: string, keep: number, date = new Date()) {
  mkdirSync(directory, { recursive: true });
  const target = join(directory, backupName(date));
  const partial = `${target}.partial`;
  rmSync(partial, { force: true });
  try {
    database.query('vacuum into ?').run(partial);
    chmodSync(partial, 0o600); // Holds password hashes and sessions.
    verifyDatabase(partial);
    renameSync(partial, target);
  } catch (error) {
    rmSync(partial, { force: true });
    throw error;
  }
  const pruned = readdirSync(directory).filter((name) => NAME.test(name)).sort().reverse().slice(keep);
  for (const name of pruned) rmSync(join(directory, name));
  return { path: target, pruned };
}

/**
 * Replaces `target` with a verified backup. The app must be stopped. The current
 * file is kept as `<target>.before-restore-<time>`, with its WAL folded in first.
 */
export function restoreBackup(source: string, target: string) {
  verifyDatabase(source);
  let previous: string | null = null;
  if (existsSync(target)) {
    const current = new Database(target);
    try {
      current.run('pragma busy_timeout = 0');
      const { busy } = current.query('pragma wal_checkpoint(truncate)').get() as { busy: number };
      if (busy) throw new Error('The target database is in use. Stop the app first.');
      // Leaving WAL mode needs exclusive access, so this fails if the app is running.
      const { journal_mode: mode } = current.query('pragma journal_mode = delete').get() as { journal_mode: string };
      if (mode !== 'delete') throw new Error('The target database is in use. Stop the app first.');
    } finally {
      current.close();
    }
    previous = `${target}.before-restore-${new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+/, '')}`;
  }
  const partial = `${target}.restoring`;
  copyFileSync(source, partial);
  chmodSync(partial, 0o600);
  verifyDatabase(partial);
  if (previous) renameSync(target, previous);
  for (const suffix of ['-wal', '-shm']) rmSync(`${target}${suffix}`, { force: true });
  renameSync(partial, target);
  return { previous, ...verifyDatabase(target) };
}

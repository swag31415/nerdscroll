import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { migrateDatabase } from '../../src/utils/db';
import { createBackup, restoreBackup, verifyDatabase } from '../../src/services/backup';
import { applySchema, SCHEMA_VERSION } from '../../src/utils/schema';
import { openDatabase } from '../../src/utils/sqlite';

function freshDatabase() {
  return openDatabase(join(mkdtempSync(join(tmpdir(), 'nerdscroll-schema-')), 'test.sqlite'));
}

function seedUserWithActivity(database: Database) {
  database.run(`insert into users (id, email, password_hash) values ('u1', 'a@example.com', 'x')`);
  database.run(`insert into user_profiles (user_id) values ('u1')`);
  database.run(`insert into sessions (id, user_id, expires_at) values ('s1', 'u1', '2999-01-01T00:00:00.000000Z')`);
  database.run(`insert into content_items (id, title, canonical_url, summary) values ('c1', 'T', 'u', 's')`);
  database.run(`insert into user_events (id, user_id, content_item_id, event_type) values ('e1', 'u1', 'c1', 'like')`);
  database.run(`
    insert into recommendation_impressions (id, user_id, content_item_id, request_id, rank_position, final_score)
    values ('i1', 'u1', 'c1', 'r1', 1, 0.5)
  `);
}

function count(database: Database, table: string) {
  return (database.query(`select count(*) as n from ${table}`).get() as { n: number }).n;
}

describe('applySchema', () => {
  test('applies every version to an empty file and re-running is a no-op', () => {
    const database = freshDatabase();
    applySchema(database);
    expect((database.query('pragma user_version').get() as { user_version: number }).user_version).toBe(SCHEMA_VERSION);
    const tables = database.query(`select name from sqlite_master where type = 'table' order by name`).all();

    applySchema(database);
    expect(database.query(`select name from sqlite_master where type = 'table' order by name`).all()).toEqual(tables);
    expect(tables).toHaveLength(25);
  });

  test('defaults timestamps to ISO-8601 UTC with microseconds', () => {
    const database = freshDatabase();
    applySchema(database);
    database.run(`insert into users (id, email, password_hash) values ('u1', 'a@example.com', 'x')`);
    const row = database.query('select created_at from users').get() as { created_at: string };
    expect(row.created_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);
  });

  test('deleting a user cascades to sessions, profile, events and impressions', () => {
    const database = freshDatabase();
    applySchema(database);
    seedUserWithActivity(database);

    database.run(`delete from users where id = 'u1'`);
    for (const table of ['sessions', 'user_profiles', 'user_events', 'recommendation_impressions']) {
      expect(count(database, table)).toBe(0);
    }
    expect(count(database, 'content_items')).toBe(1);
  });

  test('json_valid and boolean checks reject bad values', () => {
    const database = freshDatabase();
    applySchema(database);
    database.run(`insert into users (id, email, password_hash) values ('u1', 'a@example.com', 'x')`);

    expect(() => database.run(`insert into user_profiles (user_id, topic_weights) values ('u1', 'not json')`)).toThrow();
    expect(() =>
      database.run(`insert into content_items (id, title, canonical_url, summary, is_published) values ('c1', 'T', 'u', 's', 2)`),
    ).toThrow();
    expect(() =>
      database.run(`insert into seed_collections (id, name, active, created_by) values ('sc1', 'n', 'yes', 'u1')`),
    ).toThrow();
  });

  test('foreign keys are enforced', () => {
    const database = freshDatabase();
    applySchema(database);
    expect(() => database.run(`insert into sessions (id, user_id, expires_at) values ('s1', 'missing', 'x')`)).toThrow();
  });
});

describe('migrating a v1 database', () => {
  function v1Database() {
    const path = join(mkdtempSync(join(tmpdir(), 'nerdscroll-v1-')), 'live.sqlite');
    const database = openDatabase(path);
    applySchema(database, 1);
    return { path, database };
  }

  const value = (database: Database, sql: string) => Object.values(database.query(sql).get() as object)[0];

  test('one admin, no profile, nothing else', () => {
    const { path, database } = v1Database();
    database.run(`insert into users (id, email, password_hash, role) values ('u1', 'admin@example.com', 'kept-hash', 'admin')`);
    database.run(`insert into sessions (id, user_id, expires_at) values ('s1', 'u1', '2999')`);
    const snapshot = migrateDatabase(database, path)!;

    expect(database.query('select id, email, password_hash, role from users').all())
      .toEqual([{ id: 'u1', email: 'admin@example.com', password_hash: 'kept-hash', role: 'admin' }]);
    expect(database.query('select user_id, wild_rate, onboarding_topics from user_profiles').all())
      .toEqual([{ user_id: 'u1', wild_rate: 0.2, onboarding_topics: '[]' }]);
    expect(count(database, 'sessions')).toBe(1);
    // The snapshot is the untouched v1 file, readable by the previous release.
    expect(verifyDatabase(snapshot)).toEqual({ version: 1, users: 1 });
    expect(statSync(snapshot).mode & 0o777).toBe(0o600);
    expect(migrateDatabase(database, path)).toBeNull();
  });

  test('articles, duplicate links, onboarding topics and old engagement', () => {
    const { path, database } = v1Database();
    seedUserWithActivity(database);
    database.run(`update user_profiles set onboarding_topics = '["Roman History","roman history","x"]', topic_weights = '{"law":2.25}'`);
    database.run(`insert into users (id, email, password_hash) values ('u2', 'b@example.com', 'x')`);
    database.run(`insert into content_items (id, title, canonical_url, summary) values ('c2', 'T2', 'u', '')`);
    database.run(`insert into seed_collections (id, name, active, created_by) values ('s', 'Law', 1, 'u1'), ('t', 'Art', 1, 'u1')`);
    const link = database.query(`
      insert into seed_collection_items (id, collection_id, content_item_id, seed_type, seed_value, created_by, created_at)
      values (?, ?, ?, 'category', ?, 'u1', ?)
    `);
    link.run('newer', 's', 'c1', 'Category:Law', '2026-02-01');
    link.run('older', 's', 'c1', 'Law', '2026-01-01');
    link.run('newest', 's', 'c1', 'Law', '2026-03-01');
    link.run('other', 't', 'c1', 'Art', '2026-03-01');
    link.run('second', 's', 'c2', 'Law', '2026-03-01');
    link.run('null-a', 's', null, 'Law', '2026-03-01');
    link.run('null-b', 's', null, 'Law', '2026-03-01');
    database.run(`
      insert into recommendation_impressions (id, user_id, content_item_id, request_id, rank_position, final_score, clicked, liked)
      values ('i2', 'u1', 'c1', 'r2', 1, 0.5, 1, 1), ('i3', 'u1', 'c2', 'r2', 2, 0.5, 0, 0)
    `);
    migrateDatabase(database, path);

    expect((database.query('select id from seed_collection_items order by id').all() as any[]).map((row) => row.id))
      .toEqual(['null-a', 'null-b', 'older', 'other', 'second']);
    expect(() => link.run('again', 's', 'c1', 'Law', '2026-04-01')).toThrow('UNIQUE');
    expect(database.query('select collection_id, category from collection_sources order by 1').all())
      .toEqual([{ collection_id: 's', category: 'Law' }, { collection_id: 't', category: 'Art' }]);
    expect(database.query('select user_id, key from user_topics join topics on id = topic_id').all())
      .toEqual([{ user_id: 'u1', key: 'search:roman history' }]);
    expect(value(database, `select topic_weights from user_profiles where user_id = 'u1'`)).toBe('{"law":2.25}');
    expect(count(database, 'user_profiles')).toBe(2);
    // Served-only cards are unread again; clicked and liked ones stay seen.
    expect(database.query('select content_item_id, opened_at is not null as opened, liked_at is not null as liked, read_at from user_article_states').all())
      .toEqual([{ content_item_id: 'c1', opened: 1, liked: 1, read_at: null }]);
    expect(count(database, 'recommendation_impressions')).toBe(3);
    expect(database.query('pragma foreign_key_check').all()).toEqual([]);
  });

  test('a failed migration changes nothing and leaves no snapshot behind', () => {
    const { path, database } = v1Database();
    database.run('create table topics (id text)'); // Collides with v2.
    expect(() => migrateDatabase(database, path)).toThrow();
    expect(value(database, 'pragma user_version')).toBe(1);
    expect((database.query('pragma table_info(content_items)').all() as any[]).some((column) => column.name === 'monthly_views')).toBe(false);
    expect(readdirSync(join(path, '..')).filter((name) => name.endsWith('.bak'))).toEqual([]);
  });
});

describe('backup and restore', () => {
  test('a snapshot of a live WAL database restores exactly, and old ones are pruned', () => {
    const directory = mkdtempSync(join(tmpdir(), 'nerdscroll-backup-'));
    const live = join(directory, 'live.sqlite');
    const database = openDatabase(live);
    applySchema(database);
    seedUserWithActivity(database); // Still only in the WAL.
    const backups = join(directory, 'backups');
    for (const day of ['01', '02', '03']) createBackup(database, backups, 2, new Date(`2026-01-${day}T09:00:00Z`));
    writeFileSync(join(backups, 'unrelated.txt'), 'keep');
    const { path } = createBackup(database, backups, 2, new Date('2026-01-04T09:00:00Z'));
    expect(readdirSync(backups).sort()).toEqual(['nerdscroll-2026-01-03.sqlite', 'nerdscroll-2026-01-04.sqlite', 'unrelated.txt']);

    database.run('delete from users');
    expect(() => restoreBackup(path, live)).toThrow(); // The app is still running.
    expect(count(database, 'users')).toBe(0);
    database.close();

    const { previous, users } = restoreBackup(path, live);
    expect(users).toBe(1);
    expect(existsSync(previous!)).toBe(true);
    const restored = openDatabase(live);
    applySchema(restored);
    for (const table of ['users', 'sessions', 'user_events', 'recommendation_impressions', 'content_items']) {
      expect(count(restored, table)).toBe(1);
    }
    writeFileSync(join(directory, 'broken.sqlite'), 'not a database');
    expect(() => restoreBackup(join(directory, 'broken.sqlite'), live)).toThrow();
    expect(count(restored, 'users')).toBe(1);
  });
});

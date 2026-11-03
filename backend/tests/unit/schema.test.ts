import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
  test('applies v1 to an empty file and re-running is a no-op', () => {
    const database = freshDatabase();
    applySchema(database);
    expect((database.query('pragma user_version').get() as { user_version: number }).user_version).toBe(SCHEMA_VERSION);
    const tables = database.query(`select name from sqlite_master where type = 'table' order by name`).all();

    applySchema(database);
    expect(database.query(`select name from sqlite_master where type = 'table' order by name`).all()).toEqual(tables);
    expect(tables).toHaveLength(9);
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

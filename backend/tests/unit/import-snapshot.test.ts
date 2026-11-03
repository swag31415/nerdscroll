import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { convertJson, convertTimestamp, runImport } from '../../scripts/import-postgres-snapshot';

const T = 'timestamp with time zone';
const COLUMNS: Record<string, Array<[string, string]>> = {
  users: [['id', 'text'], ['email', 'text'], ['password_hash', 'text'], ['role', 'text'], ['created_at', T], ['last_active_at', T]],
  sessions: [['id', 'text'], ['user_id', 'text'], ['expires_at', T], ['created_at', T]],
  user_profiles: [
    ['user_id', 'text'], ['onboarding_topics', 'jsonb'], ['explicit_interests', 'jsonb'], ['topic_weights', 'jsonb'],
    ['keyword_weights', 'jsonb'], ['model_version', 'text'], ['updated_at', T],
  ],
  content_items: [
    ['id', 'text'], ['wikipedia_page_id', 'bigint'], ['title', 'text'], ['canonical_url', 'text'], ['summary', 'text'],
    ['thumbnail', 'text'], ['language', 'text'], ['source_type', 'text'], ['quality_flags', 'jsonb'], ['quality_score', 'real'],
    ['is_published', 'boolean'], ['fetched_at', T], ['last_refreshed_at', T],
  ],
  content_features: [
    ['content_item_id', 'text'], ['topics', 'jsonb'], ['keywords', 'jsonb'], ['collections', 'jsonb'],
    ['recency_score', 'real'], ['quality_score', 'real'], ['updated_at', T],
  ],
  seed_collections: [['id', 'text'], ['name', 'text'], ['description', 'text'], ['active', 'boolean'], ['created_by', 'text'], ['created_at', T]],
  seed_collection_items: [
    ['id', 'text'], ['collection_id', 'text'], ['content_item_id', 'text'], ['seed_type', 'text'], ['seed_value', 'text'],
    ['seed_label', 'text'], ['boost_weight', 'real'], ['status', 'text'], ['ingestion_error', 'text'], ['created_by', 'text'],
    ['created_at', T], ['updated_at', T],
  ],
  user_events: [
    ['id', 'text'], ['user_id', 'text'], ['content_item_id', 'text'], ['event_type', 'text'], ['dwell_seconds', 'integer'],
    ['metadata', 'jsonb'], ['created_at', T],
  ],
  recommendation_impressions: [
    ['id', 'text'], ['user_id', 'text'], ['content_item_id', 'text'], ['request_id', 'text'], ['rank_position', 'integer'],
    ['final_score', 'real'], ['explanation', 'jsonb'], ['score_breakdown', 'jsonb'], ['model_version', 'text'],
    ['clicked', 'boolean'], ['liked', 'boolean'], ['created_at', T],
  ],
};

// Values in the snapshot's text format: double-encoded JSON, "+00" timestamps, true/false.
const dbl = (value: unknown) => JSON.stringify(JSON.stringify(value));
const ROWS: Record<string, Array<Record<string, string | null>>> = {
  users: [
    { id: 'u1', email: 'admin@example.com', password_hash: 'hash', role: 'admin', created_at: '2026-04-24 22:25:37.883761+00', last_active_at: '2026-04-24 22:27:25.863839+00' },
  ],
  sessions: [
    { id: 'expired-token', user_id: 'u1', expires_at: '2026-05-01 22:25:37.893+00', created_at: '2026-04-24 22:25:37.893063+00' },
    { id: 'live-token', user_id: 'u1', expires_at: '2999-01-01 00:00:00+00', created_at: '2026-04-24 22:25:37.893063+00' },
  ],
  user_profiles: [
    { user_id: 'u1', onboarding_topics: dbl(['ai']), explicit_interests: '[]', topic_weights: dbl({ ai: 2.2, b: 1 }), keyword_weights: '{}', model_version: 'content-v1', updated_at: '2026-04-24 22:25:42.486473+00' },
  ],
  content_items: [
    { id: '233488', wikipedia_page_id: '233488', title: 'Machine learning', canonical_url: 'u', summary: 's', thumbnail: '', language: 'en', source_type: 'wikipedia', quality_flags: dbl([]), quality_score: '0.85', is_published: 'true', fetched_at: '2026-04-24 22:26:06.521563+00', last_refreshed_at: '2026-04-24 22:26:06.521563+00' },
  ],
  content_features: [
    { content_item_id: '233488', topics: dbl(['machine learning']), keywords: dbl(['learning']), collections: dbl(['AI']), recency_score: '1', quality_score: '0.85', updated_at: '2026-04-24 22:26:06.521563+00' },
  ],
  seed_collections: [
    { id: 'sc1', name: 'AI', description: 'd', active: 'true', created_by: 'u1', created_at: '2026-04-24 22:26:06.270661+00' },
  ],
  seed_collection_items: [
    { id: 'sci1', collection_id: 'sc1', content_item_id: '233488', seed_type: 'article', seed_value: 'Machine learning', seed_label: 'Machine learning', boost_weight: '1', status: 'ready', ingestion_error: '', created_by: 'u1', created_at: '2026-04-24 22:26:06.521563+00', updated_at: '2026-04-24 22:26:06+00' },
  ],
  user_events: [
    { id: 'e1', user_id: 'u1', content_item_id: '233488', event_type: 'like', dwell_seconds: '42', metadata: dbl({ source: 'feed' }), created_at: '2026-04-24 22:27:31.98373+00' },
  ],
  recommendation_impressions: [
    { id: 'i1', user_id: 'u1', content_item_id: '233488', request_id: 'r1', rank_position: '1', final_score: '0.235', explanation: dbl({ matchedTopics: [], reason: 'Pulled from curated collection AI' }), score_breakdown: dbl({ final: 0.235 }), model_version: 'content-v1', clicked: 'false', liked: 'true', created_at: '2026-04-24 22:27:25.899373+00' },
  ],
};

function buildFixture(overrides: { auditRows?: Partial<Record<string, number>>; rows?: typeof ROWS } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'nerdscroll-import-'));
  const rows = overrides.rows || ROWS;
  const source = new Database(join(dir, 'source.sqlite'), { create: true });
  for (const [table, columns] of Object.entries(COLUMNS)) {
    const name = `nerdscroll.public.${table}`;
    source.run(`create table "${name}" (${columns.map(([column]) => `"${column}" TEXT`).join(', ')})`);
    const insert = source.query(`insert into "${name}" values (${columns.map(() => '?').join(', ')})`);
    for (const row of rows[table]) {
      insert.run(...columns.map(([column]) => row[column] ?? null));
    }
  }
  source.close();

  const dump = join(dir, 'nerdscroll.dump');
  writeFileSync(dump, 'fixture dump bytes');
  const audit = {
    snapshot_date: '2026-10-12',
    files: [{ name: 'nerdscroll.dump', sha256: new Bun.CryptoHasher('sha256').update('fixture dump bytes').digest('hex') }],
    databases: [{
      name: 'nerdscroll',
      tables: Object.entries(COLUMNS).map(([table, columns]) => ({
        schema: 'public',
        name: table,
        rows: overrides.auditRows?.[table] ?? rows[table].length,
        columns: columns.map(([column, type], index) => ({ column_name: column, data_type: type, ordinal_position: index + 1 })),
      })),
    }],
  };
  writeFileSync(join(dir, 'audit.json'), JSON.stringify(audit));

  return {
    dir,
    options: {
      source: join(dir, 'source.sqlite'),
      audit: join(dir, 'audit.json'),
      dump,
      target: join(dir, 'target.sqlite'),
      manifest: join(dir, 'manifest.json'),
      now: new Date('2026-11-03T00:00:00Z'),
    },
  };
}

describe('value conversion', () => {
  test('timestamps become ISO-8601 UTC with 6 fractional digits', () => {
    expect(convertTimestamp('2026-04-24 22:25:42.486473+00')).toBe('2026-04-24T22:25:42.486473Z');
    expect(convertTimestamp('2026-05-01 22:25:37.893+00')).toBe('2026-05-01T22:25:37.893000Z');
    expect(convertTimestamp('2026-04-24 22:26:06+00')).toBe('2026-04-24T22:26:06.000000Z');
    expect(() => convertTimestamp('2026-04-24 22:26:06+02')).toThrow();
  });

  test('jsonb is decoded once or twice and must be an object or array', () => {
    expect(convertJson(dbl({ a: 1 }))).toBe('{"a":1}');
    expect(convertJson('[1,2]')).toBe('[1,2]');
    expect(() => convertJson('"plain string"')).toThrow();
    expect(() => convertJson('42')).toThrow();
  });
});

describe('runImport', () => {
  test('converts, skips expired sessions, verifies hashes and writes a manifest', async () => {
    const { options } = buildFixture();
    const manifest = await runImport(options);

    expect(manifest.totals).toEqual({ sourceRows: 10, imported: 9, skipped: 1 });
    expect(manifest.skippedExpiredSessions).toHaveLength(1);
    expect(JSON.stringify(manifest)).not.toContain('expired-token');
    expect(existsSync(`${options.target}.tmp`)).toBe(false);
    expect(JSON.parse(readFileSync(options.manifest, 'utf8')).tables.users.sha256).toBe((manifest.tables as any).users.sha256);

    const target = new Database(options.target, { readonly: true });
    const profile = target.query('select * from user_profiles').get() as any;
    expect(profile.topic_weights).toBe('{"ai":2.2,"b":1}');
    expect(profile.onboarding_topics).toBe('["ai"]');
    expect(profile.updated_at).toBe('2026-04-24T22:25:42.486473Z');
    const item = target.query('select * from content_items').get() as any;
    expect(item.quality_score).toBe(0.85);
    expect(item.is_published).toBe(1);
    expect(item.wikipedia_page_id).toBe(233488);
    const impression = target.query('select * from recommendation_impressions').get() as any;
    expect([impression.clicked, impression.liked]).toEqual([0, 1]);
    expect(JSON.parse(impression.explanation).reason).toBe('Pulled from curated collection AI');
    expect((target.query('select id from sessions').all() as any[]).map((row) => row.id)).toEqual(['live-token']);
    expect((target.query('pragma user_version').get() as any).user_version).toBe(1);
    target.close();
  });

  test('refuses to overwrite an existing target unless backing it up', async () => {
    const { options } = buildFixture();
    writeFileSync(options.target, 'existing');
    await expect(runImport(options)).rejects.toThrow(/Refusing to overwrite/);
    expect(readFileSync(options.target, 'utf8')).toBe('existing');

    const manifest = await runImport({ ...options, backupExisting: true });
    expect(readFileSync(manifest.target.backupOfExisting!, 'utf8')).toBe('existing');
  });

  test('refuses when a source row count does not match audit.json', async () => {
    const { options } = buildFixture({ auditRows: { users: 2 } });
    await expect(runImport(options)).rejects.toThrow(/row count mismatch for users/);
    expect(existsSync(options.target)).toBe(false);
    expect(existsSync(`${options.target}.tmp`)).toBe(false);
  });

  test('refuses when the dump hash does not match audit.json', async () => {
    const { options } = buildFixture();
    writeFileSync(options.dump, 'tampered');
    await expect(runImport(options)).rejects.toThrow(/Dump sha256 mismatch/);
    expect(existsSync(options.target)).toBe(false);
  });

  test('fails closed on an unconvertible value and leaves no files', async () => {
    const rows = { ...ROWS, users: [{ ...ROWS.users[0], created_at: '2026-04-24 22:25:37+05' }] };
    const { options } = buildFixture({ rows });
    await expect(runImport(options)).rejects.toThrow(/must be UTC/);
    expect(existsSync(options.target)).toBe(false);
    expect(existsSync(`${options.target}.tmp`)).toBe(false);
  });
});

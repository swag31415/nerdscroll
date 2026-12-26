import { beforeEach, describe, expect, test } from 'bun:test';
import { claimForTest, crashForTest } from './jobControls';
import { STARTER_TOPICS } from '../../src/services/starterTopics';
import { recoverJobs, runNextJob } from '../../src/services/jobs';
import { refreshArticles, refreshViews } from '../../src/services/ingestion';
import { tick } from '../../src/services/maintenance';
import { popularityPercentile, VIEW_THRESHOLDS } from '../../src/services/popularity';
import { parseTopic, seedStarterTopics } from '../../src/services/topics';
import { db } from '../../src/utils/db';
import { adminCookie, call, drainJobs, reader, resetDatabase, scalar } from '../helpers';
import { wikimedia } from '../setup';

beforeEach(resetDatabase);

describe('choosing topics', () => {
  test('a user with no profile row can finish onboarding', async () => {
    const { id, cookie } = await adminCookie();
    db.run('delete from user_profiles');
    const saved = await call('/api/preferences/onboarding', { cookie, body: { topics: ['Physics', 'Category:Roman law', 'black holes'] } });
    expect(saved.status).toBe(200);
    expect(saved.json.topics.map((topic: any) => topic.key)).toEqual(['starter:physics', 'category:Roman law', 'search:black holes']);
    expect((await call('/api/me', { cookie })).json.user).toMatchObject({ id, hasOnboarding: true });
    expect(scalar('select count(*) from user_profiles where user_id = ?', id)).toBe(1);
  });

  test('topic references normalise prefixes and reject junk', () => {
    expect(parseTopic(' category:roman_law ').key).toBe('category:Roman law');
    expect(parseTopic('PHYSICS').key).toBe('starter:physics');
    expect(parseTopic('search:Physics').key).toBe('search:physics');
    for (const bad of ['', 'x', '***', 'starter:nope', 'Category:', 'Category:a|b', 'y'.repeat(101), 7, null]) {
      expect(() => parseTopic(bad)).toThrow();
    }
  });

  test('ingestion runs in jobs, never in the request, and reports progress', async () => {
    const { cookie } = await reader('a@example.com');
    const saved = await call('/api/preferences/topics', { method: 'PUT', cookie, body: { topics: ['Category:Roman law'] } });
    expect(wikimedia.requests).toHaveLength(0);
    expect(saved.json.topics[0]).toMatchObject({ status: 'queued', articleCount: 0 });

    await runNextJob();
    const partial = (await call('/api/feed/status', { cookie })).json;
    expect(partial.filling).toBe(true);
    expect(partial.topics[0]).toMatchObject({ status: 'filling', targetCount: 60 });
    expect(partial.topics[0].articleCount).toBeGreaterThan(10);

    await drainJobs();
    const done = (await call('/api/feed/status', { cookie })).json;
    expect(done).toMatchObject({ filling: false, topics: [{ status: 'ready' }] });
    // 60 pages, minus those with no summary and the stubs.
    const usable = [...Array(45).keys()].map((n) => 900_001 + n).concat([...Array(15).keys()].map((n) => 901_001 + n)).filter((id) => id % 13 !== 0 && id % 19 !== 0);
    expect(done.topics[0].articleCount).toBe(usable.length);
    expect(scalar(`select count(*) from content_items where summary = ''`)).toBe(0);
  });

  test('a topic with no articles is reported as empty', async () => {
    const { cookie } = await reader('a@example.com');
    await call('/api/preferences/topics', { method: 'PUT', cookie, body: { topics: ['Category:No such thing'] } });
    await drainJobs();
    expect((await call('/api/feed/status', { cookie })).json).toMatchObject({ filling: false, topics: [{ status: 'empty' }] });
  });

  test('topics can be added, removed and replaced within limits', async () => {
    const { cookie } = await reader('a@example.com');
    expect((await call('/api/preferences/topics', { cookie, body: { topic: 'Physics' } })).json.topics).toHaveLength(1);
    const added = await call('/api/preferences/topics', { cookie, body: { topic: 'Music' } });
    expect(added.json.topics).toHaveLength(2);
    const removed = await call(`/api/preferences/topics/${added.json.topics[0].id}`, { method: 'DELETE', cookie });
    expect(removed.json.topics.map((topic: any) => topic.label)).toEqual(['Music']);
    expect((await call('/api/preferences/topics/nope', { method: 'DELETE', cookie })).status).toBe(404);
    expect((await call('/api/preferences/topics', { method: 'PUT', cookie, body: { topics: [] } })).status).toBe(400);
    const many = Array.from({ length: 21 }, (_, n) => `subject ${n}`);
    expect((await call('/api/preferences/topics', { method: 'PUT', cookie, body: { topics: many } })).status).toBe(400);
  });
});

describe('topic search', () => {
  test('returns categories and a text search with article counts', async () => {
    const { cookie } = await reader('a@example.com');
    seedStarterTopics();
    const { json } = await call('/api/topics/search?q=Category:Roman%20law', { cookie });
    expect(json.partial).toBe(false);
    expect(json.suggestions).toEqual([
      { key: 'category:Roman law', label: 'Roman law', type: 'category', articleCount: 45, subcategoryCount: 2 },
      { key: 'search:Roman law', label: 'Roman law', type: 'search', articleCount: 170, subcategoryCount: null },
    ]);
    expect((await call('/api/topics/search?q=phys', { cookie })).json.suggestions[0]).toMatchObject({ key: 'starter:physics', type: 'starter' });
  });

  test('still offers starter topics when Wikipedia is down', async () => {
    const { cookie } = await reader('a@example.com');
    seedStarterTopics();
    wikimedia.failures.push(new Response('', { status: 500 }));
    const { status, json } = await call('/api/topics/search?q=music', { cookie });
    expect(status).toBe(200);
    expect(json).toMatchObject({ partial: true, suggestions: [{ key: 'starter:music' }] });
  });

  test("never reveals another reader's custom topics", async () => {
    const other = await reader('other@example.com');
    await call('/api/preferences/topics', { cookie: other.cookie, body: { topic: 'my secret hobby' } });
    const { cookie } = await reader('a@example.com');
    const found = await call('/api/topics/search?q=secret%20nothing%20matches', { cookie });
    expect(found.json.suggestions).toEqual([]);
  });
});

describe('jobs', () => {
  test('one active job per topic, however often it is chosen', async () => {
    const [a, b] = [await reader('a@example.com'), await reader('b@example.com')];
    for (const { cookie } of [a, a, b]) await call('/api/preferences/topics', { method: 'PUT', cookie, body: { topics: ['black holes'] } });
    expect(scalar('select count(*) from jobs')).toBe(1);
  });

  test('a job interrupted by a crash resumes without skipping or duplicating', async () => {
    const { cookie } = await reader('a@example.com');
    await call('/api/preferences/topics', { method: 'PUT', cookie, body: { topics: ['black holes'] } });
    await runNextJob();
    claimForTest();
    expect(await runNextJob()).toBe(false);
    expect(recoverJobs()).toBe(1);
    await drainJobs();
    expect(scalar(`select status from jobs`)).toBe('done');
    const ids = db.query('select content_item_id as id from topic_articles').all() as Array<{ id: string }>;
    expect(new Set(ids.map((row) => row.id)).size).toBe(ids.length);
    expect(ids.length).toBeGreaterThanOrEqual(60);
  });

  test('a job that keeps crashing the process ends as failed', () => {
    crashForTest(6);
    recoverJobs();
    expect(scalar('select status from jobs')).toBe('failed');
  });

  test('failures back off, rate limits wait without using attempts', async () => {
    const { cookie } = await reader('a@example.com');
    await call('/api/preferences/topics', { method: 'PUT', cookie, body: { topics: ['black holes'] } });
    wikimedia.failures.push(new Response('', { status: 500 }));
    await runNextJob();
    let job = db.query('select * from jobs').get() as any;
    expect(job).toMatchObject({ status: 'queued', attempts: 1 });
    expect(Date.parse(job.run_at) - Date.now()).toBeGreaterThan(10_000);
    expect((await call('/api/feed/status', { cookie })).json.topics[0].status).toBe('retrying');

    db.run(`update jobs set run_at = '2000-01-01'`);
    wikimedia.failures.push(new Response('', { status: 429, headers: { 'retry-after': '90' } }));
    await runNextJob();
    job = db.query('select * from jobs').get();
    expect(job).toMatchObject({ status: 'queued', attempts: 1 });
    expect(Date.parse(job.run_at) - Date.now()).toBeGreaterThan(85_000);
  });
});

describe('starter topics', () => {
  test('seeding is idempotent and fills each topic once', async () => {
    seedStarterTopics();
    seedStarterTopics();
    expect(STARTER_TOPICS).toHaveLength(30);
    expect(scalar('select count(*) from topics where starter = 1')).toBe(30);
    expect(scalar('select count(*) from jobs')).toBe(30);
    await drainJobs();
    const jobs = scalar('select count(*) from jobs');
    seedStarterTopics();
    expect(scalar('select count(*) from jobs')).toBe(jobs);
    const smallest = scalar('select min(n) from (select count(*) as n from topic_articles group by topic_id)');
    expect(smallest).toBeGreaterThanOrEqual(20);
  });
});

describe('repair and popularity', () => {
  test('repairs old rows, keeps good summaries and unpublishes deleted pages', async () => {
    const insert = db.query(`insert into content_items (id, wikipedia_page_id, title, canonical_url, summary) values (?, ?, 'Old', 'u', ?)`);
    insert.run('100', 100, '');
    insert.run('130', 130, 'An older summary that is still fine to show.');
    insert.run('99000001', 99_000_001, 'This page was deleted from Wikipedia since.');
    expect(await refreshArticles()).toEqual({ again: false, result: { refreshed: 1 } });
    expect(db.query('select summary, image_license from content_items where id = 100').get()).toMatchObject({ image_license: 'CC BY-SA 4.0' });
    expect(scalar('select summary from content_items where id = 130')).toStartWith('An older');
    expect(scalar('select is_published from content_items where id = 99000001')).toBe(0);
  });

  test('percentiles compare with all of Wikipedia, and unknown stays unknown', () => {
    expect(VIEW_THRESHOLDS).toHaveLength(99);
    expect([...VIEW_THRESHOLDS].sort((a, b) => a - b)).toEqual([...VIEW_THRESHOLDS]);
    expect(popularityPercentile(0)).toBe(0);
    expect(popularityPercentile(10_000_000)).toBe(99);
    expect(popularityPercentile(VIEW_THRESHOLDS[49] + 1)).toBeGreaterThanOrEqual(50);
    expect(popularityPercentile(null)).toBeNull();
  });

  test('stubs stay out of feeds, and old rows that prove to be stubs leave them', async () => {
    db.run(`insert into content_items (id, wikipedia_page_id, title, canonical_url, summary) values ('190', 190, 'Old stub', 'u', 's')`);
    await refreshArticles();
    expect(db.query('select skip_reason, grade, body_bytes from content_items').get()).toEqual({ skip_reason: 'stub', grade: 'Stub', body_bytes: 900 });

    const { cookie } = await reader('a@example.com');
    await call('/api/preferences/topics', { method: 'PUT', cookie, body: { topics: ['Category:Roman law'] } });
    await drainJobs();
    const linked = (db.query('select content_item_id as id from topic_articles').all() as any[]).map((row) => Number(row.id));
    expect(linked.some((id) => id % 19 === 0)).toBe(false);
    const skipped = JSON.parse(scalar(`select skipped from topics where key = 'category:Roman law'`));
    expect(skipped.stub).toBeGreaterThan(0);
    expect(skipped.no_summary).toBeGreaterThan(0);
  });

  test('maintenance queues due work once and rests after repeated failure', () => {
    db.run(`insert into content_items (id, wikipedia_page_id, title, canonical_url, summary) values ('98', 98, 't', 'u', 's')`);
    tick();
    tick();
    expect(scalar('select count(*) from jobs')).toBe(2); // Repair and view counts.
    db.run(`update jobs set status = 'failed'`);
    tick();
    expect(scalar('select count(*) from jobs')).toBe(2);
    db.run(`update jobs set updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-2 hours')`);
    tick();
    expect(scalar(`select count(*) from jobs where status = 'queued'`)).toBe(2);
  });

  test('view counts are fetched once and marked as checked', async () => {
    db.run(`insert into content_items (id, wikipedia_page_id, title, canonical_url, summary) values ('22', 22, 't', 'u', 's'), ('98', 98, 't', 'u', 's')`);
    await refreshViews();
    expect(scalar('select monthly_views from content_items where id = 98')).toBe(30);
    expect(scalar('select monthly_views from content_items where id = 22')).toBeNull();
    wikimedia.requests.length = 0;
    await refreshViews();
    expect(wikimedia.requests).toHaveLength(0);
  });
});

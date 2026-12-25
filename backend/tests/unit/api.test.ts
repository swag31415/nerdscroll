import { beforeEach, describe, expect, test } from 'bun:test';
import { app } from '../../src/app';
import { db } from '../../src/utils/db';
import { adminCookie, call, drainJobs, reader, resetDatabase, scalar } from '../helpers';
import { wikimedia } from '../setup';

beforeEach(resetDatabase);

describe('access and input', () => {
  const PUBLIC = new Set(['/api/health', '/api/me', '/api/auth/registration', '/api/auth/register', '/api/auth/login', '/api/auth/logout', '/api/auth/reset']);
  const routes = [...new Map(app.routes
    .filter((route) => route.path.startsWith('/api/') && !route.path.includes('*') && route.method !== 'ALL')
    .map((route) => [`${route.method} ${route.path}`, route])).values()];

  test('every non-public route needs a session, and admin routes need an admin', async () => {
    const { cookie } = await reader('a@example.com');
    const checked = routes.filter((route) => !PUBLIC.has(route.path) || (route.path === '/api/me' && route.method !== 'GET'));
    expect(checked.length).toBeGreaterThan(50);
    for (const { method, path } of checked) {
      const body = method === 'GET' ? undefined : {};
      const url = path.replace(':id', 'x');
      expect([url, (await call(url, { method, body })).status]).toEqual([url, 401]);
      if (path.includes('/admin/')) expect([url, (await call(url, { method, body, cookie })).status]).toEqual([url, 403]);
    }
  });

  test('malformed input is always a 4xx', async () => {
    const { cookie } = await adminCookie();
    const writes = routes.filter((route) => ['POST', 'PUT', 'PATCH'].includes(route.method) && !/logout|sign-out|reset-learning/.test(route.path));
    const bodies = ['{', '[]', 'null', '"x"', '{"email":{},"password":[],"name":{},"topics":[{}],"topic":{},"events":[null],"active":"yes","wildRate":"1","key":7,"weight":"x","adjust":"x","label":{},"days":"x","articleIds":[1],"token":1,"newPassword":2,"currentPassword":[],"seedType":1,"expiresInDays":"x","reason":{}}'];
    for (const { method, path } of writes) {
      for (const body of bodies) {
        const { status } = await call(path.replace(':id', 'x'), { method, body, cookie });
        expect([path, body, status >= 400 && status < 500]).toEqual([path, body, !/like|save$|\/retry/.test(path) || status !== 200]);
      }
    }
    expect((await call('/api/auth/login', { method: 'POST', body: 'x', headers: { 'content-type': 'text/plain' } })).status).toBe(415);
    expect((await call('/api/auth/login', { body: { email: 'a'.repeat(70_000), password: 'x' } })).status).toBe(413);
  });

  test('writes from other origins are refused, even from a sibling subdomain', async () => {
    const { cookie } = await adminCookie();
    for (const site of ['cross-site', 'same-site']) {
      const headers = { 'sec-fetch-site': site, origin: 'https://evil.example.com' };
      expect((await call('/api/auth/logout', { method: 'POST', cookie, headers })).json.code).toBe('CROSS_ORIGIN');
    }
    expect((await call('/api/auth/logout', { method: 'POST', cookie, headers: { 'sec-fetch-site': 'same-origin' } })).status).toBe(200);
  });

  test('responses carry security headers and are not cached', async () => {
    const { headers } = await call('/api/me');
    expect(headers.get('content-security-policy')).toContain("default-src 'self'");
    expect(headers.get('cache-control')).toBe('no-store');
    expect((await call('/api/nope')).json.code).toBe('NOT_FOUND');
  });

  test('health reports state without calling Wikipedia', async () => {
    const { status, json } = await call('/api/health');
    expect(status).toBe(200);
    expect(json).toMatchObject({ status: 'degraded', database: true, redis: false });
    expect(wikimedia.requests).toHaveLength(0);
  });
});

describe('collections', () => {
  test('duplicate names, missing collections and unknown seeds have clear errors', async () => {
    const { cookie } = await adminCookie();
    const create = () => call('/api/admin/collections', { cookie, body: { name: 'Law' } });
    const { json: { collection } } = await create();
    expect((await create()).json.code).toBe('COLLECTION_NAME_TAKEN');
    expect((await call('/api/admin/collections/nope/publish', { cookie, body: { active: true } })).status).toBe(404);
    const add = (id: string, seedType: string, seedValue: string) => call(`/api/admin/collections/${id}/items`, { cookie, body: { seedType, seedValue } });
    expect((await add('nope', 'category', 'Roman law')).json.code).toBe('COLLECTION_NOT_FOUND');
    expect((await add(collection.id, 'category', 'Category:Missing')).json.code).toBe('CATEGORY_NOT_FOUND');
    expect((await add(collection.id, 'article', 'Missing')).json.code).toBe('ARTICLE_NOT_FOUND');
    wikimedia.failures.push(new Response('', { status: 500 }));
    expect((await add(collection.id, 'article', 'Article 5')).json.code).toBe('WIKIPEDIA_UNAVAILABLE');
  });

  test('the "Category:" prefix works, and loading twice adds new articles, not duplicates', async () => {
    const { cookie } = await adminCookie();
    const { json: { collection } } = await call('/api/admin/collections', { cookie, body: { name: 'Law' } });
    const add = async (seedValue: string) => {
      const response = await call(`/api/admin/collections/${collection.id}/items`, { cookie, body: { seedType: 'category', seedValue } });
      expect(response.status).toBe(202);
      await drainJobs();
      return (await call(`/api/admin/jobs/${response.json.job.id}`, { cookie })).json.job;
    };
    const first = await add('Category:Roman law');
    expect(first.status).toBe('done');
    expect(first.result.linked).toBeGreaterThanOrEqual(30);
    await add('roman law');
    expect(scalar('select count(*) from collection_sources')).toBe(2 - 1);
    const total = scalar('select count(*) from seed_collection_items');
    expect(total).toBeGreaterThan(first.result.linked);
    expect(scalar('select count(distinct content_item_id) from seed_collection_items')).toBe(total);

    // Curated articles reach a reader who has chosen no topics.
    const { cookie: readerCookie } = await reader('a@example.com');
    const { items } = (await call('/api/feed?count=5', { cookie: readerCookie })).json;
    expect(items).toHaveLength(5);
    expect(items[0]).toMatchObject({ collections: ['Law'], why: { deal: { kind: 'library', deck: null } } });
    await call(`/api/admin/collections/${collection.id}/publish`, { cookie, body: { active: false } });
    expect((await call('/api/feed', { cookie: readerCookie })).json.items).toHaveLength(0);
  });

  test('failed jobs can be retried', async () => {
    const { cookie } = await adminCookie();
    db.run(`insert into jobs (id, type, dedupe_key, status, attempts) values ('j1', 'refresh_views', 'refresh_views', 'failed', 6)`);
    const retried = await call('/api/admin/jobs/j1/retry', { method: 'POST', cookie });
    expect(retried.json.job.status).toBe('queued');
    await drainJobs();
    expect((await call('/api/admin/jobs', { cookie })).json.counts).toEqual({ queued: 0, running: 0, failed: 0 });
  });
});

test('no route shows one member anything about another', async () => {
  const a = await reader('a@example.com');
  const b = await reader('b@example.com');
  await call('/api/me', { method: 'PATCH', cookie: a.cookie, body: { name: 'Private Name' } });
  await call('/api/decks', { cookie: a.cookie, body: { key: 'my private subject', label: 'Hidden label' } });
  await call('/api/preferences', { method: 'PATCH', cookie: a.cookie, body: { wildRate: 0 } });
  await call('/api/decks', { cookie: b.cookie, body: { key: 'Category:Tiny category' } });
  await drainJobs();
  const [saved, muted, queued] = (await call('/api/feed?count=3', { cookie: a.cookie })).json.items;
  await call(`/api/articles/${saved.id}/save`, { method: 'PUT', cookie: a.cookie });
  await call(`/api/articles/${muted.id}/dismiss`, { method: 'PUT', cookie: a.cookie, body: { reason: 'topic_now' } });
  await call(`/api/articles/${queued.id}/queue`, { method: 'PUT', cookie: a.cookie });
  await call('/api/feed/events', { cookie: a.cookie, body: { events: [
    { articleId: saved.id, type: 'viewed', visibleMs: 2000 }, { articleId: saved.id, type: 'read', readId: 'opening-1', activeMs: 60_000 },
  ] } });
  const tables = ['user_article_states', 'user_topics', 'mutes', 'feed_queue', 'reading_sessions', 'user_profiles', 'sessions'];
  const ofA = () => JSON.stringify(tables.map((table) => db.query(`select * from ${table} where user_id = ?`).all(a.id)));
  const before = ofA();
  const { decks: [deck], mutes: [mute] } = (await call('/api/decks', { cookie: a.cookie })).json;
  const own = (await call('/api/me/export', { cookie: a.cookie })).json;
  expect(JSON.stringify(own)).toContain(saved.id); // What the sweep looks for is really there.

  const secrets = [a.id, 'a@example.com', 'Private Name', 'private subject', 'Hidden label', deck.id, mute.id, ...[saved, muted, queued].map((item: any) => `"${item.id}"`)];
  const paths = new Map(app.routes.filter((route) => route.path.startsWith('/api/') && !route.path.includes('*') && route.method !== 'ALL').map((route) => [`${route.method} ${route.path}`, route]));
  for (const { method, path } of paths.values()) {
    if (/logout|sign-out/.test(path) || (method === 'DELETE' && path === '/api/me')) continue;
    for (const id of path.includes(':id') ? [saved.id, deck.id, mute.id, a.id] : ['']) {
      const url = path.replace(':id', id) + (path.endsWith('/search') ? '?q=private' : path.endsWith('/stats') ? '?since=2020-01-01' : '');
      const { status, json } = await call(url, { method, cookie: b.cookie, body: method === 'GET' ? undefined : { adjust: 'more' } });
      if (id) expect([method, url, status >= 400 || method === 'DELETE']).toEqual([method, url, true]);
      const text = JSON.stringify(json);
      expect([method, url, secrets.filter((secret) => text.includes(secret))]).toEqual([method, url, []]);
    }
  }
  expect(ofA()).toBe(before);
});

test('analytics: readers see their own activity, admins see totals only', async () => {
  const a = await reader('a@example.com');
  const b = await reader('b@example.com');
  await call('/api/preferences/topics', { method: 'PUT', cookie: a.cookie, body: { topics: ['black holes'] } });
  await drainJobs();
  const [item] = (await call('/api/feed?count=1', { cookie: a.cookie })).json.items;
  await call('/api/feed/events', { cookie: a.cookie, body: { events: [{ articleId: item.id, type: 'viewed', visibleMs: 2000 }, { articleId: item.id, type: 'opened' }] } });

  const own = (await call('/api/analytics/me/summary', { cookie: a.cookie })).json;
  expect(own.summary).toEqual({ impressions: 1, clicks: 1, likes: 0 });
  expect(own.recentRecommendations[0]).toMatchObject({ title: item.title, clicked: true, explanation: { kind: 'deck', deck: 'black holes' } });
  expect((await call('/api/analytics/me/summary', { cookie: b.cookie })).json.summary.impressions).toBe(0);

  const login = await call('/api/auth/login', { body: { email: 'admin@example.com', password: 'correct-horse' } });
  const overview = await call('/api/analytics/admin/overview', { cookie: login.headers.getSetCookie().map((cookie) => cookie.split(';')[0]).join('; ') });
  expect(overview.json.funnel).toEqual({ impressions: 1, clicks: 1, likes: 0 });
  expect(JSON.stringify(overview.json)).not.toContain('a@example.com');
});

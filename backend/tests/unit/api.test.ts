import { beforeEach, describe, expect, test } from 'bun:test';
import server from '../../src/index';
import { loadServedTopicCounts } from '../../src/services/recommender';
import { db, nowIso, toJson } from '../../src/utils/db';

const TABLES = [
  'recommendation_impressions', 'user_events', 'seed_collection_items', 'seed_collections',
  'content_features', 'content_items', 'sessions', 'user_profiles', 'users',
];

function clearTables() {
  for (const table of TABLES) {
    db.run(`delete from ${table}`);
  }
}

async function call(path: string, init: RequestInit & { cookie?: string } = {}) {
  const headers = new Headers(init.headers);
  if (init.cookie) headers.set('cookie', init.cookie);
  if (init.body) headers.set('content-type', 'application/json');
  return server.fetch(new Request(`http://localhost${path}`, { ...init, headers }));
}

async function register(email: string, password = 'correct-horse') {
  const response = await call('/api/auth/register', { method: 'POST', body: JSON.stringify({ email, password }) });
  expect(response.status).toBe(200);
  return sessionCookie(response);
}

function sessionCookie(response: Response) {
  const header = response.headers.get('set-cookie') || '';
  return header.split(';')[0];
}

function userId(email: string) {
  return (db.query('select id from users where email = ?').get(email) as { id: string }).id;
}

function seedContent(adminId: string) {
  const now = nowIso();
  db.query(`insert into content_items (id, wikipedia_page_id, title, canonical_url, summary, quality_score, fetched_at, last_refreshed_at)
            values ('233488', 233488, 'Machine learning', 'https://en.wikipedia.org/?curid=233488', 'ML summary', 0.85, ?, ?)`).run(now, now);
  db.query(`insert into content_features (content_item_id, topics, keywords, collections, recency_score, quality_score)
            values ('233488', ?, ?, ?, 1, 0.85)`).run(toJson(['machine learning', 'data science']), toJson(['learning']), toJson(['AI']));
  db.query(`insert into seed_collections (id, name, active, created_by) values ('sc1', 'AI', 1, ?)`).run(adminId);
  db.query(`insert into seed_collection_items (id, collection_id, content_item_id, seed_type, seed_value, created_by)
            values ('sci1', 'sc1', '233488', 'article', 'Machine learning', ?)`).run(adminId);
}

beforeEach(clearTables);

describe('auth and session lifecycle', () => {
  test('register, login, me, logout, and expired sessions', async () => {
    await register('Admin@Example.com');
    expect((await call('/api/auth/register', { method: 'POST', body: JSON.stringify({ email: 'admin@example.com', password: 'correct-horse' }) })).status).toBe(409);

    expect((await call('/api/auth/login', { method: 'POST', body: JSON.stringify({ email: 'admin@example.com', password: 'wrong-pass' }) })).status).toBe(401);
    const login = await call('/api/auth/login', { method: 'POST', body: JSON.stringify({ email: 'admin@example.com', password: 'correct-horse' }) });
    expect(login.status).toBe(200);
    const cookie = sessionCookie(login);

    const me = await (await call('/api/me', { cookie })).json();
    expect(me).toMatchObject({ authenticated: true, user: { email: 'admin@example.com', role: 'admin', hasOnboarding: false } });

    const sessionId = decodeURIComponent(cookie.split('=')[1]);
    db.query('update sessions set expires_at = ? where id = ?').run('2000-01-01T00:00:00.000000Z', sessionId);
    expect((await (await call('/api/me', { cookie })).json()).authenticated).toBe(false);
    db.query('update sessions set expires_at = ? where id = ?').run('2999-01-01T00:00:00.000000Z', sessionId);

    await call('/api/auth/logout', { method: 'POST', cookie });
    expect(db.query('select count(*) as n from sessions where id = ?').get(sessionId)).toEqual({ n: 0 });
    expect((await (await call('/api/me', { cookie })).json()).authenticated).toBe(false);
  });

  test('argon2id hash with the snapshot parameters verifies and rejects safely', async () => {
    const hash = await Bun.password.hash('correct-horse', { algorithm: 'argon2id', memoryCost: 65536, timeCost: 2 });
    expect(hash).toContain('$argon2id$v=19$m=65536,t=2,p=1$');
    expect(await Bun.password.verify('correct-horse', hash)).toBe(true);
    expect(await Bun.password.verify('wrong-pass', hash)).toBe(false);
  });
});

describe('recommendations and analytics', () => {
  test('feed persists single-encoded impressions and engagement updates them', async () => {
    const cookie = await register('admin@example.com');
    const adminId = userId('admin@example.com');
    seedContent(adminId);

    const onboarding = await call('/api/preferences/onboarding', {
      method: 'POST', cookie, body: JSON.stringify({ topics: ['Machine Learning', 'mathematics', 'technology'] }),
    });
    expect(onboarding.status).toBe(200);
    expect((await (await call('/api/me', { cookie })).json()).user.hasOnboarding).toBe(true);

    const feed = await (await call('/api/feed?count=5', { cookie })).json();
    expect(feed.posts).toHaveLength(1);
    expect(feed.inventory).toEqual({
      eligible: 1,
      unseen: 1,
      refillAttempted: false,
      refillAdded: 0,
      refillPending: false,
      refillFailed: false,
    });
    expect(feed.posts[0].explanation).toMatchObject({ matchedTopics: ['machine learning'], collections: ['AI'] });

    const impression = db.query('select explanation, score_breakdown, clicked, liked from recommendation_impressions').get() as any;
    expect(typeof JSON.parse(impression.explanation)).toBe('object');
    expect(JSON.parse(impression.score_breakdown).final).toBe(feed.posts[0].scoreBreakdown.final);
    expect(await loadServedTopicCounts(adminId)).toEqual({ 'machine learning': 1 });

    // Impressions older than 7 days drop out of the served-topic window.
    db.run(`update recommendation_impressions set created_at = '2000-01-01T00:00:00.000000Z'`);
    expect(await loadServedTopicCounts(adminId)).toEqual({});

    for (const eventType of ['click', 'like']) {
      const response = await call('/api/feed/engagement', {
        method: 'POST', cookie, body: JSON.stringify({ contentItemId: '233488', eventType, dwellSeconds: 30 }),
      });
      expect(response.status).toBe(200);
    }
    expect(db.query('select clicked, liked from recommendation_impressions').get()).toEqual({ clicked: 1, liked: 1 });
    const profile = db.query('select topic_weights from user_profiles where user_id = ?').get(adminId) as any;
    expect(JSON.parse(profile.topic_weights)['data science']).toBeCloseTo(3.5);

    const exhausted = await (await call('/api/feed?count=5', { cookie })).json();
    expect(exhausted.posts).toEqual([]);
    expect(exhausted.inventory).toEqual({
      eligible: 1,
      unseen: 0,
      refillAttempted: false,
      refillAdded: 0,
      refillPending: false,
      refillFailed: false,
    });

    const missing = await call('/api/feed/engagement', {
      method: 'POST', cookie, body: JSON.stringify({ contentItemId: 'nope', eventType: 'click' }),
    });
    expect(missing.status).toBe(404);
  });

  test('personal and admin analytics match the fixture', async () => {
    const adminCookie = await register('admin@example.com');
    const userCookie = await register('reader@example.com');
    const adminId = userId('admin@example.com');
    const readerId = userId('reader@example.com');
    seedContent(adminId);

    const insert = db.query(`insert into recommendation_impressions
      (id, user_id, content_item_id, request_id, rank_position, final_score, explanation, clicked, liked, created_at)
      values (?, ?, '233488', 'r', 1, 0.5, ?, ?, ?, ?)`);
    insert.run('i1', adminId, toJson({ reason: 'first' }), 1, 0, '2026-01-01T00:00:00.000001Z');
    insert.run('i2', adminId, toJson({ reason: 'second' }), 1, 1, '2026-01-02T00:00:00.000000Z');
    insert.run('i3', readerId, toJson({ reason: 'third' }), 0, 0, '2026-01-03T00:00:00.000000Z');

    const personal = await (await call('/api/analytics/me/summary', { cookie: adminCookie })).json();
    expect(personal.summary).toEqual({ impressions: 2, clicks: 2, likes: 1 });
    expect(personal.recentRecommendations.map((row: any) => row.explanation.reason)).toEqual(['second', 'first']);
    expect(personal.recentRecommendations[0]).toMatchObject({ clicked: true, liked: true, title: 'Machine learning' });

    expect((await call('/api/analytics/admin/overview', { cookie: userCookie })).status).toBe(403);
    const overview = await (await call('/api/analytics/admin/overview', { cookie: adminCookie })).json();
    expect(overview.funnel).toEqual({ impressions: 3, clicks: 2, likes: 1 });
    expect(overview.inventory).toEqual({ curated_items: 1, recommendable_items: 1, collections: 1 });
    expect(overview.collections).toEqual([{ collection_name: 'AI', impressions: 3, clicks: 2, likes: 1 }]);
    expect(overview.recentRecommendations[0]).toMatchObject({ email: 'reader@example.com', clicked: false, liked: false });
  });

  test('admin collections create, list and publish', async () => {
    const cookie = await register('admin@example.com');
    const created = await (await call('/api/admin/collections', { method: 'POST', cookie, body: JSON.stringify({ name: 'Math' }) })).json();
    expect(created.collection).toMatchObject({ name: 'Math', active: true });

    const published = await (await call(`/api/admin/collections/${created.collection.id}/publish`, {
      method: 'POST', cookie, body: JSON.stringify({ active: false }),
    })).json();
    expect(published.collection).toEqual({ id: created.collection.id, active: false });

    const listed = await (await call('/api/admin/collections', { cookie })).json();
    expect(listed.collections).toEqual([{ id: created.collection.id, name: 'Math', description: '', active: false, item_count: 0 }]);
  });
});

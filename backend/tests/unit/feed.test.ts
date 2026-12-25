import { beforeEach, describe, expect, test } from 'bun:test';
import { rank, type Candidate, type Reader } from '../../src/services/ranking';
import { seedStarterTopics } from '../../src/services/topics';
import { db } from '../../src/utils/db';
import { call, drainJobs, reader, resetDatabase, scalar } from '../helpers';

beforeEach(resetDatabase);

async function readyReader(email = 'a@example.com', topics = ['Category:Roman law', 'black holes'], surprise = 0) {
  const account = await reader(email);
  await call('/api/preferences', { method: 'PATCH', cookie: account.cookie, body: { surprise } });
  await call('/api/preferences/topics', { method: 'PUT', cookie: account.cookie, body: { topics } });
  await drainJobs();
  return account;
}

const ids = (response: { json: any }) => response.json.items.map((item: any) => item.id) as string[];
const viewed = (articleId: string, visibleMs = 1500) => ({ articleId, type: 'viewed', visibleMs });

describe('feed pagination', () => {
  test('pages do not repeat, and stay the same while articles arrive', async () => {
    const { cookie } = await readyReader();
    const first = await call('/api/feed?count=10', { cookie });
    const second = await call(`/api/feed?count=10&cursor=${first.json.nextCursor}`, { cookie });
    expect(first.json.items).toHaveLength(10);

    await call('/api/preferences/topics', { cookie, body: { topic: 'glaciers' } });
    await drainJobs();
    const secondAgain = await call(`/api/feed?count=10&cursor=${first.json.nextCursor}`, { cookie });
    expect(ids(secondAgain)).toEqual(ids(second));

    const all = [...ids(first)];
    let cursor = first.json.nextCursor;
    let more = true;
    while (more) {
      const page = await call(`/api/feed?count=30&cursor=${cursor}`, { cookie });
      all.push(...ids(page));
      ({ nextCursor: cursor, hasMore: more } = page.json);
    }
    expect(new Set(all).size).toBe(all.length);
    expect(all.length).toBeGreaterThan(150);

    // The end is not final: the same cursor continues once more has arrived.
    await drainJobs();
    expect((await call(`/api/feed?count=5&cursor=${cursor}`, { cookie })).json.items.length).toBeGreaterThan(0);
  });

  test('fetching never marks articles as seen; a view does', async () => {
    const { id, cookie } = await readyReader();
    const first = await call('/api/feed?count=5', { cookie });
    const reload = await call('/api/feed?count=5', { cookie });
    expect(ids(reload)).toEqual(ids(first));
    expect(scalar('select count(*) from recommendation_impressions')).toBe(0);

    const seen = ids(first)[0];
    expect((await call('/api/feed/events', { cookie, body: { events: [viewed(seen), viewed(seen)] } })).json).toEqual({ accepted: 2, unknownArticleIds: [] });
    expect(ids(await call('/api/feed?count=30', { cookie }))).not.toContain(seen);
    expect(scalar('select count(*) from recommendation_impressions where user_id = ?', id)).toBe(1);
    expect(scalar(`select count(*) from user_events where event_type = 'view'`)).toBe(1);
    expect((await call('/api/me/history', { cookie })).json.items.map((item: any) => item.id)).toEqual([seen]);
  });

  test('count is clamped to 1..30 and bad input is a 400', async () => {
    const { cookie } = await readyReader();
    for (const [count, length] of [['-1', 1], ['0', 1], ['1000', 30], ['', 10]] as const) {
      expect((await call(`/api/feed?count=${count}`, { cookie })).json.items).toHaveLength(length);
    }
    expect((await call('/api/feed?count=ten', { cookie })).status).toBe(400);
    for (const cursor of ['zzz', Buffer.from('["x"]').toString('base64url'), Buffer.from('["x",-1]').toString('base64url')]) {
      expect((await call(`/api/feed?cursor=${cursor}`, { cookie })).json.code).toBe('INVALID_CURSOR');
    }
    const views = await call('/api/feed/events', { cookie, body: { events: [viewed('1', 999)] } });
    expect(views.status).toBe(400);
  });

  test("another reader's cursor, list and articles are out of reach", async () => {
    const a = await readyReader('a@example.com', ['my private subject']);
    const b = await readyReader('b@example.com', ['Category:Tiny category'], 1);
    const feedA = await call('/api/feed?count=3', { cookie: a.cookie });
    expect((await call(`/api/feed?cursor=${feedA.json.nextCursor}`, { cookie: b.cookie })).status).toBe(410);

    const secret = ids(feedA)[0];
    expect((await call(`/api/articles/${secret}/save`, { method: 'PUT', cookie: a.cookie })).status).toBe(200);
    expect((await call('/api/me/saved', { cookie: b.cookie })).json.items).toEqual([]);
    expect((await call(`/api/articles/${secret}/save`, { method: 'PUT', cookie: b.cookie })).status).toBe(404);
    expect((await call('/api/feed/events', { cookie: b.cookie, body: { events: [viewed(secret)] } })).json.unknownArticleIds).toEqual([secret]);
    const feedB = await call('/api/feed?count=30', { cookie: b.cookie });
    const ownedByA = new Set((db.query(`select content_item_id as id from topic_articles ta join topics t on t.id = ta.topic_id where t.kind = 'search'`).all() as any[]).map((row) => row.id));
    expect(ids(feedB).some((id) => ownedByA.has(id))).toBe(false);
  });
});

describe('ranking', () => {
  const candidate: Candidate = {
    id: '1', topics: [{ id: 't', label: 'Space', weight: 1, match: 'source' }], categories: ['stars'], keywords: ['orbit'],
    quality: 0.8, popularityPercentile: 10, monthlyViews: 40, addedAt: new Date(0).toISOString(),
  };
  const person: Reader = { categoryWeights: { stars: 2 }, keywordWeights: {}, surprise: 0.2, maxTopicWeight: 1 };
  const context = { pick: 'topic' as const, recentTopicIds: [], seed: 's', now: 14 * 86_400_000 };

  test('the score is exactly the sum of the explained components', () => {
    for (const pick of ['topic', 'surprise', 'library'] as const) {
      const why = rank(candidate, person, { ...context, pick });
      expect(why.score).toBeCloseTo(why.components.reduce((sum, part) => sum + part.contribution, 0), 6);
    }
    expect(rank(candidate, person, context).freshness.value).toBe(0.5);
  });

  test('disliked interests lower the score, repetition lowers it, unknown popularity is neutral', () => {
    const base = rank(candidate, person, context).score;
    expect(rank(candidate, { ...person, categoryWeights: { stars: -2 } }, context).score).toBeLessThan(base);
    expect(rank(candidate, person, { ...context, recentTopicIds: ['t', 't'] }).score).toBeLessThan(base);
    const unknown = rank({ ...candidate, popularityPercentile: null }, person, context);
    expect(unknown.components.find((part) => part.name === 'popularity')!.value).toBe(0.5);
    expect(unknown.popularity.percentile).toBeNull();
  });

  test('surprise prefers obscure articles', () => {
    const obscure = rank(candidate, person, { ...context, pick: 'surprise' });
    const famous = rank({ ...candidate, popularityPercentile: 99 }, person, { ...context, pick: 'surprise' });
    expect(obscure.score).toBeGreaterThan(famous.score);
  });

  test('the surprise setting controls the mix', async () => {
    seedStarterTopics();
    const { cookie } = await readyReader('a@example.com', ['Category:Roman law', 'black holes'], 0);
    const kinds = async (surprise: number) => {
      await call('/api/preferences', { method: 'PATCH', cookie, body: { surprise } });
      return (await call('/api/feed?count=30', { cookie })).json.items.map((item: any) => item.why);
    };
    expect((await kinds(0)).every((why: any) => why.pick === 'topic' && !why.surprise && why.topics.length > 0)).toBe(true);
    expect((await kinds(1)).every((why: any) => why.surprise && why.topics.length === 0)).toBe(true);
    const mixed = (await kinds(0.5)).filter((why: any) => why.surprise).length;
    expect(mixed).toBeGreaterThan(4);
    expect(mixed).toBeLessThan(26);
    expect((await call('/api/preferences', { method: 'PATCH', cookie, body: { surprise: 1.1 } })).status).toBe(400);
  });
});

describe('likes, saves and dismissals', () => {
  test('repeating an action changes nothing, and undoing it restores the weights', async () => {
    const { id: userId, cookie } = await readyReader();
    const [article] = ids(await call('/api/feed?count=1', { cookie }));
    const weights = () => scalar('select topic_weights from user_profiles where user_id = ?', userId);
    const like = () => call(`/api/articles/${article}/like`, { method: 'PUT', cookie });

    expect((await like()).json.state).toMatchObject({ liked: true, dismissed: false });
    const once = weights();
    expect(Object.values(JSON.parse(once))).toEqual([1.5, 1.5, 1.5]);
    for (let n = 0; n < 5; n += 1) await like();
    expect(weights()).toBe(once);
    await call(`/api/articles/${article}/like`, { method: 'DELETE', cookie });
    expect(JSON.parse(weights())).toEqual({});
  });

  test('dwell uses the longest visible time, once', async () => {
    const { id: userId, cookie } = await readyReader();
    const [article] = ids(await call('/api/feed?count=1', { cookie }));
    const dwell = (visibleMs: number) => call('/api/feed/events', { cookie, body: { events: [{ articleId: article, type: 'dwell', visibleMs }] } });
    for (const ms of [30_000, 30_000, 10_000]) await dwell(ms);
    expect(scalar('select visible_ms from user_article_states where user_id = ?', userId)).toBe(30_000);
    expect(scalar('select applied_signal from user_article_states where user_id = ?', userId)).toBeCloseTo(0.25);
  });

  test('"not for me" hides the article and down-weights its topic', async () => {
    const { cookie } = await readyReader();
    const feed = await call('/api/feed?count=5', { cookie });
    const target = feed.json.items[0];
    const dismiss = await call(`/api/articles/${target.id}/dismiss`, { method: 'PUT', cookie, body: { reason: 'not_interested' } });
    expect(dismiss.json.state.dismissed).toBe(true);
    const topics = (await call('/api/preferences', { cookie })).json.topics;
    expect(topics.find((topic: any) => topic.id === target.why.topics[0].id).weight).toBeCloseTo(0.8);
    expect(ids(await call('/api/feed?count=30', { cookie }))).not.toContain(target.id);

    expect((await call(`/api/articles/${target.id}/dismiss`, { method: 'PUT', cookie, body: { reason: 'nope' } })).status).toBe(400);
    expect((await call(`/api/articles/${target.id}/dismiss`, { method: 'PUT', cookie })).status).toBe(200);
    await call(`/api/articles/${target.id}/dismiss`, { method: 'DELETE', cookie });
    expect((await call('/api/preferences', { cookie })).json.topics.every((topic: any) => topic.weight === 1)).toBe(true);
  });

  test('saved list paginates newest first', async () => {
    const { cookie } = await readyReader();
    const articles = ids(await call('/api/feed?count=5', { cookie }));
    for (const article of articles) {
      await call(`/api/articles/${article}/save`, { method: 'PUT', cookie });
      await Bun.sleep(2); // Timestamps have millisecond resolution.
    }
    const first = await call('/api/me/saved?count=3', { cookie });
    const second = await call(`/api/me/saved?count=3&cursor=${first.json.nextCursor}`, { cookie });
    expect([...ids(first), ...ids(second)]).toEqual([...articles].reverse());
    expect(second.json).toMatchObject({ hasMore: false, nextCursor: null });
    await call(`/api/articles/${articles[0]}/save`, { method: 'DELETE', cookie });
    expect(ids(await call('/api/me/saved', { cookie }))).not.toContain(articles[0]);
  });
});

test('cards carry image licence and attribution, or no image at all', async () => {
  const { cookie } = await readyReader();
  const { items } = (await call('/api/feed?count=30', { cookie })).json;
  for (const item of items) {
    const id = Number(item.id);
    expect(item.image === null).toBe(id % 3 === 0 || id % 7 === 0);
    if (item.image) expect(item.image).toMatchObject({ license: 'CC BY-SA 4.0', artist: 'Ex & Ample' });
    expect(item.textLicense.name).toBe('CC BY-SA 4.0');
  }
});

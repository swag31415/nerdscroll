import { beforeEach, describe, expect, test } from 'bun:test';
import { rank, type Candidate } from '../../src/services/ranking';
import type { Taste } from '../../src/services/taste';
import { seedStarterTopics } from '../../src/services/topics';
import { db } from '../../src/utils/db';
import { call, drainJobs, reader, resetDatabase, scalar } from '../helpers';

beforeEach(resetDatabase);

async function readyReader(email = 'a@example.com', topics = ['Category:Roman law', 'black holes'], wildRate = 0) {
  const account = await reader(email);
  await call('/api/preferences', { method: 'PATCH', cookie: account.cookie, body: { wildRate } });
  await call('/api/preferences/topics', { method: 'PUT', cookie: account.cookie, body: { topics } });
  await drainJobs();
  return account;
}

const ids = (response: { json: any }) => response.json.items.map((item: any) => item.id) as string[];
const viewed = (articleId: string, visibleMs = 1500) => ({ articleId, type: 'viewed', visibleMs });
const read = (cookie: string, articleId: string, activeMs: number, readId = 'first-opening') => (
  call('/api/feed/events', { cookie, body: { events: [{ articleId, type: 'read', readId, activeMs }] } })
);
const put = (cookie: string, path: string, body?: unknown) => call(path, { method: 'PUT', cookie, body });
const remove = (cookie: string, path: string) => call(path, { method: 'DELETE', cookie });
const feed = (cookie: string, count = 30) => call(`/api/feed?count=${count}`, { cookie });
const sum = (terms: any[]) => terms.reduce((total, term) => total + term.value, 0);

describe('feed pagination', () => {
  test('pages do not repeat, and stay the same while articles arrive', async () => {
    const { cookie } = await readyReader();
    const first = await feed(cookie, 10);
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
    expect(all.length).toBeGreaterThan(130);

    // The end is not final: the same cursor continues once more has arrived.
    await drainJobs();
    expect((await call(`/api/feed?count=5&cursor=${cursor}`, { cookie })).json.items.length).toBeGreaterThan(0);
  });

  test('fetching never marks articles as seen; a view does', async () => {
    const { id, cookie } = await readyReader();
    const first = await feed(cookie, 5);
    // Ties are broken per feed, so compare what is on offer, not the order.
    expect(scalar('select count(*) from recommendation_impressions')).toBe(0);
    expect(scalar('select count(*) from user_article_states')).toBe(0);

    const seen = ids(first)[0];
    expect((await call('/api/feed/events', { cookie, body: { events: [viewed(seen), viewed(seen)] } })).json).toEqual({ accepted: 2, unknownArticleIds: [] });
    let page = await feed(cookie);
    const later = ids(page);
    while (page.json.hasMore) {
      page = await call(`/api/feed?count=30&cursor=${page.json.nextCursor}`, { cookie });
      later.push(...ids(page));
    }
    expect(later).not.toContain(seen);
    expect(later).toEqual(expect.arrayContaining(ids(first).slice(1)));
    expect(scalar('select count(*) from recommendation_impressions where user_id = ?', id)).toBe(1);
    expect(scalar(`select count(*) from user_events where event_type = 'view'`)).toBe(1);
    expect(ids(await call('/api/me/history', { cookie }))).toEqual([seen]);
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
    expect((await call('/api/feed/events', { cookie, body: { events: [viewed('1', 999)] } })).status).toBe(400);
  });

  test("another reader's cursor, list and articles are out of reach", async () => {
    const a = await readyReader('a@example.com', ['my private subject']);
    const b = await readyReader('b@example.com', ['Category:Tiny category'], 1);
    const feedA = await feed(a.cookie, 3);
    expect((await call(`/api/feed?cursor=${feedA.json.nextCursor}`, { cookie: b.cookie })).status).toBe(410);

    const secret = ids(feedA)[0];
    expect((await put(a.cookie, `/api/articles/${secret}/save`)).status).toBe(200);
    expect(ids(await call('/api/me/saved', { cookie: b.cookie }))).toEqual([]);
    for (const path of ['save', 'like', 'dismiss', 'queue']) expect((await put(b.cookie, `/api/articles/${secret}/${path}`)).status).toBe(404);
    expect((await call(`/api/articles/${secret}/reader`, { cookie: b.cookie })).status).toBe(404);
    expect((await call('/api/feed/events', { cookie: b.cookie, body: { events: [viewed(secret)] } })).json.unknownArticleIds).toEqual([secret]);
    const ownedByA = new Set((db.query(`select content_item_id as id from topic_articles ta join topics t on t.id = ta.topic_id where t.kind = 'search'`).all() as any[]).map((row) => row.id));
    expect(ids(await feed(b.cookie)).some((id) => ownedByA.has(id))).toBe(false);
  });
});

describe('the score', () => {
  const addedAt = new Date(0).toISOString();
  const candidate: Candidate = {
    id: '1', decks: [{ id: 't', key: 'starter:space', label: 'Space', weight: 1.5, match: 'source' }], categories: ['Stars', 'Orbits'], grade: 'GA', addedAt,
  };
  const signal = { type: 'read' as const, articleId: '9', title: 'Hipparchus', at: '2026-11-03T10:00:00Z', points: 1.5, readMs: 180_000 };
  const none: Taste = { liked: new Map(), passed: new Map() };
  const later = 30 * 86_400_000;

  test('is exactly the sum of whole-number terms that carry their evidence', () => {
    const taste: Taste = {
      liked: new Map([['stars', { label: 'Stars', strength: 1.5, signals: [signal] }]]),
      passed: new Map([['orbits', { label: 'Orbits', articles: [{ articleId: '7', title: 'Seven' }, { articleId: '8', title: 'Eight' }] }]]),
    };
    const { score, terms } = rank(candidate, taste, 1000);
    expect(terms.map((term) => [term.key, term.label, term.value])).toEqual([
      ['deck', 'From your Space deck', 45], ['interest', 'Learned interest: Stars', 5], ['quality', 'Wikipedia Good Article', 8],
      ['freshness', 'New this week', 5], ['passed', 'Passed on 2 similar cards', -10],
    ]);
    expect(score).toBe(sum(terms));
    expect(terms[1].evidence).toMatchObject({ signalCount: 1, signals: [signal] });
    expect(terms[4].evidence).toMatchObject({ count: 2, articles: [{ articleId: '7' }, { articleId: '8' }] });
  });

  test('terms appear only when they apply, and interest cannot grow without limit', () => {
    expect(rank({ ...candidate, decks: [], grade: 'C' }, none, later)).toEqual({ score: 0, terms: [] });
    const fan: Taste = { ...none, liked: new Map([['stars', { label: 'Stars', strength: 9_999, signals: [signal] }]]) };
    expect(rank(candidate, fan, later).terms.find((term) => term.key === 'interest')!.value).toBe(25);
  });

  test('popularity is on the card and nowhere in the score', async () => {
    const { cookie } = await readyReader();
    db.run(`update content_items set monthly_views = 1000000`);
    const [item] = (await feed(cookie, 1)).json.items;
    expect(item.popularity.percentile).toBe(99);
    expect(JSON.stringify(item.why)).not.toMatch(/popular|views|percentile/i);
    expect(item.why.score).toBe(sum(item.why.terms));
  });
});

describe('dealing', () => {
  test('deck weights decide the share of the feed, and shares are reported', async () => {
    const { cookie } = await readyReader();
    const { decks } = (await call('/api/decks', { cookie })).json;
    const adjusted = (await call(`/api/decks/${decks[0].id}`, { method: 'PATCH', cookie, body: { weight: 3 } })).json.decks;
    expect(adjusted.map((deck: any) => deck.sharePercent)).toEqual([75, 25]);
    const { items } = (await feed(cookie, 20)).json;
    const dealt = items.filter((item: any) => item.why.deal.deck.id === decks[0].id);
    expect(dealt).toHaveLength(15);
    expect(dealt[0].why.deal).toMatchObject({ kind: 'deck', sharePercent: 75, wildRate: 0 });
    for (const { why } of items) expect(why.score).toBe(sum(why.terms));
  });

  test('wild cards follow the rate and come only from starter decks the reader does not follow', async () => {
    seedStarterTopics();
    await readyReader('other@example.com', ['someone elses secret']);
    const { cookie } = await readyReader('a@example.com', ['Physics', 'black holes']);
    const deals = async (wildRate: number) => {
      await call('/api/preferences', { method: 'PATCH', cookie, body: { wildRate } });
      return (await feed(cookie)).json.items.map((item: any) => item.why.deal);
    };
    expect((await deals(0)).every((deal: any) => deal.kind === 'deck')).toBe(true);
    const wild = await deals(1);
    expect(wild.every((deal: any) => deal.kind === 'wild' && deal.deck.key.startsWith('starter:') && deal.deck.key !== 'starter:physics')).toBe(true);
    expect(new Set(wild.map((deal: any) => deal.deck.key)).size).toBeGreaterThan(8);
    const mixed = (await deals(0.5)).filter((deal: any) => deal.kind === 'wild').length;
    expect(mixed).toBeGreaterThan(4);
    expect(mixed).toBeLessThan(26);
    expect((await call('/api/preferences', { method: 'PATCH', cookie, body: { wildRate: 1.1 } })).status).toBe(400);
    expect((await call('/api/preferences', { cookie: (await reader('new@example.com')).cookie })).json.wildRate).toBe(0.2);
  });

  test('a queued card is dealt first on the next page, can be undone, and a read one is refused', async () => {
    const { cookie } = await readyReader();
    const first = await feed(cookie, 5);
    const all = (db.query('select content_item_id as id from topic_articles').all() as any[]).map((row) => row.id);
    const [a, b, c] = all.filter((id) => !ids(first).includes(id));
    expect((await put(cookie, `/api/articles/${ids(first)[0]}/queue`)).json.code).toBe('ALREADY_DEALT');
    for (const id of [a, b]) expect((await put(cookie, `/api/articles/${id}/queue`)).json).toMatchObject({ queued: true, article: { id } });
    await remove(cookie, `/api/articles/${a}/queue`);
    const { items } = (await call(`/api/feed?count=3&cursor=${first.json.nextCursor}`, { cookie })).json;
    expect(items[0]).toMatchObject({ id: b, why: { deal: { kind: 'queued' } } });
    expect(items.map((item: any) => item.why.deal.kind)).toEqual(['queued', 'deck', 'deck']);

    await call('/api/feed/events', { cookie, body: { events: [viewed(b)] } });
    expect(ids(await call('/api/feed/queue', { cookie }))).toEqual([]);
    await read(cookie, c, 45_000);
    expect((await put(cookie, `/api/articles/${c}/queue`)).json.code).toBe('ALREADY_READ');
  });
});

describe('learning', () => {
  const interest = async (cookie: string) => (await call('/api/analytics/me/summary', { cookie })).json.topInterests.map((entry: any) => entry.weight);

  test('saving beats any read, reads need 30 seconds, and nothing else counts', async () => {
    const { cookie } = await readyReader();
    const [a, b] = ids(await feed(cookie, 2));
    await call('/api/feed/events', { cookie, body: { events: [viewed(a, 600_000), { articleId: a, type: 'opened' }] } });
    expect(await interest(cookie)).toEqual([]);
    await read(cookie, a, 29_000);
    expect(await interest(cookie)).toEqual([]);
    await read(cookie, a, 29_000); // A repeat adds nothing...
    expect(await interest(cookie)).toEqual([]);
    await read(cookie, a, 1_000, 'second-opening'); // ...but a second visit does.
    expect(await interest(cookie)).toEqual([1, 1, 1]);
    await read(cookie, b, 40_000); // The same readId elsewhere is a separate opening.
    expect(scalar('select read_ms from user_article_states where content_item_id = ?', b)).toBe(40_000);
    db.query('delete from user_article_states where content_item_id = ?').run(b);
    await read(cookie, a, 3_000_000);
    expect(await interest(cookie)).toEqual([2, 2, 2]);
    await call(`/api/articles/${a}/dismiss`, { method: 'PUT', cookie });
    expect(await interest(cookie)).toEqual([]);

    for (let n = 0; n < 3; n += 1) await put(cookie, `/api/articles/${b}/save`);
    expect(await interest(cookie)).toEqual([3, 3, 3]);
    await remove(cookie, `/api/articles/${b}/save`);
    expect(await interest(cookie)).toEqual([]);
  });

  test("today's Like button still works", async () => {
    const { cookie } = await readyReader();
    const [article] = ids(await feed(cookie, 1));
    expect((await put(cookie, `/api/articles/${article}/like`)).json.state).toMatchObject({ liked: true });
    expect(await interest(cookie)).toEqual([2, 2, 2]);
    expect((await remove(cookie, `/api/articles/${article}/like`)).json.state).toMatchObject({ liked: false });
    expect(await interest(cookie)).toEqual([]);
  });

  test('the reason on a card names what the reader read', async () => {
    const { cookie } = await readyReader();
    const [item] = (await feed(cookie, 1)).json.items;
    await read(cookie, item.id, 180_000);
    const terms = (await feed(cookie)).json.items.flatMap((entry: any) => entry.why.terms).filter((term: any) => term.key === 'interest');
    expect(terms.length).toBeGreaterThan(0);
    expect(terms[0].evidence.signals[0]).toMatchObject({ type: 'read', articleId: item.id, title: item.title, readMs: 180_000, at: expect.any(String) });
  });
});

test('resetting what the feed learned keeps saves, history and decks', async () => {
  const { cookie } = await readyReader();
  const items = (await feed(cookie, 4)).json.items;
  const [a, b, c, d] = items.map((item: any) => item.id);
  await put(cookie, `/api/articles/${a}/save`);
  await read(cookie, b, 120_000);
  await put(cookie, `/api/articles/${c}/dismiss`);
  await put(cookie, `/api/articles/${d}/dismiss`, { reason: 'too_niche' });
  await Bun.sleep(2);
  expect((await call('/api/me/reset-learning', { method: 'POST', cookie })).json.learningSince).toBeString();
  const learned = async () => (await call('/api/analytics/me/summary', { cookie })).json.topInterests;
  expect(await learned()).toEqual([]);
  const settings = (await call('/api/decks', { cookie })).json;
  expect(settings.nicheFloor).toBeNull();
  expect(settings.decks).toHaveLength(2);
  expect((await feed(cookie)).json.items.flatMap((item: any) => item.why.terms).some((term: any) => ['interest', 'passed'].includes(term.key))).toBe(false);
  expect((await call('/api/me/saved', { cookie })).json).toMatchObject({ total: 1, items: [{ id: a }] });
  await Bun.sleep(2);
  await read(cookie, b, 10_000, 'short-new-visit');
  expect(await learned()).toEqual([]);
  await read(cookie, b, 40_000, 'long-new-visit');
  expect((await learned()).length).toBeGreaterThan(0);
});

test('history says how a card was dealt and why it was dismissed; stats count since a moment', async () => {
  const { cookie } = await readyReader();
  const before = new Date(Date.now() - 1000).toISOString();
  const [a, b, c] = (await feed(cookie, 3)).json.items;
  expect(a.readMinutes).toBe(7);
  for (const { id } of [a, b, c]) await call('/api/feed/events', { cookie, body: { events: [viewed(id)] } });
  await put(cookie, `/api/articles/${a.id}/dismiss`, { reason: 'known' });
  await put(cookie, `/api/articles/${b.id}/dismiss`);
  await put(cookie, `/api/articles/${c.id}/save`);
  const items = (await call('/api/me/history', { cookie })).json.items;
  const row = (id: string) => items.find((item: any) => item.id === id);
  expect(row(a.id)).toMatchObject({ kind: 'deck', deck: { id: a.why.deal.deck.id, label: a.why.deal.deck.label }, dismissReason: 'known' });
  expect([row(b.id).dismissReason, row(c.id).dismissReason]).toEqual(['', null]);
  const stats = async (since: string) => (await call(`/api/me/stats?since=${encodeURIComponent(since)}`, { cookie })).json;
  expect(await stats(before)).toEqual({ seen: 3, saved: 1, read: 0 });
  expect(await stats('2999-01-01T00:00:00-05:00')).toEqual({ seen: 0, saved: 0, read: 0 });
  expect((await stats('yesterday-ish')).code).toBe('INVALID_INPUT');
});

describe('"not for me"', () => {
  const dismiss = (cookie: string, id: string, reason?: string) => put(cookie, `/api/articles/${id}/dismiss`, reason && { reason });

  test('topic_now mutes the deck for a week, until undone or unmuted', async () => {
    const { cookie } = await readyReader();
    const [item] = (await feed(cookie, 1)).json.items;
    const { mutes } = (await dismiss(cookie, item.id, 'topic_now')).json;
    expect(mutes).toHaveLength(1);
    expect(mutes[0]).toMatchObject({ deckId: item.why.deal.deck.id, label: item.why.deal.deck.label });
    expect((Date.parse(mutes[0].until) - Date.now()) / 86_400_000).toBeCloseTo(7, 2);
    const decksNow = async () => new Set((await feed(cookie)).json.items.map((entry: any) => entry.why.deal.deck.id));
    expect(await decksNow()).not.toContain(item.why.deal.deck.id);
    expect((await call('/api/decks', { cookie })).json.decks.find((deck: any) => deck.id === mutes[0].deckId)).toMatchObject({ sharePercent: 0, mutedUntil: mutes[0].until });

    expect((await remove(cookie, `/api/articles/${item.id}/dismiss`)).json).toMatchObject({ mutes: [], state: { dismissed: false } });
    expect(await decksNow()).toContain(item.why.deal.deck.id);

    await dismiss(cookie, item.id, 'topic_now');
    db.run(`update mutes set until = '2020'`);
    expect(await decksNow()).toContain(item.why.deal.deck.id);
    await dismiss(cookie, item.id, 'topic_now');
    const [mute] = (await call('/api/decks', { cookie })).json.mutes;
    const other = await reader('b@example.com');
    expect((await remove(other.cookie, `/api/decks/mutes/${mute.id}`)).status).toBe(404);
    expect((await remove(cookie, `/api/decks/mutes/${mute.id}`)).json.mutes).toEqual([]);
  });

  test('topic_now on a wild card mutes that starter deck', async () => {
    seedStarterTopics();
    const { cookie } = await readyReader('a@example.com', ['black holes'], 1);
    const [item] = (await feed(cookie, 1)).json.items;
    const { mutes } = (await dismiss(cookie, item.id, 'topic_now')).json;
    expect(mutes[0].deckId).toBe(item.why.deal.deck.id);
    const { items } = (await feed(cookie)).json;
    expect(items.some((entry: any) => entry.why.deal.deck.id === mutes[0].deckId)).toBe(false);
  });

  test('too_niche hides obscure cards for a while; known and poor_article only hide the card', async () => {
    const { cookie } = await readyReader();
    const [a, b, c] = ids(await feed(cookie, 3));
    for (const [id, reason] of [[a, 'known'], [b, 'poor_article']]) await dismiss(cookie, id, reason);
    const settings = async () => (await call('/api/decks', { cookie })).json;
    expect(await settings()).toMatchObject({ mutes: [], nicheFloor: null });
    expect(JSON.stringify((await feed(cookie)).json.items.map((item: any) => item.why))).not.toContain('Passed on');

    db.run('update content_items set monthly_views = 1');
    db.run(`update content_items set monthly_views = 9000000 where id in (select id from content_items where id not in ('${a}','${b}','${c}') limit 4)`);
    await dismiss(cookie, c, 'too_niche');
    const { nicheFloor } = await settings();
    expect(nicheFloor.because).toEqual([{ articleId: c, title: expect.any(String) }]);
    expect((await feed(cookie)).json.items).toHaveLength(4);
    await remove(cookie, `/api/articles/${c}/dismiss`);
    expect((await feed(cookie)).json.items).toHaveLength(30);
  });

  test('no reason counts against similar cards; unknown reasons are refused', async () => {
    const { cookie } = await readyReader();
    const [article] = ids(await feed(cookie, 1));
    expect((await dismiss(cookie, article, 'nope')).status).toBe(400);
    await dismiss(cookie, article);
    const items: any[] = [];
    for (let page = await feed(cookie); ; page = await call(`/api/feed?count=30&cursor=${page.json.nextCursor}`, { cookie })) {
      items.push(...page.json.items);
      if (!page.json.hasMore) break;
    }
    expect(items.map((item) => item.id)).not.toContain(article);
    const passed = items.flatMap((item) => item.why.terms).filter((term) => term.key === 'passed');
    expect(passed.length).toBeGreaterThan(0);
    expect(passed[0]).toMatchObject({ label: 'Passed on 1 similar card', value: -5, evidence: { articles: [{ articleId: article }] } });
  });
});

describe('moments', () => {
  test('a recap after 20 cards names what the last reads share and goes deeper', async () => {
    const { cookie } = await readyReader();
    const first = await feed(cookie, 10);
    for (const id of ids(first)) await read(cookie, id, 60_000);
    const page = await call(`/api/feed?count=10&cursor=${first.json.nextCursor}`, { cookie });
    const [recap] = page.json.moments;
    expect(recap).toMatchObject({ type: 'recap', topic: { type: 'category' }, afterArticleId: ids(page).at(-1) });
    expect(recap.reads.length).toBeGreaterThanOrEqual(2);
    expect(recap.goDeeper.categories).toContain(recap.topic.label);
    expect([...ids(first), ...ids(page)]).not.toContain(recap.goDeeper.id);
    // The same cursor gives the same moment, even after more reading.
    await read(cookie, ids(page)[0], 60_000);
    expect((await call(`/api/feed?count=10&cursor=${first.json.nextCursor}`, { cookie })).json.moments[0].reads).toEqual(recap.reads);
  });

  test('no reads, no recap; an old unread save comes back once', async () => {
    const { cookie } = await readyReader();
    const [article, recent] = ids(await feed(cookie, 2));
    for (const id of [article, recent]) await put(cookie, `/api/articles/${id}/save`);
    db.query(`update user_article_states set saved_at = '2026-01-01T00:00:00.000000Z' where content_item_id = ?`).run(article);
    const { moments, items } = (await feed(cookie)).json;
    expect(moments).toHaveLength(1);
    expect(moments[0]).toMatchObject({ type: 'resurface', afterArticleId: items[9].id, article: { id: article } });
    expect((await feed(cookie)).json.moments).toEqual([]);
  });
});

describe('binder and offline', () => {
  test('saved list: search, sorts, deck filter, paging and bulk removal', async () => {
    const { cookie } = await readyReader();
    const articles = (await feed(cookie, 12)).json.items;
    for (const { id } of articles) {
      await put(cookie, `/api/articles/${id}/save`);
      await Bun.sleep(2); // Timestamps have millisecond resolution.
    }
    const walk = async (query: string) => {
      const found: any[] = [];
      let cursor = '';
      do {
        const { json } = await call(`/api/me/saved?count=5&${query}${cursor && `&cursor=${cursor}`}`, { cookie });
        found.push(...json.items);
        cursor = json.nextCursor;
      } while (cursor);
      return found;
    };
    expect((await walk('')).map((item) => item.id)).toEqual(articles.map((item: any) => item.id).reverse());
    const rank = (grade: string) => ['FA', 'GA', 'C'].indexOf(grade);
    const byQuality = await walk('sort=quality');
    expect(byQuality).toHaveLength(12);
    expect(byQuality.map((item) => rank(item.grade))).toEqual(byQuality.map((item) => rank(item.grade)).sort((a, b) => a - b));
    const byDeck = await walk('sort=deck');
    expect(byDeck.map((item) => item.decks[0].label)).toEqual([...Array(6).fill('black holes'), ...Array(6).fill('Roman law')]);
    const filtered = await walk(`deck=${byDeck[0].decks[0].id}`);
    expect(filtered).toHaveLength(6);

    const [target] = articles;
    expect((await walk(`q=article%20${target.id}`)).map((item) => item.id)).toEqual([target.id]);
    expect(await walk('q=%25')).toEqual([]);
    const page = await call('/api/me/saved?count=5&sort=deck', { cookie });
    expect((await call(`/api/me/saved?sort=newest&cursor=${page.json.nextCursor}`, { cookie })).status).toBe(400);
    expect((await call('/api/me/saved?sort=x', { cookie })).status).toBe(400);

    const gone = articles.slice(0, 10).map((item: any) => item.id);
    expect((await call('/api/me/saved/remove', { cookie, body: { articleIds: [...gone, 'nope'] } })).json.removed.sort()).toEqual([...gone].sort());
    expect(await walk('')).toHaveLength(2);
  });

  test('offline cards are the latest dealt ones, compact and still credited', async () => {
    const { cookie } = await readyReader();
    const first = await feed(cookie, 30);
    await call(`/api/feed?count=30&cursor=${first.json.nextCursor}`, { cookie });
    await put(cookie, `/api/articles/${ids(first)[29]}/dismiss`);
    const { cards, textLicense } = (await call('/api/feed/offline', { cookie })).json;
    expect(cards).toHaveLength(50);
    expect(textLicense.name).toBe('CC BY-SA 4.0');
    expect(cards.some((card: any) => card.id === ids(first)[29])).toBe(false);
    expect(cards.find((card: any) => card.image).image).toMatchObject({ license: 'CC BY-SA 4.0', artist: 'Ex & Ample' });
    const { cookie: other } = await reader('b@example.com');
    expect((await call('/api/feed/offline', { cookie: other })).json.cards).toEqual([]);
  });
});

test('cards carry image licence and attribution, or no image at all', async () => {
  const { cookie } = await readyReader();
  for (const item of (await feed(cookie)).json.items) {
    const id = Number(item.id);
    expect(item.image === null).toBe(id % 3 === 0 || id % 7 === 0);
    if (item.image) expect(item.image).toMatchObject({ license: 'CC BY-SA 4.0', artist: 'Ex & Ample' });
    expect(item.textLicense.name).toBe('CC BY-SA 4.0');
  }
});

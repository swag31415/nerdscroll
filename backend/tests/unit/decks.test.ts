import { beforeEach, describe, expect, test } from 'bun:test';
import { isUsefulCategory } from '../../src/services/categories';
import { gradeOf } from '../../src/services/wikipedia';
import { adminCookie, call, drainJobs, reader, resetDatabase } from '../helpers';
import { seedStarterTopics } from '../../src/services/topics';
import { wikimedia } from '../setup';

beforeEach(resetDatabase);

test('only categories that say something about taste are used', () => {
  for (const name of ['Quantum mechanics', 'Nobel laureates in Physics', 'Roman jurists', 'Hellenistic-era philosophers']) expect(isUsefulCategory(name)).toBe(true);
  for (const name of [
    '1885 births', '2nd-century BC deaths', 'Alumni of the University of Paris', 'American people of Irish descent', 'Physics stubs',
    'Wikipedia articles needing cleanup', 'Animals described in 1758', '1900s establishments', 'Members of the French Academy of Sciences',
    'Recipients of the Order of the White Eagle', 'Lists of animals', 'A very long category about one small thing',
  ]) expect([name, isUsefulCategory(name)]).toEqual([name, false]);
});

test('one Good or Featured rating is enough; otherwise the most common wins', () => {
  const rated = (...names: string[]) => gradeOf(Object.fromEntries(names.map((name, index) => [String(index), { class: name }])));
  expect(rated('B', 'GA', 'B')).toBe('GA');
  expect(rated('C', 'B', 'B')).toBe('B');
  expect(rated('Stub', 'Stub', 'Start')).toBe('Stub');
  expect(rated('', 'NA')).toBe('');
});

describe('decks', () => {
  test('add with a name and weight, adjust in steps within limits, rename and remove', async () => {
    const { cookie } = await reader('a@example.com');
    const added = await call('/api/decks', { cookie, body: { key: 'category:Roman law', label: 'Lawyers', weight: 2 } });
    const [{ id }] = added.json.decks;
    expect(added.json.decks[0]).toMatchObject({ label: 'Lawyers', weight: 2, status: 'queued', articleCount: 0, sharePercent: 0 });
    await call('/api/decks', { cookie, body: { key: 'black holes' } });
    await drainJobs();
    const patch = async (body: object) => (await call(`/api/decks/${id}`, { method: 'PATCH', cookie, body })).json;
    expect((await patch({ adjust: 'fewer' })).decks[0].weight).toBe(1.33);
    for (let n = 0; n < 5; n += 1) await patch({ adjust: 'more' });
    const { decks, wildRate } = await patch({ label: '' });
    expect(decks[0]).toMatchObject({ label: 'Roman law', weight: 3 });
    expect(decks[0].sharePercent + decks[1].sharePercent).toBeCloseTo(100 * (1 - wildRate), 5);
    expect(decks[0]).toMatchObject({ status: 'ready', unreadCount: decks[0].articleCount, savedCount: 0 });
    expect((await patch({ weight: 9 })).code).toBe('INVALID_INPUT');
    expect((await patch({})).code).toBe('INVALID_INPUT');

    const other = await reader('b@example.com');
    for (const [method, path, body] of [['PATCH', '', { weight: 1 }], ['DELETE', '', undefined], ['PUT', '/mute', {}], ['DELETE', '/mute', undefined]] as const) {
      expect((await call(`/api/decks/${id}${path}`, { method, cookie: other.cookie, body })).status).toBe(404);
    }
    expect((await call(`/api/decks/${id}`, { method: 'DELETE', cookie })).json.decks).toHaveLength(1);
  });

  test('mute and unmute by hand', async () => {
    const { cookie } = await reader('a@example.com');
    const [{ id }] = (await call('/api/decks', { cookie, body: { key: 'black holes' } })).json.decks;
    const long = (await call(`/api/decks/${id}/mute`, { method: 'PUT', cookie, body: { days: 30 } })).json;
    const short = (await call(`/api/decks/${id}/mute`, { method: 'PUT', cookie, body: { days: 1 } })).json;
    expect(short.mutes).toHaveLength(1);
    expect(short.mutes[0].until < long.mutes[0].until).toBe(true);
    expect((await call(`/api/decks/${id}/mute`, { method: 'DELETE', cookie })).json.mutes).toEqual([]);
  });

  test('a learned topic needs two articles, shows why, and becomes a deck as is', async () => {
    const { cookie } = await reader('a@example.com');
    await call('/api/decks', { cookie, body: { key: 'black holes' } });
    await drainJobs();
    const learned = async () => (await call('/api/decks/learned', { cookie })).json.topics;
    const { items } = (await call('/api/feed?count=30', { cookie })).json;
    const [first] = items;
    await call(`/api/articles/${first.id}/save`, { method: 'PUT', cookie });
    expect(await learned()).toEqual([]);
    const second = items.find((item: any) => item.id !== first.id && item.categories.includes(first.categories[0]));
    await call(`/api/articles/${second.id}/save`, { method: 'PUT', cookie });
    const [topic] = await learned();
    expect(topic).toMatchObject({ strength: 6, articleCount: 2, evidence: [{ type: 'saved' }, { type: 'saved' }] });
    const muted = (await call('/api/decks/mutes', { cookie, body: { key: topic.key, days: 3 } })).json.mutes;
    expect(muted).toMatchObject([{ deckId: null, label: topic.label }]);
    expect((await learned()).map((entry: any) => entry.key)).not.toContain(topic.key);
    expect((await call('/api/feed?count=30', { cookie })).json.items.some((item: any) => item.categories.includes(topic.label))).toBe(false);
    await call(`/api/decks/mutes/${muted[0].id}`, { method: 'DELETE', cookie });
    expect((await learned())[0].key).toBe(topic.key);
    expect((await call('/api/decks/mutes', { cookie, body: { key: 'search:not mine' } })).status).toBe(400);
    expect((await call('/api/decks', { cookie, body: { key: topic.key } })).json.decks.map((deck: any) => deck.key)).toContain(topic.key);
    expect((await learned()).map((entry: any) => entry.key)).not.toContain(topic.key);
  });
});

test('admin status covers restocking, Wikipedia, backups and members, but nobody in particular', async () => {
  const { cookie } = await adminCookie();
  seedStarterTopics();
  const member = await reader('member@example.com');
  await call('/api/decks', { cookie: member.cookie, body: { key: 'my secret hobby', label: 'Secret name' } });
  await drainJobs();
  wikimedia.failures.push(new Response('', { status: 429, headers: { 'retry-after': '60' } }));
  await call('/api/reader?title=Article%2041', { cookie: member.cookie });
  const { json } = await call('/api/admin/status', { cookie });
  expect(json.restock.starterDecks).toHaveLength(30);
  expect(json.restock.starterDecks[0]).toMatchObject({ key: 'starter:physics', status: 'ready', skipped: { no_summary: expect.any(Number) } });
  expect(json.restock.memberDecks).toMatchObject({ decks: 1, statuses: { ready: 1 } });
  expect(json.wikimedia).toMatchObject({ paused: true, contactConfigured: false, lastLimitedAt: expect.any(String), pausedUntil: expect.any(String) });
  expect(json).toMatchObject({ backups: { enabled: false, lastBackupAt: null }, memberCount: 2 });
  expect(json.articles).toBeGreaterThan(500);
  expect(JSON.stringify(json)).not.toMatch(/secret|member@/i);
});

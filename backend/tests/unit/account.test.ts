import { beforeEach, describe, expect, test } from 'bun:test';
import { seedStarterTopics } from '../../src/services/topics';
import { db } from '../../src/utils/db';
import { ADMIN, adminCookie, call, cookies, drainJobs, PASSWORD, reader, resetDatabase, scalar } from '../helpers';

beforeEach(resetDatabase);

const login = (email: string, password: string) => call('/api/auth/login', { body: { email, password } });
const signedIn = async (cookie: string) => (await call('/api/me', { cookie })).json.authenticated;

describe('passwords', () => {
  test('changing it needs the current one and ends every other sign-in', async () => {
    const { cookie } = await reader('a@example.com');
    const elsewhere = cookies(await login('a@example.com', PASSWORD));
    const change = (currentPassword: string, newPassword: string) => call('/api/me/password', { method: 'PUT', cookie, body: { currentPassword, newPassword } });
    expect((await change('wrong', 'new-password')).json.code).toBe('WRONG_PASSWORD');
    expect((await change(PASSWORD, 'short')).status).toBe(400);
    expect((await change(PASSWORD, 'new-password')).status).toBe(200);
    expect([await signedIn(cookie), await signedIn(elsewhere)]).toEqual([true, false]);
    expect((await login('a@example.com', PASSWORD)).status).toBe(401);
    expect((await login('a@example.com', 'new-password')).status).toBe(200);
  });

  test('guessing the current password is limited', async () => {
    const { cookie } = await reader('a@example.com');
    const guesses = await Promise.all(Array.from({ length: 8 }, () => call('/api/me', { method: 'DELETE', cookie, body: { password: 'wrong' } })));
    expect(guesses.map((guess) => guess.status).sort()).toEqual([403, 403, 403, 403, 403, 429, 429, 429]);
  });

  test('sign out everywhere ends all sessions and forgets devices', async () => {
    const { cookie } = await reader('a@example.com');
    const elsewhere = cookies(await login('a@example.com', PASSWORD));
    const other = await reader('b@example.com');
    await call('/api/me/sign-out-everywhere', { method: 'POST', cookie });
    expect([await signedIn(cookie), await signedIn(elsewhere), await signedIn(other.cookie)]).toEqual([false, false, true]);
  });

  test('an admin reset link works once, expires, and replaces older ones', async () => {
    const admin = await adminCookie();
    const { id, cookie } = await reader('a@example.com');
    expect((await call('/api/admin/members', { cookie: admin.cookie })).json.members.map((member: any) => Object.keys(member)))
      .toEqual([['id', 'email', 'name', 'role', 'createdAt'], ['id', 'email', 'name', 'role', 'createdAt']]);
    const link = async () => {
      const { json } = await call(`/api/admin/members/${id}/reset-link`, { method: 'POST', cookie: admin.cookie });
      return json.resetLink.path.replace('/#reset=', '') as string;
    };
    const reset = (token: string, newPassword = 'brand-new-password') => call('/api/auth/reset', { body: { token, newPassword } });
    const [old, token] = [await link(), await link()];
    expect(scalar('select token_hash from password_resets')).not.toBe(token);
    expect((await reset(old)).json.code).toBe('RESET_INVALID');
    expect((await reset(token, 'short')).status).toBe(400);
    const race = await Promise.all([reset(token), reset(token)]);
    expect(race.map((result) => result.status).sort()).toEqual([200, 403]);
    expect(await signedIn(cookie)).toBe(false);
    expect((await login('a@example.com', 'brand-new-password')).status).toBe(200);

    const expired = await link();
    db.run(`update password_resets set expires_at = '2020'`);
    expect((await reset(expired)).status).toBe(403);
    expect((await call('/api/admin/members/nope/reset-link', { method: 'POST', cookie: admin.cookie })).status).toBe(404);
  });
});

describe('export and deletion', () => {
  async function activeReader(email: string, topic: string) {
    const account = await reader(email);
    await call('/api/decks', { cookie: account.cookie, body: { key: topic } });
    await call('/api/preferences', { method: 'PATCH', cookie: account.cookie, body: { wildRate: 0 } }); // The first card must be from this deck.
    await drainJobs();
    const [item] = (await call('/api/feed?count=1', { cookie: account.cookie })).json.items;
    await call(`/api/articles/${item.id}/save`, { method: 'PUT', cookie: account.cookie });
    await call('/api/feed/events', { cookie: account.cookie, body: { events: [{ articleId: item.id, type: 'read', readId: 'opening-1', activeMs: 60_000 }] } });
    return { ...account, item };
  }

  test('the export holds the reader\'s own data, no secrets, and nobody else\'s', async () => {
    const a = await activeReader('a@example.com', 'black holes');
    await activeReader('b@example.com', 'my secret hobby');
    const { json, headers } = await call('/api/me/export', { cookie: a.cookie });
    expect(headers.get('content-disposition')).toContain('attachment');
    expect(json).toMatchObject({
      account: { email: 'a@example.com' }, decks: [{ key: 'search:black holes' }], articles: [{ id: a.item.id, readMs: 60_000 }],
      readingSessions: [{ articleId: a.item.id }], recommendations: [{ articleId: a.item.id }],
    });
    expect(JSON.stringify(json)).not.toMatch(/argon|token|secret|b@example/);
  });

  test('deleting an account leaves no trace of it and nothing of anyone else\'s is lost', async () => {
    seedStarterTopics();
    const a = await activeReader('a@example.com', 'my secret hobby');
    const b = await activeReader('b@example.com', 'black holes');
    const before = JSON.stringify((await call('/api/me/export', { cookie: b.cookie })).json.articles);
    expect((await call('/api/me', { method: 'DELETE', cookie: a.cookie, body: { password: PASSWORD } })).status).toBe(200);

    expect(await signedIn(a.cookie)).toBe(false);
    expect((await login('a@example.com', PASSWORD)).status).toBe(401);
    for (const { name } of db.query(`select name from sqlite_master where type = 'table'`).all() as Array<{ name: string }>) {
      const text = JSON.stringify(db.query(`select * from "${name}"`).all());
      expect([name, text.includes(a.id), text.includes('secret hobby')]).toEqual([name, false, false]);
    }
    expect(scalar('select count(*) from content_items where id = ?', a.item.id)).toBe(0);
    expect(JSON.stringify((await call('/api/me/export', { cookie: b.cookie })).json.articles)).toBe(before);
    expect(db.query('pragma foreign_key_check').all()).toEqual([]);
  });

  test('the last admin cannot be deleted; another admin inherits the collections', async () => {
    const { id, cookie } = await adminCookie();
    await call('/api/admin/collections', { cookie, body: { name: 'Law' } });
    const remove = () => call('/api/me', { method: 'DELETE', cookie, body: { password: PASSWORD } });
    expect((await remove()).json.code).toBe('LAST_ADMIN');
    const heir = await reader('b@example.com');
    db.query(`update users set role = 'admin' where id = ?`).run(heir.id);
    expect((await remove()).status).toBe(200);
    expect(scalar('select created_by from seed_collections')).toBe(heir.id);
    expect(scalar('select count(*) from users where id = ? or email = ?', id, ADMIN)).toBe(0);
  });
});

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { env, loadConfig } from '../../src/config';
import { createAdmin } from '../../src/services/auth';
import { createInvite } from '../../src/services/invites';
import { addressBucket, resolveClient } from '../../src/utils/clientIp';
import { db } from '../../src/utils/db';
import { ADMIN, adminCookie, call, cookies, PASSWORD, reader, resetDatabase, scalar } from '../helpers';

const defaults = { ...env };
beforeEach(resetDatabase);
afterEach(() => Object.assign(env, defaults));

const login = (email: string, password: string, options: { cookie?: string; headers?: Record<string, string>; peer?: string } = {}) => (
  call('/api/auth/login', { body: { email, password }, ...options })
);

describe('registration', () => {
  test('is open by default', () => {
    expect(loadConfig({}).registrationMode).toBe('open');
  });

  test('in invite mode, an invite works exactly once', async () => {
    const { cookie } = await adminCookie();
    const { invite } = (await call('/api/admin/invites', { cookie, body: { note: 'friend' } })).json;
    expect(scalar('select code_hash from invites')).not.toContain(invite.code);
    const register = (email: string, inviteCode?: string) => call('/api/auth/register', { body: { email, password: PASSWORD, inviteCode } });

    expect((await register('a@example.com')).json.code).toBe('INVITE_INVALID');
    expect((await register('a@example.com', invite.code.toLowerCase().replaceAll('-', ' '))).status).toBe(200);
    expect((await register('b@example.com', invite.code)).status).toBe(403);
    expect((await call('/api/admin/invites', { cookie })).json.invites[0]).toMatchObject({ status: 'used', note: 'friend', usedAt: expect.any(String) });
    expect(Date.parse(invite.expiresAt) - Date.now()).toBeGreaterThan(13.9 * 86_400_000);
    expect(JSON.stringify((await call('/api/admin/invites', { cookie })).json)).not.toContain('hash');
  });

  test('two people racing for one invite: one wins, no stray account', async () => {
    const { code } = createInvite(await createAdmin(ADMIN, PASSWORD), 1, '');
    const results = await Promise.all(['a', 'b'].map((name) => call('/api/auth/register', { body: { email: `${name}@example.com`, password: PASSWORD, inviteCode: code } })));
    expect(results.map((result) => result.status).sort()).toEqual([200, 403]);
    expect(scalar('select count(*) from users')).toBe(2);
  });

  test('expired and revoked invites fail', async () => {
    const { cookie } = await adminCookie();
    const [a, b] = [1, 2].map(() => call('/api/admin/invites', { cookie, body: {} }));
    const first = (await a).json.invite;
    const second = (await b).json.invite;
    db.query(`update invites set expires_at = '2000' where id = ?`).run(first.id);
    expect((await call(`/api/admin/invites/${second.id}`, { method: 'DELETE', cookie })).status).toBe(200);
    for (const { code } of [first, second]) {
      expect((await call('/api/auth/register', { body: { email: 'a@example.com', password: PASSWORD, inviteCode: code } })).status).toBe(403);
    }
  });

  test('nobody can register a reserved admin address, in any mode', async () => {
    const owner = db.query(`insert into users (id, email, password_hash) values ('x', 'x@example.com', 'x') returning id`).get() as { id: string };
    const { code } = createInvite(owner.id, 1, '');
    const attempt = () => call('/api/auth/register', { body: { email: ' ADMIN@example.com ', password: PASSWORD, inviteCode: code } });
    expect((await attempt()).status).toBe(409);
    env.registrationMode = 'open';
    expect((await attempt()).status).toBe(409);
    env.registrationMode = 'closed';
    expect((await attempt()).json.code).toBe('REGISTRATION_CLOSED');
    expect(scalar(`select count(*) from users where role = 'admin'`)).toBe(0);
    await expect(createAdmin('stranger@example.com', PASSWORD)).rejects.toThrow('ADMIN_EMAILS');
  });

  test('open registration needs no invite and never grants admin', async () => {
    env.registrationMode = 'open';
    expect((await call('/api/auth/registration')).json).toEqual({ mode: 'open' });
    expect((await call('/api/auth/register', { body: { email: 'a@example.com', password: PASSWORD } })).status).toBe(200);
    expect(scalar(`select role from users`)).toBe('user');
  });

  const join = (name: string | number, ip: string, options: { inviteCode?: string; headers?: Record<string, string>; peer?: string } = {}) => call('/api/auth/register', {
    body: { email: `${name}@example.com`, password: PASSWORD, inviteCode: options.inviteCode },
    peer: options.peer ?? '172.18.0.1', headers: { 'cf-connecting-ip': ip, ...options.headers },
  });

  test('a name is optional, private, and can be changed or cleared', async () => {
    env.registrationMode = 'open';
    const register = (email: string, name?: unknown) => call('/api/auth/register', { body: { email, password: PASSWORD, name } });
    const cookie = cookies(await register('a@example.com', '  Ada\n <b>Lovelace</b> '));
    const name = async () => (await call('/api/me', { cookie })).json.user.name;
    expect(await name()).toBe('Ada <b>Lovelace</b>'); // Plain text; clients never render it as HTML.
    expect((await call('/api/me/export', { cookie })).json.account.name).toBe('Ada <b>Lovelace</b>');
    const rename = (value: unknown) => call('/api/me', { method: 'PATCH', cookie, body: { name: value } });
    expect((await rename('Zoë')).json.user).toMatchObject({ email: 'a@example.com', name: 'Zoë' });
    expect((await call('/api/admin/members', { cookie: (await adminCookie()).cookie })).json.members[0].name).toBe('Zoë');
    for (const bad of [undefined, null, 7, 'x'.repeat(61)]) expect((await rename(bad)).status).toBe(400);
    expect((await rename(' ')).json.user.name).toBeNull();
    expect((await register('b@example.com', 'x'.repeat(61))).status).toBe(400);
    expect((await register('b@example.com', '')).status).toBe(200);
    expect(scalar(`select name from users where email = 'b@example.com'`)).toBeNull();
  });

  test('open mode uses up a valid invite and ignores a wrong one', async () => {
    env.registrationMode = 'open';
    const { cookie } = await adminCookie();
    const { invite } = (await call('/api/admin/invites', { cookie, body: {} })).json;
    expect((await join('a', '', { inviteCode: 'WRONG' })).status).toBe(200);
    expect((await join('b', '', { inviteCode: invite.code })).status).toBe(200);
    expect((await join('c', '', { inviteCode: invite.code })).status).toBe(200);
    expect(scalar('select used_by from invites')).toBe(scalar(`select id from users where email = 'b@example.com'`));
  });

  test('one address gets 10 tries an hour and 10 accounts a day, whatever headers it sends', async () => {
    Object.assign(env, { registrationMode: 'open', trustedClientIpHeader: 'cf-connecting-ip' });
    const statuses: number[] = [];
    // The edge sets the real address; anything the client adds is ignored, and so is changing the end of an IPv6 address.
    for (let n = 0; n < 12; n += 1) statuses.push((await join(n, `2001:db8:1:2::${n + 1}`, { headers: { 'x-forwarded-for': `198.51.100.${n}`, 'x-real-ip': `198.51.100.${n}` } })).status);
    expect(statuses).toEqual([...Array(10).fill(200), 429, 429]);
    expect((await join('elsewhere', '2001:db8:1:3::1')).status).toBe(200);

    const nextHour = Date.now() + 3_601_000;
    db.query('update rate_limits set window_ends_at = 0 where window_ends_at < ?').run(nextHour);
    expect((await join('later', '2001:db8:1:2::1')).status).toBe(429);

    // Someone reaching the port without the tunnel cannot pick an address.
    const direct: number[] = [];
    for (let n = 0; n < 12; n += 1) direct.push((await join(`direct${n}`, `198.51.100.${n}`, { peer: '203.0.113.9' })).status);
    expect(direct.filter((status) => status === 200)).toHaveLength(10);
  }, 30_000);

  test('parallel sign-ups cannot slip past the limit, and failures do not use up accounts', async () => {
    Object.assign(env, { registrationMode: 'open', trustedClientIpHeader: 'cf-connecting-ip' });
    const same = await Promise.all(Array.from({ length: 4 }, () => join('same', '198.51.100.1')));
    expect(same.map((result) => result.status).sort()).toEqual([200, 409, 409, 409]);
    const count = (key: string) => scalar('select count from rate_limits where key = ?', new Bun.CryptoHasher('sha256').update(key).digest('hex'));
    expect([count('accounts:198.51.100.1'), count('accounts:site')]).toEqual([1, 1]);
    await Promise.all(Array.from({ length: 15 }, (_, n) => join(`p${n}`, '198.51.100.2')));
    expect(scalar(`select count(*) from users where email like 'p%'`)).toBe(10);
  }, 30_000);

  test('the site-wide cap stops a flood from many addresses, but not an invited person', async () => {
    Object.assign(env, { registrationMode: 'open', trustedClientIpHeader: 'cf-connecting-ip' });
    const { code } = createInvite(await createAdmin(ADMIN, PASSWORD), 1, '');
    expect((await join('first', '198.51.100.1')).status).toBe(200);
    db.query('update rate_limits set count = 200 where key = ?').run(new Bun.CryptoHasher('sha256').update('accounts:site').digest('hex'));
    const blocked = await join('second', '198.51.100.2');
    expect(blocked.json.code).toBe('RATE_LIMITED');
    expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThan(3600);
    expect((await join('invited', '198.51.100.3', { inviteCode: code })).status).toBe(200);
  });
});

describe('login limits', () => {
  test('wrong passwords are slowed, and spoofed headers do not help', async () => {
    await createAdmin(ADMIN, PASSWORD);
    const statuses: number[] = [];
    for (let n = 0; n < 8; n += 1) {
      const result = await login(ADMIN, 'wrong-password', { peer: '203.0.113.9', headers: { 'x-forwarded-for': `198.51.100.${n}`, 'cf-connecting-ip': `198.51.100.${n}` } });
      statuses.push(result.status);
      if (result.status === 429) expect(Number(result.headers.get('retry-after'))).toBeGreaterThan(0);
    }
    expect(statuses).toEqual([401, 401, 401, 401, 401, 429, 429, 429]);
  });

  test('parallel guesses cannot slip past the limit', async () => {
    await createAdmin(ADMIN, PASSWORD);
    const results = await Promise.all(Array.from({ length: 12 }, () => login(ADMIN, 'wrong-password')));
    expect(results.filter((result) => result.status === 401)).toHaveLength(5);
  });

  test('behind the tunnel, clients are told apart by the edge header', async () => {
    env.trustedClientIpHeader = 'cf-connecting-ip';
    await createAdmin(ADMIN, PASSWORD);
    const from = (ip: string, password: string) => login(ADMIN, password, { peer: '172.18.0.1', headers: { 'cf-connecting-ip': ip } });
    for (let n = 0; n < 6; n += 1) await from('198.51.100.7', 'wrong-password');
    expect((await from('198.51.100.7', PASSWORD)).status).toBe(429);
    expect((await from('198.51.100.8', PASSWORD)).status).toBe(200); // The owner, elsewhere, is unaffected.
  });

  test('an attack from many addresses cannot lock out a browser the owner has used', async () => {
    env.trustedClientIpHeader = 'cf-connecting-ip';
    const { cookie } = await adminCookie();
    const device = cookie.split('; ').find((part) => part.startsWith('nerdscroll_device='))!;
    db.run('update rate_limits set count = 0');
    let blocked = 0;
    for (let n = 0; n < 55; n += 1) {
      const result = await login(ADMIN, 'wrong-password', { headers: { 'cf-connecting-ip': `198.51.${Math.floor(n / 4)}.${n}` } });
      blocked += Number(result.status === 429);
    }
    expect(blocked).toBe(5);
    expect((await login(ADMIN, PASSWORD, { headers: { 'cf-connecting-ip': '192.0.2.1' } })).status).toBe(429);
    expect((await login(ADMIN, PASSWORD, { cookie: device, headers: { 'cf-connecting-ip': '192.0.2.1' } })).status).toBe(200);
    // The token is no use for another account, and has its own limit.
    const guesses = await Promise.all(Array.from({ length: 12 }, () => login(ADMIN, 'wrong-password', { cookie: device })));
    expect(guesses.filter((result) => result.status === 429)).toHaveLength(2);
  }, 60_000);

  test('signing in to your own account does not reset the client limit', async () => {
    const { id } = await reader('attacker@example.com');
    expect(id).toBeString();
    await reader('target1@example.com');
    let blocked = 0;
    for (let n = 0; n < 24; n += 1) {
      const result = await login(`target${n}@example.com`, 'wrong-password');
      blocked += Number(result.status === 429);
      await login('attacker@example.com', PASSWORD);
    }
    expect(blocked).toBe(4);
  }, 60_000);

  test('client address rules', () => {
    expect(resolveClient('203.0.113.9', '1.2.3.4')).toBe('203.0.113.9');
    expect(resolveClient('::ffff:172.18.0.1', '1.2.3.4')).toBe('1.2.3.4');
    expect(resolveClient('127.0.0.1', 'garbage')).toBe('127.0.0.1');
    expect(resolveClient(undefined, '1.2.3.4')).toBe('unknown');
    expect(addressBucket('2001:db8:1:2:aaaa::1')).toBe('2001:db8:1:2::/64');
    expect(addressBucket('2001:0db8:0001:0002::9')).toBe('2001:db8:1:2::/64');
    expect(addressBucket('2001:db8::1')).toBe('2001:db8:0:0::/64');
  });
});

describe('sessions', () => {
  test('cookies are Secure in production and configurable for local http', async () => {
    expect(loadConfig({ NODE_ENV: 'production' }).cookieSecure).toBe(true);
    expect(loadConfig({ NODE_ENV: 'production', COOKIE_SECURE: 'false' }).cookieSecure).toBe(false);
    expect(() => loadConfig({ REGISTRATION_MODE: 'opne' })).toThrow('REGISTRATION_MODE');
    await createAdmin(ADMIN, PASSWORD);
    env.cookieSecure = true;
    const set = (await login(ADMIN, PASSWORD)).headers.getSetCookie();
    expect(set).toHaveLength(2);
    for (const cookie of set) {
      expect(cookie).toContain('Secure');
      expect(cookie).toContain('HttpOnly');
      expect(cookie).toContain('SameSite=Lax');
    }
  });

  test('an existing admin with an argon2id hash and no profile can still sign in', async () => {
    const hash = await Bun.password.hash(PASSWORD, { algorithm: 'argon2id', memoryCost: 65536, timeCost: 2 });
    db.query(`insert into users (id, email, password_hash, role) values ('u1', ?, ?, 'admin')`).run(ADMIN, hash);
    const result = await login('Admin@Example.com', PASSWORD);
    const me = await call('/api/me', { cookie: cookies(result) });
    expect(me.json).toEqual({ authenticated: true, user: { id: 'u1', email: ADMIN, role: 'admin', name: null, createdAt: expect.any(String), hasOnboarding: false } });
    expect(scalar('select count(*) from trusted_devices')).toBe(1);
  });

  test('expiry and logout end a session', async () => {
    const { cookie } = await adminCookie();
    db.run(`update sessions set expires_at = '2000'`);
    expect((await call('/api/me', { cookie })).json.authenticated).toBe(false);
    db.run(`update sessions set expires_at = '2999'`);
    await call('/api/auth/logout', { method: 'POST', cookie });
    expect(scalar('select count(*) from sessions')).toBe(0);
    expect((await call('/api/me', { cookie: 'nerdscroll_session=%E0%A4%A' })).status).toBe(200);
  });
});

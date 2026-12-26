import { expect } from 'bun:test';
import { app } from '../src/app';
import { createAdmin } from '../src/services/auth';
import { createInvite } from '../src/services/invites';
import { runNextJob } from '../src/services/jobs';
import { resetUpstreamPause } from '../src/services/wikipedia';
import '../src/services/maintenance';
import { db, initializeSchema } from '../src/utils/db';
import { wikimedia } from './setup';

export const PASSWORD = 'correct-horse';
export const ADMIN = 'admin@example.com';

export function resetDatabase() {
  initializeSchema();
  db.run('pragma foreign_keys = off');
  for (const { name } of db.query(`select name from sqlite_master where type = 'table' and name not like 'sqlite_%'`).all() as Array<{ name: string }>) {
    db.run(`delete from "${name}"`);
  }
  db.run('pragma foreign_keys = on');
  wikimedia.requests.length = 0;
  wikimedia.failures.length = 0;
  resetUpstreamPause();
}

export type CallOptions = { method?: string; body?: unknown; cookie?: string; headers?: Record<string, string>; peer?: string };

export async function call(path: string, options: CallOptions = {}) {
  const headers = new Headers(options.headers);
  if (options.cookie) headers.set('cookie', options.cookie);
  if (options.body !== undefined && !headers.has('content-type')) headers.set('content-type', 'application/json');
  const request = new Request(`http://localhost${path}`, {
    method: options.method || (options.body === undefined ? 'GET' : 'POST'),
    headers,
    body: options.body === undefined ? undefined : typeof options.body === 'string' ? options.body : JSON.stringify(options.body),
  });
  const server = { requestIP: () => ({ address: options.peer || '127.0.0.1', family: 'IPv4', port: 1 }) };
  const response = await app.fetch(request, server);
  const text = await response.text();
  return { status: response.status, headers: response.headers, json: (text.startsWith('{') ? JSON.parse(text) : null) as any };
}

export function cookies(response: { headers: Headers }) {
  return response.headers.getSetCookie().map((cookie) => cookie.split(';')[0]).join('; ');
}

export async function adminCookie() {
  const id = await createAdmin(ADMIN, PASSWORD);
  const login = await call('/api/auth/login', { body: { email: ADMIN, password: PASSWORD } });
  expect(login.status).toBe(200);
  return { id, cookie: cookies(login) };
}

/** Registers a reader through a real single-use invite. */
export async function reader(email: string) {
  const owner = db.query(`select id from users where role = 'admin'`).get() as { id: string } | null;
  const { code } = createInvite(owner?.id ?? await createAdmin(ADMIN, PASSWORD), 1, '');
  const response = await call('/api/auth/register', { body: { email, password: PASSWORD, inviteCode: code }, peer: `10.1.0.${1 + Math.floor(Math.random() * 250)}` });
  expect(response.status).toBe(200);
  const { id } = db.query('select id from users where email = ?').get(email) as { id: string };
  return { id, cookie: cookies(response) };
}

export async function drainJobs(limit = 500) {
  let ran = 0;
  while (ran < limit && await runNextJob()) ran += 1;
  return ran;
}

export function scalar(sql: string, ...values: any[]): any {
  return Object.values(db.query(sql).get(...values) as Record<string, unknown>)[0];
}

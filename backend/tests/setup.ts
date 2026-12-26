import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startFakeWikimedia } from './fixtures/wikimedia';

// Runs before any app module loads: a throwaway database, a local fake
// Wikimedia, and no Redis, so unit tests never leave this machine.
export const wikimedia = startFakeWikimedia();

Object.assign(process.env, {
  SQLITE_PATH: join(mkdtempSync(join(tmpdir(), 'nerdscroll-test-')), 'nerdscroll.sqlite'),
  WIKIPEDIA_API_URL: wikimedia.url,
  WIKIMEDIA_CONTACT: '',
  WIKIMEDIA_REQUESTS_PER_MINUTE: '100000',
  REDIS_URL: 'redis://127.0.0.1:1',
  ADMIN_EMAILS: 'admin@example.com',
  REGISTRATION_MODE: 'invite',
  COOKIE_SECURE: 'false',
  TRUSTED_CLIENT_IP_HEADER: '',
  BACKUP_DIR: '',
});

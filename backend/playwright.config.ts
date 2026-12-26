import { defineConfig } from '@playwright/test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const APP_PORT = Number(process.env.E2E_PORT || 3191);
const CLOSED_PORT = Number(process.env.E2E_CLOSED_PORT || 3193);
const INVITE_PORT = Number(process.env.E2E_INVITE_PORT || 3194);
const WIKIMEDIA_PORT = Number(process.env.E2E_WIKIMEDIA_PORT || 3192);

const app = (port: number, mode: 'open' | 'invite' | 'closed', extra: Record<string, string> = {}) => ({
  command: 'bun src/index.ts',
  url: `http://localhost:${port}/api/health`,
  reuseExistingServer: false,
  env: {
    PORT: String(port),
    SQLITE_PATH: join(mkdtempSync(join(tmpdir(), 'nerdscroll-e2e-')), 'nerdscroll.sqlite'),
    REDIS_URL: process.env.E2E_REDIS_URL || 'redis://127.0.0.1:1',
    REDIS_PASSWORD: process.env.E2E_REDIS_PASSWORD || '',
    WIKIPEDIA_API_URL: `http://localhost:${WIKIMEDIA_PORT}/w/api.php`,
    WIKIMEDIA_REQUESTS_PER_MINUTE: '100000',
    WIKIMEDIA_CONTACT: '',
    REGISTRATION_MODE: mode,
    ADMIN_EMAILS: 'admin@example.com',
    COOKIE_SECURE: 'false',
    BACKUP_DIR: '',
    // Lets each test count as its own visitor, so they do not share one sign-up limit.
    TRUSTED_CLIENT_IP_HEADER: 'x-test-client',
    ...extra,
  },
});
const withAdmin = { command: 'echo correct-horse | bun scripts/create-admin.ts admin@example.com && bun src/index.ts' };

// Fresh scratch databases and the fake Wikimedia: nothing here is live.
export default defineConfig({
  testDir: 'tests/e2e',
  timeout: 60_000,
  workers: 1,
  reporter: 'list',
  use: { baseURL: `http://localhost:${APP_PORT}`, trace: 'retain-on-failure', serviceWorkers: 'block' },
  webServer: [
    {
      command: 'bun tests/fixtures/wikimedia.ts',
      env: { FAKE_WIKIMEDIA_PORT: String(WIKIMEDIA_PORT) },
      port: WIKIMEDIA_PORT,
      reuseExistingServer: false,
    },
    { ...app(APP_PORT, 'open'), ...withAdmin },
    app(CLOSED_PORT, 'closed', { JOB_WORKER_ENABLED: 'false' }),
    { ...app(INVITE_PORT, 'invite', { JOB_WORKER_ENABLED: 'false' }), ...withAdmin },
  ],
});

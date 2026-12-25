import { defineConfig } from '@playwright/test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const APP_PORT = Number(process.env.E2E_PORT || 3191);
const WIKIMEDIA_PORT = Number(process.env.E2E_WIKIMEDIA_PORT || 3192);

// A fresh scratch database and the fake Wikimedia: nothing here is live.
export default defineConfig({
  testDir: 'tests/e2e',
  timeout: 60_000,
  workers: 1,
  reporter: 'list',
  use: { baseURL: `http://localhost:${APP_PORT}`, trace: 'retain-on-failure' },
  webServer: [
    {
      command: 'bun tests/fixtures/wikimedia.ts',
      env: { FAKE_WIKIMEDIA_PORT: String(WIKIMEDIA_PORT) },
      port: WIKIMEDIA_PORT,
      reuseExistingServer: false,
    },
    {
      command: 'bun src/index.ts',
      url: `http://localhost:${APP_PORT}/api/health`,
      reuseExistingServer: false,
      env: {
        PORT: String(APP_PORT),
        SQLITE_PATH: join(mkdtempSync(join(tmpdir(), 'nerdscroll-e2e-')), 'nerdscroll.sqlite'),
        REDIS_URL: process.env.E2E_REDIS_URL || 'redis://127.0.0.1:1',
        REDIS_PASSWORD: process.env.E2E_REDIS_PASSWORD || '',
        WIKIPEDIA_API_URL: `http://localhost:${WIKIMEDIA_PORT}/w/api.php`,
        WIKIMEDIA_REQUESTS_PER_MINUTE: '100000',
        WIKIMEDIA_CONTACT: '',
        REGISTRATION_MODE: 'open',
        ADMIN_EMAILS: 'admin@example.com',
        COOKIE_SECURE: 'false',
        BACKUP_DIR: '',
      },
    },
  ],
});

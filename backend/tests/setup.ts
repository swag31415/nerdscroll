import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Runs before any app module loads, so the db singleton opens a throwaway file.
process.env.SQLITE_PATH = join(mkdtempSync(join(tmpdir(), 'nerdscroll-test-')), 'nerdscroll.sqlite');
process.env.ADMIN_EMAILS = process.env.ADMIN_EMAILS || 'admin@example.com';

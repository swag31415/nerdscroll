type Env = Record<string, string | undefined>;

function integer(source: Env, name: string, fallback: number, min: number, max: number) {
  const raw = source[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function boolean(source: Env, name: string, fallback: boolean) {
  const raw = source[name]?.trim().toLowerCase();
  if (!raw) return fallback;
  if (raw !== 'true' && raw !== 'false') throw new Error(`${name} must be true or false`);
  return raw === 'true';
}

function choice<T extends string>(source: Env, name: string, options: readonly T[], fallback: T): T {
  const raw = source[name]?.trim().toLowerCase();
  if (!raw) return fallback;
  if (!options.includes(raw as T)) throw new Error(`${name} must be one of: ${options.join(', ')}`);
  return raw as T;
}

export function loadConfig(source: Env) {
  const wikimediaContact = (source.WIKIMEDIA_CONTACT || '').replace(/[\r\n()]/g, ' ').trim();
  return {
    port: integer(source, 'PORT', 3000, 0, 65535),
    redisUrl: source.REDIS_URL || 'redis://localhost:6379',
    redisPassword: source.REDIS_PASSWORD || '',
    sqlitePath: source.SQLITE_PATH || './data/nerdscroll.sqlite',
    frontendOrigin: source.FRONTEND_ORIGIN || 'http://localhost:3000',

    sessionCookieName: source.SESSION_COOKIE_NAME || 'nerdscroll_session',
    sessionTtlHours: integer(source, 'SESSION_TTL_HOURS', 168, 1, 8760),
    cookieSecure: boolean(source, 'COOKIE_SECURE', source.NODE_ENV === 'production'),
    // Header carrying the real client address. Only believed when the direct
    // peer is a loopback/private address, i.e. the local tunnel or Docker.
    trustedClientIpHeader: (source.TRUSTED_CLIENT_IP_HEADER || '').trim().toLowerCase(),

    registrationMode: choice(source, 'REGISTRATION_MODE', ['open', 'invite', 'closed'] as const, 'closed'),
    adminEmails: (source.ADMIN_EMAILS || '').split(',').map((email) => email.trim().toLowerCase()).filter(Boolean),

    wikimediaContact,
    wikipediaApiUrl: source.WIKIPEDIA_API_URL || 'https://en.wikipedia.org/w/api.php',
    // Wikimedia allows 10 requests/min without contact details in the
    // User-Agent and 200/min with them. Stay below whichever applies.
    wikimediaRequestsPerMinute: integer(source, 'WIKIMEDIA_REQUESTS_PER_MINUTE', wikimediaContact ? 120 : 8, 1, 100_000),
    jobWorkerEnabled: boolean(source, 'JOB_WORKER_ENABLED', true),
    starterSeedArticles: integer(source, 'STARTER_SEED_ARTICLES', 20, 0, 500),
    topicInitialArticles: integer(source, 'TOPIC_INITIAL_ARTICLES', 60, 1, 1000),
    categorySeedFetchLimit: integer(source, 'CATEGORY_SEED_FETCH_LIMIT', 30, 1, 500),
    feedDefaultCount: integer(source, 'FEED_BATCH_DEFAULT_SIZE', 10, 1, 30),
    contentRefreshDays: integer(source, 'CONTENT_REFRESH_DAYS', 90, 1, 3650),

    // Nightly backups stay off until BACKUP_DIR is set.
    backupDir: (source.BACKUP_DIR || '').trim(),
    backupHourUtc: integer(source, 'BACKUP_HOUR_UTC', 9, 0, 23),
    backupKeep: integer(source, 'BACKUP_KEEP', 14, 1, 365),
  };
}

export const env = loadConfig(process.env);

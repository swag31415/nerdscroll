const adminEmails = (process.env.ADMIN_EMAILS || '')
  .split(',')
  .map((email) => email.trim().toLowerCase())
  .filter(Boolean);

export const env = {
  port: Number.parseInt(process.env.PORT || '3000', 10),
  redisUrl: process.env.REDIS_URL || 'redis://localhost:6379',
  redisPassword: process.env.REDIS_PASSWORD || '',
  sqlitePath: process.env.SQLITE_PATH || './data/nerdscroll.sqlite',
  frontendOrigin: process.env.FRONTEND_ORIGIN || 'http://localhost:8080',
  sessionCookieName: process.env.SESSION_COOKIE_NAME || 'nerdscroll_session',
  sessionTtlHours: Number.parseInt(process.env.SESSION_TTL_HOURS || '168', 10),
  adminEmails,
  categorySeedFetchLimit: Number.parseInt(process.env.CATEGORY_SEED_FETCH_LIMIT || '30', 10),
  feedBatchDefaultSize: Number.parseInt(process.env.FEED_BATCH_DEFAULT_SIZE || '10', 10),
  feedBatchMaxSize: Number.parseInt(process.env.FEED_BATCH_MAX_SIZE || '20', 10),
  staleContentDays: Number.parseInt(process.env.STALE_CONTENT_DAYS || '14', 10),
};

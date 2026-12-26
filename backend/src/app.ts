import { Hono } from 'hono';
import { serveStatic } from 'hono/bun';
import { cors } from 'hono/cors';
import { env } from './config';
import { authMiddleware } from './middleware/auth';
import { blockCrossOriginWrites, headers, limitBody, logRequests } from './middleware/security';
import admin from './routes/admin';
import analytics from './routes/analytics';
import articles from './routes/articles';
import auth from './routes/auth';
import decks from './routes/decks';
import feed from './routes/feed';
import me from './routes/me';
import preferences from './routes/preferences';
import reader from './routes/reader';
import topics from './routes/topics';
import { getSystemHealth } from './services/health';
import { UpstreamError } from './services/wikipedia';
import { ApiError } from './utils/http';
import { logger } from './utils/logger';

export const app = new Hono();

app.use('*', logRequests, headers);
app.use('/api/*', cors({ origin: env.frontendOrigin, credentials: true }), async (c, next) => {
  await next();
  c.header('Cache-Control', 'no-store');
});

// Before authentication, so health still answers when the database cannot.
app.get('/api/health', async (c) => {
  const health = await getSystemHealth();
  return c.json(health, health.database ? 200 : 503);
});

app.use('/api/*', blockCrossOriginWrites, limitBody, authMiddleware);
app.route('/api/auth', auth);
app.route('/api/me', me);
app.route('/api/topics', topics);
app.route('/api/preferences', preferences);
app.route('/api/decks', decks);
app.route('/api/feed', feed);
app.route('/api/reader', reader);
app.route('/api/articles', articles);
app.route('/api/analytics', analytics);
app.route('/api/admin', admin);
app.all('/api/*', (c) => c.json({ error: 'Not found', code: 'NOT_FOUND' }, 404));

// One origin for the frontend and API keeps cookies simple. File names under
// /assets carry a hash, and fonts never change; browsers and the tunnel's edge
// must check everything else again, or readers would keep an old app.
app.use('/*', serveStatic({
  root: '../frontend/dist',
  onFound: (path, c) => {
    c.header('Cache-Control', /\/(assets|fonts)\//.test(path) ? 'public, max-age=31536000, immutable' : 'no-cache');
  },
}));

app.notFound((c) => c.json({ error: 'Not found', code: 'NOT_FOUND' }, 404));

app.onError((error, c) => {
  if (error instanceof ApiError) {
    if (error.retryAfterSeconds) c.header('Retry-After', String(error.retryAfterSeconds));
    return c.json({ error: error.message, code: error.code }, error.status);
  }
  if (error instanceof UpstreamError) {
    c.header('Retry-After', String(Math.max(5, Math.ceil(error.retryAfterMs / 1000))));
    return c.json({ error: 'Wikipedia is not available right now. Try again shortly.', code: 'WIKIPEDIA_UNAVAILABLE' }, 503);
  }
  logger.error('Unhandled error', { message: error.message, stack: error.stack });
  return c.json({ error: 'Internal server error', code: 'INTERNAL_ERROR' }, 500);
});

import { Hono } from 'hono';
import { serveStatic } from 'hono/bun';
import { cors } from 'hono/cors';
import { logger as requestLogger } from 'hono/logger';
import { env } from './config';
import { authMiddleware } from './middleware/auth';
import admin from './routes/admin';
import analytics from './routes/analytics';
import auth from './routes/auth';
import feed from './routes/feed';
import preferences from './routes/preferences';
import { initializeDatabase } from './services/bootstrap';
import { getSystemHealth } from './services/health';
import { logger } from './utils/logger';

await initializeDatabase();

const app = new Hono();

app.use('*', requestLogger());
app.use(
  '*',
  cors({
    origin: env.frontendOrigin,
    credentials: true,
  }),
);
app.use('/api/*', authMiddleware);

app.get('/api/health', async (c) => c.json(await getSystemHealth()));
app.route('/api/auth', auth);
app.route('/api/feed', feed);
app.route('/api/preferences', preferences);
app.route('/api/analytics', analytics);
app.route('/api/admin', admin);

// The local pilot is intentionally one origin: it avoids fragile cookie/CORS
// configuration and makes the frontend work from the same managed process.
app.get('/', serveStatic({ root: '../frontend', rewriteRequestPath: () => 'index.html' }));
app.use('/*', serveStatic({ root: '../frontend' }));

app.get('/api/me', (c) => {
  const user = c.get('user');
  if (!user) {
    return c.json({ authenticated: false, user: null });
  }

  return c.json({
    authenticated: true,
    user: {
      id: user.id,
      email: user.email,
      role: user.role,
      hasOnboarding: user.hasOnboarding,
    },
  });
});

app.notFound((c) => c.json({ error: 'Not found', code: 'NOT_FOUND' }, 404));

app.onError((error, c) => {
  logger.error('Unhandled error', { message: error.message, stack: error.stack });
  return c.json({ error: 'Internal server error', code: 'INTERNAL_ERROR' }, 500);
});

logger.info(`Starting nerdscroll backend on port ${env.port}`);

export default {
  port: env.port,
  fetch: app.fetch,
};

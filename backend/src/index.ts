import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { logger as requestLogger } from 'hono/logger';
import { redis } from './utils/redis';
import { logger } from './utils/logger';
import { wikipediaQueue } from './services/wikipedia';
import posts from './routes/posts';
import engagement from './routes/engagement';
import profile from './routes/profile';

const app = new Hono();

// Middleware
app.use('*', cors());
app.use('*', requestLogger());

// Health check
app.get('/api/health', async (c) => {
  const startTime = Date.now();

  let redisOk = false;
  let wikipediaOk = false;

  // Check Redis
  try {
    await redis.ping();
    redisOk = true;
  } catch (err) {
    logger.error('Redis health check failed:', err);
  }

  // Check Wikipedia REST API
  try {
    const response = await fetch('https://en.wikipedia.org/api/rest_v1/page/random/summary', {
      headers: {
        'User-Agent': 'nerdscroll/1.0 (https://github.com/YOUR_USERNAME/nerdscroll; nerdscroll@example.com)',
        'Accept': 'application/json'
      }
    });
    wikipediaOk = response.ok;
  } catch (err) {
    logger.error('Wikipedia health check failed:', err);
  }

  const uptime = process.uptime();
  const queueSize = wikipediaQueue.size;

  return c.json({
    status: redisOk && wikipediaOk ? 'ok' : 'degraded',
    redis: redisOk,
    wikipedia: wikipediaOk,
    uptime,
    queueSize
  });
});

// Routes
app.route('/api/posts', posts);
app.route('/api/engagement', engagement);
app.route('/api/profile', profile);

// 404 handler
app.notFound((c) => {
  return c.json({ error: 'Not found', code: 'NOT_FOUND' }, 404);
});

// Error handler
app.onError((err, c) => {
  logger.error('Unhandled error:', err);
  return c.json({ error: 'Internal server error', code: 'INTERNAL_ERROR' }, 500);
});

const port = parseInt(process.env.PORT || '3000');

logger.info(`Starting nerdscroll backend on port ${port}`);

export default {
  port,
  fetch: app.fetch,
};

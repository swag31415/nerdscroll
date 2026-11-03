import { Hono } from 'hono';
import { requireAuth } from '../middleware/auth';
import { getFeed, recordEngagement } from '../services/recommender';

const feed = new Hono();

feed.get('/', async (c) => {
  const user = requireAuth(c);
  if (user instanceof Response) {
    return user;
  }

  const requestedCount = Number.parseInt(c.req.query('count') || '', 10);
  const posts = await getFeed(user, Number.isFinite(requestedCount) ? requestedCount : undefined);
  return c.json({ posts });
});

feed.post('/engagement', async (c) => {
  const user = requireAuth(c);
  if (user instanceof Response) {
    return user;
  }

  const body = await c.req.json();
  const contentItemId = String(body.contentItemId || '');
  const eventType = String(body.eventType || '') as 'click' | 'like' | 'dismiss' | 'view';
  const dwellSeconds = Number.parseInt(String(body.dwellSeconds || 0), 10);

  if (!contentItemId || !['click', 'like', 'dismiss', 'view'].includes(eventType)) {
    return c.json({ error: 'Invalid engagement payload', code: 'INVALID_INPUT' }, 400);
  }

  try {
    await recordEngagement(user, {
      contentItemId,
      eventType,
      dwellSeconds: Number.isFinite(dwellSeconds) ? dwellSeconds : 0,
    });
    return c.json({ success: true });
  } catch (error) {
    if ((error as Error).message === 'CONTENT_NOT_FOUND') {
      return c.json({ error: 'Content not found', code: 'CONTENT_NOT_FOUND' }, 404);
    }
    throw error;
  }
});

export default feed;

import { Hono } from 'hono';
import { getNextPosts } from '../services/algorithm';
import { validateUUID, validateCount } from '../middleware/validation';
import { isUserRegistered } from '../services/cache';
import { redis } from '../utils/redis';

const posts = new Hono();

posts.get('/batch', async (c) => {
  const userId = c.req.query('userId');
  const countStr = c.req.query('count');

  if (!userId || !validateUUID(userId)) {
    return c.json({ error: 'Invalid userId', code: 'INVALID_INPUT' }, 400);
  }

  const isRegistered = await isUserRegistered(userId);
  if (!isRegistered) {
    return c.json({ error: 'User not registered', code: 'USER_NOT_REGISTERED' }, 400);
  }

  const batchDefaultSize = parseInt(process.env.BATCH_DEFAULT_SIZE || '20');
  const count = countStr ? parseInt(countStr) : batchDefaultSize;
  if (!validateCount(count)) {
    return c.json({ error: 'Invalid count (must be 1-50)', code: 'INVALID_INPUT' }, 400);
  }

  try {
    const articles = await getNextPosts(userId, count);
    const candidatesRemaining = await redis.scard(`user:${userId}:candidates`);

    return c.json({
      posts: articles,
      candidatesRemaining
    });
  } catch (err) {
    const error = err as Error;
    if (error.message.includes('No candidates available')) {
      return c.json({ error: error.message, code: 'NO_CANDIDATES' }, 400);
    }
    return c.json({ error: 'Failed to fetch posts', code: 'INTERNAL_ERROR' }, 500);
  }
});

export default posts;

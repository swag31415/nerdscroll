import { Hono } from 'hono';
import { registerUser, isUserRegistered } from '../services/cache';
import { initializeUser } from '../services/candidates';
import { validateUUID, validateCategory } from '../middleware/validation';
import { redis, refreshUserTTL } from '../utils/redis';

const profile = new Hono();

profile.post('/register', async (c) => {
  const body = await c.req.json();
  const { userId } = body;

  if (!userId || !validateUUID(userId)) {
    return c.json({ error: 'Invalid userId (must be UUID v4)', code: 'INVALID_INPUT' }, 400);
  }

  try {
    await registerUser(userId);
    return c.json({ success: true, userId });
  } catch (err) {
    const error = err as Error;
    return c.json({ error: error.message, code: 'INTERNAL_ERROR' }, 500);
  }
});

profile.post('/:userId/categories', async (c) => {
  const userId = c.req.param('userId');
  const body = await c.req.json();
  const { categories } = body;

  if (!userId || !validateUUID(userId)) {
    return c.json({ error: 'Invalid userId', code: 'INVALID_INPUT' }, 400);
  }

  const isRegistered = await isUserRegistered(userId);
  if (!isRegistered) {
    return c.json({ error: 'User not registered', code: 'USER_NOT_REGISTERED' }, 400);
  }

  if (!Array.isArray(categories) || categories.length < 3 || categories.length > 10) {
    return c.json({ error: 'Must provide 3-10 categories', code: 'INVALID_INPUT' }, 400);
  }

  for (const cat of categories) {
    if (!validateCategory(cat)) {
      return c.json({ error: `Invalid category: ${cat}`, code: 'INVALID_INPUT' }, 400);
    }
  }

  try {
    const candidatesAdded = await initializeUser(userId, categories);
    return c.json({ success: true, candidatesAdded });
  } catch (err) {
    const error = err as Error;
    if (error.message.includes('valid categories')) {
      return c.json({ error: error.message, code: 'INVALID_CATEGORY' }, 400);
    }
    if (error.message.includes('Failed to fetch')) {
      return c.json({ error: error.message, code: 'WIKIPEDIA_ERROR' }, 500);
    }
    return c.json({ error: 'Failed to initialize user', code: 'INTERNAL_ERROR' }, 500);
  }
});

profile.post('/:userId/reset', async (c) => {
  const userId = c.req.param('userId');

  if (!userId || !validateUUID(userId)) {
    return c.json({ error: 'Invalid userId', code: 'INVALID_INPUT' }, 400);
  }

  const isRegistered = await isUserRegistered(userId);
  if (!isRegistered) {
    return c.json({ error: 'User not registered', code: 'USER_NOT_REGISTERED' }, 400);
  }

  try {
    const multi = redis.multi();
    multi.del(`user:${userId}:categories`);
    multi.del(`user:${userId}:candidates`);
    multi.del(`user:${userId}:seen`);
    multi.del(`user:${userId}:ancestormap`);
    multi.hdel(`user:${userId}:profile`, 'initialCategories');
    await multi.exec();

    await refreshUserTTL(userId);

    return c.json({ success: true });
  } catch (err) {
    return c.json({ error: 'Failed to reset user data', code: 'INTERNAL_ERROR' }, 500);
  }
});

export default profile;

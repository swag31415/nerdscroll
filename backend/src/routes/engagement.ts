import { Hono } from 'hono';
import { recordEngagement } from '../services/algorithm';
import { validateUUID, validatePostId, validateAction, validateTimeSpent } from '../middleware/validation';
import { isUserRegistered } from '../services/cache';

const engagement = new Hono();

engagement.post('/', async (c) => {
  const body = await c.req.json();
  const { userId, postId, action, timeSpent } = body;

  if (!userId || !validateUUID(userId)) {
    return c.json({ error: 'Invalid userId', code: 'INVALID_INPUT' }, 400);
  }

  const isRegistered = await isUserRegistered(userId);
  if (!isRegistered) {
    return c.json({ error: 'User not registered', code: 'USER_NOT_REGISTERED' }, 400);
  }

  if (!postId || !validatePostId(postId)) {
    return c.json({ error: 'Invalid postId', code: 'INVALID_INPUT' }, 400);
  }

  if (!validateAction(action)) {
    return c.json({ error: 'Invalid action (must be "like" or "click")', code: 'INVALID_INPUT' }, 400);
  }

  if (!validateTimeSpent(timeSpent)) {
    return c.json({ error: 'Invalid timeSpent (must be 0-300)', code: 'INVALID_INPUT' }, 400);
  }

  try {
    await recordEngagement(userId, postId, action, timeSpent);
    return c.json({ success: true });
  } catch (err) {
    const error = err as Error;
    if (error.message === 'Article not found') {
      return c.json({ error: error.message, code: 'INVALID_INPUT' }, 400);
    }
    return c.json({ error: 'Failed to record engagement', code: 'INTERNAL_ERROR' }, 500);
  }
});

export default engagement;

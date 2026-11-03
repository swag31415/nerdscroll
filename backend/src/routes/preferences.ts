import { Hono } from 'hono';
import { requireAuth } from '../middleware/auth';
import { saveOnboarding } from '../services/recommender';

const preferences = new Hono();

preferences.post('/onboarding', async (c) => {
  const user = requireAuth(c);
  if (user instanceof Response) {
    return user;
  }

  const body = await c.req.json();
  const topics = Array.isArray(body.topics) ? body.topics.map(String) : [];
  if (topics.length < 3 || topics.length > 10) {
    return c.json({ error: 'Provide 3-10 onboarding topics', code: 'INVALID_INPUT' }, 400);
  }

  await saveOnboarding(user, topics);
  return c.json({ success: true });
});

export default preferences;

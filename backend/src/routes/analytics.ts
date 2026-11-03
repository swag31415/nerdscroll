import { Hono } from 'hono';
import { requireAdmin, requireAuth } from '../middleware/auth';
import { getAdminOverview, getUserAnalytics } from '../services/analytics';

const analytics = new Hono();

analytics.get('/me/summary', async (c) => {
  const user = requireAuth(c);
  if (user instanceof Response) {
    return user;
  }

  return c.json(await getUserAnalytics(user));
});

analytics.get('/admin/overview', async (c) => {
  const user = requireAdmin(c);
  if (user instanceof Response) {
    return user;
  }

  return c.json(await getAdminOverview());
});

export default analytics;

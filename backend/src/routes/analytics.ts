import { Hono } from 'hono';
import { requireAdmin, requireAuth } from '../middleware/auth';
import { getAdminOverview, getUserAnalytics } from '../services/analytics';

const analytics = new Hono();

analytics.get('/me/summary', (c) => c.json(getUserAnalytics(requireAuth(c).id)));
analytics.get('/admin/overview', (c) => {
  requireAdmin(c);
  return c.json(getAdminOverview());
});

export default analytics;

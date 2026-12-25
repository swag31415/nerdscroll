import { Hono } from 'hono';
import { requireAuth } from '../middleware/auth';
import { enforce } from '../services/rateLimit';
import { listStarterTopics, searchTopics } from '../services/topics';
import { invalid } from '../utils/http';

const topics = new Hono();

topics.get('/starter', (c) => {
  requireAuth(c);
  return c.json({ topics: listStarterTopics() });
});

topics.get('/search', async (c) => {
  const user = requireAuth(c);
  const text = (c.req.query('q') || '').normalize('NFC').replace(/^\s*category\s*:/i, '').replace(/\s+/g, ' ').trim();
  if (text.length < 2 || text.length > 100) throw invalid('q must be 2-100 characters');
  enforce({ key: `topic-search:${user.id}`, max: 30, windowSeconds: 60 });
  return c.json(await searchTopics(text));
});

export default topics;

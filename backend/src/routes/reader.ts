import { Hono } from 'hono';
import { requireAuth } from '../middleware/auth';
import { readArticleByTitle } from '../services/reader';
import { invalid } from '../utils/http';

const reader = new Hono();

reader.get('/', async (c) => {
  const user = requireAuth(c);
  const title = (c.req.query('title') || '').normalize('NFC').trim();
  if (!title || title.length > 255) throw invalid('title must be 1-255 characters');
  return c.json(await readArticleByTitle(user.id, title));
});

export default reader;

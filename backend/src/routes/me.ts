import { Hono } from 'hono';
import { requireAuth } from '../middleware/auth';
import { listHistory, listSaved, SAVED_SORT_NAMES, unsaveMany, type SavedSort } from '../services/articles';
import { deviceIsTrusted, trustDevice } from '../services/auth';
import { readDeviceToken, setDeviceCookie } from '../utils/auth';
import { countParam, invalid, readJson } from '../utils/http';

const me = new Hono();

me.get('/', (c) => {
  const user = c.get('user');
  if (!user) return c.json({ authenticated: false, user: null });
  // Readers who signed in before device tokens existed get one here.
  if (!deviceIsTrusted(user.id, readDeviceToken(c))) setDeviceCookie(c, trustDevice(user.id));
  return c.json({ authenticated: true, user });
});

me.get('/saved', (c) => {
  const { id } = requireAuth(c);
  const sort = c.req.query('sort') || 'newest';
  const search = (c.req.query('q') || '').trim();
  if (!SAVED_SORT_NAMES.includes(sort as SavedSort)) throw invalid(`sort must be one of: ${SAVED_SORT_NAMES.join(', ')}`);
  if (search.length > 100) throw invalid('q must be at most 100 characters');
  return c.json(listSaved(id, {
    count: countParam(c, 20), cursor: c.req.query('cursor'), sort: sort as SavedSort, search, deckId: c.req.query('deck') || '',
  }));
});

me.post('/saved/remove', async (c) => {
  const { id } = requireAuth(c);
  const { articleIds } = await readJson(c);
  if (!Array.isArray(articleIds) || articleIds.length < 1 || articleIds.length > 200 || articleIds.some((entry) => typeof entry !== 'string')) {
    throw invalid('articleIds must be an array of 1-200 ids');
  }
  return c.json({ removed: unsaveMany(id, articleIds) });
});

me.get('/history', (c) => c.json(listHistory(requireAuth(c).id, countParam(c, 20), c.req.query('cursor'))));

export default me;

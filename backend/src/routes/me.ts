import { Hono } from 'hono';
import { requireAuth } from '../middleware/auth';
import { listArticles } from '../services/articles';
import { deviceIsTrusted, trustDevice } from '../services/auth';
import { readDeviceToken, setDeviceCookie } from '../utils/auth';
import { countParam } from '../utils/http';

const me = new Hono();

me.get('/', (c) => {
  const user = c.get('user');
  if (!user) return c.json({ authenticated: false, user: null });
  // Readers who signed in before device tokens existed get one here.
  if (!deviceIsTrusted(user.id, readDeviceToken(c))) setDeviceCookie(c, trustDevice(user.id));
  return c.json({ authenticated: true, user });
});

me.get('/saved', (c) => c.json(listArticles(requireAuth(c).id, 'saved', countParam(c, 20), c.req.query('cursor'))));
me.get('/history', (c) => c.json(listArticles(requireAuth(c).id, 'history', countParam(c, 20), c.req.query('cursor'))));

export default me;

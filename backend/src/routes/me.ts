import { Hono } from 'hono';
import { requireAuth } from '../middleware/auth';
import { changePassword, deleteAccount, exportAccount, signOutEverywhere } from '../services/account';
import { countActivity, listHistory, listSaved, SAVED_SORT_NAMES, unsaveMany, type SavedSort } from '../services/articles';
import { deviceIsTrusted, getCurrentUser, renameUser, trustDevice } from '../services/auth';
import { enforce } from '../services/rateLimit';
import { resetLearning } from '../services/taste';
import { clearSessionCookie, readDeviceToken, readSessionId, setDeviceCookie } from '../utils/auth';
import { toIsoTimestamp } from '../utils/db';
import { countParam, invalid, nameField, readJson, type JsonObject } from '../utils/http';

const me = new Hono();

function password(body: JsonObject, name: string) {
  const value = body[name];
  if (typeof value !== 'string' || !value || value.length > 1024) throw invalid(`${name} must be 1-1024 characters`);
  return value; // Never trimmed.
}

me.get('/', (c) => {
  const user = c.get('user');
  if (!user) return c.json({ authenticated: false, user: null });
  // Readers who signed in before device tokens existed get one here.
  if (!deviceIsTrusted(user.id, readDeviceToken(c))) setDeviceCookie(c, trustDevice(user.id));
  return c.json({ authenticated: true, user });
});

me.patch('/', async (c) => {
  const { id } = requireAuth(c);
  renameUser(id, nameField(await readJson(c), false));
  return c.json({ user: getCurrentUser(c.req.raw) });
});

me.delete('/', async (c) => {
  const { id } = requireAuth(c);
  await deleteAccount(id, password(await readJson(c), 'password'));
  clearSessionCookie(c);
  return c.json({ success: true });
});

/** Other sign-ins end. This one stays. */
me.put('/password', async (c) => {
  const { id } = requireAuth(c);
  const body = await readJson(c);
  await changePassword(id, readSessionId(c.req.raw), password(body, 'currentPassword'), password(body, 'newPassword'));
  setDeviceCookie(c, trustDevice(id));
  return c.json({ success: true });
});

me.post('/sign-out-everywhere', (c) => {
  signOutEverywhere(requireAuth(c).id);
  clearSessionCookie(c);
  return c.json({ success: true });
});

me.get('/export', (c) => {
  const { id } = requireAuth(c);
  enforce({ key: `export:${id}`, max: 10, windowSeconds: 3600 });
  c.header('Content-Disposition', 'attachment; filename="nerdscroll-export.json"');
  return c.json(exportAccount(id));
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

me.get('/stats', (c) => {
  const { id } = requireAuth(c);
  const since = new Date(c.req.query('since') || '');
  if (Number.isNaN(since.getTime())) throw invalid('since must be an ISO 8601 time');
  return c.json(countActivity(id, toIsoTimestamp(since)));
});

/** Saves, history and decks stay. */
me.post('/reset-learning', (c) => c.json({ learningSince: resetLearning(requireAuth(c).id) }));

me.get('/history', (c) => c.json(listHistory(requireAuth(c).id, countParam(c, 20), c.req.query('cursor'))));

export default me;

import { Hono } from 'hono';
import { requireAuth } from '../middleware/auth';
import { enforce } from '../services/rateLimit';
import { addUserTopic, describeUserTopics, ensureProfile, removeUserTopic, setUserTopics } from '../services/topics';
import { db, nowIso } from '../utils/db';
import { ApiError, numberField, readJson } from '../utils/http';

const MAX_TOPICS = 20;
const preferences = new Hono();

function describe(userId: string) {
  ensureProfile(userId);
  const { surprise } = db.query<{ surprise: number }, [string]>('select surprise from user_profiles where user_id = ?').get(userId)!;
  return { surprise, topics: describeUserTopics(userId), limits: { minTopics: 1, maxTopics: MAX_TOPICS } };
}

/** Each change can start background fetching, so it is capped per reader. */
function limitChanges(userId: string) {
  enforce({ key: `topics:${userId}`, max: 60, windowSeconds: 3600 });
}

preferences.get('/', (c) => c.json(describe(requireAuth(c).id)));

preferences.patch('/', async (c) => {
  const { id } = requireAuth(c);
  const surprise = numberField(await readJson(c), 'surprise', 0, 1);
  ensureProfile(id);
  db.query('update user_profiles set surprise = ?, updated_at = ? where user_id = ?').run(surprise, nowIso(), id);
  return c.json(describe(id));
});

preferences.put('/topics', async (c) => {
  const { id } = requireAuth(c);
  const { topics } = await readJson(c);
  limitChanges(id);
  setUserTopics(id, topics, 1, MAX_TOPICS);
  return c.json(describe(id));
});

preferences.post('/topics', async (c) => {
  const { id } = requireAuth(c);
  const { topic } = await readJson(c);
  limitChanges(id);
  addUserTopic(id, topic, MAX_TOPICS);
  return c.json(describe(id));
});

preferences.delete('/topics/:id', (c) => {
  const { id } = requireAuth(c);
  if (!removeUserTopic(id, c.req.param('id'))) throw new ApiError(404, 'TOPIC_NOT_FOUND', 'You do not follow this topic');
  return c.json(describe(id));
});

/** First-run form of PUT /topics, which asks for 3-10. */
preferences.post('/onboarding', async (c) => {
  const { id } = requireAuth(c);
  const { topics } = await readJson(c);
  limitChanges(id);
  setUserTopics(id, topics, 3, 10);
  return c.json(describe(id));
});

export default preferences;

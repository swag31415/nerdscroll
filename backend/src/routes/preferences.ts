import { Hono } from 'hono';
import { requireAuth } from '../middleware/auth';
import { addDeck, describeDecks, getWildRate, MAX_DECKS, removeDeck, replaceDecks, setWildRate } from '../services/decks';
import { numberField, readJson } from '../utils/http';
import { limitDeckChanges } from './decks';

/** The wild rate, onboarding, and the older topic routes that today's UI uses. */
const preferences = new Hono();

function describe(userId: string) {
  return { wildRate: getWildRate(userId), topics: describeDecks(userId), limits: { minTopics: 1, maxTopics: MAX_DECKS } };
}

preferences.get('/', (c) => c.json(describe(requireAuth(c).id)));

preferences.patch('/', async (c) => {
  const { id } = requireAuth(c);
  setWildRate(id, numberField(await readJson(c), 'wildRate', 0, 1));
  return c.json(describe(id));
});

preferences.put('/topics', async (c) => {
  const { id } = requireAuth(c);
  const { topics } = await readJson(c);
  limitDeckChanges(id);
  replaceDecks(id, topics, 1, MAX_DECKS);
  return c.json(describe(id));
});

preferences.post('/topics', async (c) => {
  const { id } = requireAuth(c);
  const { topic } = await readJson(c);
  limitDeckChanges(id);
  addDeck(id, topic);
  return c.json(describe(id));
});

preferences.delete('/topics/:id', (c) => {
  const { id } = requireAuth(c);
  removeDeck(id, c.req.param('id'));
  return c.json(describe(id));
});

/** First-run form of PUT /topics, which asks for 3-10. */
preferences.post('/onboarding', async (c) => {
  const { id } = requireAuth(c);
  const { topics } = await readJson(c);
  limitDeckChanges(id);
  replaceDecks(id, topics, 3, 10);
  return c.json(describe(id));
});

export default preferences;

import { Hono, type Context } from 'hono';
import { requireAuth } from '../middleware/auth';
import { addDeck, DECK_WEIGHT, describeDecks, getDecks, getWildRate, learnedTopics, MAX_DECKS, removeDeck, requireDeck, updateDeck } from '../services/decks';
import { listMutes, mute, MUTE_DAYS, unmute, unmuteCategory, unmuteDeck } from '../services/mutes';
import { nicheFloor } from '../services/popularity';
import { enforce } from '../services/rateLimit';
import { parseTopic } from '../services/topics';
import { ApiError, invalid, numberField, readJson, stringField } from '../utils/http';

const MAX_MUTES = 100;

const decks = new Hono();

function describeFeedSettings(userId: string) {
  return {
    wildRate: getWildRate(userId),
    decks: describeDecks(userId),
    mutes: listMutes(userId),
    nicheFloor: nicheFloor(userId),
    limits: { maxDecks: MAX_DECKS, weight: DECK_WEIGHT },
  };
}

/** Each change can start background fetching, so it is capped per reader. */
export function limitDeckChanges(userId: string) {
  enforce({ key: `topics:${userId}`, max: 60, windowSeconds: 3600 });
}

const reply = (c: Context, userId: string) => c.json(describeFeedSettings(userId));

decks.get('/', (c) => reply(c, requireAuth(c).id));

decks.get('/learned', (c) => c.json({ topics: learnedTopics(requireAuth(c).id) }));

decks.post('/', async (c) => {
  const { id: userId } = requireAuth(c);
  const body = await readJson(c);
  const label = body.label === undefined ? undefined : stringField(body, 'label', { max: 60, optional: true });
  const weight = body.weight === undefined ? undefined : numberField(body, 'weight', DECK_WEIGHT.min, DECK_WEIGHT.max);
  limitDeckChanges(userId);
  updateDeck(userId, addDeck(userId, body.key), { label, weight });
  return reply(c, userId);
});

decks.patch('/:id', async (c) => {
  const { id: userId } = requireAuth(c);
  const body = await readJson(c);
  const { adjust } = body;
  if (adjust !== undefined && adjust !== 'more' && adjust !== 'fewer') throw invalid('adjust must be more or fewer');
  if (body.label === undefined && body.weight === undefined && adjust === undefined) throw invalid('Send label, weight or adjust');
  if (body.weight !== undefined && adjust !== undefined) throw invalid('Send weight or adjust, not both');
  updateDeck(userId, c.req.param('id'), {
    adjust,
    label: body.label === undefined ? undefined : stringField(body, 'label', { max: 60, optional: true }),
    weight: body.weight === undefined ? undefined : numberField(body, 'weight', DECK_WEIGHT.min, DECK_WEIGHT.max),
  });
  return reply(c, userId);
});

decks.delete('/:id', (c) => {
  const { id: userId } = requireAuth(c);
  removeDeck(userId, c.req.param('id'));
  return reply(c, userId);
});

decks.put('/:id/mute', async (c) => {
  const { id: userId } = requireAuth(c);
  const body = c.req.header('content-type') ? await readJson(c) : {};
  const days = body.days === undefined ? MUTE_DAYS : numberField(body, 'days', 1, 90);
  const { id } = requireDeck(userId, c.req.param('id'));
  unmuteDeck(userId, id); // Setting a shorter time must also work.
  mute(userId, { topicId: id }, days);
  return reply(c, userId);
});

decks.delete('/:id/mute', (c) => {
  const { id: userId } = requireAuth(c);
  unmuteDeck(userId, requireDeck(userId, c.req.param('id')).id);
  return reply(c, userId);
});

/** Mutes a learned topic, or a deck by its key. */
decks.post('/mutes', async (c) => {
  const { id: userId } = requireAuth(c);
  const body = await readJson(c);
  const days = body.days === undefined ? MUTE_DAYS : numberField(body, 'days', 1, 90);
  const { key, kind, value } = parseTopic(body.key);
  const deck = getDecks(userId).find((entry) => entry.key === key);
  if (!deck && kind !== 'category') throw invalid('key must be one of your decks or start with category:');
  if (deck) unmuteDeck(userId, deck.id);
  else unmuteCategory(userId, value); // Setting a shorter time must also work.
  if (listMutes(userId).length >= MAX_MUTES) throw new ApiError(409, 'MUTE_LIMIT', `You can mute at most ${MAX_MUTES} topics`);
  mute(userId, deck ? { topicId: deck.id } : { category: value }, days);
  return reply(c, userId);
});

/** Also ends mutes that are not decks: wild card topics and categories. */
decks.delete('/mutes/:id', (c) => {
  const { id: userId } = requireAuth(c);
  if (!unmute(userId, c.req.param('id'))) throw new ApiError(404, 'MUTE_NOT_FOUND', 'No such mute');
  return reply(c, userId);
});

export default decks;

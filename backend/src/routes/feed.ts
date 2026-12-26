import { Hono } from 'hono';
import { env } from '../config';
import { requireAuth } from '../middleware/auth';
import { accessibleArticles, applyAction, TEXT_LICENSE, type ArticleAction } from '../services/articles';
import { fillingStatus } from '../services/decks';
import { getFeed, listQueue, offlineCards } from '../services/feed';
import { countParam, invalid, numberField, readJson, stringField, type JsonObject } from '../utils/http';

const DAY_MS = 86_400_000;
const feed = new Hono();

feed.get('/', (c) => c.json(getFeed(requireAuth(c).id, countParam(c, env.feedDefaultCount), c.req.query('cursor'))));

feed.get('/queue', (c) => c.json({ items: listQueue(requireAuth(c).id) }));

feed.get('/offline', (c) => c.json({
  textLicense: TEXT_LICENSE, cards: offlineCards(requireAuth(c).id, countParam(c, 50, 50)),
}));

feed.get('/status', (c) => c.json(fillingStatus(requireAuth(c).id)));

function parseEvent(input: unknown): { articleId: string; action: ArticleAction } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid('Each event must be an object');
  const event = input as JsonObject;
  const articleId = stringField(event, 'articleId', { max: 40 });
  switch (event.type) {
    case 'opened': return { articleId, action: { type: 'opened' } };
    // A view means at least half the card was on screen for a second or more.
    case 'viewed': return { articleId, action: { type: 'viewed', visibleMs: Math.floor(numberField(event, 'visibleMs', 1000, DAY_MS)) } };
    // Active time in the in-app reader so far. readId is new for each opening.
    case 'read': return {
      articleId,
      action: { type: 'read', readId: stringField(event, 'readId', { min: 8, max: 64 }), activeMs: Math.floor(numberField(event, 'activeMs', 0, DAY_MS)) },
    };
    default: throw invalid('type must be viewed, opened or read');
  }
}

feed.post('/events', async (c) => {
  const user = requireAuth(c);
  const { events } = await readJson(c);
  if (!Array.isArray(events) || events.length < 1 || events.length > 50) throw invalid('events must be an array of 1-50 events');
  const parsed = events.map(parseEvent);
  const known = accessibleArticles(user.id, parsed.map((event) => event.articleId));
  const accepted = parsed.filter((event) => known.has(event.articleId));
  for (const { articleId, action } of accepted) applyAction(user.id, articleId, action);
  return c.json({
    accepted: accepted.length,
    unknownArticleIds: [...new Set(parsed.map((event) => event.articleId).filter((id) => !known.has(id)))],
  });
});

export default feed;

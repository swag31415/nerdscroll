import { Hono } from 'hono';
import { env } from '../config';
import { requireAuth } from '../middleware/auth';
import { accessibleArticles, applyAction, type ArticleAction } from '../services/articles';
import { getFeed } from '../services/feed';
import { fillingStatus } from '../services/topics';
import { countParam, invalid, numberField, readJson, stringField, type JsonObject } from '../utils/http';

const DAY_MS = 86_400_000;
const feed = new Hono();

feed.get('/', (c) => c.json(getFeed(requireAuth(c).id, countParam(c, env.feedDefaultCount), c.req.query('cursor'))));

feed.get('/status', (c) => c.json(fillingStatus(requireAuth(c).id)));

function parseEvent(input: unknown): { articleId: string; action: ArticleAction } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid('Each event must be an object');
  const event = input as JsonObject;
  const articleId = stringField(event, 'articleId', { max: 40 });
  switch (event.type) {
    case 'opened': return { articleId, action: { type: 'opened' } };
    // A view means at least half the card was on screen for a second or more.
    case 'viewed': return { articleId, action: { type: 'viewed', visibleMs: Math.floor(numberField(event, 'visibleMs', 1000, DAY_MS)) } };
    case 'dwell': return { articleId, action: { type: 'dwell', visibleMs: Math.floor(numberField(event, 'visibleMs', 0, DAY_MS)) } };
    default: throw invalid('type must be viewed, dwell or opened');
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

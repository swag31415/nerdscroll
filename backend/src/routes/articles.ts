import { Hono, type Context } from 'hono';
import { requireAuth } from '../middleware/auth';
import { applyToArticle, DISMISS_REASONS, type ArticleAction, type DismissReason } from '../services/articles';
import { queueArticle, unqueueArticle } from '../services/feed';
import { listMutes } from '../services/mutes';
import { readArticle } from '../services/reader';
import { invalid, readJson } from '../utils/http';

const articles = new Hono();

function respond(c: Context, action: ArticleAction) {
  const user = requireAuth(c);
  const id = c.req.param('id')!;
  return c.json({ articleId: id, state: applyToArticle(user.id, id, action) });
}

articles.put('/:id/like', (c) => respond(c, { type: 'like' }));
articles.delete('/:id/like', (c) => respond(c, { type: 'unlike' }));
articles.put('/:id/save', (c) => respond(c, { type: 'save' }));
articles.delete('/:id/save', (c) => respond(c, { type: 'unsave' }));

/** Mutes come back too, because "not this topic now" adds one and undo removes it. */
function respondWithMutes(c: Context, action: ArticleAction) {
  const { id: userId } = requireAuth(c);
  const articleId = c.req.param('id')!;
  const state = applyToArticle(userId, articleId, action);
  return c.json({ articleId, state, mutes: listMutes(userId) });
}

articles.put('/:id/dismiss', async (c) => {
  requireAuth(c);
  // The body is optional; a bare "not for me" is a complete answer.
  const { reason = '' } = c.req.header('content-type') ? await readJson(c) : {};
  if (reason !== '' && !DISMISS_REASONS.includes(reason as (typeof DISMISS_REASONS)[number])) {
    throw invalid(`reason must be one of: ${DISMISS_REASONS.join(', ')}`);
  }
  return respondWithMutes(c, { type: 'dismiss', reason: reason as DismissReason });
});
articles.delete('/:id/dismiss', (c) => respondWithMutes(c, { type: 'undismiss' }));

articles.get('/:id/reader', async (c) => c.json(await readArticle(requireAuth(c).id, c.req.param('id'))));

articles.put('/:id/queue', (c) => c.json({ queued: true, article: queueArticle(requireAuth(c).id, c.req.param('id')) }));
articles.delete('/:id/queue', (c) => {
  unqueueArticle(requireAuth(c).id, c.req.param('id'));
  return c.json({ queued: false });
});

export default articles;

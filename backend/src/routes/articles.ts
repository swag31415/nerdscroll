import { Hono, type Context } from 'hono';
import { requireAuth } from '../middleware/auth';
import { applyToArticle, DISMISS_REASONS, type ArticleAction, type DismissReason } from '../services/articles';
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
articles.delete('/:id/dismiss', (c) => respond(c, { type: 'undismiss' }));

articles.put('/:id/dismiss', async (c) => {
  requireAuth(c);
  // The body is optional; a bare "not for me" is a complete answer.
  const { reason = 'not_interested' } = c.req.header('content-type') ? await readJson(c) : {};
  if (!DISMISS_REASONS.includes(reason as DismissReason)) throw invalid(`reason must be one of: ${DISMISS_REASONS.join(', ')}`);
  return respond(c, { type: 'dismiss', reason: reason as DismissReason });
});

export default articles;

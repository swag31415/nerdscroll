import { Hono } from 'hono';
import { requireAdmin } from '../middleware/auth';
import { createCollection, ingestSeed, listCollections, setCollectionPublished } from '../services/content';

const admin = new Hono();

admin.get('/collections', async (c) => {
  const user = requireAdmin(c);
  if (user instanceof Response) {
    return user;
  }

  return c.json({ collections: await listCollections() });
});

admin.post('/collections', async (c) => {
  const user = requireAdmin(c);
  if (user instanceof Response) {
    return user;
  }

  const body = await c.req.json();
  const name = String(body.name || '').trim();
  const description = String(body.description || '').trim();
  if (!name) {
    return c.json({ error: 'Collection name is required', code: 'INVALID_INPUT' }, 400);
  }

  return c.json({
    collection: await createCollection({
      name,
      description,
      createdBy: user.id,
    }),
  });
});

admin.post('/collections/:id/publish', async (c) => {
  const user = requireAdmin(c);
  if (user instanceof Response) {
    return user;
  }

  const body = await c.req.json();
  return c.json({
    collection: await setCollectionPublished(c.req.param('id'), Boolean(body.active)),
  });
});

admin.post('/collections/:id/items', async (c) => {
  const user = requireAdmin(c);
  if (user instanceof Response) {
    return user;
  }

  const body = await c.req.json();
  const seedType = String(body.seedType || '') as 'article' | 'category';
  const seedValue = String(body.seedValue || '').trim();
  if (!['article', 'category'].includes(seedType) || !seedValue) {
    return c.json({ error: 'seedType and seedValue are required', code: 'INVALID_INPUT' }, 400);
  }

  try {
    return c.json({
      result: await ingestSeed({
        collectionId: c.req.param('id'),
        seedType,
        seedValue,
        createdBy: user.id,
      }),
    });
  } catch (error) {
    const message = (error as Error).message;
    if (message === 'COLLECTION_NOT_FOUND') {
      return c.json({ error: 'Collection not found', code: 'COLLECTION_NOT_FOUND' }, 404);
    }
    if (message === 'ARTICLE_NOT_FOUND') {
      return c.json({ error: 'Article not found', code: 'ARTICLE_NOT_FOUND' }, 404);
    }
    throw error;
  }
});

export default admin;

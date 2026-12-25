import { Hono } from 'hono';
import { requireAdmin } from '../middleware/auth';
import { createResetLink, listMembers } from '../services/account';
import { getAdminStatus } from '../services/adminStatus';
import { createCollection, listCollections, queueSeed, setCollectionPublished } from '../services/collections';
import { createInvite, listInvites, revokeInvite } from '../services/invites';
import { getJob, jobCounts, retryJob, listJobs, toPublicJob } from '../services/jobs';
import { ApiError, invalid, numberField, readJson, stringField } from '../utils/http';

const admin = new Hono();

admin.use('*', async (c, next) => {
  requireAdmin(c);
  await next();
});

admin.get('/status', (c) => c.json(getAdminStatus()));

// Who has an account, never what they read.
admin.get('/members', (c) => c.json({ members: listMembers() }));

admin.post('/members/:id/reset-link', (c) => c.json({ resetLink: createResetLink(c.req.param('id')) }, 201));

admin.get('/collections', (c) => c.json({ collections: listCollections() }));

admin.post('/collections', async (c) => {
  const body = await readJson(c);
  return c.json({
    collection: createCollection({
      name: stringField(body, 'name', { max: 120 }),
      description: stringField(body, 'description', { max: 1000, optional: true }),
      createdBy: requireAdmin(c).id,
    }),
  }, 201);
});

admin.post('/collections/:id/publish', async (c) => {
  const { active } = await readJson(c);
  if (typeof active !== 'boolean') throw invalid('active must be true or false');
  return c.json({ collection: setCollectionPublished(c.req.param('id'), active) });
});

admin.post('/collections/:id/items', async (c) => {
  const body = await readJson(c);
  const { seedType } = body;
  if (seedType !== 'article' && seedType !== 'category') throw invalid('seedType must be article or category');
  const job = await queueSeed({
    collectionId: c.req.param('id'),
    seedType,
    seedValue: stringField(body, 'seedValue', { min: 1, max: 300 }),
    createdBy: requireAdmin(c).id,
  });
  return c.json({ job }, 202);
});

admin.get('/jobs', (c) => c.json({ counts: jobCounts(), jobs: listJobs().map(toPublicJob) }));

admin.get('/jobs/:id', (c) => {
  const job = getJob(c.req.param('id'));
  if (!job) throw new ApiError(404, 'JOB_NOT_FOUND', 'Job not found');
  return c.json({ job: toPublicJob(job) });
});

admin.post('/jobs/:id/retry', (c) => {
  const job = getJob(c.req.param('id'));
  if (!job) throw new ApiError(404, 'JOB_NOT_FOUND', 'Job not found');
  if (job.status !== 'failed') throw new ApiError(409, 'JOB_NOT_FAILED', 'Only failed jobs can be retried');
  return c.json({ job: toPublicJob(getJob(retryJob(job))!) });
});

admin.get('/invites', (c) => c.json({ invites: listInvites() }));

admin.post('/invites', async (c) => {
  const body = await readJson(c);
  const days = body.expiresInDays === undefined ? 14 : numberField(body, 'expiresInDays', 1, 30);
  if (!Number.isInteger(days)) throw invalid('expiresInDays must be a whole number');
  return c.json({ invite: createInvite(requireAdmin(c).id, days, stringField(body, 'note', { max: 200, optional: true })) }, 201);
});

admin.delete('/invites/:id', (c) => {
  if (!revokeInvite(c.req.param('id'))) throw new ApiError(404, 'INVITE_NOT_FOUND', 'No unused invite with this id');
  return c.json({ success: true });
});

export default admin;

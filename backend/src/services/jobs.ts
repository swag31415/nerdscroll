import { db, nowIso, toIsoTimestamp, toJson } from '../utils/db';
import { logger } from '../utils/logger';
import { UpstreamError } from './wikipedia';

/**
 * A small durable queue in SQLite. A job is claimed in one statement, survives
 * restarts, and at most one active job exists per dedupe key. Handlers must be
 * safe to run again, because a crash can repeat the last step.
 */
export const PRIORITY = { reader: 10, collection: 8, refill: 6, starter: 4, refresh: 3, pageviews: 2, maintenance: 1 } as const;

const MAX_ATTEMPTS = 6;
const CONCURRENCY = 2;
const POLL_MS = 1_000;

export interface Job {
  id: string;
  type: string;
  dedupe_key: string;
  payload: string;
  result: string;
  priority: number;
  status: 'queued' | 'running' | 'done' | 'failed';
  attempts: number;
  run_at: string;
  last_error: string;
  created_at: string;
  updated_at: string;
}

/** `again` puts the same job back in the queue to do its next step. */
export type JobOutcome = { result?: Record<string, unknown>; again?: boolean };
export type JobHandler = (payload: any, previousResult: any) => Promise<JobOutcome>;

const handlers = new Map<string, JobHandler>();

export function registerJob(type: string, handler: JobHandler) {
  handlers.set(type, handler);
}

/** Adds a job, or raises the priority of the active one with the same key. */
export function enqueueJob(type: string, dedupeKey: string, payload: Record<string, unknown>, priority: number) {
  const now = nowIso();
  const row = db.query<{ id: string }, [string, string, string, string, number, string, string, string]>(`
    insert into jobs (id, type, dedupe_key, payload, priority, run_at, created_at, updated_at)
    values (?, ?, ?, ?, ?, ?, ?, ?)
    on conflict (dedupe_key) where status in ('queued', 'running')
    do update set priority = max(jobs.priority, excluded.priority)
    returning id
  `).get(crypto.randomUUID(), type, dedupeKey, toJson(payload), priority, now, now, now)!;
  if (running) queueMicrotask(fill);
  return row.id;
}

export function getJob(id: string) {
  return db.query<Job, [string]>('select * from jobs where id = ?').get(id);
}

export function latestJob(dedupeKey: string) {
  return db.query<Job, [string]>(`
    select * from jobs where dedupe_key = ?
    order by status in ('queued', 'running') desc, updated_at desc limit 1
  `).get(dedupeKey);
}

export function toPublicJob(job: Job) {
  return {
    id: job.id,
    type: job.type,
    status: job.status,
    attempts: job.attempts,
    result: JSON.parse(job.result),
    error: job.last_error || null,
    nextAttemptAt: job.status === 'queued' ? job.run_at : null,
    createdAt: job.created_at,
    updatedAt: job.updated_at,
  };
}

function claimJob() {
  const now = nowIso();
  return db.query<Job, [string, string]>(`
    update jobs set status = 'running', attempts = attempts + 1, updated_at = ?
    where id = (
      select id from jobs where status = 'queued' and run_at <= ?
      order by priority desc, run_at, created_at limit 1
    )
    returning *
  `).get(now, now);
}

function settle(job: Job, fields: { status: Job['status']; attempts?: number; runAt?: string; result?: unknown; error?: string }) {
  db.query(`
    update jobs set status = ?, attempts = ?, run_at = ?, result = ?, last_error = ?, updated_at = ? where id = ?
  `).run(
    fields.status, fields.attempts ?? job.attempts, fields.runAt ?? job.run_at,
    fields.result ? toJson(fields.result) : job.result, fields.error ?? '', nowIso(), job.id,
  );
}

async function runJob(job: Job) {
  try {
    const handler = handlers.get(job.type);
    if (!handler) throw new Error(`No handler for job type ${job.type}`);
    const outcome = await handler(JSON.parse(job.payload), JSON.parse(job.result));
    settle(job, outcome.again
      ? { status: 'queued', attempts: 0, runAt: nowIso(), result: outcome.result }
      : { status: 'done', result: outcome.result });
  } catch (error) {
    const message = (error as Error).message.slice(0, 300);
    if (error instanceof UpstreamError && error.kind === 'rate_limited') {
      // Being told to wait is not a failed attempt.
      const runAt = toIsoTimestamp(new Date(Date.now() + Math.max(error.retryAfterMs, 1_000)));
      settle(job, { status: 'queued', attempts: job.attempts - 1, runAt, error: message });
      return;
    }
    if (job.attempts >= MAX_ATTEMPTS) {
      logger.error('Job failed', { type: job.type, id: job.id, message });
      settle(job, { status: 'failed', error: message });
      return;
    }
    const delay = Math.min(15_000 * 2 ** (job.attempts - 1), 3_600_000) * (0.8 + Math.random() * 0.4);
    logger.warn('Job will retry', { type: job.type, id: job.id, attempt: job.attempts, message });
    settle(job, { status: 'queued', runAt: toIsoTimestamp(new Date(Date.now() + delay)), error: message });
  }
}

/** Runs one due job. Returns false when nothing is due. */
export async function runNextJob() {
  const job = claimJob();
  if (!job) return false;
  await runJob(job);
  return true;
}

/** Jobs left running by a crash go back to the queue, or fail if they keep crashing. */
export function recoverJobs() {
  return db.query(`
    update jobs set
      status = case when attempts >= ${MAX_ATTEMPTS} then 'failed' else 'queued' end,
      last_error = 'Interrupted by a restart', updated_at = ?
    where status = 'running'
  `).run(nowIso()).changes;
}

let running = false;
let slots = 0;
let timer: ReturnType<typeof setInterval> | null = null;

function fill() {
  while (running && slots < CONCURRENCY) {
    const job = claimJob();
    if (!job) return;
    slots += 1;
    void runJob(job)
      .catch((error) => logger.error('Could not record a job outcome', { id: job.id, message: (error as Error).message }))
      .finally(() => {
        slots -= 1;
        fill();
      });
  }
}

export function startWorker() {
  recoverJobs();
  running = true;
  timer = setInterval(fill, POLL_MS);
  fill();
}

export function stopWorker() {
  running = false;
  if (timer) clearInterval(timer);
  timer = null;
}

export function jobCounts() {
  const counts = { queued: 0, running: 0, failed: 0 };
  const rows = db.query<{ status: keyof typeof counts; n: number }, []>(`
    select status, count(*) as n from jobs where status <> 'done' group by status
  `).all();
  for (const row of rows) counts[row.status] = row.n;
  return counts;
}

export function listJobs() {
  return db.query<Job, []>(`
    select * from jobs order by status in ('queued', 'running') desc, updated_at desc limit 100
  `).all();
}

/** Queues a failed job again, unless one with the same key is already active. */
export function retryJob(job: Job) {
  const id = enqueueJob(job.type, job.dedupe_key, JSON.parse(job.payload), job.priority);
  db.query('delete from jobs where id = ? and id <> ?').run(job.id, id);
  return id;
}

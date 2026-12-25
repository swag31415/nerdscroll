import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { env } from '../config';
import { db, toIsoTimestamp } from '../utils/db';
import { logger } from '../utils/logger';
import { backupName, createBackup } from './backup';
import { refreshArticles, refreshIsDue, refreshViews, viewsAreDue } from './ingestion';
import { enqueueJob, latestJob, PRIORITY, registerJob } from './jobs';

registerJob('refresh_articles', refreshArticles);
registerJob('refresh_views', refreshViews);

function daysAgo(days: number) {
  return toIsoTimestamp(new Date(Date.now() - days * 86_400_000));
}

export function cleanUp() {
  db.query('delete from sessions where expires_at < ?').run(toIsoTimestamp(new Date()));
  db.query('delete from feed_sessions where last_used_at < ?').run(daysAgo(7));
  db.query('delete from password_resets where expires_at < ?').run(toIsoTimestamp(new Date()));
  db.query('delete from rate_limits where window_ends_at < ?').run(Date.now());
  db.query(`delete from jobs where status = 'done' and updated_at < ?`).run(daysAgo(7));
  db.query(`delete from jobs where status = 'failed' and updated_at < ?`).run(daysAgo(30));
}

/** Runs at most once per UTC day, at or after the configured hour. */
export function backUpIfDue(now = new Date()) {
  if (!env.backupDir || now.getUTCHours() < env.backupHourUtc) return null;
  if (existsSync(join(env.backupDir, backupName(now)))) return null;
  const { path, pruned } = createBackup(db, env.backupDir, env.backupKeep, now);
  logger.info('Backup written', { path, pruned: pruned.length });
  return path;
}

/** After a job has used up its retries, wait an hour before starting over. */
function enqueueUnlessFailing(type: string, priority: number) {
  const job = latestJob(type);
  if (job?.status === 'failed' && Date.parse(job.updated_at) > Date.now() - 3_600_000) return;
  enqueueJob(type, type, {}, priority);
}

export function tick() {
  for (const step of [
    cleanUp,
    () => refreshIsDue() && enqueueUnlessFailing('refresh_articles', PRIORITY.refresh),
    () => viewsAreDue() && enqueueUnlessFailing('refresh_views', PRIORITY.pageviews),
    backUpIfDue,
  ]) {
    try {
      step();
    } catch (error) {
      logger.error('Maintenance step failed', { message: (error as Error).message });
    }
  }
}

let timer: ReturnType<typeof setInterval> | null = null;

export function startMaintenance() {
  timer = setInterval(tick, 60_000);
  tick();
}

export function stopMaintenance() {
  if (timer) clearInterval(timer);
  timer = null;
}

import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { env } from '../config';
import { db, toIsoTimestamp } from '../utils/db';
import { isBackupName } from './backup';
import { addSkips, ELIGIBLE, type SkipCounts } from './ingestion';
import { jobCounts } from './jobs';
import { restockStatus, type Topic, type TopicStatus } from './topics';
import { upstreamDetails } from './wikipedia';

function lastBackup() {
  if (!env.backupDir || !existsSync(env.backupDir)) return null;
  const times = readdirSync(env.backupDir).filter(isBackupName).map((name) => statSync(join(env.backupDir, name)).mtimeMs);
  return times.length > 0 ? toIsoTimestamp(new Date(Math.max(...times))) : null;
}

/**
 * Library health for admins. Members' own decks are one combined total: with a
 * handful of members, even an unlabelled row per deck would hint at who reads what.
 */
export function getAdminStatus() {
  const topics = db.query<Topic & { articles: number }, []>(`
    select t.*, (
      select count(*) from topic_articles ta join content_items ci on ci.id = ta.content_item_id where ta.topic_id = t.id and ${ELIGIBLE}
    ) as articles from topics t
    where t.starter = 1 or exists (select 1 from user_topics ut where ut.topic_id = t.id) order by t.rowid
  `).all().map((topic) => {
    const { status, isActive } = restockStatus(topic.id, topic.articles);
    return {
      starter: topic.starter === 1, key: topic.key, label: topic.label, status, done: topic.articles,
      total: isActive ? Math.max(topic.target_count, topic.articles) : topic.articles, skipped: JSON.parse(topic.skipped) as SkipCounts,
    };
  });
  const own = topics.filter((topic) => !topic.starter);
  const statuses: Partial<Record<TopicStatus, number>> = {};
  for (const { status } of own) statuses[status] = (statuses[status] || 0) + 1;
  return {
    restock: {
      jobs: jobCounts(),
      starterDecks: topics.filter((topic) => topic.starter).map(({ starter: _starter, ...topic }) => topic),
      memberDecks: {
        decks: own.length,
        statuses,
        done: own.reduce((sum, topic) => sum + topic.done, 0),
        total: own.reduce((sum, topic) => sum + topic.total, 0),
        skipped: own.reduce((sum, topic) => addSkips(sum, topic.skipped), {} as SkipCounts),
      },
    },
    wikimedia: upstreamDetails(),
    backups: { enabled: env.backupDir !== '', lastBackupAt: lastBackup() },
    articles: db.query<{ n: number }, []>(`select count(*) as n from content_items ci where ${ELIGIBLE}`).get()!.n,
    memberCount: db.query<{ n: number }, []>('select count(*) as n from users').get()!.n,
  };
}

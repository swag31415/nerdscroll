import { db, toIsoTimestamp } from '../utils/db';
import { learningSince } from './taste';

/**
 * Monthly reader views at the 1st to 99th percentile of English Wikipedia, from
 * a uniform random sample of 1,000 articles taken on 2026-12-25. Refresh it now
 * and then with scripts/sample-popularity.ts. Percentiles are shown on cards and never scored.
 */
export const VIEW_THRESHOLDS: readonly number[] = [
  2, 2, 3, 4, 5, 5, 6, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 10, 11, 11, 12, 12, 13, 13, 13, 14, 15, 15, 16, 17, 17, 18, 19, 20,
  20, 22, 22, 24, 25, 26, 28, 29, 30, 31, 33, 34, 35, 37, 38, 40, 41, 42, 45, 48, 52, 54, 57, 59, 60, 65, 67, 71, 76, 80,
  84, 88, 94, 97, 102, 108, 114, 123, 140, 153, 167, 178, 185, 202, 213, 227, 256, 279, 301, 333, 381, 413, 491, 536, 606,
  725, 885, 1029, 1264, 1469, 1942, 2952, 4049, 6030, 10035,
];

/** Share of English Wikipedia articles read less than this one, 0-99. */
export function popularityPercentile(monthlyViews: number | null) {
  if (monthlyViews === null) return null;
  return VIEW_THRESHOLDS.filter((threshold) => threshold < monthlyViews).length;
}

const NICHE_DAYS = 30;

/**
 * "Too niche" hides articles read less than twice as much as the ones the
 * reader pointed at, for 30 days. It is a filter, never part of the score, and
 * stops at the 90th percentile so one odd tap cannot empty the feed.
 */
export function nicheFloor(userId: string) {
  const rows = db.query<{ id: string; title: string; monthly_views: number | null; dismissed_at: string }, [string, string]>(`
    select ci.id, ci.title, ci.monthly_views, s.dismissed_at
    from user_article_states s join content_items ci on ci.id = s.content_item_id
    where s.user_id = ? and s.dismiss_reason = 'too_niche' and s.dismissed_at > ? order by s.dismissed_at desc
  `).all(userId, [learningSince(userId), toIsoTimestamp(new Date(Date.now() - NICHE_DAYS * 86_400_000))].sort()[1]);
  if (rows.length === 0) return null;
  const median = VIEW_THRESHOLDS[49];
  const highest = Math.max(...rows.map((row) => row.monthly_views ?? median));
  return {
    minMonthlyViews: Math.min(Math.max(highest * 2, median), VIEW_THRESHOLDS[89]),
    until: toIsoTimestamp(new Date(Date.parse(rows[0].dismissed_at) + NICHE_DAYS * 86_400_000)),
    because: rows.map(({ id, title }) => ({ articleId: id, title })),
  };
}

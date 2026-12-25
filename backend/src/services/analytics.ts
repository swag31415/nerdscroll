import type { WeightMap } from '../types';
import { db } from '../utils/db';
import { parseJsonValue } from '../utils/json';

type Funnel = { impressions: number; clicks: number; likes: number };
const FUNNEL = `count(*) as impressions, count(*) filter (where clicked = 1) as clicks, count(*) filter (where liked = 1) as likes`;

function topWeights(raw: string | undefined) {
  return Object.entries(parseJsonValue<WeightMap>(raw, {})).filter(([, weight]) => weight > 0).sort((a, b) => b[1] - a[1]).slice(0, 8);
}

export function getUserAnalytics(userId: string) {
  const profile = db.query<{ topic_weights: string; keyword_weights: string }, [string]>(`
    select topic_weights, keyword_weights from user_profiles where user_id = ?
  `).get(userId);
  const recent = db.query<{ title: string; created_at: string; final_score: number; explanation: string; clicked: number; liked: number }, [string]>(`
    select ci.title, ri.created_at, ri.final_score, ri.explanation, ri.clicked, ri.liked
    from recommendation_impressions ri join content_items ci on ci.id = ri.content_item_id
    where ri.user_id = ? order by ri.created_at desc limit 20
  `).all(userId);
  return {
    topInterests: topWeights(profile?.topic_weights).map(([topic, weight]) => ({ topic, weight })),
    keywordSignals: topWeights(profile?.keyword_weights).map(([keyword, weight]) => ({ keyword, weight })),
    summary: db.query<Funnel, [string]>(`select ${FUNNEL} from recommendation_impressions where user_id = ?`).get(userId)!,
    recentRecommendations: recent.map((row) => ({
      ...row, explanation: parseJsonValue(row.explanation, {}), clicked: row.clicked === 1, liked: row.liked === 1,
    })),
  };
}

/** Totals only: an admin does not see which reader read what. */
export function getAdminOverview() {
  return {
    funnel: db.query<Funnel, []>(`select ${FUNNEL} from recommendation_impressions`).get()!,
    inventory: db.query<{ curated_items: number; recommendable_items: number; collections: number; articles: number }, []>(`
      select
        (select count(distinct content_item_id) from seed_collection_items) as curated_items,
        (select count(distinct ci.id) from seed_collection_items sci join content_items ci on ci.id = sci.content_item_id
          where ci.is_published = 1 and ci.summary <> '') as recommendable_items,
        (select count(*) from seed_collections) as collections,
        (select count(*) from content_items where is_published = 1 and summary <> '') as articles
    `).get()!,
    collections: db.query<Funnel & { collection_name: string }, []>(`
      select sc.name as collection_name, count(ri.id) as impressions,
        count(ri.id) filter (where ri.clicked = 1) as clicks, count(ri.id) filter (where ri.liked = 1) as likes
      from seed_collections sc
      left join seed_collection_items sci on sci.collection_id = sc.id
      left join recommendation_impressions ri on ri.content_item_id = sci.content_item_id
      group by sc.id order by impressions desc, sc.name
    `).all(),
  };
}

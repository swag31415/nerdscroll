import type { AuthenticatedUser } from '../types';
import { db } from '../utils/db';
import { parseJsonValue } from '../utils/json';

type RecommendationRow = {
  title: string;
  created_at: string;
  final_score: number;
  explanation: string;
  clicked: number;
  liked: number;
};

function toRecommendation<T extends RecommendationRow>(row: T) {
  return {
    ...row,
    explanation: parseJsonValue<{ reason?: string }>(row.explanation, {}),
    clicked: row.clicked === 1,
    liked: row.liked === 1,
  };
}

export async function getUserAnalytics(user: AuthenticatedUser) {
  const [profileRow, summaryRow, recommendationRows] = await Promise.all([
    db.query<{
      topic_weights: string;
      keyword_weights: string;
    }, [string]>(`
      select topic_weights, keyword_weights
      from user_profiles
      where user_id = ?
      limit 1
    `).get(user.id),
    db.query<{
      impressions: number;
      clicks: number;
      likes: number;
    }, [string]>(`
      select
        count(*) as impressions,
        count(*) filter (where clicked = 1) as clicks,
        count(*) filter (where liked = 1) as likes
      from recommendation_impressions
      where user_id = ?
    `).get(user.id),
    db.query<RecommendationRow, [string]>(`
      select
        ci.title,
        ri.created_at,
        ri.final_score,
        ri.explanation,
        ri.clicked,
        ri.liked
      from recommendation_impressions ri
      join content_items ci on ci.id = ri.content_item_id
      where ri.user_id = ?
      order by ri.created_at desc
      limit 20
    `).all(user.id),
  ]);

  const profile = {
    topic_weights: parseJsonValue<Record<string, number>>(profileRow?.topic_weights, {}),
    keyword_weights: parseJsonValue<Record<string, number>>(profileRow?.keyword_weights, {}),
  };
  const summary = summaryRow || { impressions: 0, clicks: 0, likes: 0 };

  return {
    topInterests: Object.entries(profile.topic_weights)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8)
      .map(([topic, weight]) => ({ topic, weight })),
    keywordSignals: Object.entries(profile.keyword_weights)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8)
      .map(([keyword, weight]) => ({ keyword, weight })),
    summary,
    recentRecommendations: recommendationRows.map(toRecommendation),
  };
}

export async function getAdminOverview() {
  const [funnelRow, inventoryRow, collectionRows, recommendationRows] = await Promise.all([
    db.query<{
      impressions: number;
      clicks: number;
      likes: number;
    }, []>(`
      select
        count(*) as impressions,
        count(*) filter (where clicked = 1) as clicks,
        count(*) filter (where liked = 1) as likes
      from recommendation_impressions
    `).get(),
    db.query<{
      curated_items: number;
      recommendable_items: number;
      collections: number;
    }, []>(`
      select
        count(distinct sci.content_item_id) as curated_items,
        count(distinct ci.id) filter (where ci.is_published = 1) as recommendable_items,
        count(distinct sc.id) as collections
      from seed_collection_items sci
      left join content_items ci on ci.id = sci.content_item_id
      left join seed_collections sc on sc.id = sci.collection_id
    `).get(),
    db.query<{
      collection_name: string;
      impressions: number;
      clicks: number;
      likes: number;
    }, []>(`
      select
        sc.name as collection_name,
        count(ri.id) as impressions,
        count(ri.id) filter (where ri.clicked = 1) as clicks,
        count(ri.id) filter (where ri.liked = 1) as likes
      from seed_collections sc
      left join seed_collection_items sci on sci.collection_id = sc.id
      left join recommendation_impressions ri on ri.content_item_id = sci.content_item_id
      group by sc.name
      order by impressions desc, sc.name asc
    `).all(),
    db.query<RecommendationRow & { email: string }, []>(`
      select
        u.email,
        ci.title,
        ri.created_at,
        ri.final_score,
        ri.explanation,
        ri.clicked,
        ri.liked
      from recommendation_impressions ri
      join users u on u.id = ri.user_id
      join content_items ci on ci.id = ri.content_item_id
      order by ri.created_at desc
      limit 50
    `).all(),
  ]);

  return {
    funnel: funnelRow || { impressions: 0, clicks: 0, likes: 0 },
    inventory: inventoryRow || { curated_items: 0, recommendable_items: 0, collections: 0 },
    collections: collectionRows,
    recentRecommendations: recommendationRows.map(toRecommendation),
  };
}

import { env } from '../config';
import type { AuthenticatedUser, ContentRecord, RecommendationResult, ScoreBreakdown, TopicWeightMap } from '../types';
import { db, nowIso, toIsoTimestamp, toJson } from '../utils/db';
import { parseJsonValue } from '../utils/json';
import { logger } from '../utils/logger';
import { getEligibleContent, refillCategoryCollections, toContentRecord } from './content';

function clamp(value: number, min = 0, max = 1) {
  return Math.max(min, Math.min(value, max));
}

function normalizeWeights(weights: TopicWeightMap) {
  const entries = Object.entries(weights);
  if (entries.length === 0) {
    return weights;
  }

  const max = Math.max(...entries.map(([, value]) => value));
  if (max <= 0) {
    return weights;
  }

  return Object.fromEntries(entries.map(([key, value]) => [key, value / max]));
}

export function rankContent(
  content: ContentRecord,
  topicWeights: TopicWeightMap,
  keywordWeights: TopicWeightMap,
  priorTopicCounts: TopicWeightMap,
): ScoreBreakdown {
  const normalizedTopics = normalizeWeights(topicWeights);
  const normalizedKeywords = normalizeWeights(keywordWeights);

  const topicMatch = content.topics.reduce((sum, topic) => sum + (normalizedTopics[topic] || 0), 0);
  const keywordMatch = content.keywords.reduce((sum, keyword) => sum + (normalizedKeywords[keyword] || 0), 0);
  const relevance = clamp(topicMatch * 0.65 + keywordMatch * 0.35, 0, 1);

  const engagementAlignment = clamp(topicMatch / Math.max(content.topics.length || 1, 1), 0, 1);
  const quality = clamp(content.qualityScore, 0, 1);

  const repeatedTopicPenalty = content.topics.reduce((sum, topic) => sum + (priorTopicCounts[topic] || 0), 0);
  const novelty = clamp(1 - repeatedTopicPenalty / 10, 0, 1);
  const exploration = clamp(content.collections.length > 0 ? 0.5 : 0.2, 0, 1);

  const final = clamp(
    relevance * 0.5 +
      engagementAlignment * 0.2 +
      quality * 0.1 +
      novelty * 0.1 +
      exploration * 0.1,
    0,
    1,
  );

  return { relevance, engagementAlignment, quality, novelty, exploration, final };
}

async function loadUserProfile(userId: string) {
  const row = db.query<{
    topic_weights: string;
    keyword_weights: string;
  }, [string]>(`
    select topic_weights, keyword_weights
    from user_profiles
    where user_id = ?
    limit 1
  `).get(userId) || {
    topic_weights: {},
    keyword_weights: {},
  };

  return {
    topic_weights: parseJsonValue<TopicWeightMap>(row.topic_weights, {}),
    keyword_weights: parseJsonValue<TopicWeightMap>(row.keyword_weights, {}),
  };
}

export async function loadServedTopicCounts(userId: string) {
  const cutoff = toIsoTimestamp(new Date(Date.now() - 7 * 24 * 60 * 60 * 1000));
  const rows = db.query<{ topic: string; served_count: number }, [string, string]>(`
    select topic.value as topic, count(*) as served_count
    from recommendation_impressions ri
    join json_each(ri.explanation, '$.matchedTopics') topic
    where ri.user_id = ?
      and ri.created_at > ?
    group by topic.value
  `).all(userId, cutoff);

  return Object.fromEntries(rows.map((row) => [row.topic, row.served_count]));
}

export async function saveOnboarding(user: AuthenticatedUser, topics: string[]) {
  const normalizedTopics = [...new Set(topics.map((topic) => topic.trim().toLowerCase()).filter(Boolean))];
  const topicWeights = Object.fromEntries(normalizedTopics.map((topic) => [topic, 1]));

  db.query(`
    update user_profiles
    set
      onboarding_topics = ?,
      explicit_interests = ?,
      topic_weights = ?,
      updated_at = ?
    where user_id = ?
  `).run(toJson(normalizedTopics), toJson(normalizedTopics), toJson(topicWeights), nowIso(), user.id);
}

export async function getFeed(user: AuthenticatedUser, requestedCount?: number) {
  const count = Math.min(
    requestedCount || env.feedBatchDefaultSize,
    env.feedBatchMaxSize,
  );
  const [profile, initialEligibleRows, servedTopicCounts, seenRows] = await Promise.all([
    loadUserProfile(user.id),
    getEligibleContent(),
    loadServedTopicCounts(user.id),
    db.query<{ content_item_id: string }, [string]>(`
      select content_item_id
      from recommendation_impressions
      where user_id = ?
    `).all(user.id),
  ]);

  const seenIds = new Set(seenRows.map((row) => row.content_item_id));
  let eligibleRows = initialEligibleRows;
  let refill = { attempted: false, added: 0, pending: false, failed: false };
  const unseenCount = eligibleRows.filter((row) => !seenIds.has(row.id)).length;
  if (unseenCount < count) {
    try {
      refill = {
        ...(await refillCategoryCollections(
          count - unseenCount,
          new Set(eligibleRows.map((row) => row.id)),
        )),
        failed: false,
      };
    } catch (error) {
      logger.error('Wikipedia inventory refill failed', { message: (error as Error).message });
      refill = { attempted: true, added: 0, pending: false, failed: true };
    }
    if (refill.added > 0) {
      eligibleRows = await getEligibleContent();
    }
  }
  const requestId = crypto.randomUUID();

  const ranked = eligibleRows
    .map(toContentRecord)
    .filter((content) => !seenIds.has(content.id))
    .map((content) => {
      const breakdown = rankContent(
        content,
        profile.topic_weights || {},
        profile.keyword_weights || {},
        servedTopicCounts,
      );
      const matchedTopics = content.topics.filter((topic) => (profile.topic_weights?.[topic] || 0) > 0);
      const matchedKeywords = content.keywords.filter((keyword) => (profile.keyword_weights?.[keyword] || 0) > 0);
      const explanation = {
        matchedTopics: matchedTopics.slice(0, 3),
        matchedKeywords: matchedKeywords.slice(0, 3),
        collections: content.collections.slice(0, 2),
        reason: matchedTopics.length > 0
          ? `Matched ${matchedTopics.slice(0, 2).join(', ')}`
          : content.collections.length > 0
            ? `Pulled from curated collection ${content.collections[0]}`
            : 'Exploration pick from the active content corpus',
      };

      return {
        content,
        scoreBreakdown: breakdown,
        explanation,
      };
    })
    .sort((a, b) => b.scoreBreakdown.final - a.scoreBreakdown.final)
    .slice(0, count);

  const insertImpression = db.query(`
    insert into recommendation_impressions (
      id,
      user_id,
      content_item_id,
      request_id,
      rank_position,
      final_score,
      explanation,
      score_breakdown,
      created_at
    )
    values (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  db.transaction(() => {
    const createdAt = nowIso();
    for (const [index, item] of ranked.entries()) {
      insertImpression.run(
        crypto.randomUUID(),
        user.id,
        item.content.id,
        requestId,
        index + 1,
        item.scoreBreakdown.final,
        toJson(item.explanation),
        toJson(item.scoreBreakdown),
        createdAt,
      );
    }
  })();

  const posts = ranked.map<RecommendationResult>((item) => ({
    id: item.content.id,
    title: item.content.title,
    summary: item.content.summary,
    thumbnail: item.content.thumbnail,
    canonicalUrl: item.content.canonicalUrl,
    explanation: item.explanation,
    scoreBreakdown: item.scoreBreakdown,
  }));

  return {
    posts,
    inventory: {
      eligible: eligibleRows.length,
      unseen: eligibleRows.filter((row) => !seenIds.has(row.id)).length,
      refillAttempted: refill.attempted,
      refillAdded: refill.added,
      refillPending: refill.pending,
      refillFailed: refill.failed,
    },
  };
}

export async function recordEngagement(
  user: AuthenticatedUser,
  input: {
    contentItemId: string;
    eventType: 'click' | 'like' | 'dismiss' | 'view';
    dwellSeconds: number;
  },
) {
  const contentRow = db.query<{
    id: string;
    topics: string;
    keywords: string;
  }, [string]>(`
    select ci.id, coalesce(cf.topics, '[]') as topics, coalesce(cf.keywords, '[]') as keywords
    from content_items ci
    left join content_features cf on cf.content_item_id = ci.id
    where ci.id = ?
    limit 1
  `).get(input.contentItemId);

  if (!contentRow) {
    throw new Error('CONTENT_NOT_FOUND');
  }

  const content = {
    ...contentRow,
    topics: parseJsonValue<string[]>(contentRow.topics, []),
    keywords: parseJsonValue<string[]>(contentRow.keywords, []),
  };
  const direction = input.eventType === 'dismiss' ? -1 : input.eventType === 'like' ? 1.5 : 1;
  const dwellBoost = clamp(input.dwellSeconds / 60, 0, 1);

  const currentRow = db.query<{
    topic_weights: string;
    keyword_weights: string;
  }, [string]>(`
    select topic_weights, keyword_weights
    from user_profiles
    where user_id = ?
    limit 1
  `).get(user.id) || { topic_weights: {}, keyword_weights: {} };
  const current = {
    topic_weights: parseJsonValue<TopicWeightMap>(currentRow.topic_weights, {}),
    keyword_weights: parseJsonValue<TopicWeightMap>(currentRow.keyword_weights, {}),
  };
  const nextTopics = { ...(current.topic_weights || {}) };
  const nextKeywords = { ...(current.keyword_weights || {}) };
  for (const topic of content.topics) {
    nextTopics[topic] = (nextTopics[topic] || 0) + direction + dwellBoost;
  }
  for (const keyword of content.keywords) {
    nextKeywords[keyword] = (nextKeywords[keyword] || 0) + direction * 0.5;
  }

  db.transaction(() => {
    const now = nowIso();
    db.query(`
      insert into user_events (id, user_id, content_item_id, event_type, dwell_seconds, metadata, created_at)
      values (?, ?, ?, ?, ?, ?, ?)
    `).run(
      crypto.randomUUID(),
      user.id,
      input.contentItemId,
      input.eventType,
      input.dwellSeconds,
      toJson({ source: 'feed' }),
      now,
    );

    db.query(`
      update user_profiles
      set
        topic_weights = ?,
        keyword_weights = ?,
        updated_at = ?
      where user_id = ?
    `).run(toJson(nextTopics), toJson(nextKeywords), now, user.id);

    if (input.eventType === 'click' || input.eventType === 'like') {
      db.query(`
        update recommendation_impressions
        set
          clicked = clicked or ?,
          liked = liked or ?
        where user_id = ?
          and content_item_id = ?
      `).run(
        input.eventType === 'click' ? 1 : 0,
        input.eventType === 'like' ? 1 : 0,
        user.id,
        input.contentItemId,
      );
    }
  })();
}

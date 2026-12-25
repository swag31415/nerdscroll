import type { WeightMap } from '../types';

/**
 * The ranking formula. `why` on each card is this function's own output, so
 * explanations cannot drift from the real inputs.
 */
export interface MatchedTopic {
  id: string;
  label: string;
  weight: number;
  /** "source": fetched for this topic. "category": its Wikipedia category has the same name. */
  match: 'source' | 'category';
}

export interface Candidate {
  id: string;
  topics: MatchedTopic[];
  categories: string[];
  keywords: string[];
  quality: number;
  popularityPercentile: number | null;
  monthlyViews: number | null;
  addedAt: string;
}

export interface Component {
  name: 'topic' | 'interests' | 'keywords' | 'quality' | 'freshness' | 'popularity' | 'obscurity' | 'variety' | 'repetition';
  value: number;
  weight: number;
  contribution: number;
}

/** topic: matches a chosen topic. surprise: chosen by the surprise setting. library: nothing chosen was available. */
export type PickKind = 'topic' | 'surprise' | 'library';

export interface Why {
  pick: PickKind;
  surprise: boolean;
  surpriseSetting: number;
  score: number;
  topics: MatchedTopic[];
  interests: Array<{ label: string; weight: number }>;
  popularity: { percentile: number | null; monthlyViews: number | null };
  freshness: { value: number; addedAt: string };
  components: Component[];
}

const TOPIC_WEIGHTS = { topic: 0.45, interests: 0.2, keywords: 0.1, quality: 0.1, freshness: 0.1, popularity: 0.05, repetition: -0.25 };
const DISCOVERY_WEIGHTS = { obscurity: 0.4, variety: 0.2, quality: 0.2, interests: 0.1, freshness: 0.1 };
const FRESHNESS_HALF_LIFE_DAYS = 14;

/** Deterministic 0..1 value, so one feed session always makes the same draws. */
export function draw(seed: string) {
  return Number(Bun.hash.wyhash(seed) >> 11n) / 2 ** 53;
}

const round = (value: number) => Math.round(value * 10_000) / 10_000;

function weigh(values: Partial<Record<Component['name'], number>>, weights: Partial<Record<Component['name'], number>>) {
  const components = Object.entries(weights).map(([name, weight]) => {
    const value = round(values[name as Component['name']] ?? 0);
    return { name: name as Component['name'], value, weight, contribution: round(value * weight) };
  });
  return { components, score: round(components.reduce((sum, component) => sum + component.contribution, 0)) };
}

export interface Reader {
  categoryWeights: WeightMap;
  keywordWeights: WeightMap;
  surprise: number;
  maxTopicWeight: number;
}

export function rank(candidate: Candidate, reader: Reader, context: { pick: PickKind; recentTopicIds: string[]; seed: string; now: number }): Why {
  const interests = candidate.categories
    .filter((name) => reader.categoryWeights[name])
    .map((label) => ({ label, weight: round(reader.categoryWeights[label]) }))
    .sort((a, b) => Math.abs(b.weight) - Math.abs(a.weight));
  // tanh keeps many small signals from drowning out the topics a reader chose.
  const interestValue = Math.tanh(interests.reduce((sum, interest) => sum + interest.weight, 0) / 4);
  const ageDays = Math.max(0, context.now - Date.parse(candidate.addedAt)) / 86_400_000;
  const freshness = 0.5 ** (ageDays / FRESHNESS_HALF_LIFE_DAYS);
  // Unknown popularity is neutral, neither rewarded nor punished.
  const popularity = candidate.popularityPercentile === null ? 0.5 : candidate.popularityPercentile / 100;
  const shared = { interests: interestValue, quality: candidate.quality, freshness };

  const { components, score } = context.pick === 'topic'
    ? weigh({
      ...shared,
      topic: (candidate.topics[0]?.weight || 0) / Math.max(reader.maxTopicWeight, 0.01),
      keywords: Math.tanh(candidate.keywords.reduce((sum, keyword) => sum + (reader.keywordWeights[keyword] || 0), 0) / 4),
      popularity,
      repetition: context.recentTopicIds.filter((id) => id === candidate.topics[0]?.id).length / Math.max(context.recentTopicIds.length, 1),
    }, TOPIC_WEIGHTS)
    : weigh({ ...shared, obscurity: 1 - popularity, variety: draw(`${context.seed}:${candidate.id}`) }, DISCOVERY_WEIGHTS);

  return {
    pick: context.pick,
    surprise: context.pick === 'surprise',
    surpriseSetting: reader.surprise,
    score,
    topics: candidate.topics,
    interests: interests.slice(0, 5),
    popularity: { percentile: candidate.popularityPercentile, monthlyViews: candidate.monthlyViews },
    freshness: { value: round(freshness), addedAt: candidate.addedAt },
    components,
  };
}

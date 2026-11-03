export type UserRole = 'admin' | 'user';

export interface AuthenticatedUser {
  id: string;
  email: string;
  role: UserRole;
  hasOnboarding: boolean;
}

export interface TopicWeightMap {
  [key: string]: number;
}

export interface ContentRecord {
  id: string;
  title: string;
  canonicalUrl: string;
  summary: string;
  thumbnail: string;
  qualityScore: number;
  topics: string[];
  keywords: string[];
  collections: string[];
}

export interface Article {
  id: string;
  title: string;
  extract: string;
  thumb: string;
  categories: string;
  sourceCategory: string;
  fetchedAt: string;
}

export interface CategoryValidationResult {
  valid: string[];
  invalid: string[];
}

export interface ScoreBreakdown {
  relevance: number;
  engagementAlignment: number;
  quality: number;
  novelty: number;
  exploration: number;
  final: number;
}

export interface RecommendationResult {
  id: string;
  title: string;
  summary: string;
  thumbnail: string;
  canonicalUrl: string;
  explanation: {
    matchedTopics: string[];
    matchedKeywords: string[];
    collections: string[];
    reason: string;
  };
  scoreBreakdown: ScoreBreakdown;
}

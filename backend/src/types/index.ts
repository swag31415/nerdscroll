export interface Article {
  id: string;
  title: string;
  extract: string;
  thumb: string;
  categories: string; // JSON string
  sourceCategory: string;
  fetchedAt: string;
}

export type EngagementAction = 'like' | 'click';

export interface EngagementRequest {
  userId: string;
  postId: string;
  action: EngagementAction;
  timeSpent: number;
}

export interface CategoryValidationResult {
  valid: string[];
  invalid: string[];
}

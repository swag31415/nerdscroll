import { Context, Next } from 'hono';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function validateUUID(uuid: string): boolean {
  return UUID_REGEX.test(uuid);
}

export function validateCategory(category: string): boolean {
  return typeof category === 'string' &&
         category.length >= 2 &&
         category.length <= 100 &&
         /^[a-zA-Z0-9 -]+$/.test(category);
}

export function validatePostId(postId: string): boolean {
  return /^\d+$/.test(postId);
}

export function validateAction(action: string): action is 'like' | 'click' {
  return action === 'like' || action === 'click';
}

export function validateTimeSpent(timeSpent: any): boolean {
  return typeof timeSpent === 'number' &&
         timeSpent >= 0 &&
         timeSpent <= 300;
}

export function validateCount(count: any): boolean {
  return typeof count === 'number' &&
         Number.isInteger(count) &&
         count >= 1 &&
         count <= 50;
}

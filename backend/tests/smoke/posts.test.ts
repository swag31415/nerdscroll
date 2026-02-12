import { describe, test, expect, beforeAll } from 'bun:test';
import { redis } from '../../src/utils/redis';
import { registerUser } from '../../src/services/cache';
import { initializeUser } from '../../src/services/candidates';
import { getNextPosts } from '../../src/services/algorithm';

describe('Post Fetching', () => {
  const testUserId = 'aaaabbbb-cccc-4ddd-8eee-ffffaaaabbbb';

  beforeAll(async () => {
    // Clean up test user data
    const keys = await redis.keys(`user:${testUserId}:*`);
    if (keys.length > 0) {
      await redis.del(...keys);
    }

    // Set up test user with categories
    await registerUser(testUserId);
    await initializeUser(testUserId, ['Technology', 'History', 'Art']);
  }, 30000);

  test('should fetch a batch of posts', async () => {
    const batchSize = 10;
    const posts = await getNextPosts(testUserId, batchSize);

    expect(posts.length).toBeGreaterThan(0);
    expect(posts.length).toBeLessThanOrEqual(batchSize);
    console.log(`✓ Fetched ${posts.length} posts`);

    // Verify post structure
    const firstPost = posts[0];
    expect(firstPost.id).toBeDefined();
    expect(firstPost.title).toBeDefined();
    expect(firstPost.extract).toBeDefined();
    console.log(`✓ First post: "${firstPost.title}"`);
  }, 15000);

  test('should not return duplicate posts across multiple fetches', async () => {
    const firstBatch = await getNextPosts(testUserId, 5);
    const secondBatch = await getNextPosts(testUserId, 5);

    const firstIds = new Set(firstBatch.map(p => p.id));
    const secondIds = new Set(secondBatch.map(p => p.id));

    // No overlap between batches
    for (const id of secondIds) {
      expect(firstIds.has(id)).toBe(false);
    }

    console.log(`✓ First batch: ${firstIds.size} unique posts`);
    console.log(`✓ Second batch: ${secondIds.size} unique posts`);
    console.log(`✓ No duplicates between batches`);
  }, 15000);

  test('should mark fetched posts as seen', async () => {
    const posts = await getNextPosts(testUserId, 3);
    const postIds = posts.map(p => p.id);

    // Check seen set
    const seenSet = await redis.smembers(`user:${testUserId}:seen`);

    for (const id of postIds) {
      expect(seenSet).toContain(id);
    }

    console.log(`✓ ${postIds.length} posts marked as seen`);
  }, 15000);

  test('should remove served posts from candidate pool', async () => {
    const poolBefore = await redis.scard(`user:${testUserId}:candidates`);
    const posts = await getNextPosts(testUserId, 5);
    const poolAfter = await redis.scard(`user:${testUserId}:candidates`);

    // Pool should be smaller (or same if refill happened)
    console.log(`✓ Pool before: ${poolBefore}, after: ${poolAfter}`);
    console.log(`✓ Served ${posts.length} posts`);

    // The served posts should not be in the candidate pool
    const candidatePool = await redis.smembers(`user:${testUserId}:candidates`);
    for (const post of posts) {
      expect(candidatePool).not.toContain(post.id);
    }
    console.log(`✓ Served posts removed from candidate pool`);
  }, 15000);
});

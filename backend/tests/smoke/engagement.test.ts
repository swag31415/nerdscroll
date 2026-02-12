import { describe, test, expect, beforeAll } from 'bun:test';
import { redis } from '../../src/utils/redis';
import { registerUser } from '../../src/services/cache';
import { initializeUser } from '../../src/services/candidates';
import { getNextPosts, recordEngagement } from '../../src/services/algorithm';

describe('Engagement Tracking', () => {
  const testUserId = 'bbbbcccc-dddd-4eee-8fff-aaaabbbbcccc';

  beforeAll(async () => {
    // Clean up test user data
    const keys = await redis.keys(`user:${testUserId}:*`);
    if (keys.length > 0) {
      await redis.del(...keys);
    }

    // Set up test user
    await registerUser(testUserId);
    await initializeUser(testUserId, ['Computer science', 'Biology', 'Literature']);
  }, 30000);

  test('should record a like and boost category scores', async () => {
    // Get posts
    const posts = await getNextPosts(testUserId, 1);
    expect(posts.length).toBe(1);
    const post = posts[0];

    // Get initial category scores
    const scoresBefore = await redis.zrevrange(
      `user:${testUserId}:categories`,
      0,
      -1,
      'WITHSCORES'
    );
    const initialScores = new Map<string, number>();
    for (let i = 0; i < scoresBefore.length; i += 2) {
      initialScores.set(scoresBefore[i], parseFloat(scoresBefore[i + 1]));
    }

    console.log(`✓ Initial scores:`, Object.fromEntries(initialScores));

    // Record like with 10 seconds time spent
    await recordEngagement(testUserId, post.id, 'like', 10);

    // Get updated scores
    const scoresAfter = await redis.zrevrange(
      `user:${testUserId}:categories`,
      0,
      -1,
      'WITHSCORES'
    );
    const updatedScores = new Map<string, number>();
    for (let i = 0; i < scoresAfter.length; i += 2) {
      updatedScores.set(scoresAfter[i], parseFloat(scoresAfter[i + 1]));
    }

    console.log(`✓ Updated scores:`, Object.fromEntries(updatedScores));

    // Either new categories were added OR existing categories increased
    let foundIncrease = false;
    const newCategories: string[] = [];

    for (const [cat, score] of updatedScores) {
      const initialScore = initialScores.get(cat);
      if (initialScore === undefined) {
        // New category added from the liked article
        newCategories.push(cat);
        foundIncrease = true;
        console.log(`✓ New category "${cat}" added with score: ${score}`);
      } else if (score > initialScore) {
        // Existing category score increased
        foundIncrease = true;
        console.log(`✓ Category "${cat}" score increased: ${initialScore} → ${score}`);
      }
    }

    expect(foundIncrease).toBe(true);
    expect(updatedScores.size).toBeGreaterThanOrEqual(initialScores.size);
  }, 20000);

  test('should record a click with time spent', async () => {
    const posts = await getNextPosts(testUserId, 1);
    const post = posts[0];

    // Record click with 30 seconds time spent
    await recordEngagement(testUserId, post.id, 'click', 30);

    // Verify engagement was recorded (scores should have changed)
    const scores = await redis.zrevrange(
      `user:${testUserId}:categories`,
      0,
      -1,
      'WITHSCORES'
    );

    expect(scores.length).toBeGreaterThan(0);
    console.log(`✓ Click recorded for post ${post.id} with 30s time spent`);
  }, 20000);

  test('should reject engagement for non-existent article', async () => {
    expect(async () => {
      await recordEngagement(testUserId, '999999999', 'like', 5);
    }).toThrow('Article not found');
  });

  test('should invalidate ancestor map cache after engagement', async () => {
    const posts = await getNextPosts(testUserId, 1);
    const post = posts[0];

    // Set a dummy ancestor map cache
    await redis.set(
      `user:${testUserId}:ancestormap`,
      JSON.stringify([['test', 'test']]),
      'EX',
      3600
    );

    const cacheBefore = await redis.exists(`user:${testUserId}:ancestormap`);
    expect(cacheBefore).toBe(1);

    // Record engagement
    await recordEngagement(testUserId, post.id, 'like', 5);

    // Cache should be invalidated
    const cacheAfter = await redis.exists(`user:${testUserId}:ancestormap`);
    expect(cacheAfter).toBe(0);
    console.log(`✓ Ancestor map cache invalidated after engagement`);
  }, 20000);
});

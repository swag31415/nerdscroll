import { describe, test, expect, beforeAll } from 'bun:test';
import { redis } from '../../src/utils/redis';
import { registerUser } from '../../src/services/cache';
import { initializeUser } from '../../src/services/candidates';

describe('User Registration and Initialization', () => {
  const testUserId = '12345678-1234-4234-8234-123456789abc';

  beforeAll(async () => {
    // Clean up test user data
    const keys = await redis.keys(`user:${testUserId}:*`);
    if (keys.length > 0) {
      await redis.del(...keys);
    }
  });

  test('should register a new user', async () => {
    await registerUser(testUserId);

    const profile = await redis.hgetall(`user:${testUserId}:profile`);
    expect(profile.registered).toBe('true');
    expect(profile.createdAt).toBeDefined();
  });

  test('should reject invalid UUID format', async () => {
    expect(async () => {
      await registerUser('not-a-valid-uuid');
    }).toThrow('Invalid UUID format');
  });

  test('should initialize user with categories and fetch articles', async () => {
    const categories = ['Science', 'Mathematics', 'Physics'];

    const candidatesAdded = await initializeUser(testUserId, categories);

    // Should have added candidates
    expect(candidatesAdded).toBeGreaterThan(0);
    console.log(`✓ Added ${candidatesAdded} candidates`);

    // Check candidate pool exists
    const poolSize = await redis.scard(`user:${testUserId}:candidates`);
    expect(poolSize).toBeGreaterThan(0);
    console.log(`✓ Candidate pool size: ${poolSize}`);

    // Check categories were saved with initial scores
    const categoryScores = await redis.zrevrange(
      `user:${testUserId}:categories`,
      0,
      -1,
      'WITHSCORES'
    );
    expect(categoryScores.length).toBeGreaterThan(0);

    // Each category should have score of 100
    for (let i = 0; i < categoryScores.length; i += 2) {
      const category = categoryScores[i];
      const score = parseFloat(categoryScores[i + 1]);
      expect(categories).toContain(category);
      expect(score).toBe(100);
    }
    console.log(`✓ Initialized ${categoryScores.length / 2} categories with score 100`);
  }, 30000); // 30 second timeout for Wikipedia API calls

  test('should reject less than 3 categories', async () => {
    const newUserId = '87654321-4321-4321-8321-cba987654321';
    await registerUser(newUserId);

    expect(async () => {
      await initializeUser(newUserId, ['Science']);
    }).toThrow();
  });
});

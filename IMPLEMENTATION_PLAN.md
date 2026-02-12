# nerdscroll API Implementation Plan (MVP)

## Architecture Overview

```
┌─────────────────┐
│  Frontend       │
│  (Static)       │
│  HTML/JS/CSS    │
└────────┬────────┘
         │ HTTP/REST
         ▼
┌─────────────────┐
│  Backend API    │
│  (Bun + Hono)   │
│  - Algorithm    │
│  - Wikipedia    │──► Request Queue (concurrency: 10)
└────────┬────────┘
         │
         ▼
┌─────────────────┐      ┌──────────────┐
│  Redis          │      │  Wikipedia   │
│  - Candidates   │◄─────│  API         │
│  - User State   │      └──────────────┘
└─────────────────┘
```

## Tech Stack

- **Backend**: Bun + Hono (fast web framework)
- **Cache/State**: Redis (single instance for MVP, allkeys-lru policy)
- **Frontend**: Vanilla JS (keep it simple)
- **External**: Wikipedia MediaWiki Action API (batch operations) + REST API (health checks, individual lookups)
- **Request Queue**: p-queue for Wikipedia API concurrency control

## Backend Structure

```
backend/
├── src/
│   ├── index.ts              # Main server entry
│   ├── routes/
│   │   ├── posts.ts          # Post fetching (batch endpoint)
│   │   ├── engagement.ts     # User interaction tracking
│   │   └── profile.ts        # User profile management
│   ├── services/
│   │   ├── wikipedia.ts      # Wikipedia API wrapper with queue
│   │   ├── algorithm.ts      # Scoring & selection logic
│   │   ├── cache.ts          # Redis operations
│   │   └── candidates.ts     # Candidate pool management
│   ├── types/
│   │   └── index.ts          # TypeScript types
│   ├── middleware/
│   │   └── validation.ts     # Input validation
│   └── utils/
│       ├── redis.ts          # Redis client setup
│       ├── shuffle.ts        # Fisher-Yates shuffle
│       └── logger.ts         # Simple logging utility
├── package.json
└── tsconfig.json

frontend/
├── index.html
├── style.css
├── app.js
└── api.js                    # API client wrapper
```

## API Endpoints

### Posts (Batched)
- `GET /api/posts/batch?userId={id}&count={n}`
  - Returns batch of posts (default 20, max 50)
  - Auto-refills candidates if needed
  - Response: `{ posts: Article[], candidatesRemaining: number }`

### Engagement
- `POST /api/engagement`
  - Body: `{ userId: string, postId: string, action: 'like'|'click', timeSpent: number }`
  - Validates userId (registered UUIDs only) and postId
  - Returns: `{ success: boolean }`

### Profile
- `POST /api/profile/register`
  - Body: `{ userId: string }` (client-generated UUID v4)
  - Validates UUID format and registers it
  - Returns: `{ success: boolean, userId: string }`

- `POST /api/profile/:userId/categories`
  - Body: `{ categories: string[] }` (3-10 categories required)
  - Validates categories exist in Wikipedia (single batched API call)
  - Triggers initial candidate pool fill
  - Returns: `{ success: boolean, candidatesAdded: number }`

- `POST /api/profile/:userId/reset`
  - Clears all user data except userId
  - Returns: `{ success: boolean }`

### Health
- `GET /api/health`
  - Pings Redis and Wikipedia REST API (`/api/rest_v1/page/random/summary`)
  - Returns: `{ status: 'ok', redis: boolean, wikipedia: boolean, uptime: number, queueSize: number }`

## Redis Data Structures

### User Candidate Pool
```
Key: user:{userId}:candidates
Type: Set
Members: article IDs (as strings)
Purpose: Pool of potential articles to show (shrinks as articles are served)
Max size: 10,000 (trim random members when exceeded)
TTL: 90 days (refreshed on activity)
```

### User Seen Posts
```
Key: user:{userId}:seen
Type: Set
Members: article IDs (as strings)
Purpose: Track seen articles to never show them again
TTL: 90 days (refreshed on activity)
```

### User Category Scores
```
Key: user:{userId}:categories
Type: Sorted Set
Members: category names
Scores: user preference score (starts at 100, periodically normalized)
Purpose: Learn user preferences over time
TTL: 90 days (refreshed on activity)
```

### User Profile
```
Key: user:{userId}:profile
Type: Hash
Fields:
  - createdAt: timestamp
  - initialCategories: JSON array
  - registered: boolean
TTL: 90 days (refreshed on activity)
```

### Refill Lock
```
Key: user:{userId}:refilling
Type: String
Value: timestamp
Purpose: Prevent concurrent refills for same user
TTL: 60 seconds (auto-expire)
```

### Category Continuation Tokens
```
Key: user:{userId}:cmcontinue:{categoryName}
Type: String
Value: Wikipedia cmcontinue token
Purpose: Resume category member fetching from where we left off (avoids re-fetching same articles)
TTL: 30 days
```

### User Ancestor Map Cache
```
Key: user:{userId}:ancestormap
Type: String
Value: JSON array of [ancestor, userCategory] pairs
Purpose: Cache the ancestor-to-user-category mapping for scoring
TTL: 1 hour (short, picks up engagement-driven category changes)
```

### Category Ancestor Cache
```
Key: catancestors:{categoryName}
Type: String
Value: JSON array of ancestor category names
Purpose: Cache Wikipedia category hierarchy lookups
TTL: 7 days
```

### Article Metadata Cache
```
Key: article:{articleId}
Type: Hash
Fields:
  - id: string
  - title: string
  - extract: string (summary)
  - thumb: string (URL or empty)
  - categories: JSON array
  - sourceCategory: string (which user category fetched this)
  - fetchedAt: timestamp
TTL: 30 days (long cache, articles rarely change)
```

## Input Validation

All endpoints validate inputs:

- **userId**: Must be valid UUID v4 format AND registered
- **postId**: Must be numeric string (Wikipedia page ID)
- **categories**: Array of 3-10 strings, each 2-100 chars, alphanumeric + spaces/hyphens
- **action**: Must be exactly 'like' or 'click'
- **timeSpent**: Number between 0 and 300 (5 minutes max)
- **count**: Number between 1 and 50 (for batch endpoint)

Invalid input returns 400 Bad Request with descriptive error.

## Algorithm Details

### TTL Management

```typescript
const TTL_90_DAYS = 90 * 24 * 60 * 60;

// Refresh TTL on all user keys (call on any user activity)
async function refreshUserTTL(userId: string): Promise<void> {
  const keys = [
    `user:${userId}:profile`,
    `user:${userId}:candidates`,
    `user:${userId}:seen`,
    `user:${userId}:categories`
  ];
  const multi = redis.multi();
  for (const key of keys) {
    multi.expire(key, TTL_90_DAYS);
  }
  await multi.exec();
}
```

### User Registration Flow

**When user first visits:**
1. Frontend generates UUID v4, stores in localStorage
2. Frontend calls `POST /api/profile/register` with UUID
3. Backend validates UUID format and creates profile stub
4. User presented with category selection UI
5. User selects 3-10 categories (with autocomplete validation)
6. Frontend calls `POST /api/profile/{userId}/categories` with validated categories

**Backend registration:**
```typescript
async function registerUser(userId: string): Promise<void> {
  const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  if (!uuidRegex.test(userId)) {
    throw new Error('Invalid UUID format');
  }

  const exists = await redis.exists(`user:${userId}:profile`);
  if (exists) {
    return; // Already registered
  }

  await redis.hset(`user:${userId}:profile`, {
    createdAt: Date.now().toString(),
    registered: 'true'
  });
  await refreshUserTTL(userId);

  logger.info(`Registered new user: ${userId}`);
}
```

### Category Validation

**Batch validate categories in a single API call:**
```typescript
async function validateCategories(categories: string[]): Promise<{ valid: string[], invalid: string[] }> {
  const titles = categories.map(c => `Category:${c}`).join('|');

  const url = new URL('https://en.wikipedia.org/w/api.php');
  url.searchParams.set('action', 'query');
  url.searchParams.set('titles', titles);
  url.searchParams.set('format', 'json');

  try {
    const response = await wikipediaQueue.add(() => fetchWithRetry(url.toString()));
    const data = await response.json();
    const pages = data.query?.pages || {};

    const existingTitles = new Set<string>();
    for (const page of Object.values(pages) as any[]) {
      if (!page.missing) {
        existingTitles.add(page.title.replace('Category:', ''));
      }
    }

    const valid = categories.filter(c => existingTitles.has(c));
    const invalid = categories.filter(c => !existingTitles.has(c));
    return { valid, invalid };
  } catch (err) {
    logger.error('Failed to validate categories:', err);
    // On failure, accept all and let fetching fail gracefully later
    return { valid: categories, invalid: [] };
  }
}
```

### Category Hierarchy Resolution

**Walk up the Wikipedia category tree to find ancestor categories for better matching:**
```typescript
async function fetchCategoryAncestors(
  category: string,
  maxDepth: number = 3
): Promise<string[]> {
  const cacheKey = `catancestors:${category}`;
  const cached = await redis.get(cacheKey);
  if (cached) {
    return JSON.parse(cached);
  }

  const ancestors = new Set<string>();
  const queue: Array<{ name: string; depth: number }> = [{ name: category, depth: 0 }];
  const visited = new Set<string>();

  while (queue.length > 0) {
    const current = queue.shift()!;
    if (current.depth >= maxDepth || visited.has(current.name)) continue;
    visited.add(current.name);

    const url = new URL('https://en.wikipedia.org/w/api.php');
    url.searchParams.set('action', 'query');
    url.searchParams.set('titles', `Category:${current.name}`);
    url.searchParams.set('prop', 'categories');
    url.searchParams.set('cllimit', '10');
    url.searchParams.set('clshow', '!hidden');
    url.searchParams.set('format', 'json');

    try {
      const response = await wikipediaQueue.add(() => fetchWithRetry(url.toString()));
      const data = await response.json();
      const pages = data.query?.pages || {};
      const page = Object.values(pages)[0] as any;
      const parentCats = page?.categories || [];

      for (const cat of parentCats) {
        const name = cat.title.replace('Category:', '');
        // Skip meta/maintenance categories
        if (name.startsWith('Articles') || name.startsWith('All ') ||
            name.startsWith('Pages') || name.startsWith('Wikipedia') ||
            name.startsWith('Webarchive') || name.startsWith('CS1') ||
            name.includes('stub')) continue;
        ancestors.add(name);
        if (current.depth + 1 < maxDepth) {
          queue.push({ name, depth: current.depth + 1 });
        }
      }
    } catch (err) {
      logger.error(`Failed to fetch ancestors for ${current.name}:`, err);
    }
  }

  const result = Array.from(ancestors);
  await redis.set(cacheKey, JSON.stringify(result), 'EX', 7 * 24 * 60 * 60);
  return result;
}

// Build a lookup map: ancestor/user category name -> originating user category
// This lets us trace back which user category an ancestor belongs to for scoring
async function buildCategoryAncestorMap(
  userId: string,
  userCategories: string[]
): Promise<Map<string, string>> {
  // Check per-user cache first (ancestors rarely change, user categories change on engagement)
  const cacheKey = `user:${userId}:ancestormap`;
  const cached = await redis.get(cacheKey);
  if (cached) {
    return new Map(JSON.parse(cached));
  }

  const ancestorMap = new Map<string, string>();

  // User categories themselves are direct matches
  for (const cat of userCategories) {
    ancestorMap.set(cat, cat);
  }

  const ancestorPromises = userCategories.map(async (cat) => {
    const ancestors = await fetchCategoryAncestors(cat).catch(() => [] as string[]);
    return { cat, ancestors };
  });
  const results = await Promise.all(ancestorPromises);

  for (const { cat, ancestors } of results) {
    for (const ancestor of ancestors) {
      // First user category to claim an ancestor wins (avoids ambiguity)
      if (!ancestorMap.has(ancestor)) {
        ancestorMap.set(ancestor, cat);
      }
    }
  }

  // Cache for 1 hour (short enough to pick up engagement-driven category changes)
  await redis.set(cacheKey, JSON.stringify(Array.from(ancestorMap)), 'EX', 3600);
  return ancestorMap;
}
```

### Initialization Flow

**Backend initialization:**
```typescript
async function initializeUser(userId: string, categories: string[]): Promise<number> {
  // 0. Guard: if user already has categories, clear old state first (prevents stale data on re-init)
  const existingCategories = await redis.zcard(`user:${userId}:categories`);
  if (existingCategories > 0) {
    const multi = redis.multi();
    multi.del(`user:${userId}:categories`);
    multi.del(`user:${userId}:candidates`);
    multi.del(`user:${userId}:seen`);
    multi.del(`user:${userId}:ancestormap`);
    await multi.exec();
    logger.info(`Cleared existing state for re-initializing user ${userId}`);
  }

  // 1. Validate categories exist in Wikipedia (single batched call)
  const { valid, invalid } = await validateCategories(categories);

  if (valid.length < 3) {
    throw new Error(`Need at least 3 valid categories. Invalid: ${invalid.join(', ')}`);
  }

  const useCategories = valid.slice(0, 10);

  // 2. Update profile with initial categories
  await redis.hset(`user:${userId}:profile`, {
    initialCategories: JSON.stringify(useCategories)
  });

  // 3. Initialize category scores
  const multi = redis.multi();
  for (const category of useCategories) {
    multi.zadd(`user:${userId}:categories`, 100, category);
  }
  const txResult = await multi.exec();
  if (!txResult || txResult.some(([err]) => err)) {
    throw new Error('Failed to initialize user data');
  }

  // 4. Fetch articles in parallel via queue
  const fetchPromises = [
    ...useCategories.map(cat =>
      wikipediaQueue.add(() => fetchCategoryArticles(cat, 30, userId))
        .catch(err => {
          logger.error(`Failed to fetch category ${cat}:`, err);
          return [];
        })
    ),
    wikipediaQueue.add(() => fetchRandomArticles(100))
      .catch(err => {
        logger.error('Failed to fetch random articles:', err);
        return [];
      })
  ];

  const fetchResults = await Promise.all(fetchPromises);

  // 5. Collect all article IDs with their source categories
  const candidateIds = new Set<string>();
  const sourceCategoryMap = new Map<string, string>(); // articleId -> sourceCategory

  for (let i = 0; i < useCategories.length; i++) {
    for (const id of fetchResults[i]) {
      const idStr = id.toString();
      candidateIds.add(idStr);
      sourceCategoryMap.set(idStr, useCategories[i]);
    }
  }
  // Random articles (last batch) have no source category
  const randomResults = fetchResults[fetchResults.length - 1];
  for (const id of randomResults) {
    candidateIds.add(id.toString());
  }

  if (candidateIds.size === 0) {
    throw new Error('Failed to fetch any articles. Please try again.');
  }

  // 6. Batch cache article metadata
  await batchFetchAndCacheArticles(Array.from(candidateIds), sourceCategoryMap);

  // 7. Add to candidate pool (with size cap)
  const added = await addCandidates(userId, Array.from(candidateIds));

  // 8. Pre-resolve category ancestors in background
  for (const cat of useCategories) {
    fetchCategoryAncestors(cat).catch(() => {});
  }

  await refreshUserTTL(userId);
  logger.info(`Initialized user ${userId} with ${added} candidates`);
  return added;
}

async function addCandidates(userId: string, articleIds: string[]): Promise<number> {
  if (articleIds.length === 0) return 0;

  const poolKey = `user:${userId}:candidates`;

  // SADD returns the number of members actually added (excludes duplicates)
  const added = await redis.sadd(poolKey, ...articleIds);

  // Check size and trim if needed
  const size = await redis.scard(poolKey);
  if (size > 10000) {
    const toRemove = size - 10000;
    await redis.spop(poolKey, toRemove);
    logger.info(`Trimmed ${toRemove} candidates for user ${userId}`);
  }

  return added;
}
```

### Serving Next Posts (Batched)

**Request flow:**
```typescript
async function getNextPosts(userId: string, count: number = 20): Promise<Article[]> {
  count = Math.min(count, 50);

  // 1. Check if refill needed (async, non-blocking, with lock)
  const candidateCount = await redis.scard(`user:${userId}:candidates`);
  if (candidateCount < 300) {
    tryRefillCandidates(userId); // Fire and forget
  }

  // 2. If pool is empty, do synchronous refill
  if (candidateCount === 0) {
    logger.warn(`Empty candidate pool for user ${userId}, doing sync refill`);
    await refillCandidates(userId);
  }

  // 3. Atomically pop candidates from pool (prevents race between concurrent requests)
  const sampleSize = Math.min(100, candidateCount);
  if (sampleSize === 0) {
    throw new Error('No candidates available. Please select categories again.');
  }

  const candidateIds = await redis.spop(`user:${userId}:candidates`, sampleSize);
  if (!candidateIds || candidateIds.length === 0) {
    throw new Error('No candidates available. Please select categories again.');
  }

  // 4. Batch fetch article metadata from cache
  const articles = await batchGetArticles(candidateIds);
  const validArticles = articles.filter(a => a && a.id);

  if (validArticles.length === 0) {
    // Put candidates back since we can't serve them (stale metadata)
    await redis.sadd(`user:${userId}:candidates`, ...candidateIds);
    throw new Error('No valid articles available');
  }

  // 5. Load user category scores once
  const userCategoriesRaw = await redis.zrevrange(
    `user:${userId}:categories`, 0, 99, 'WITHSCORES'
  );
  const categoryScores = new Map<string, number>();
  for (let i = 0; i < userCategoriesRaw.length; i += 2) {
    categoryScores.set(userCategoriesRaw[i], parseFloat(userCategoriesRaw[i + 1]));
  }

  // 6. Build ancestor map for hierarchy matching (cached per user)
  const userCatNames = Array.from(categoryScores.keys());
  const ancestorMap = await buildCategoryAncestorMap(userId, userCatNames);

  // 7. Score each article
  const scoredArticles = validArticles.map(article => {
    const score = scoreArticle(article, categoryScores, ancestorMap);
    return { article, score };
  });

  // 8. Select batch using weighted random
  const selected: Article[] = [];
  const remaining = [...scoredArticles];

  for (let i = 0; i < count && remaining.length > 0; i++) {
    const item = weightedRandomSelect(remaining);
    selected.push(item.article);
    const idx = remaining.indexOf(item);
    if (idx > -1) remaining.splice(idx, 1);
  }

  // 9. Put unselected candidates back into the pool, mark selected as seen
  const selectedIdSet = new Set(selected.map(a => a.id));
  const rejects = candidateIds.filter(id => !selectedIdSet.has(id));

  const multi = redis.multi();
  if (rejects.length > 0) {
    multi.sadd(`user:${userId}:candidates`, ...rejects);
  }
  if (selected.length > 0) {
    multi.sadd(`user:${userId}:seen`, ...selected.map(a => a.id));
  }
  await multi.exec();

  await refreshUserTTL(userId);
  logger.info(`Served ${selected.length} posts to user ${userId} (pool: ${candidateCount})`);
  return selected;
}

// Batch fetch article metadata from Redis using pipeline
async function batchGetArticles(ids: string[]): Promise<Article[]> {
  if (ids.length === 0) return [];
  const multi = redis.multi();
  for (const id of ids) {
    multi.hgetall(`article:${id}`);
  }
  const results = await multi.exec();
  if (!results) return [];

  const articles: Article[] = [];
  for (const [err, data] of results) {
    if (!err && data && (data as any).id) {
      articles.push(data as Article);
    }
  }
  return articles;
}

async function tryRefillCandidates(userId: string): Promise<void> {
  const lockKey = `user:${userId}:refilling`;
  const acquired = await redis.set(lockKey, Date.now().toString(), 'EX', 60, 'NX');

  if (!acquired) return;

  refillCandidates(userId)
    .catch(err => {
      logger.error(`Background refill failed for user ${userId}:`, err);
    })
    .finally(() => {
      redis.del(lockKey).catch(() => {});
    });
}
```

### Scoring Algorithm (Positive Signals + Hierarchy Matching)

```typescript
function scoreArticle(
  article: Article,
  categoryScores: Map<string, number>,
  ancestorMap: Map<string, string>
): number {
  let score = 10; // Base score so everything has a chance

  // 1. Direct source category match (strongest signal)
  if (article.sourceCategory && categoryScores.has(article.sourceCategory)) {
    score += Math.max(0, categoryScores.get(article.sourceCategory)!);
  }

  // 2. Hierarchy match: check article categories against ancestor map
  //    ancestorMap maps ancestor names back to the user category they belong to
  const articleCategories: string[] = JSON.parse(article.categories || '[]');
  let bestAncestorScore = 0;

  for (const cat of articleCategories) {
    const userCat = ancestorMap.get(cat);
    if (userCat && categoryScores.has(userCat)) {
      const catScore = Math.max(0, categoryScores.get(userCat)!);
      bestAncestorScore = Math.max(bestAncestorScore, catScore);
    }
  }
  score += bestAncestorScore * 0.5; // Ancestor matches worth half

  // 3. Exploration bonus (random factor for diversity)
  score += Math.random() * 50;

  return score;
}

function weightedRandomSelect(
  scoredArticles: Array<{ article: Article; score: number }>
): { article: Article; score: number } {
  const totalScore = scoredArticles.reduce((sum, item) => sum + item.score, 0);

  if (totalScore === 0) {
    return scoredArticles[Math.floor(Math.random() * scoredArticles.length)];
  }

  let random = Math.random() * totalScore;
  for (const item of scoredArticles) {
    random -= item.score;
    if (random <= 0) return item;
  }

  return scoredArticles[scoredArticles.length - 1];
}
```

### Engagement Tracking (Positive Signals + Normalization)

```typescript
async function recordEngagement(
  userId: string,
  postId: string,
  action: 'like' | 'click',
  timeSpent: number
): Promise<void> {
  // 1. Get article info
  const article = await redis.hgetall(`article:${postId}`);
  if (!article || !article.categories) {
    throw new Error('Article not found');
  }

  const categories: string[] = JSON.parse(article.categories);

  // 2. Calculate score boost (positive only)
  let scoreBoost = 0;
  switch (action) {
    case 'like':
      scoreBoost = 50;
      break;
    case 'click':
      scoreBoost = 40;
      break;
  }

  // Time spent multiplier (1.0 to 2.0)
  const timeMultiplier = 1 + Math.min(timeSpent, 60) / 60;
  scoreBoost *= timeMultiplier;

  // 3. Boost category scores (including sourceCategory if present)
  const categoriesToBoost = [...categories];
  if (article.sourceCategory && !categoriesToBoost.includes(article.sourceCategory)) {
    categoriesToBoost.push(article.sourceCategory);
  }

  const multi = redis.multi();
  const categoryKey = `user:${userId}:categories`;
  for (const category of categoriesToBoost) {
    multi.zincrby(categoryKey, scoreBoost, category);
  }
  const txResult = await multi.exec();
  if (!txResult || txResult.some(([err]) => err)) {
    logger.error(`Failed to record engagement for user ${userId}`);
    throw new Error('Failed to record engagement');
  }

  // 4. Periodically normalize scores (~5% chance per engagement)
  if (Math.random() < 0.05) {
    await normalizeCategoryScores(userId);
  }

  // 5. Invalidate ancestor map cache (category scores changed, scoring needs fresh map)
  await redis.del(`user:${userId}:ancestormap`);

  await refreshUserTTL(userId);
  logger.info(`Recorded ${action} for user ${userId} on post ${postId} (boost: ${scoreBoost.toFixed(1)})`);
}

// Scale all category scores so max = 200, preserving relative proportions
async function normalizeCategoryScores(userId: string): Promise<void> {
  const categoryKey = `user:${userId}:categories`;
  const all = await redis.zrevrange(categoryKey, 0, -1, 'WITHSCORES');
  if (all.length === 0) return;

  let maxScore = 0;
  const entries: Array<{ name: string; score: number }> = [];
  for (let i = 0; i < all.length; i += 2) {
    const score = parseFloat(all[i + 1]);
    entries.push({ name: all[i], score });
    maxScore = Math.max(maxScore, score);
  }

  if (maxScore <= 200) return; // No normalization needed

  const scale = 200 / maxScore;
  const multi = redis.multi();
  for (const entry of entries) {
    multi.zadd(categoryKey, entry.score * scale, entry.name);
  }
  await multi.exec();
  logger.info(`Normalized category scores for user ${userId} (scale: ${scale.toFixed(2)})`);
}
```

### Candidate Pool Refill

```typescript
async function refillCandidates(userId: string): Promise<void> {
  logger.info(`Starting refill for user ${userId}`);

  // 1. Get top 5 categories by score
  const topCategories = await redis.zrevrange(`user:${userId}:categories`, 0, 4);

  if (topCategories.length === 0) {
    logger.error(`No categories found for user ${userId}`);
    return;
  }

  // 2. Fetch articles in parallel via queue
  const fetchPromises = [
    ...topCategories.map(cat =>
      wikipediaQueue.add(() => fetchCategoryArticles(cat, 40, userId))
        .catch(err => {
          logger.error(`Failed to fetch category ${cat}:`, err);
          return [];
        })
    ),
    wikipediaQueue.add(() => fetchRandomArticles(100))
      .catch(err => {
        logger.error('Failed to fetch random articles:', err);
        return [];
      })
  ];

  const results = await Promise.all(fetchPromises);

  // 3. Collect all IDs with source categories
  const candidateIds = new Set<string>();
  const sourceCategoryMap = new Map<string, string>();

  for (let i = 0; i < topCategories.length; i++) {
    for (const id of results[i]) {
      const idStr = id.toString();
      candidateIds.add(idStr);
      sourceCategoryMap.set(idStr, topCategories[i]);
    }
  }
  const randomResults = results[results.length - 1];
  for (const id of randomResults) {
    candidateIds.add(id.toString());
  }

  // 4. Filter out seen articles using Redis SDIFF (avoids loading full seen set into memory)
  const tempKey = `temp:${userId}:refill:${Date.now()}`;
  const candidateArray = Array.from(candidateIds);
  if (candidateArray.length > 0) {
    await redis.sadd(tempKey, ...candidateArray);
  }
  const newCandidates = candidateArray.length > 0
    ? await redis.sdiff(tempKey, `user:${userId}:seen`)
    : [];
  await redis.del(tempKey);

  // 5. Batch cache article metadata
  await batchFetchAndCacheArticles(newCandidates, sourceCategoryMap);

  // 6. Add to candidate pool with size cap
  const added = await addCandidates(userId, newCandidates);

  logger.info(`Refilled ${added} candidates for user ${userId}`);
}
```

## Wikipedia API Integration

**API choice rationale:** We use the Action API (`/w/api.php`) for batch operations because it
supports fetching multiple articles by ID in a single request (`pageids=id1|id2|...`), category
member listing, and category hierarchy queries. The REST API (`/api/rest_v1/`) is used for
health checks and individual lookups where its cleaner response format is a better fit.
Both APIs share the same rate limits and User-Agent requirements.

### Request Queue Setup

```typescript
import PQueue from 'p-queue';

const wikipediaQueue = new PQueue({
  concurrency: 10,
  interval: 1000,
  intervalCap: 10
});

export { wikipediaQueue };
```

### Utility: Fisher-Yates Shuffle

```typescript
function shuffle<T>(array: T[]): T[] {
  const result = [...array];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}
```

### Fetching Category Articles

```typescript
// userId is optional: when provided, stores/resumes cmcontinue tokens
// so refills page through the category instead of re-fetching the same articles
async function fetchCategoryArticles(
  category: string,
  limit: number,
  userId?: string
): Promise<string[]> {
  const url = new URL('https://en.wikipedia.org/w/api.php');
  url.searchParams.set('action', 'query');
  url.searchParams.set('list', 'categorymembers');
  url.searchParams.set('cmtitle', `Category:${category}`);
  url.searchParams.set('cmlimit', Math.min(limit * 3, 500).toString());
  url.searchParams.set('cmtype', 'page');
  url.searchParams.set('cmnamespace', '0');
  url.searchParams.set('format', 'json');

  // Resume from saved continuation token so refills get fresh articles
  if (userId) {
    const continueToken = await redis.get(`user:${userId}:cmcontinue:${category}`);
    if (continueToken) {
      url.searchParams.set('cmcontinue', continueToken);
    }
  }

  const response = await fetchWithRetry(url.toString());
  const data = await response.json();

  // Save continuation token for next fetch
  if (userId && data.continue?.cmcontinue) {
    await redis.set(
      `user:${userId}:cmcontinue:${category}`,
      data.continue.cmcontinue,
      'EX', 30 * 24 * 60 * 60
    );
  } else if (userId) {
    // Reached end of category, clear token to wrap around from the start
    await redis.del(`user:${userId}:cmcontinue:${category}`);
  }

  const members = data.query?.categorymembers || [];

  const filtered = members
    .filter((m: any) => {
      const title = m.title || '';
      return !title.includes('(disambiguation)') &&
             !title.startsWith('List of') &&
             !title.startsWith('Index of');
    })
    .map((m: any) => m.pageid.toString());

  return shuffle(filtered).slice(0, limit);
}
```

### Fetching Random Articles

```typescript
async function fetchRandomArticles(count: number): Promise<string[]> {
  const url = new URL('https://en.wikipedia.org/w/api.php');
  url.searchParams.set('action', 'query');
  url.searchParams.set('list', 'random');
  url.searchParams.set('rnnamespace', '0');
  url.searchParams.set('rnlimit', Math.min(count, 500).toString());
  url.searchParams.set('format', 'json');

  const response = await fetchWithRetry(url.toString());
  const data = await response.json();

  return data.query?.random?.map((r: any) => r.id.toString()) || [];
}
```

### Batched Article Metadata Fetching

```typescript
// Fetch and cache article metadata in batches of 50 (Wikipedia API max per request)
async function batchFetchAndCacheArticles(
  articleIds: string[],
  sourceCategoryMap?: Map<string, string>
): Promise<void> {
  if (articleIds.length === 0) return;

  // Check which IDs are already cached
  const multi = redis.multi();
  for (const id of articleIds) {
    multi.exists(`article:${id}`);
  }
  const existsResults = await multi.exec();

  const uncachedIds = articleIds.filter((_, i) => {
    const [err, exists] = existsResults![i];
    return !err && !exists;
  });

  if (uncachedIds.length === 0) return;

  // Split into batches of 50
  const BATCH_SIZE = 50;
  const batches: string[][] = [];
  for (let i = 0; i < uncachedIds.length; i += BATCH_SIZE) {
    batches.push(uncachedIds.slice(i, i + BATCH_SIZE));
  }

  const batchPromises = batches.map(batch =>
    wikipediaQueue.add(() => fetchAndCacheArticleBatch(batch, sourceCategoryMap))
      .catch(err => {
        logger.error('Failed to fetch article batch:', err);
      })
  );

  await Promise.all(batchPromises);
}

async function fetchAndCacheArticleBatch(
  articleIds: string[],
  sourceCategoryMap?: Map<string, string>
): Promise<void> {
  const url = new URL('https://en.wikipedia.org/w/api.php');
  url.searchParams.set('action', 'query');
  url.searchParams.set('pageids', articleIds.join('|'));
  url.searchParams.set('prop', 'extracts|pageimages|categories');
  url.searchParams.set('exintro', '1');
  url.searchParams.set('explaintext', '1');
  url.searchParams.set('exsentences', '3');
  url.searchParams.set('pithumbsize', '500');
  url.searchParams.set('cllimit', '50');
  url.searchParams.set('clshow', '!hidden');
  url.searchParams.set('format', 'json');

  const response = await fetchWithRetry(url.toString());
  const data = await response.json();
  const pages = data.query?.pages || {};

  const cachePipeline = redis.multi();
  for (const [pageId, page] of Object.entries(pages) as [string, any][]) {
    if (page.missing) continue;

    const categories = (page.categories || [])
      .map((c: any) => c.title.replace('Category:', ''))
      .filter((name: string) => name.length < 100);

    cachePipeline.hset(`article:${pageId}`, {
      id: pageId,
      title: page.title,
      extract: page.extract || '',
      thumb: page.thumbnail?.source || '',
      categories: JSON.stringify(categories),
      sourceCategory: sourceCategoryMap?.get(pageId) || '',
      fetchedAt: Date.now().toString()
    });
    cachePipeline.expire(`article:${pageId}`, 30 * 24 * 60 * 60);
  }

  await cachePipeline.exec();
}
```

### Retry Logic

```typescript
async function fetchWithRetry(url: string, maxRetries = 3): Promise<Response> {
  let lastError;

  for (let i = 0; i < maxRetries; i++) {
    try {
      const response = await fetch(url, {
        headers: {
          'User-Agent': 'nerdscroll/1.0 (https://github.com/YOUR_USERNAME/nerdscroll; nerdscroll@example.com)',
          'Accept': 'application/json'
        }
      });

      if (response.status === 429) {
        const retryAfter = parseInt(response.headers.get('Retry-After') || '5');
        logger.warn(`Wikipedia rate limited, waiting ${retryAfter}s`);
        await new Promise(resolve => setTimeout(resolve, retryAfter * 1000));
        continue;
      }

      if (!response.ok) {
        throw new Error(`HTTP ${response.status}: ${response.statusText}`);
      }

      return response;
    } catch (err) {
      lastError = err;
      const delay = Math.min(1000 * Math.pow(2, i), 10000);
      logger.warn(`Retry ${i + 1}/${maxRetries} after ${delay}ms`);
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }

  throw lastError;
}
```

## Error Handling

### API Error Responses

All endpoints return consistent error format:
```json
{
  "error": "Error message",
  "code": "ERROR_CODE"
}
```

Error codes:
- `INVALID_INPUT`: Input validation failed
- `USER_NOT_REGISTERED`: User not registered (call /register first)
- `NO_CANDIDATES`: No candidates available
- `INVALID_CATEGORY`: Category doesn't exist
- `WIKIPEDIA_ERROR`: Wikipedia API failure
- `REDIS_ERROR`: Redis connection/operation failure

### Graceful Degradation

- If Wikipedia API fails during refill: Log error, continue with other sources
- If candidate pool empty: Do synchronous refill, or error if that fails too
- If Redis connection fails: Return 503 Service Unavailable
- If article metadata missing: Skip it (batch fetch handles this)
- If all sampled candidates are seen: Trigger refill and return error

## Logging

Simple structured logging throughout:

```typescript
export const logger = {
  info: (msg: string, data?: any) => {
    console.log(`[INFO] ${msg}`, data ? JSON.stringify(data) : '');
  },
  warn: (msg: string, data?: any) => {
    console.warn(`[WARN] ${msg}`, data ? JSON.stringify(data) : '');
  },
  error: (msg: string, data?: any) => {
    console.error(`[ERROR] ${msg}`, data ? JSON.stringify(data) : '');
  }
};
```

Log key events:
- User registration
- User initialization with candidate count
- Batch post serving with pool size
- Engagement recording with score boosts
- Score normalization events
- Refill start/end with counts
- Wikipedia API errors
- Redis transaction failures

## Environment Variables

```env
# Server
PORT=3000
NODE_ENV=development

# Redis
REDIS_URL=redis://localhost:6379
REDIS_PASSWORD=

# Wikipedia API
WIKIPEDIA_API_BASE=https://en.wikipedia.org/w/api.php
WIKIPEDIA_QUEUE_CONCURRENCY=10
WIKIPEDIA_BATCH_SIZE=50

# Algorithm tuning
CANDIDATE_MIN_SIZE=300
CANDIDATE_MAX_SIZE=10000
CATEGORY_FETCH_SIZE=40
RANDOM_FETCH_SIZE=100
BATCH_DEFAULT_SIZE=20
BATCH_MAX_SIZE=50

# TTLs
USER_DATA_TTL_DAYS=90
ARTICLE_CACHE_TTL_DAYS=30
CATEGORY_ANCESTOR_TTL_DAYS=7
```

## Implementation Checklist

### Phase 1: Backend Core
- [ ] Initialize Bun project with TypeScript
- [ ] Install dependencies: `hono`, `ioredis`, `p-queue`
- [ ] Set up Redis connection with error handling
- [ ] Create simple logger utility
- [ ] Create base Hono app with CORS middleware
- [ ] Implement health check endpoint
- [ ] Add request logging middleware
- [ ] Implement input validation middleware
- [ ] Implement `refreshUserTTL` helper

### Phase 2: Wikipedia Service
- [ ] Set up p-queue for Wikipedia API
- [ ] Implement `fetchWithRetry` with exponential backoff
- [ ] Implement `validateCategories` (batched, single API call)
- [ ] Implement `fetchCategoryArticles`
- [ ] Implement `fetchRandomArticles`
- [ ] Implement `batchFetchAndCacheArticles` and `fetchAndCacheArticleBatch`
- [ ] Implement `fetchCategoryAncestors` with caching
- [ ] Implement `buildCategoryMatchSet`
- [ ] Implement Fisher-Yates `shuffle` utility
- [ ] Test Wikipedia API integration with queue

### Phase 3: User Management
- [ ] Implement `registerUser` with UUID validation
- [ ] Implement `initializeUser` with batched category validation
- [ ] Implement `addCandidates` with size cap
- [ ] Test registration and initialization flow

### Phase 4: Algorithm Core
- [ ] Implement `scoreArticle` (positive signals + hierarchy matching)
- [ ] Implement `weightedRandomSelect`
- [ ] Implement `getNextPosts` (batched, no re-showing, shrinks pool)
- [ ] Implement `batchGetArticles` for Redis pipeline reads
- [ ] Implement `tryRefillCandidates` with lock
- [ ] Implement `refillCandidates`
- [ ] Test scoring and selection logic

### Phase 5: Engagement System
- [ ] Implement `recordEngagement` (positive signals only, zincrby)
- [ ] Implement `normalizeCategoryScores`
- [ ] Test score boosts with like/click actions

### Phase 6: API Routes
- [ ] Implement `POST /api/profile/register`
- [ ] Implement `POST /api/profile/:userId/categories`
- [ ] Implement `POST /api/profile/:userId/reset`
- [ ] Implement `GET /api/posts/batch`
- [ ] Implement `POST /api/engagement`
- [ ] Add validation to all endpoints

### Phase 7: Frontend Integration
- [ ] Update `api.js` for batched posts endpoint
- [ ] Update `app.js` to prefetch and cache posts
- [ ] Implement registration flow
- [ ] Implement category selection with validation
- [ ] Implement loading states and error handling
- [ ] Test full user flow end-to-end

### Phase 8: Testing & Polish
- [ ] Test edge cases (empty pool, API failures, etc.)
- [ ] Test category hierarchy resolution
- [ ] Test score normalization behavior
- [ ] Verify transaction consistency
- [ ] Verify TTL refresh on activity
- [ ] Check logs for key events
- [ ] Write README with setup instructions
- [ ] Performance test with realistic load

## Testing Strategy

### Manual Testing Checklist

1. **Registration flow:**
   - Generate UUID, register, verify profile created
   - Try registering same UUID again (should succeed idempotently)
   - Try invalid UUID format (should fail)

2. **Initialization flow:**
   - Select valid categories, verify pool filled
   - Try invalid categories (should be filtered out)
   - Try all invalid categories (should fail)
   - Verify pool capped at 10,000

3. **Batch fetching:**
   - Fetch batch of 20, verify no duplicates within batch
   - Fetch multiple batches, verify no repeats across batches
   - Verify served articles removed from candidates pool
   - Verify seen articles never re-shown

4. **Engagement tracking:**
   - Like a post, verify category scores increased
   - Click a post, verify scores increased
   - Trigger normalization, verify scores scaled down proportionally

5. **Learning behavior:**
   - Like multiple posts from same category
   - Verify more posts from that category appear
   - Verify hierarchy matching works (liking "Quantum mechanics" boosts "Physics" related)

6. **Edge cases:**
   - Empty pool (should trigger sync refill)
   - Concurrent refills (should use lock)
   - Wikipedia API failure (should fallback gracefully)
   - Unregistered user (should return error)
   - All sampled candidates have stale metadata (should skip gracefully)

7. **TTL behavior:**
   - Verify user keys get TTL refreshed on activity
   - Verify article cache expires after 30 days
   - Verify ancestor cache expires after 7 days

## Deployment Notes

### Docker Setup
```dockerfile
FROM oven/bun:1

WORKDIR /app

COPY package.json bun.lockb ./
RUN bun install --frozen-lockfile

COPY . .

EXPOSE 3000

CMD ["bun", "run", "src/index.ts"]
```

### Docker Compose
```yaml
version: '3.8'

services:
  backend:
    build: ./backend
    ports:
      - "3000:3000"
    environment:
      - REDIS_URL=redis://redis:6379
      - PORT=3000
      - NODE_ENV=production
    depends_on:
      - redis
    restart: unless-stopped

  redis:
    image: redis:7-alpine
    command: redis-server --maxmemory 256mb --maxmemory-policy volatile-lru --save 60 1000
    ports:
      - "6379:6379"
    volumes:
      - redis-data:/data
    restart: unless-stopped

volumes:
  redis-data:
```

### Production Considerations (Post-MVP)
- Add Redis replica for read scaling
- Add monitoring (Prometheus + Grafana)
- Add structured logging (pino)
- Add error tracking (Sentry)
- Add CDN for static frontend
- Add rate limiting per IP
- Consider horizontal scaling with sticky sessions

## Key Changes from Previous Revision

**Bug Fixes:**
- Fixed variable name collision in `initializeUser` (`results` declared twice -> `txResult`/`fetchResults`)
- Removed Lua script that was pointless inside MULTI, using `multi.zincrby()` directly
- Fixed `Promise.allSettled` -> `Promise.all` (catches already handle errors, allSettled was redundant)
- Fixed `scoreArticle` hierarchy matching: was using global max score instead of tracing ancestors back to their originating user category
- Fixed `addCandidates` returning `articleIds.length` instead of actual SADD count (missed duplicates)
- Fixed `initializeUser` not guarding against double-calls (now clears old state on re-init)

**Algorithm Overhaul:**
- `buildCategoryMatchSet` (flat Set) replaced with `buildCategoryAncestorMap` (Map<ancestor, userCategory>) so scoring can trace which user category an ancestor belongs to
- Ancestor map cached per-user with 1hr TTL (avoids re-computing on every batch request)
- Category hierarchy walking: resolve ancestor categories up to 3 levels deep for better matching
- Positive signals only: removed scroll=-2 penalty, only like/click boost scores
- Score normalization: periodically scale all scores so max=200, prevents unbounded growth
- Store `sourceCategory` on articles for strongest matching signal
- Never re-show seen articles (removed 0.1x penalty re-showing fallback)

**Race Condition Fix:**
- Replaced `SRANDMEMBER` + `SREM` (non-atomic, concurrent requests could serve duplicates) with `SPOP` (atomic removal) + `SADD` rejects back to pool

**Performance:**
- Batched Wikipedia API calls: `batchFetchAndCacheArticles` fetches 50 articles per request (was 1 per request)
- Batched category validation: single API call instead of N sequential calls
- Batched Redis reads: `batchGetArticles` uses pipeline
- `fetchCategoryArticles` fetches `limit * 3` instead of always 500
- `fetchCategoryArticles` now stores `cmcontinue` tokens per user-category, so refills page through categories instead of re-fetching the same articles every time
- Seen-set filtering in `refillCandidates` uses Redis `SDIFF` instead of `SMEMBERS` + JS filter (avoids loading full seen set into app memory)

**Simplifications:**
- Removed stats hash (was write-only, never read)
- Removed rate limiting (can add back later per-IP)
- Removed Lua script
- Seen posts changed from Sorted Set to plain Set (timestamps weren't used)
- Changed Redis eviction to `volatile-lru` (only evicts keys with TTLs, protects active user data under memory pressure)

**API Usage:**
- User-Agent updated to comply with Wikipedia policy (includes project URL and contact info)
- Action API used for batch operations (efficient multi-page queries)
- REST API used for health checks (cleaner response format)

**Data Integrity:**
- Added 90-day TTLs to all user data keys (prevents unbounded memory growth)
- `refreshUserTTL` called on every user interaction
- Candidates pool shrinks as articles are served (atomic SPOP)
- Category ancestor cache with 7-day TTL
- Continuation tokens stored per user-category with 30-day TTL

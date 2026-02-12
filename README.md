# nerdscroll

A personalized Wikipedia article feed powered by collaborative filtering and category hierarchy matching.

## Features

- **Smart Recommendations**: Articles selected based on your interests and engagement patterns
- **Category Learning**: Algorithm learns from your likes and clicks to improve suggestions
- **Hierarchy Matching**: Uses Wikipedia's category tree to find related articles
- **No Repeats**: Never see the same article twice
- **Infinite Scroll**: Seamless browsing experience

## Architecture

- **Backend**: Bun + Hono (lightweight, fast web framework)
- **Cache/State**: Redis (user preferences, candidate pools, article metadata)
- **Frontend**: Vanilla JavaScript (no frameworks)
- **External API**: Wikipedia MediaWiki Action API + REST API

## Quick Start

### Prerequisites

- [Bun](https://bun.sh/) (v1.0+)
- Redis (v7+)

### Development Setup

1. **Start Redis**:
   ```bash
   docker run -d -p 6379:6379 redis:7-alpine
   ```

2. **Start Backend**:
   ```bash
   cd backend
   bun install
   bun run dev
   ```
   Backend will be running at `http://localhost:3000`

3. **Start Frontend**:
   ```bash
   cd frontend
   python3 -m http.server 8080
   # or use any static file server
   ```
   Frontend will be running at `http://localhost:8080`

### Docker Setup

```bash
docker-compose up --build
```

This starts:
- Backend API at `http://localhost:3000`
- Redis at `localhost:6379`

Then serve the frontend with any static file server.

## API Endpoints

### Health Check
```
GET /api/health
```

### User Registration
```
POST /api/profile/register
Body: { userId: "uuid-v4" }
```

### Set Categories
```
POST /api/profile/:userId/categories
Body: { categories: ["Science", "History", "Music"] }
```

### Get Posts (Batch)
```
GET /api/posts/batch?userId={uuid}&count={n}
```

### Record Engagement
```
POST /api/engagement
Body: { userId: "uuid", postId: "123", action: "like"|"click", timeSpent: 30 }
```

### Reset User
```
POST /api/profile/:userId/reset
```

## Configuration

Environment variables (see `backend/.env`):

- `PORT`: Server port (default: 3000)
- `REDIS_URL`: Redis connection URL
- `WIKIPEDIA_QUEUE_CONCURRENCY`: Max concurrent Wikipedia API requests (default: 10)
- `CANDIDATE_MIN_SIZE`: Trigger refill threshold (default: 300)
- `CANDIDATE_MAX_SIZE`: Max candidate pool size (default: 10000)
- `BATCH_DEFAULT_SIZE`: Default posts per batch (default: 20)

## Algorithm Overview

1. **Initialization**: Fetch articles from user's selected categories + random articles
2. **Scoring**: Articles scored based on:
   - Direct category match (strongest signal)
   - Category hierarchy match (via Wikipedia's category tree)
   - Random exploration factor (for diversity)
3. **Selection**: Weighted random selection based on scores
4. **Learning**: User engagement (likes/clicks) boosts related category scores
5. **Refill**: Automatically refills candidate pool when running low

## Project Structure

```
backend/
├── src/
│   ├── routes/          # API endpoints
│   ├── services/        # Business logic
│   ├── middleware/      # Validation
│   ├── utils/           # Helpers
│   └── types/           # TypeScript types
├── tests/
│   └── smoke/           # Integration tests
├── package.json
└── .env

frontend/
├── index.html
├── style.css
├── app.js
└── api.js
```

## Testing

### Smoke Tests

Run integration tests that verify core functionality with real Redis and Wikipedia API:

```bash
cd backend

# Run all smoke tests (12 tests)
bun test tests/smoke

# Run specific test suite
bun test tests/smoke/registration.test.ts
bun test tests/smoke/posts.test.ts
bun test tests/smoke/engagement.test.ts
```

**Test Coverage:**
- ✅ User registration and initialization
- ✅ Category validation and article fetching
- ✅ Post batching with no duplicates
- ✅ Engagement tracking and score boosting
- ✅ Redis operations and state management

Tests hit real services (no mocks) and verify:
- Articles are fetched from Wikipedia
- No duplicate posts across batches
- Seen posts are never re-served
- Engagement increases category scores
- Candidate pool management works correctly

### Manual Testing

1. Open frontend in browser
2. Click "Get Started" to register
3. Select 3-10 categories (e.g., "Science", "History", "Music")
4. Scroll through articles
5. Like some articles
6. Verify more articles from liked categories appear

### Health Check

```bash
curl http://localhost:3000/api/health
```

## Performance Notes

- Wikipedia API limited to 10 concurrent requests (configurable)
- Articles batched in groups of 50 per request
- Redis pipeline for bulk operations
- Category hierarchy cached for 7 days
- Article metadata cached for 30 days
- User data expires after 90 days of inactivity

## License

MIT

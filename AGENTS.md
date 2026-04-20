# nerdscroll

Personalized Wikipedia article feed with collaborative filtering.

## Directory Structure
```
.
├── backend/
│   ├── src/
│   │   ├── routes/           # API endpoints (posts, engagement, profile)
│   │   ├── services/         # Business logic (algorithm, wikipedia, cache, candidates)
│   │   ├── middleware/       # Input validation
│   │   ├── utils/            # Redis client, logger, shuffle
│   │   └── types/            # TypeScript interfaces
│   ├── tests/
│   │   └── smoke/            # Integration smoke tests (12 tests)
│   ├── package.json
│   ├── .env                  # Environment config
│   └── Dockerfile
├── frontend/
│   ├── index.html            # Main UI
│   ├── style.css             # Styling
│   ├── app.js                # App logic
│   └── api.js                # API client
├── docker-compose.yml
├── IMPLEMENTATION_PLAN.md    # Complete spec with all algorithms
└── README.md
```

## Setup

**Prerequisites:**
- Bun v1.0+ installed
- Redis running (via Docker or locally)

**Start Redis:**
```bash
docker run -d -p 6379:6379 redis:7-alpine
# or
brew install redis && redis-server
```

**Start Backend:**
```bash
cd backend
bun install
bun run dev  # watches for changes
```

**Serve Frontend:**
```bash
cd frontend
python3 -m http.server 8080
# then open http://localhost:8080
```

## Testing

**Smoke tests (12 integration tests):**
```bash
cd backend
bun test tests/smoke              # all tests
bun test tests/smoke/posts.test.ts  # specific suite
```

Tests verify: registration flow, category initialization, post fetching (no duplicates), engagement tracking (score boosts), Redis operations. All tests hit real Redis + Wikipedia API (no mocks).

**Health check:**
```bash
curl http://localhost:3000/api/health
```

**Manual flow:**
1. Open frontend -> Get Started
2. Select 3-10 categories
3. Scroll feed, like articles
4. Verify recommendations improve

## Architecture

**Stack:** Bun + Hono + Redis + Vanilla JS

**Key Services:**
- `algorithm.ts`: Scoring, selection, engagement tracking
- `wikipedia.ts`: Category validation, article fetching, hierarchy resolution
- `candidates.ts`: User initialization, pool refilling
- `cache.ts`: Redis operations, user registration

**Redis Keys:**
- `user:{id}:profile` - User metadata (hash)
- `user:{id}:candidates` - Article pool (set)
- `user:{id}:seen` - Seen articles (set)
- `user:{id}:categories` - Category scores (sorted set)
- `article:{id}` - Article metadata (hash)
- `catancestors:{name}` - Category hierarchy (string, JSON)

## Gotchas

- **Redis required**: Backend won't start without Redis connection
- **Wikipedia rate limits**: Max 10 concurrent requests (configurable in .env)
- **Article IDs**: Wikipedia page IDs are numeric strings, NOT titles
- **Category validation**: Categories must exist on Wikipedia (validated on submit)
- **Candidate pool**: Auto-refills at 300 articles, caps at 10,000
- **TTLs**: User data expires after 90 days of inactivity
- **CORS**: Frontend must be served from web server (not file://)
- **Atomic operations**: Uses SPOP to prevent duplicate articles across concurrent requests
- **Score normalization**: Runs ~5% of engagements to prevent unbounded growth

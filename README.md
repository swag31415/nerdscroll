# nerdscroll

A multi-user Wikipedia recommendation product with session auth, a SQLite-backed content/event model, admin-curated seed collections, a content-based feed, and an analytics page that explains what was recommended and why.

## Features

- **Multi-user auth**: Email/password accounts with session cookies and admin role support
- **Durable system of record**: A Nerdscroll-owned SQLite file (`bun:sqlite`) stores users, profiles, collections, content, impressions, and engagement events
- **Curated ingestion**: Admins create collections, ingest seed articles/categories from Wikipedia, and publish content globally
- **Content-based ranking**: Feed ranks published content against per-user topic and keyword weights
- **Analytics**: Personal transparency page plus admin funnel/inventory/collection performance views

## Architecture

- **Backend**: Bun + Hono
- **System of record**: SQLite via `bun:sqlite` (WAL mode, schema versioned with `PRAGMA user_version`)
- **Cache / rate-limited integration support**: Redis + queued Wikipedia fetches
- **Frontend**: Static vanilla JS (`index.html` + `analytics.html`)
- **External API**: Wikipedia MediaWiki Action API

## Quick Start

### Prerequisites

- [Bun](https://bun.sh/) (v1.0+)
- Redis (v7+)

### Development Setup

The pilot serves the frontend and API from one origin. It never needs a second
static server or cross-origin cookie configuration.

1. Create a pilot-only database outside the imported `data/` directory, then
   start Redis and the app from the repository root:
   ```bash
   mkdir -p .pilot-data
   export SQLITE_PATH="$PWD/.pilot-data/nerdscroll.sqlite"
   export REDIS_URL=redis://localhost:6390
   export PORT=3090
   export ADMIN_EMAILS=existing-admin@example.com
   cd backend && bun install && bun run start
   ```
   For the repeatable managed local stack, use the Compose instructions below
   instead; it sets the container paths and uses host port `3090`.

2. Open `http://localhost:3090/`. The health check is
   `http://localhost:3090/api/health`.

### Docker Setup

```bash
export ADMIN_EMAILS=existing-admin@example.com
docker compose up --build -d
curl --fail http://localhost:3090/api/health
```

This starts:
- Frontend and backend together at `http://localhost:3090`
- Redis at `localhost:6390`
- SQLite at `./.pilot-data/nerdscroll.sqlite` (bind-mounted into the backend at `/app/pilot-data`); this deliberately leaves the imported `data/nerdscroll.sqlite` untouched.

`ADMIN_EMAILS` is intentionally required: use the email of an existing owner;
this project does not create or disclose an admin password. To stop the pilot,
run `docker compose down`. Its durable pilot state stays in `.pilot-data/`;
copy that file before a destructive migration or discard that directory to reset
the pilot. The imported `data/nerdscroll.sqlite` is never mounted.

## API Endpoints

### Health Check
```
GET /api/health
```

### Auth
```
POST /api/auth/register
POST /api/auth/login
POST /api/auth/logout
GET /api/me
```

### Feed / preferences
```
POST /api/preferences/onboarding
GET /api/feed?count=10
POST /api/feed/engagement
```

### Analytics
```
GET /api/analytics/me/summary
GET /api/analytics/admin/overview
```

### Admin curation
```
GET /api/admin/collections
POST /api/admin/collections
POST /api/admin/collections/:id/items
POST /api/admin/collections/:id/publish
```

## Configuration

Environment variables:

- `PORT`: Server port (default: 3000; Compose maps it to host port 3090)
- `SQLITE_PATH`: SQLite database file (default: `./data/nerdscroll.sqlite`, relative to the working directory; gitignored)
- `REDIS_URL`: Redis connection URL
- `FRONTEND_ORIGIN`: Allowed frontend origin for cookie-backed CORS (Compose: `http://localhost:3090`)
- `ADMIN_EMAILS`: Comma-separated admin email allowlist
- `WIKIPEDIA_QUEUE_CONCURRENCY`: Max concurrent Wikipedia API requests (default: 10)
- `CATEGORY_SEED_FETCH_LIMIT`: Max articles pulled when ingesting a category
- `FEED_BATCH_DEFAULT_SIZE`: Default posts per batch

## Recommender Overview

1. Admin seeds active collections from Wikipedia article titles or categories.
2. Ingestion stores content metadata plus extracted topics/keywords in SQLite.
3. User onboarding writes explicit interests into a durable profile.
4. Feed scoring combines relevance, engagement alignment, quality, novelty, and exploration.
5. Every served item becomes a durable impression row, and every click/like becomes a user event plus profile update.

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

### Unit Tests

Run the content-ranking unit suite:

```bash
cd backend
bun run test
bun run typecheck
```

Tests run against a throwaway SQLite file: `backend/bunfig.toml` preloads `tests/setup.ts`, which points
`SQLITE_PATH` at a fresh temp directory before any app module loads.

### Importing the Oct 12 Postgres snapshot

`backend/scripts/import-postgres-snapshot.ts` is the one-time importer from the retired Postgres
system of record. It verifies the dump hash and row counts against `audit.json`, converts types
(double-encoded JSON, `+00` timestamps, booleans), skips expired sessions, checks per-table content
hashes, and writes a manifest. It refuses to overwrite an existing target unless `--backup-existing`
is passed, and leaves no file behind on failure.

```bash
bun run backend/scripts/import-postgres-snapshot.ts \
  --source <audit sqlite> --audit <audit.json> --dump <nerdscroll.dump> \
  --target data/nerdscroll.sqlite --manifest data/import-manifest.json
```

### Manual Testing

1. Sign in with an existing account whose email is listed in `ADMIN_EMAILS`.
2. Open `analytics.html`, create a collection, and ingest an article or category.
3. Open `index.html`, onboard with 3-10 interests, and load the feed.
4. Click and like items, then return to analytics to inspect the recommendation log.

### Health Check

```bash
curl http://localhost:3090/api/health
```

## Notes

- The previous Redis-only prototype routes/services remain in the repo for reference, but the active app path is the new `/api/auth`, `/api/feed`, `/api/preferences`, `/api/admin`, and `/api/analytics` surface.
- Content ingestion is synchronous in this first implementation slice; a dedicated worker is still the next logical hardening step.

## License

MIT

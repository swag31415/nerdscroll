# nerdscroll

An endless feed of Wikipedia articles, ranked for each reader. Pick topics and the feed fills itself. Every card can say exactly
why it is there.

- **Backend**: Bun and Hono, with SQLite (`bun:sqlite`) as the system of record
- **Background work**: a durable job queue in the same SQLite file, run inside the server process
- **Cache**: Redis, for topic search only. The app runs without it
- **Frontend**: Preact and TypeScript, bundled by Bun into static files that the backend serves. It installs to a phone's Home Screen
- **Source**: the Wikipedia Action API

Originally derived from [Xikipedia](https://github.com/rebane2001/xikipedia) by rebane2001.

The full HTTP contract is in [docs/api.md](docs/api.md). `IMPLEMENTATION_PLAN.md` describes an earlier Redis-only prototype and is
kept for history.

## Local development

```bash
cd frontend
bun install
bun run build                            # writes frontend/dist; `bun run dev` rebuilds on every change

cd ../backend
bun install
export SQLITE_PATH=/tmp/nerdscroll-dev.sqlite ADMIN_EMAILS=admin@example.com REGISTRATION_MODE=open
bun run create-admin admin@example.com   # reads the password from stdin
bun run dev                              # http://localhost:3000
```

Session cookies are `Secure` only when `NODE_ENV=production`, so plain `http://localhost` works here. If you run the Compose stack
and open it over plain HTTP, Chrome and Firefox accept `Secure` cookies on `localhost`; for Safari, or another host name, set
`COOKIE_SECURE=false`. Never do that for a public deployment.

## Docker

Put the settings from `.env.pilot.example` in a gitignored `.env` or the stack's private environment, then:

```bash
docker compose up --build -d
curl --fail http://localhost:3090/api/health
```

Both ports are published on `127.0.0.1` only. Reach the app from elsewhere through a tunnel or reverse proxy on the same machine.
Data lives in `./.pilot-data/`.

Do not open the live database file from macOS while the container runs, not even to read it. File locks do not cross the Docker
mount, so SQLite can truncate a log the app is still using. Run commands inside the container, or look at a backup.

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `ADMIN_EMAILS` | none; Compose requires it | Reserved admin addresses, comma-separated. Nobody can register them; only `create-admin` can |
| `REDIS_PASSWORD` | none; Compose requires it | Redis password. Use letters and digits |
| `WIKIMEDIA_CONTACT` | none | A URL or address for the `User-Agent`, sent to Wikimedia with every request |
| `WIKIMEDIA_REQUESTS_PER_MINUTE` | 120 with a contact, 8 without | Wikimedia allows 200 and 10 |
| `REGISTRATION_MODE` | `open` | `open`, `invite` or `closed` |
| `COOKIE_SECURE` | true in production | See above |
| `TRUSTED_CLIENT_IP_HEADER` | none; `cf-connecting-ip` in Compose | Header holding the client address, believed only from a local peer |
| `SQLITE_PATH` | `./data/nerdscroll.sqlite` | Database file |
| `REDIS_URL` | `redis://localhost:6379` | |
| `PORT` | `3000` | |
| `FRONTEND_ORIGIN` | `http://localhost:3000` | The one other origin allowed to call the API |
| `STARTER_SEED_ARTICLES` | `20` | Articles fetched for each starter topic on first start. 0 turns seeding off |
| `TOPIC_INITIAL_ARTICLES` | `60` | Articles fetched when a reader picks a topic |
| `CATEGORY_SEED_FETCH_LIMIT` | `30` | Articles per category added to a collection |
| `CONTENT_REFRESH_DAYS` | `90` | Age at which stored articles are fetched again |
| `JOB_WORKER_ENABLED` | `true` | Runs background jobs in this process |
| `BACKUP_DIR` | none, so backups are off | Where nightly backups go. Compose mounts `/app/backups` |
| `BACKUP_HOUR_UTC`, `BACKUP_KEEP` | `9`, `14` | Backup hour, and how many to keep |

A value that does not make sense stops the server at startup.

## How it works

1. Choosing a topic queues a job. The worker walks the topic's source (a category tree, a search or a broad subject) 20 articles at a
   time. Articles and the position in the source are saved together, so a crash repeats a batch but never skips one.
2. Stubs, disambiguation pages and articles without a real summary are skipped, and the reasons counted. Images are kept only with a
   known licence, along with their credit.
3. Later jobs add 30-day view counts. Cards show how these compare with all of Wikipedia, but the score ignores them.
4. The feed deals unseen articles into an append-only list per session, which keeps pages stable. A reader's decks take turns by
   weight, and some cards are wild cards from starter decks they do not follow. Decks that run low are topped up.
5. The score is a plain sum of terms, each with its evidence, and picks which card a deck deals.
6. Only a card that was on screen for a second counts as seen. Saving an article, or reading it here for 30 seconds, teaches the feed.

[docs/api.md](docs/api.md) has the exact numbers.

Every Wikimedia call shares one per-minute budget with at most three connections, stops completely when told to slow down, and uses
`maxlag` for background work.

## Accounts

Anyone can sign up with an email and password. Emails are not verified. Each client address can make 10 accounts a day, and the whole
site 200. Admins can make invite codes, which expire after 14 days and still work when the site-wide cap is reached. Set
`REGISTRATION_MODE=invite` to require a code, or `closed` to stop sign-ups. The app sends no email. When someone
forgets their password, an admin makes a one-time reset link and passes it on. An admin who is locked out makes one on the server:

```bash
docker compose exec backend bun run reset-link admin@example.com
```

A reset link lets whoever holds it into the account, so admins can take over any account. Readers can change their password, export
their data and delete their account through the API.

## Frontend

`frontend/src` holds the app: `screens/` has one file per screen, `api.ts` the client for [docs/api.md](docs/api.md), and `words.ts` every
sentence built from data. `frontend/public` is copied as it is. Scripts and styles get hashed names, so browsers may keep them forever.

- **Icon**: `frontend/scripts/make-icons.sh icon.png [mascot-cutout.png]` rebuilds every icon, and the mascot picture used in the app,
  from one square PNG. It needs `ffmpeg`.
- **Fonts**: Archivo, Literata and JetBrains Mono are served from `frontend/public/fonts` with their licences (SIL Open Font License).
- **Security policy**: scripts, styles and fonts load only from this server. Pictures may also come from Wikimedia.
- **Offline**: a service worker keeps the app itself. The last 50 cards dealt, with their photos, stay on the device until sign-out.

## Schema migrations

Migrations run at startup in one transaction. Before changing an existing database, the server writes a consistent snapshot next to
it: `<database>.pre-v<version>-<time>.bak`. Older versions of the app refuse a newer schema, so rolling back the code also means
restoring that snapshot.

## Backups

Nightly backups are off until `BACKUP_DIR` is set. Each one is a consistent snapshot (`VACUUM INTO`), checked before older ones are
removed. They contain password hashes and sessions, so keep them private, and copy some to another disk.

```bash
docker compose exec backend bun run backup /app/backups       # now, while running

docker compose stop backend                                   # restore
docker compose run --rm backend bun run restore /app/backups/nerdscroll-2026-01-31.sqlite /app/pilot-data/nerdscroll.sqlite
docker compose start backend
```

Restore checks the backup, refuses to run while the app has the database open, and keeps the replaced file beside it.

## Testing

```bash
cd backend
bun run test        # unit and API tests: temporary database, fake Wikimedia, no Redis
bun run typecheck
bunx playwright install chromium && bun run test:e2e   # builds the frontend, then every flow in a browser, with axe
bun audit
```

No automated test calls Wikipedia.

`bun run scripts/sample-popularity.ts 1000` measures a new random sample of Wikipedia articles for the popularity percentiles. It is
slow on purpose. Paste its output into `src/services/popularity.ts`.

## Postgres snapshot import

`backend/scripts/import-postgres-snapshot.ts` is the one-time importer from the retired Postgres
system of record. It verifies the dump hash and row counts against `audit.json`, converts types
(double-encoded JSON, `+00` timestamps, booleans), skips expired sessions, checks per-table content
hashes, and writes a manifest. It refuses to overwrite an existing target unless `--backup-existing`
is passed, and leaves no file behind on failure. The result has schema v1; the app migrates it on its next start.

```bash
bun run backend/scripts/import-postgres-snapshot.ts \
  --source <audit sqlite> --audit <audit.json> --dump <nerdscroll.dump> \
  --target data/nerdscroll.sqlite --manifest data/import-manifest.json
```

## License

MIT

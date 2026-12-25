# NerdScroll API

JSON over HTTP under `/api`, on the same origin as the frontend.

- [Conventions](#conventions)
- [Accounts](#accounts)
- [Topics and preferences](#topics-and-preferences)
- [Feed](#feed)
- [Article object](#article-object)
- [The `why` object](#the-why-object)
- [Article actions, saved list and history](#article-actions-saved-list-and-history)
- [Analytics](#analytics)
- [Admin](#admin)
- [Health](#health)

## Conventions

**Authentication.** Sign-in sets an `HttpOnly`, `SameSite=Lax` session cookie, marked `Secure` in production. Browsers send it
automatically; use `credentials: 'include'` only when calling from another origin. Every per-reader route takes the reader
from the session. No route accepts a user id.

**Requests.** Bodies must be JSON objects sent as `Content-Type: application/json`, at most 64 KB.

**Cross-origin writes.** Browser writes from another site or a sibling subdomain get `403 CROSS_ORIGIN`, unless the origin is
`FRONTEND_ORIGIN`.

**Timestamps** are UTC ISO 8601 strings, such as `2026-12-25T18:18:32.123000Z`.

**Text is plain text.** Titles, summaries, labels and credits can contain `<` and `&`. Render them with `textContent`. URL
fields are always `http` or `https`.

**Errors** have one shape. Branch on `code`; `error` is for people and may change.

```json
{ "error": "Choose 1-20 different topics", "code": "INVALID_INPUT" }
```

| Status | Code | Meaning |
|---|---|---|
| 400 | `INVALID_INPUT`, `INVALID_JSON`, `INVALID_CURSOR` | The request is malformed |
| 401 | `AUTH_REQUIRED` | No valid session |
| 401 | `INVALID_CREDENTIALS` | Wrong email or password |
| 403 | `ADMIN_REQUIRED` | The account is not an admin |
| 403 | `INVITE_INVALID`, `REGISTRATION_CLOSED` | Registration refused |
| 403 | `CROSS_ORIGIN` | Write from another origin |
| 404 | `ARTICLE_NOT_FOUND`, `CATEGORY_NOT_FOUND`, `TOPIC_NOT_FOUND`, `COLLECTION_NOT_FOUND`, `JOB_NOT_FOUND`, `INVITE_NOT_FOUND`, `NOT_FOUND` | No such thing, or not available to this reader |
| 409 | `EMAIL_ALREADY_EXISTS`, `COLLECTION_NAME_TAKEN`, `TOPIC_LIMIT`, `JOB_NOT_FAILED` | Conflicts with the current state |
| 410 | `CURSOR_EXPIRED` | The feed session is gone; start again without a cursor |
| 413, 415 | `BODY_TOO_LARGE`, `UNSUPPORTED_MEDIA_TYPE` | Body too big, or not JSON |
| 429 | `RATE_LIMITED` | Wait `Retry-After` seconds |
| 503 | `WIKIPEDIA_UNAVAILABLE` | Wikipedia is down or has asked us to slow down; see `Retry-After` |
| 500 | `INTERNAL_ERROR` | A bug |

**Pagination.** Lists take `count` and `cursor` and return `nextCursor` and `hasMore`. Cursors are opaque. `count` is clamped to
1..30; a value that is not an integer is a 400.

## Accounts

### `GET /api/me`

Public. Never an error when signed out.

```json
{ "authenticated": true, "user": { "id": "…", "email": "reader@example.com", "role": "user", "hasOnboarding": true } }
```

Signed out: `{ "authenticated": false, "user": null }`. `hasOnboarding` is true when the reader follows at least one topic.

### `GET /api/auth/registration`

Public. `{ "mode": "open" | "invite" | "closed" }`. Use it to decide whether to show an invite field.

### `POST /api/auth/register`

```json
{ "email": "reader@example.com", "password": "at least 8 characters", "inviteCode": "ABCDE-FGH12-…" }
```

`inviteCode` is needed only in `invite` mode; case, spaces and dashes are ignored. Returns `{ "success": true }` and signs in.
Limited to 10 tries an hour per client. Addresses in `ADMIN_EMAILS` always get `409`, in every mode.

### `POST /api/auth/login`

`{ "email", "password" }` returns `{ "success": true }`. Failed tries are limited per client and account (5 in 15 minutes), per
client (20 in 15 minutes) and per account (50 an hour). A browser that has signed in to the account before has its own limit
(10 in 15 minutes), so attacks from elsewhere do not lock it out.

### `POST /api/auth/logout`

Always `{ "success": true }`.

## Topics and preferences

### Topic keys

A topic is chosen with a string:

| Form | Meaning |
|---|---|
| `starter:physics` | One of the 30 curated topics |
| `category:Roman law` | A Wikipedia category and its subcategories, two levels down. `Category:roman_law` also works |
| `search:black holes` | A Wikipedia text search |
| `black holes` | Plain text. Selects a starter topic with exactly that name, otherwise a text search |

Send the `key` of a suggestion back unchanged. Names are 2-100 characters.

### `GET /api/topics/starter`

```json
{ "topics": [{ "key": "starter:physics", "label": "Physics", "group": "Science", "articleCount": 21115 }] }
```

Groups are `Science`, `Technology`, `Society`, `Culture` and `Life`. `articleCount` is null until the topic is first fetched.

### `GET /api/topics/search?q=roman law`

`q` is 2-100 characters. Limited to 30 a minute per reader. Results are cached for a day.

```json
{
  "partial": false,
  "suggestions": [
    { "key": "category:Roman law", "label": "Roman law", "type": "category", "articleCount": 290, "subcategoryCount": 14 },
    { "key": "search:roman law", "label": "roman law", "type": "search", "articleCount": 96410, "subcategoryCount": null }
  ]
}
```

`type` is `starter`, `category` or `search`. For a category, `articleCount` counts its direct pages only. If Wikipedia cannot
answer, the status is still 200 with `partial: true` and only the matching starter topics.

### `GET /api/preferences`

```json
{
  "surprise": 0.15,
  "limits": { "minTopics": 1, "maxTopics": 20 },
  "topics": [{
    "id": "…", "key": "category:Roman law", "label": "Roman law", "starter": false, "weight": 1,
    "status": "filling", "articleCount": 19, "targetCount": 60, "nextAttemptAt": null
  }]
}
```

`weight` starts at 1 and moves between 0.2 and 2 with feedback.

| `status` | Meaning |
|---|---|
| `queued` | Waiting to fetch the first articles |
| `filling` | Fetching; `articleCount` of `targetCount` so far |
| `retrying` | Wikipedia failed or asked us to wait; next try at `nextAttemptAt` |
| `ready` | Has articles, nothing in progress |
| `empty` | Wikipedia has no usable articles for it |
| `failed` | Gave up after repeated errors. The feed tries again after an hour |

Every write below returns this same object. Choosing a topic only queues work, so writes never wait for Wikipedia. Changes
are limited to 60 an hour.

| Request | Body | Effect |
|---|---|---|
| `PATCH /api/preferences` | `{ "surprise": 0.3 }` | Sets surprise, 0 to 1 |
| `PUT /api/preferences/topics` | `{ "topics": ["starter:physics", …] }` | Replaces all topics (1-20). Topics that stay keep their weight |
| `POST /api/preferences/topics` | `{ "topic": "black holes" }` | Adds one |
| `DELETE /api/preferences/topics/:id` | none | Removes one by `id`. The last one may be removed |
| `POST /api/preferences/onboarding` | `{ "topics": […] }` | Like `PUT`, but asks for 3-10 |

`surprise` is the chance that each card comes from outside the reader's topics. At 0 a reader with topics only gets those topics.

## Feed

### `GET /api/feed?count=10&cursor=…`

`count` defaults to 10. Leave out `cursor` to start a new feed.

```json
{
  "items": [{ "id": "25202", "title": "Quantum mechanics", "…": "…", "why": { "…": "…" } }],
  "nextCursor": "WyI…",
  "hasMore": true,
  "status": { "filling": true, "topics": [{ "…": "as in /api/preferences" }] }
}
```

- A feed is an append-only ranked list. A cursor always returns the same cards, however many articles arrive meanwhile. New
  articles join further down.
- **Fetching never marks anything as seen.** Unread cards come back in the next new feed. Viewed, liked, saved and dismissed
  ones do not.
- `nextCursor` is always present. When `hasMore` is false, keep it: the same cursor returns more once more has arrived. If
  `status.filling` is true, poll every few seconds.
- A page can hold fewer than `count` items while `hasMore` is true, because cards dismissed since are left out. Rely on `hasMore`.
- Feeds last 7 days from last use, and each reader keeps the 10 most recent. After that a cursor returns `410`.

### `GET /api/feed/status`

Just the `status` object, for a "filling your feed" indicator that does not load cards.

### `POST /api/feed/events`

Reports what the reader did. Send 1-50 events.

```json
{ "events": [
  { "articleId": "25202", "type": "viewed", "visibleMs": 1200 },
  { "articleId": "25202", "type": "dwell", "visibleMs": 14500 },
  { "articleId": "25202", "type": "opened" }
] }
```

| `type` | Send when |
|---|---|
| `viewed` | At least half the card has been on screen for a second. `visibleMs` must be 1000 or more. Marks it as seen |
| `dwell` | The card leaves the screen or the page is hidden. `visibleMs` is the total time visible so far, not the time since load |
| `opened` | The reader follows the link to Wikipedia. Also marks it as seen |

Returns `{ "accepted": 3, "unknownArticleIds": [] }`. Events are safe to repeat: the longest dwell counts, up to 60 seconds
for ranking. For a card taller than the window, treat covering half the window as half visible.
`frontend/visibility.js` does all of this.

## Article object

```json
{
  "id": "25202",
  "title": "Quantum mechanics",
  "summary": "Quantum mechanics is …",
  "url": "https://en.wikipedia.org/wiki/Quantum_mechanics",
  "textLicense": { "name": "CC BY-SA 4.0", "url": "https://creativecommons.org/licenses/by-sa/4.0/" },
  "image": {
    "url": "https://thumb.wikimedia.org/…", "width": 500, "height": 375,
    "license": "CC BY-SA 4.0", "licenseUrl": "https://creativecommons.org/licenses/by-sa/4.0",
    "artist": "PoorLeno", "credit": "Own work", "sourceUrl": "https://commons.wikimedia.org/wiki/File:…"
  },
  "categories": ["quantum mechanics"],
  "collections": ["Staff picks"],
  "popularity": { "percentile": 96.15, "monthlyViews": 51221, "checkedAt": "2026-12-25T18:20:00.000000Z" },
  "addedAt": "2026-12-25T18:18:32.000000Z",
  "state": { "viewed": false, "opened": false, "liked": false, "saved": false, "dismissed": false }
}
```

- `image` is null when there is none or its licence is unknown. In an image, `width`, `height`, `licenseUrl`, `artist`, `credit`
  and `sourceUrl` can each be null. Show the credit and licence wherever the image appears.
- `categories` holds up to five lower-case Wikipedia categories. `collections` names the published collections it is in.
- `monthlyViews` is reader views over the trailing 30 days, checked every 30 days.

**What `popularity.percentile` means.** It ranks `monthlyViews` from 0 (least read) to 100 among the articles *in this library*
that can appear in feeds and have view data. Ties share the midpoint. It is not a rank across all of Wikipedia: the library
leans towards well-known articles, so a low value means "obscure for NerdScroll". Articles without view data are left out of the
ranking and get `null`, as does everything until 20 articles have data. For a "rare find" badge, use something like
`percentile !== null && percentile <= 10`, and never treat null as rare.

## The `why` object

This is the ranking function's own output for the card, saved when the card was ranked.

```json
{
  "pick": "topic",
  "surprise": false,
  "surpriseSetting": 0.15,
  "score": 0.6981,
  "topics": [{ "id": "…", "label": "Physics", "weight": 1, "match": "source" }],
  "interests": [{ "label": "nobel laureates in physics", "weight": 1.5 }],
  "popularity": { "percentile": 96.15, "monthlyViews": 51221 },
  "freshness": { "value": 0.9999, "addedAt": "2026-12-25T18:18:32.000000Z" },
  "components": [
    { "name": "topic", "value": 1, "weight": 0.45, "contribution": 0.45 }
  ]
}
```

| `pick` | Meaning |
|---|---|
| `topic` | Matches a chosen topic |
| `surprise` | Drawn by the surprise setting from outside the reader's topics |
| `library` | Nothing from the reader's topics was available, or they have none |

`score` is exactly the sum of `components[].contribution`, and each contribution is `value × weight`. Compare scores only between
cards with the same kind of `pick`.

| Component | `topic` weight | `surprise`, `library` weight | Value |
|---|---|---|---|
| `topic` | 0.45 | – | Weight of the best matching topic, relative to the reader's strongest |
| `interests` | 0.2 | 0.1 | Learned liking for its Wikipedia categories, -1 to 1 |
| `keywords` | 0.1 | – | Learned liking for its keywords, -1 to 1 |
| `quality` | 0.1 | 0.2 | Summary length and whether it has an image |
| `freshness` | 0.1 | 0.1 | Halves every 14 days since the article joined the library |
| `popularity` | 0.05 | – | Percentile / 100, or 0.5 when unknown |
| `obscurity` | – | 0.4 | 1 minus popularity |
| `variety` | – | 0.2 | A random draw that is fixed for this feed |
| `repetition` | -0.25 | – | Share of the last eight topic cards with the same main topic |

`topics[].match` is `source` when the article was fetched for the topic, or `category` when one of its Wikipedia categories has
the topic's name. `interests` lists the five strongest matches, and negative weights are dislikes.

**Learning.** Each article adds one signal based on its current state: like +1.5, save +1, open +0.75, and up to +0.5 for a minute
of dwell. A dismissal replaces all of these with -2 for `not_interested` or -0.5 for the other reasons. Repeating an action
changes nothing, and undoing it takes the signal back.

## Article actions, saved list and history

All are safe to repeat and return `{ "articleId": "25202", "state": { … } }`.

| Request | Effect |
|---|---|
| `PUT` / `DELETE /api/articles/:id/like` | Like or unlike. Liking clears a dismissal |
| `PUT` / `DELETE /api/articles/:id/save` | Save or unsave |
| `PUT /api/articles/:id/dismiss` | "Not for me". Optional body `{ "reason": "…" }`. Clears a like |
| `DELETE /api/articles/:id/dismiss` | Undoes a dismissal |

`reason` is `not_interested` (the default), `already_know`, `low_quality` or `other`.

An article that this reader's feed could not show, and never has, returns `404`.

### `GET /api/me/saved` and `GET /api/me/history`

`count` defaults to 20. Newest first. Items are article objects plus `savedAt` or `viewedAt`. History uses the latest view.
`nextCursor` is null on the last page.

```json
{ "items": [{ "id": "25202", "savedAt": "2026-12-25T18:30:00.000000Z", "…": "…" }], "nextCursor": null, "hasMore": false }
```

## Analytics

`GET /api/analytics/me/summary` returns the reader's own strongest `topInterests` and `keywordSignals`, a `summary` of
`impressions`, `clicks` and `likes`, and their 20 latest `recentRecommendations`. An impression is a card that was viewed, opened
or liked, not one that was only served.

## Admin

All need an admin account.

| Request | Body | Returns |
|---|---|---|
| `GET /api/admin/collections` | | `{ collections: [{ id, name, description, active, item_count }] }` |
| `POST /api/admin/collections` | `{ name, description? }` | `201 { collection }` |
| `POST /api/admin/collections/:id/publish` | `{ active: true }` | `{ collection: { id, active } }` |
| `POST /api/admin/collections/:id/items` | `{ seedType, seedValue }` | `202 { job }` |
| `GET /api/admin/jobs` | | `{ counts, jobs }`, active first, up to 100 |
| `GET /api/admin/jobs/:id` | | `{ job }` |
| `POST /api/admin/jobs/:id/retry` | | `{ job }`, failed jobs only |
| `GET /api/admin/invites` | | `{ invites: [{ id, note, createdAt, expiresAt, status }] }` |
| `POST /api/admin/invites` | `{ expiresInDays?, note? }` | `201 { invite: { id, code, note, expiresAt } }` |
| `DELETE /api/admin/invites/:id` | | `{ success: true }`, unused invites only |
| `GET /api/analytics/admin/overview` | | Totals: `funnel`, `inventory`, `collections`. No per-reader data |

`seedType` is `article` (title or Wikipedia URL) or `category` (with or without `Category:`). The seed is checked with Wikipedia
first, then fetched by a job. Poll the job until `status` is `done` or `failed`:

```json
{ "job": {
  "id": "…", "type": "ingest_collection_category", "status": "queued", "attempts": 0,
  "result": { "linked": 30, "skipped": 2, "exhausted": false },
  "error": null, "nextAttemptAt": "…", "createdAt": "…", "updatedAt": "…"
} }
```

Adding the same category again loads the next articles in it, never duplicates.

An invite `code` is shown once and stored only as a hash. It works for one registration. `expiresInDays` is 1-30, 7 by default.
`status` is `active`, `used`, `revoked` or `expired`.

## Health

`GET /api/health` is public and makes no outside call.

```json
{
  "status": "ok", "database": true, "redis": true,
  "jobs": { "queued": 0, "running": 0, "failed": 0 },
  "wikimedia": { "paused": false, "requestsLastMinute": 4 },
  "uptimeSeconds": 144
}
```

`degraded` means Redis is down: everything works, but topic searches are not cached. A broken database is `error` with status 503.

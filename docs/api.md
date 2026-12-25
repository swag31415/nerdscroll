# NerdScroll API

JSON over HTTP under `/api`, on the same origin as the frontend.

- [Conventions](#conventions)
- [Accounts](#accounts)
- [Topics](#topics)
- [Decks](#decks)
- [Feed](#feed)
- [Article object](#article-object)
- [The `why` object](#the-why-object)
- [Article actions](#article-actions)
- [Reader](#reader)
- [Saved list, history and offline](#saved-list-history-and-offline)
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
fields are always `http` or `https`. The only HTML is `sections[].html` in the [reader](#reader), which is sanitised.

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
| 403 | `WRONG_PASSWORD`, `RESET_INVALID` | The current password or reset link is not right |
| 403 | `CROSS_ORIGIN` | Write from another origin |
| 404 | `ARTICLE_NOT_FOUND`, `CATEGORY_NOT_FOUND`, `TOPIC_NOT_FOUND`, `COLLECTION_NOT_FOUND`, `JOB_NOT_FOUND`, `INVITE_NOT_FOUND`, `MUTE_NOT_FOUND`, `MEMBER_NOT_FOUND`, `NOT_FOUND` | No such thing, or not available to this reader |
| 409 | `EMAIL_ALREADY_EXISTS`, `COLLECTION_NAME_TAKEN`, `TOPIC_LIMIT`, `JOB_NOT_FAILED`, `ALREADY_READ`, `ALREADY_DEALT`, `ALREADY_DISMISSED`, `QUEUE_FULL`, `LAST_ADMIN` | Conflicts with the current state |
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
{ "authenticated": true, "user": { "id": "…", "email": "reader@example.com", "name": "Ada", "role": "user", "createdAt": "…", "hasOnboarding": true } }
```

Signed out: `{ "authenticated": false, "user": null }`. `name` is null if not given. `hasOnboarding` is true when the reader follows at least one topic.

### `GET /api/auth/registration`

Public. `{ "mode": "open" | "invite" | "closed" }`. `open` by default. Use it to decide whether to show sign-up and an
invite field.

### `POST /api/auth/register`

```json
{ "name": "Ada", "email": "reader@example.com", "password": "at least 8 characters", "inviteCode": "ABCDE-FGH12-…" }
```

`name` is optional: plain text, at most 60 characters, seen only by the member and admins. The only password rule is 8-1024
characters. An address already in use is `409 EMAIL_ALREADY_EXISTS`.

`inviteCode` is required only in `invite` mode. In `open` mode a valid code is used up and a wrong one is ignored. Case, spaces and
dashes do not matter. Returns `{ "success": true }` and signs in.

Limits (`429`): 10 tries an hour and 10 new accounts a day per client address, and 200 new accounts a day for the whole site. A valid
invite skips the site-wide limit. Addresses in `ADMIN_EMAILS` always get `409`, in every mode.

### `POST /api/auth/login`

`{ "email", "password" }` returns `{ "success": true }`. Failed tries are limited per client and account (5 in 15 minutes), per
client (20 in 15 minutes) and per account (50 an hour). A browser that has signed in to the account before has its own limit
(10 in 15 minutes), so attacks from elsewhere do not lock it out.

### `POST /api/auth/logout`

Always `{ "success": true }`.

### Managing the account

| Request | Body | Effect |
|---|---|---|
| `PATCH /api/me` | `{ name }` | Changes the name, or clears it with `""`. Returns `{ user }` |
| `PUT /api/me/password` | `{ currentPassword, newPassword }` | Changes the password. Every other sign-in and remembered device ends; this one stays |
| `POST /api/me/sign-out-everywhere` | | Ends every sign-in, this one too |
| `POST /api/me/reset-learning` | | Returns `{ learningSince }`. Earlier saves, reads and dismissals stop shaping the score, learned topics and `nicheFloor`. Saves, history, decks and mutes stay |
| `GET /api/me/export` | | Everything stored about the reader, as a JSON download. 10 an hour |
| `DELETE /api/me` | `{ password }` | Deletes the account, its history, its own topics and articles only it had. No undo |
| `POST /api/auth/reset` | `{ token, newPassword }` | Sets a password from a reset link and ends every sign-in. Public. Does not sign in |

A wrong current password is `403 WRONG_PASSWORD`, limited to 5 in 15 minutes. The only admin account cannot be deleted
(`409 LAST_ADMIN`). Existing backups keep a deleted account until they are pruned.

**Reset links.** The app cannot send email. An admin makes a link (see [Admin](#admin)) and passes it on. It looks like
`/#reset=TOKEN`, works once within 24 hours, and a newer link replaces it. The token sits after `#` so it stays out of server logs.
The page reads it and calls `POST /api/auth/reset`.

## Topics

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

## Decks

A deck is a topic the reader follows, with their own name and weight for it.

### `GET /api/decks`

```json
{
  "wildRate": 0.2,
  "decks": [{
    "id": "…", "key": "category:Roman law", "label": "Roman law", "starter": false,
    "weight": 1.5, "sharePercent": 48, "mutedUntil": null,
    "status": "filling", "articleCount": 19, "targetCount": 60, "unreadCount": 12, "savedCount": 2, "nextAttemptAt": null
  }],
  "mutes": [{ "id": "…", "deckId": "…", "label": "Physics", "until": "2027-01-01T12:00:00.000000Z" }],
  "nicheFloor": { "minMonthlyViews": 80, "until": "…", "because": [{ "articleId": "…", "title": "…" }] },
  "limits": { "maxDecks": 20, "weight": { "min": 0.25, "max": 3, "step": 1.5 } }
}
```

- `sharePercent` is the deck's real share of the feed: its weight over the total weight of decks that have unread cards and are
  not muted, times what wild cards leave over. It is 0 while a deck is muted or has nothing to deal.
- `mutes` also lists things that are not the reader's decks: a wild card's topic (`deckId` set), or a category (`deckId` null).
- `nicheFloor` is null unless "too niche" is in force. To end it early, undo the dismissals in `because`.

| `status` | Meaning |
|---|---|
| `queued` | Waiting to fetch the first articles |
| `filling` | Fetching; `articleCount` of `targetCount` so far |
| `retrying` | Wikipedia failed or asked us to wait; next try at `nextAttemptAt` |
| `ready` | Has articles, nothing in progress |
| `empty` | Wikipedia has no usable articles for it |
| `failed` | Gave up after repeated errors. The feed tries again after an hour |

Every write returns this same object. Adding a deck only queues work, so writes never wait for Wikipedia. Adding is limited to 60 an
hour, together with the preference routes below.

| Request | Body | Effect |
|---|---|---|
| `POST /api/decks` | `{ key, label?, weight? }` | Follows a [topic key](#topic-keys) |
| `PATCH /api/decks/:id` | `{ adjust: "more" }` or `"fewer"` | "More like this", "Fewer Physics": weight × or ÷ 1.5, within the limits |
| `PATCH /api/decks/:id` | `{ weight?, label? }` | Sets them directly. An empty label restores the topic's own name |
| `DELETE /api/decks/:id` | | Stops following it |
| `PUT /api/decks/:id/mute` | `{ days? }` | Mutes for 1-90 days, 7 by default |
| `DELETE /api/decks/:id/mute` | | Unmutes |
| `POST /api/decks/mutes` | `{ key, days? }` | Mutes a learned topic (`category:…`), or one of the reader's decks by key. 409 `MUTE_LIMIT` at 100 |
| `DELETE /api/decks/mutes/:id` | | Ends any entry in `mutes` |

For "more like this" on a card, use `why.deal.deck`. If the card was a wild card, `POST` that deck's `key` instead: the reader does
not follow it yet.

### `GET /api/decks/learned`

Topics the reader keeps returning to but has no deck for. "Make this a deck" is `POST /api/decks` with the `key`.

```json
{ "topics": [{
  "key": "category:Ancient Greek astronomers", "label": "Ancient Greek astronomers", "strength": 4.5, "articleCount": 2,
  "evidence": [{ "type": "saved", "articleId": "13600", "title": "Hipparchus", "at": "…", "points": 3 }]
}] }
```

They are Wikipedia categories shared by at least two articles the reader saved or read. Hidden, maintenance and over-specific
categories (births, alumni, years, long names) are left out, and so are muted ones.

### Preferences

`GET /api/preferences` returns `{ wildRate, topics, limits }`, where `topics` are the deck objects above.

| Request | Body | Effect |
|---|---|---|
| `PATCH /api/preferences` | `{ "wildRate": 0.3 }` | Sets the wild card rate, 0 to 1. The default is 0.2 |
| `POST /api/preferences/onboarding` | `{ "topics": ["starter:physics", …] }` | Replaces all decks, asking for 3-10 |
| `PUT /api/preferences/topics` | `{ "topics": […] }` | Replaces all decks (1-20). Ones that stay keep their name and weight |
| `POST /api/preferences/topics`, `DELETE /api/preferences/topics/:id` | `{ "topic": "…" }` | Older forms of adding and removing a deck |

## Feed

### `GET /api/feed?count=10&cursor=…`

`count` defaults to 10. Leave out `cursor` to start a new feed.

```json
{
  "items": [{ "id": "25202", "title": "Quantum mechanics", "…": "…", "why": { "…": "…" } }],
  "moments": [],
  "nextCursor": "WyI…",
  "hasMore": true,
  "status": { "filling": true, "topics": [{ "…": "deck objects, as in /api/decks" }] }
}
```

- A feed is an append-only list of dealt cards. A cursor always returns the same cards and moments, however much arrives meanwhile.
- Cards are dealt only when a page asks for them. Mutes, weights and queued cards therefore apply from the next page.
- **Fetching never marks anything as seen.** Unread cards can come back in the next new feed. Viewed, liked, saved, dismissed and
  read ones do not.
- `nextCursor` is always present. When `hasMore` is false, keep it: the same cursor returns more once more has arrived. If
  `status.filling` is true, poll every few seconds.
- A page can hold fewer than `count` items while `hasMore` is true, because cards dismissed since are left out. Rely on `hasMore`.
- Feeds last 7 days from last use, and each reader keeps the 10 most recent. After that a cursor returns `410`.

### Moments

Show each one after the card `afterArticleId`, or at the top of the page when it is null.

```json
{ "type": "recap", "afterArticleId": "…",
  "topic": { "type": "category", "label": "Ancient Greek astronomers", "key": "category:Ancient Greek astronomers" },
  "reads": [{ "articleId": "13600", "title": "Hipparchus", "readMs": 184000 }],
  "goDeeper": { "…": "an unread article object, or null" } }

{ "type": "resurface", "afterArticleId": "…", "savedAt": "…", "article": { "…": "article object" } }
```

- **recap** can follow every 20th card. It names the category (`topic.type` is `category`), or failing that the deck (`deck`), that
  the most of the last day's reads share. It needs at least two such reads, so there is often none.
- **resurface** can follow the 10th, 30th, 50th card and so on: a card saved more than 14 days ago and still unread. The same card
  waits another 14 days before it returns.

### Add as next card

| Request | Effect |
|---|---|
| `PUT /api/articles/:id/queue` | `{ queued: true, article }`. The card is dealt first on the next page |
| `DELETE /api/articles/:id/queue` | Undo. `{ queued: false }` |
| `GET /api/feed/queue` | `{ items }`, up to 50 |

It affects the next page fetched, not cards the client already holds. A card leaves the queue when it is viewed, read or dismissed.
Refused with `409` when already read, dismissed, or in the current feed.

### `GET /api/feed/status`

The `status` object alone, for a "filling your feed" indicator that does not load cards.

### `POST /api/feed/events`

Reports what the reader did. Send 1-50 events.

```json
{ "events": [
  { "articleId": "25202", "type": "viewed", "visibleMs": 1200 },
  { "articleId": "25202", "type": "read", "readId": "a-new-uuid-per-opening", "activeMs": 45000 },
  { "articleId": "25202", "type": "opened" }
] }
```

| `type` | Send when |
|---|---|
| `viewed` | At least half the card has been on screen for a second. `visibleMs` must be 1000 or more. Marks it as seen, nothing else |
| `read` | Every 10 seconds or so in the in-app reader, and when it closes. `activeMs` is the active time in this opening so far. `readId` is 8-64 characters, new for each opening |
| `opened` | The reader follows the link to Wikipedia. Marks it as seen |

Returns `{ "accepted": 3, "unknownArticleIds": [] }`. Events are safe to repeat: the longest time per `readId` counts. Pause the
timer while the tab is hidden or the reader is idle. An article counts as read once its openings add up to 30 seconds.
`frontend/visibility.js` handles `viewed`.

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
  "categories": ["Quantum mechanics"],
  "collections": ["Staff picks"],
  "grade": "GA",
  "readMinutes": 38,
  "popularity": { "percentile": 98, "monthlyViews": 51221, "checkedAt": "2026-12-25T18:20:00.000000Z" },
  "addedAt": "2026-12-25T18:18:32.000000Z",
  "state": { "viewed": false, "opened": false, "liked": false, "saved": false, "dismissed": false, "read": false, "readMs": 0 }
}
```

- `image` is null when there is none or its licence is unknown. In an image, `width`, `height`, `licenseUrl`, `artist`, `credit`
  and `sourceUrl` can each be null. Show the credit and licence wherever the image appears.
- `grade` is Wikipedia's own rating: `FA`, `FL`, `GA`, `A`, `B`, `C`, `List`, `Start`, `Stub`, or null when unrated.
- `readMinutes` is an estimate from the length of the article's source, or null when unknown. The reader's own figure counts words, so the
  two differ.
- `categories` holds up to five Wikipedia categories. `collections` names the published collections it is in.
- `monthlyViews` is reader views over the trailing 30 days, checked every 30 days.

**What `popularity.percentile` means.** The share of all English Wikipedia articles with fewer monthly views, 0 to 99. It uses fixed
thresholds from a random sample of articles (1,000 articles on 2026-12-25; see `backend/src/services/popularity.ts`), so treat it
as good to a few points. Most of Wikipedia is read very little, so well-known subjects are nearly all above 90. It is null when
Wikimedia has no view data. **It is for display only and never part of the score.**

## The `why` object

This is the dealer's own record for the card, saved when the card was dealt.

```json
{
  "deal": { "kind": "deck", "deck": { "id": "…", "key": "starter:space", "label": "Space" }, "sharePercent": 40, "wildRate": 0.2 },
  "score": 48,
  "terms": [
    { "key": "deck", "label": "From your Space deck", "value": 30, "evidence": { "deckId": "…", "deckKey": "starter:space", "weight": 1, "match": "source" } },
    { "key": "interest", "label": "Learned interest: Ancient Greek astronomers", "value": 5, "evidence": {
      "categories": ["Ancient Greek astronomers"], "signalCount": 1,
      "signals": [{ "type": "read", "articleId": "13600", "title": "Hipparchus", "at": "2026-11-03T18:02:11.000000Z", "points": 1.56, "readMs": 180000 }]
    } },
    { "key": "quality", "label": "Wikipedia Good Article", "value": 8, "evidence": { "grade": "GA" } },
    { "key": "freshness", "label": "New this week", "value": 5, "evidence": { "addedAt": "…" } }
  ]
}
```

`score` is exactly the sum of `terms[].value`. Values are whole numbers and nothing is scaled. A term is listed only when it applies.

| `key` | Value | Evidence |
|---|---|---|
| `deck` | 30 × deck weight, once per deck it matches | `match` is `source` (fetched for the deck) or `category` (shares its name) |
| `interest` | 0 to 25, flattening out as signals add up | Up to three saves, reads or likes that share a category |
| `quality` | 12 for Featured, 8 for Good | `grade` |
| `freshness` | 5 | Joined the library in the last 7 days. Dealt cards are always unseen |
| `passed` | -5 per similar card, down to -20 | Cards passed on without a reason in the last 30 days that share a category |

**The score does not decide everything, and the UI should not say it does.** Decks take turns by weight, so `sharePercent` holds.
The score decides which card a deck puts down when its turn comes. Ties are broken at random.

| `deal.kind` | Meaning | `deck` |
|---|---|---|
| `deck` | One of the reader's decks took its turn | That deck |
| `wild` | A wild card, or the reader's decks ran out | The starter deck it came from |
| `queued` | The reader added it as their next card | null |
| `library` | The reader has no decks, or nothing else was left | A starter deck, or null for a published collection |

Wild cards come only from the 30 starter decks that the reader does not follow, each equally likely. At a rate of 0, a reader with
decks gets nothing else. Articles that another member's own topics brought in are never dealt to anyone else.

**Learning.** Interests are worked out from the reader's current saves and reads each time, so undoing something removes its whole
effect. A save is worth 3 points. A read is worth 1 at 30 seconds, rising to 2 at five minutes. A like is worth 2, for the current UI.
Views, scrolling past and following the link to Wikipedia are worth nothing.

## Article actions

All are safe to repeat and return `{ "articleId": "25202", "state": { … } }`.

| Request | Effect |
|---|---|
| `PUT` / `DELETE /api/articles/:id/save` | Save or unsave |
| `PUT /api/articles/:id/dismiss` | "Not for me". Optional body `{ "reason": "…" }`. Also returns `mutes` |
| `DELETE /api/articles/:id/dismiss` | Undoes it and everything it caused. Also returns `mutes` |
| `PUT` / `DELETE /api/articles/:id/like` | Like or unlike. For the current UI |

| `reason` | Effect, besides hiding the card |
|---|---|
| `topic_now` | Mutes the deck that dealt it for 7 days, or its main category if no deck did |
| `known` | None |
| `too_niche` | For 30 days, hides articles read less than twice as much as this one, up to the 90th percentile |
| `poor_article` | None |
| left out | Similar cards lose points for 30 days (the `passed` term) |

An article that this reader's feed could not show, and never has, returns `404`.

## Reader

| Request | Use |
|---|---|
| `GET /api/articles/:id/reader` | Open a card |
| `GET /api/reader?title=Marie Curie` | Follow a link inside an article. Redirects are followed. The article can then be saved, queued and so on |

```json
{
  "article": { "…": "article object" },
  "revisionId": 1390776517, "words": 7877, "readMinutes": 34,
  "images": [{ "url": "…", "width": 250, "height": 162, "caption": "…", "license": "CC BY-SA 4.0", "licenseUrl": "…", "artist": "…", "credit": "…", "sourceUrl": "…" }],
  "sections": [{ "level": 1, "title": "", "html": "<p>…</p>" }, { "level": 2, "title": "Life and work", "html": "…" }]
}
```

- The first section is the lead: `level` 1, no title. `level` is the heading level. `title` is plain text and is not in the `html`.
  A section can have empty `html` when it only introduces subsections.
- `html` is safe for `innerHTML`. Tags and attributes come from an allowlist, with no scripts, styles, ids or event handlers.
- Links to articles look like `<a href="#article/Marie%20Curie" data-title="Marie Curie">`. Open `data-title` with the title route.
  Other links open in a new tab.
- Info boxes, navigation, hatnotes, references and galleries are left out. Tables, quotes and formulas (MathML) are kept.
- Figures already carry their credit and licence. Pictures with no known free licence are left out. `images` repeats them as data.
- `readMinutes` assumes 230 words a minute.
- Show `article.textLicense` and link `article.url`: the licence requires both.

Text is cached for a day. Fetching is limited to 30 articles a minute per reader. Without `WIKIMEDIA_CONTACT` the whole server gets
8 Wikipedia requests a minute, so opening several new articles quickly returns `503`.

## Saved list, history and offline

### `GET /api/me/saved`

| Query | Meaning |
|---|---|
| `sort` | `newest` (default), `quality` (best Wikipedia rating first) or `deck` (by deck name) |
| `q` | Text to find in titles and summaries, up to 100 characters |
| `deck` | A deck `id` |
| `count`, `cursor` | 20 by default. Keep the other parameters the same while paging |

`total` counts every match for `q` and `deck`, not just this page. Items are article objects plus `savedAt` and `decks: [{ id, label }]`. `nextCursor` is null on the last page.

`POST /api/me/saved/remove` with `{ "articleIds": [1-200 ids] }` unsaves them and returns `{ "removed": [ids that were saved] }`.

### `GET /api/me/history`

Seen cards, latest first, as article objects plus:

- `viewedAt`
- `kind` and `deck: { id, label }`, as in `why.deal`. Both are null if it was never dealt as a card
- `dismissReason`: null when not dismissed, `""` when dismissed without a reason

### `GET /api/me/stats?since=2026-12-25T00:00:00-05:00`

`{ "seen": 14, "saved": 3, "read": 2 }`: articles first seen, saved and still saved, and first read since then. Send the reader's own midnight,
URL-encoded.

### `GET /api/feed/offline?count=50`

The last cards dealt to this reader, newest first, up to 50, for a service worker to keep:
`{ textLicense, cards: [{ id, title, summary, url, image, grade, saved, read, deck, kind }] }`. Responses say `no-store`, which a
service worker's own `cache.put` ignores. Clear that cache on sign-out: it is one reader's data.

## Analytics

`GET /api/analytics/me/summary` returns the reader's own strongest `topInterests`, a `summary` of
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
| `GET /api/admin/status` | | Library health, below |
| `GET /api/admin/members` | | `{ members: [{ id, email, name, role, createdAt }] }` |
| `POST /api/admin/members/:id/reset-link` | | `201 { resetLink: { path, expiresAt } }`. Put the site address in front of `path` |
| `GET /api/admin/invites` | | `{ invites: [{ id, note, createdAt, expiresAt, usedAt, status }] }` |
| `POST /api/admin/invites` | `{ expiresInDays?, note? }` | `201 { invite: { id, code, note, expiresAt } }` |
| `DELETE /api/admin/invites/:id` | | `{ success: true }`, unused invites only |
| `GET /api/analytics/admin/overview` | | Totals: `funnel`, `inventory`, `collections`. No per-reader data |

`seedType` is `article` (title or Wikipedia URL) or `category` (with or without `Category:`). The seed is checked with Wikipedia
first, then fetched by a job. Poll the job until `status` is `done` or `failed`:

```json
{ "job": {
  "id": "…", "type": "ingest_collection_category", "status": "queued", "attempts": 0,
  "result": { "linked": 30, "skipped": { "stub": 2 }, "exhausted": false },
  "error": null, "nextAttemptAt": "…", "createdAt": "…", "updatedAt": "…"
} }
```

Adding the same category again loads the next articles in it, never duplicates.

An invite `code` is shown once and stored only as a hash. It works for one registration. `expiresInDays` is 1-30, 14 by default.
`status` is `active`, `used`, `revoked` or `expired`.

### `GET /api/admin/status`

```json
{
  "restock": {
    "jobs": { "queued": 3, "running": 1, "failed": 0 },
    "starterDecks": [{ "key": "starter:physics", "label": "Physics", "status": "ready", "done": 24, "total": 24, "skipped": { "stub": 5, "no_summary": 1 } }],
    "memberDecks": { "decks": 7, "statuses": { "ready": 6, "filling": 1 }, "done": 402, "total": 431, "skipped": { "stub": 88 } }
  },
  "wikimedia": { "paused": false, "requestsLastMinute": 4, "requestsPerMinute": 120, "contactConfigured": true, "pausedUntil": null, "lastLimitedAt": null },
  "backups": { "enabled": true, "lastBackupAt": "…" },
  "articles": 1840,
  "memberCount": 4
}
```

`articles` counts what can appear in feeds. `skipped` is a running total since the deck began, not a recent count. Skip reasons are `stub`, `no_summary`, `disambiguation` and `missing`. Members' own decks are one total on purpose: with a few
members, a row per deck would hint at who reads what.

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

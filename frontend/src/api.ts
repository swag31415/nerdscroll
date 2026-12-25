/** The HTTP contract is docs/api.md. Text from the API is plain text; JSX escapes it. */

export type User = { id: string; email: string; role: 'user' | 'admin'; hasOnboarding: boolean; name: string | null; createdAt: string };

export type Photo = {
  url: string; width: number | null; height: number | null; license: string; licenseUrl: string | null;
  artist: string | null; credit: string | null; sourceUrl: string | null;
};
export type ArticleState = { viewed: boolean; opened: boolean; liked: boolean; saved: boolean; dismissed: boolean; read: boolean; readMs: number };
export type Article = {
  id: string; title: string; summary: string; url: string; textLicense: { name: string; url: string }; image: Photo | null;
  categories: string[]; collections: string[]; grade: string | null; readMinutes?: number | null;
  popularity: { percentile: number | null; monthlyViews: number | null }; addedAt: string; state: ArticleState;
};

export type Signal = { type: 'saved' | 'read' | 'liked'; articleId: string; title: string; at: string; points: number; readMs?: number };
export type Term =
  | { key: 'deck'; label: string; value: number; evidence: { deckId: string; deckKey: string; weight: number; match: 'source' | 'category' } }
  | { key: 'interest'; label: string; value: number; evidence: { categories: string[]; signalCount: number; signals: Signal[] } }
  | { key: 'quality'; label: string; value: number; evidence: { grade: string } }
  | { key: 'freshness'; label: string; value: number; evidence: { addedAt: string } }
  | { key: 'passed'; label: string; value: number; evidence: { categories: string[]; count: number; articles: Array<{ articleId: string; title: string }> } };
export type DealKind = 'deck' | 'wild' | 'queued' | 'library';
export type Why = {
  deal: { kind: DealKind; deck: { id: string; key: string; label: string } | null; sharePercent: number; wildRate: number };
  score: number; terms: Term[];
};
export type FeedCard = Article & { why: Why };

export type Deck = {
  id: string; key: string; label: string; starter: boolean; weight: number; sharePercent: number; mutedUntil: string | null;
  status: 'queued' | 'filling' | 'retrying' | 'ready' | 'empty' | 'failed';
  articleCount: number; targetCount: number; unreadCount: number; savedCount: number; nextAttemptAt: string | null;
};
export type Mute = { id: string; deckId: string | null; label: string; until: string };
export type Decks = {
  wildRate: number; decks: Deck[]; mutes: Mute[];
  nicheFloor: { minMonthlyViews: number; until: string; because: Array<{ articleId: string; title: string }> } | null;
  limits: { maxDecks: number; weight: { min: number; max: number; step: number } };
};
export type LearnedTopic = { key: string; label: string; strength: number; articleCount: number; evidence: Signal[] };

export type FeedStatus = { filling: boolean; topics: Deck[] };
export type Recap = {
  type: 'recap'; afterArticleId: string | null; topic: { type: 'category' | 'deck'; label: string; key: string };
  reads: Array<{ articleId: string; title: string; readMs: number }>; goDeeper: Article | null;
};
export type Resurface = { type: 'resurface'; afterArticleId: string | null; savedAt: string; article: Article };
export type Moment = Recap | Resurface;
export type FeedPage = { items: FeedCard[]; moments: Moment[]; nextCursor: string; hasMore: boolean; status: FeedStatus };

export type Suggestion = { key: string; label: string; type: 'starter' | 'category' | 'search'; articleCount: number | null; subcategoryCount?: number | null };
export type StarterTopic = { key: string; label: string; group: string; articleCount: number | null };
export type Reader = {
  article: Article; revisionId: number; words: number; readMinutes: number;
  sections: Array<{ level: number; title: string; html: string }>;
};
export type SavedItem = Article & { savedAt: string; decks: Array<{ id: string; label: string }> };
export type HistoryItem = Article & { viewedAt: string; deck?: { id: string; label: string } | null; kind?: DealKind | null; dismissReason?: DismissReason | null };
export type OfflineCard = Pick<Article, 'id' | 'title' | 'summary' | 'url' | 'image' | 'grade'> & { saved: boolean; read: boolean; deck: string | null; kind: DealKind; readMinutes?: number | null };
export type DismissReason = '' | 'topic_now' | 'known' | 'too_niche' | 'poor_article';
export type Page<T> = { items: T[]; nextCursor: string | null; hasMore: boolean; total?: number };
export type Stats = { seen: number; saved: number; read: number };

export type Skips = Partial<Record<string, number>>;
export type AdminStatus = {
  articles: number;
  restock: {
    jobs: { queued: number; running: number; failed: number };
    starterDecks: Array<{ key: string; label: string; status: Deck['status']; done: number; total: number; skipped: Skips }>;
    memberDecks: { decks: number; statuses: Partial<Record<Deck['status'], number>>; done: number; total: number; skipped: Skips };
  };
  wikimedia: { paused: boolean; requestsLastMinute: number; requestsPerMinute: number; contactConfigured: boolean; pausedUntil: string | null };
  backups: { enabled: boolean; lastBackupAt: string | null };
  memberCount: number;
};
export type Invite = { id: string; note: string; createdAt: string; expiresAt: string; usedAt: string | null; status: 'active' | 'used' | 'revoked' | 'expired' };
export type Member = { id: string; email: string; name?: string | null; role: 'user' | 'admin'; createdAt: string };
export type Job = { id: string; type: string; status: string; error: string | null };

export class ApiError extends Error {
  constructor(message: string, readonly code: string, readonly status: number, readonly retryAfter: number) {
    super(message);
  }
}

/** Set by state.ts, so a session that ended anywhere leads back to the front door. */
export const onSignedOut = { run: () => {} };

async function request<T>(method: string, path: string, body?: unknown, keepalive = false): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`/api${path}`, {
      method,
      keepalive,
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError("We couldn't reach NerdScroll. Check your connection.", 'OFFLINE', 0, 0);
  }
  // A tunnel or proxy can answer with a page of its own.
  const data = await response.json().catch(() => null);
  if (response.ok && data) return data as T;
  if (data?.code === 'AUTH_REQUIRED') onSignedOut.run();
  throw new ApiError(data?.error || 'Something went wrong. Try again.', data?.code || 'UNREACHABLE', response.status, Number(response.headers.get('Retry-After')) || 0);
}

const get = <T>(path: string, query: Record<string, string | number | undefined> = {}) => {
  const params = new URLSearchParams();
  for (const [name, value] of Object.entries(query)) if (value !== undefined && value !== '') params.set(name, String(value));
  return request<T>('GET', params.size > 0 ? `${path}?${params}` : path);
};
const id = encodeURIComponent;
type ActionResult = { articleId: string; state: ArticleState; mutes?: Mute[] };

export const api = {
  me: () => get<{ authenticated: boolean; user: User | null }>('/me'),
  registration: () => get<{ mode: 'open' | 'invite' | 'closed' }>('/auth/registration'),
  register: (fields: { name?: string; email: string; password: string; inviteCode?: string }) => request('POST', '/auth/register', fields),
  login: (email: string, password: string) => request('POST', '/auth/login', { email, password }),
  logout: () => request('POST', '/auth/logout'),
  resetPassword: (token: string, newPassword: string) => request('POST', '/auth/reset', { token, newPassword }),
  changePassword: (currentPassword: string, newPassword: string) => request('PUT', '/me/password', { currentPassword, newPassword }),
  rename: (name: string) => request('PATCH', '/me', { name }),
  signOutEverywhere: () => request('POST', '/me/sign-out-everywhere'),
  deleteAccount: (password: string) => request('DELETE', '/me', { password }),
  stats: (since: string) => get<Stats>('/me/stats', { since }),
  resetLearning: () => request('POST', '/me/reset-learning'),

  starterTopics: () => get<{ topics: StarterTopic[] }>('/topics/starter'),
  searchTopics: (q: string) => get<{ partial: boolean; suggestions: Suggestion[] }>('/topics/search', { q }),

  decks: () => get<Decks>('/decks'),
  addDeck: (deck: { key: string; label?: string; weight?: number }) => request<Decks>('POST', '/decks', deck),
  updateDeck: (deckId: string, change: { adjust?: 'more' | 'fewer'; weight?: number; label?: string }) => request<Decks>('PATCH', `/decks/${id(deckId)}`, change),
  removeDeck: (deckId: string) => request<Decks>('DELETE', `/decks/${id(deckId)}`),
  muteTopic: (key: string) => request<Decks>('POST', '/decks/mutes', { key }),
  unmute: (muteId: string) => request<Decks>('DELETE', `/decks/mutes/${id(muteId)}`),
  learned: () => get<{ topics: LearnedTopic[] }>('/decks/learned'),
  setWildRate: (wildRate: number) => request('PATCH', '/preferences', { wildRate }),

  feed: (cursor?: string) => get<FeedPage>('/feed', { count: 10, cursor }),
  feedStatus: () => get<FeedStatus>('/feed/status'),
  events: (events: Array<Record<string, unknown>>) => request('POST', '/feed/events', { events }, true),

  save: (articleId: string, on: boolean) => request<ActionResult>(on ? 'PUT' : 'DELETE', `/articles/${id(articleId)}/save`),
  dismiss: (articleId: string, reason: DismissReason = '') => request<ActionResult>('PUT', `/articles/${id(articleId)}/dismiss`, { reason }),
  undismiss: (articleId: string) => request<ActionResult>('DELETE', `/articles/${id(articleId)}/dismiss`),
  queue: (articleId: string) => request<{ queued: boolean; article: Article }>('PUT', `/articles/${id(articleId)}/queue`),
  unqueue: (articleId: string) => request('DELETE', `/articles/${id(articleId)}/queue`),
  read: (articleId: string) => get<Reader>(`/articles/${id(articleId)}/reader`),
  readTitle: (title: string) => get<Reader>('/reader', { title }),

  saved: (query: { q?: string; deck?: string; sort?: string; cursor?: string }) => get<Page<SavedItem>>('/me/saved', { count: 30, ...query }),
  unsaveMany: (articleIds: string[]) => request<{ removed: string[] }>('POST', '/me/saved/remove', { articleIds }),
  history: (cursor?: string) => get<Page<HistoryItem>>('/me/history', { count: 30, cursor }),

  adminStatus: () => get<AdminStatus>('/admin/status'),
  jobs: () => get<{ jobs: Job[] }>('/admin/jobs'),
  retryJob: (jobId: string) => request('POST', `/admin/jobs/${id(jobId)}/retry`),
  members: () => get<{ members: Member[] }>('/admin/members'),
  invites: () => get<{ invites: Invite[] }>('/admin/invites'),
  createInvite: () => request<{ invite: { id: string; code: string; expiresAt: string } }>('POST', '/admin/invites', {}),
  revokeInvite: (inviteId: string) => request('DELETE', `/admin/invites/${id(inviteId)}`),
  resetLink: (memberId: string) => request<{ resetLink: { path: string; expiresAt: string } }>('POST', `/admin/members/${id(memberId)}/reset-link`),
};

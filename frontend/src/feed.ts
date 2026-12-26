import { batch, computed, signal } from '@preact/signals';
import { api, ApiError, type DismissReason, type FeedCard, type FeedStatus, type Moment, type OfflineCard } from './api';
import { readOffline, syncOffline } from './offline';
import { forgetFeedScroll } from './router';
import { complain, decks, isOffline, me, message, onReset, refreshToday, say } from './state';

export type Entry = { key: string; card: FeedCard } | { key: string; moment: Moment };

export const entries = signal<Entry[]>([]);
export const currentId = signal('');
export const feed = signal<{ loading: boolean; hasMore: boolean; error: string; retryAfter: number; status: FeedStatus | null }>({
  loading: false, hasMore: true, error: '', retryAfter: 0, status: null,
});
/** Set when the live feed cannot be reached and this device has kept some cards. */
export const offlineCards = signal<OfflineCard[] | null>(null);
/** The card behind the "Why not this one?" sheet. */
export const asking = signal<FeedCard | null>(null);

export const cards = computed(() => entries.value.flatMap((entry) => ('card' in entry ? [entry.card] : [])));
export const currentCard = computed(() => cards.value.find(({ id }) => id === currentId.value) ?? cards.value[0]);
export const findCard = (id: string) => cards.value.find((card) => card.id === id);

const seen = new Set<string>();
let cursor: string | undefined;
let generation = 0;

onReset(() => {
  generation += 1;
  cursor = undefined;
  seen.clear();
  views = [];
  forgetFeedScroll();
  batch(() => {
    entries.value = [];
    currentId.value = '';
    offlineCards.value = null;
    asking.value = null;
    feed.value = { loading: false, hasMore: true, error: '', retryAfter: 0, status: null };
  });
});

export async function more(): Promise<void> {
  if (feed.value.loading || (!me.value && !isOffline.value)) return;
  const mine = generation;
  feed.value = { ...feed.value, loading: true };
  try {
    // A page can be empty while more waits behind it, when its cards were dismissed since.
    for (let tries = 0, added = 0; tries < 4 && added === 0; tries += 1) {
      const page = await api.feed(cursor).catch((error) => {
        if (!(error instanceof ApiError) || error.code !== 'CURSOR_EXPIRED') throw error;
        cursor = undefined;
        return api.feed();
      });
      if (mine !== generation) return;
      cursor = page.nextCursor;
      const have = new Set(cards.value.map(({ id }) => id));
      const next: Entry[] = page.moments.filter((moment) => moment.afterArticleId === null).map(momentEntry);
      for (const card of page.items) {
        if (!have.has(card.id)) next.push({ key: card.id, card });
        next.push(...page.moments.filter((moment) => moment.afterArticleId === card.id).map(momentEntry));
        added += have.has(card.id) ? 0 : 1;
      }
      batch(() => {
        entries.value = [...entries.value, ...next];
        if (!currentId.value && cards.value[0]) currentId.value = cards.value[0].id;
        offlineCards.value = null;
        feed.value = { ...feed.value, hasMore: page.hasMore, error: '', retryAfter: 0, status: page.status };
      });
      if (!page.hasMore) break;
    }
    isOffline.value = false;
    void syncOffline();
  } catch (error) {
    if (mine !== generation) return;
    const lost = error instanceof ApiError && error.code === 'OFFLINE';
    if (lost) isOffline.value = true;
    if (lost && cards.value.length === 0) {
      const kept = await readOffline();
      if (kept.length > 0) offlineCards.value = kept;
    }
    feed.value = { ...feed.value, error: message(error), retryAfter: error instanceof ApiError ? error.retryAfter : 0 };
  } finally {
    if (mine === generation) feed.value = { ...feed.value, loading: false };
  }
}

function momentEntry(moment: Moment): Entry {
  const what = moment.type === 'recap' ? moment.topic.key : moment.article.id;
  return { key: `${moment.type}:${what}:${moment.afterArticleId ?? 'top'}`, moment };
}

/**
 * Cards are dealt a page at a time, so a new mute, weight or "next card" would only
 * show some cards later. Put back what has not been seen and deal again from here.
 */
export function redeal() {
  generation += 1;
  cursor = undefined;
  const at = entries.value.findIndex((entry) => 'card' in entry && entry.card.id === currentId.value);
  batch(() => {
    entries.value = entries.value.filter((entry, position) => position <= at || ('card' in entry && seen.has(entry.card.id)));
    feed.value = { ...feed.value, loading: false, hasMore: true };
  });
  return more();
}

// --- What the reader did ------------------------------------------------------------------

let views: Array<Record<string, unknown>> = [];
let viewTimer = 0;

export function flushViews() {
  clearTimeout(viewTimer);
  viewTimer = 0;
  if (views.length === 0) return;
  const batchOfViews = views.splice(0, 50);
  api.events(batchOfViews).then(() => refreshToday(), (error) => {
    if (error instanceof ApiError && error.code === 'OFFLINE') views = [...batchOfViews, ...views].slice(0, 200);
  });
}

export function viewed(articleId: string, visibleMs: number) {
  if (seen.has(articleId)) return;
  seen.add(articleId);
  views.push({ articleId, type: 'viewed', visibleMs });
  viewTimer ||= window.setTimeout(flushViews, 1500);
}
document.addEventListener('visibilitychange', () => { if (document.hidden) flushViews(); });

let dismissing: Promise<unknown> = Promise.resolve();

/** Hides the card at once. The reason is optional, so nothing waits for it. */
export function notForMe(card: FeedCard) {
  asking.value = card;
  dismissing = api.dismiss(card.id).catch((error) => {
    asking.value = null;
    complain(error);
    throw error;
  });
  dismissing.catch(() => {});
}

export async function answer(card: FeedCard, reason: DismissReason) {
  asking.value = null;
  try {
    await dismissing;
  } catch {
    return; // Already reported, and the card is still there.
  }
  const list = entries.value;
  const at = list.findIndex(({ key }) => key === card.id);
  if (at < 0) return;
  const nextCard = cards.value[cards.value.findIndex(({ id }) => id === card.id) + 1] ?? cards.value.at(-2);
  batch(() => {
    entries.value = list.filter(({ key }) => key !== card.id);
    if (currentId.value === card.id) currentId.value = nextCard?.id ?? '';
  });
  const changesDeal = reason === 'topic_now' || reason === 'too_niche';
  const before = list[at - 1]?.key;
  const undo = async () => {
    await api.undismiss(card.id);
    const now = entries.value.filter(({ key }) => key !== card.id);
    const position = before === undefined ? 0 : now.findIndex(({ key }) => key === before) + 1;
    batch(() => {
      entries.value = [...now.slice(0, position), { key: card.id, card }, ...now.slice(position)];
      currentId.value = card.id;
    });
    if (changesDeal) await redeal();
    jump.value = { id: card.id };
  };
  try {
    let muted = '';
    if (reason) {
      const { mutes = [] } = await api.dismiss(card.id, reason);
      if (reason === 'topic_now') muted = (mutes.find(({ deckId }) => deckId && deckId === card.why.deal.deck?.id) ?? mutes.at(-1))?.label ?? '';
    }
    say({
      '': 'Hidden. Similar cards count for a little less.',
      topic_now: muted ? `Muted ${muted} for a week` : 'Hidden',
      known: 'Hidden. You know this one.',
      too_niche: 'Fewer obscure picks for a month',
      poor_article: 'Hidden. That article needs work.',
    }[reason], undo);
    refreshToday();
    if (changesDeal) {
      decks.value = null;
      await redeal();
    } else if (cards.value.length < 4) {
      await more();
    }
  } catch (error) {
    complain(error);
  }
}

/** Asks the feed screen to bring a card into view. */
export const jump = signal<{ id: string } | null>(null);

export async function addAsNext(id: string, title: string) {
  try {
    await api.queue(id);
    say(`${title} is your next card`, async () => {
      await api.unqueue(id);
      entries.value = entries.value.filter(({ key }) => key !== id);
    });
    await redeal();
  } catch (error) {
    if (!(error instanceof ApiError) || error.code !== 'ALREADY_DEALT') return complain(error);
    const list = entries.value;
    const waiting = list.find(({ key }) => key === id);
    if (!waiting || seen.has(id)) return say(`${title} is already in your feed`);
    const rest = list.filter(({ key }) => key !== id);
    const at = rest.findIndex(({ key }) => key === currentId.value) + 1;
    entries.value = [...rest.slice(0, at), waiting, ...rest.slice(at)];
    say(`${title} is your next card`);
  }
}

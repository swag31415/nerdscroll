import type { Article, DealKind, DismissReason, FeedCard, Signal, Skips, Term } from './api';

/** Every sentence the app builds from data, in one place. */

export const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en')} ${n === 1 ? one : many}`;

export const list = (items: string[]) => new Intl.ListFormat('en', { type: 'conjunction' }).format(items);

export function duration(ms: number) {
  return ms < 60_000 ? `${Math.max(1, Math.round(ms / 1000))} sec` : `${Math.round(ms / 60_000)} min`;
}

const dayStart = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
export const daysAgo = (iso: string) => Math.round((dayStart(new Date()) - dayStart(new Date(iso))) / 86_400_000);

export function shortDate(iso: string) {
  const date = new Date(iso);
  const sameYear = date.getFullYear() === new Date().getFullYear();
  return date.toLocaleDateString('en', { month: 'short', day: 'numeric', ...(sameYear ? {} : { year: 'numeric' }) });
}

/** "today", "yesterday", "on Tuesday", "on Dec 3" */
export function when(iso: string) {
  const days = daysAgo(iso);
  if (days <= 0) return 'today';
  if (days === 1) return 'yesterday';
  if (days < 7) return `on ${new Date(iso).toLocaleDateString('en', { weekday: 'long' })}`;
  return `on ${shortDate(iso)}`;
}

export function dayHeading(iso: string) {
  const days = daysAgo(iso);
  if (days <= 0) return 'Today';
  if (days === 1) return 'Yesterday';
  return new Date(iso).toLocaleDateString('en', { weekday: 'long', month: 'long', day: 'numeric' });
}

export function ago(iso: string) {
  const days = daysAgo(iso);
  if (days < 14) return plural(days, 'day');
  if (days < 60) return plural(Math.floor(days / 7), 'week');
  if (days < 730) return plural(Math.floor(days / 30), 'month');
  return plural(Math.floor(days / 365), 'year');
}

export function size(bytes: number) {
  return bytes < 1_000_000 ? `${Math.ceil(bytes / 1000)} KB` : `${Math.round(bytes / 1_000_000)} MB`;
}

// --- Quality: Wikipedia's own rating, and the only thing foil means -------------------

export const foilOf = (grade: string | null) => (grade === 'FA' || grade === 'FL' ? 'gilt' : grade === 'GA' ? 'foil' : 'plain');
export const qualityOf = (grade: string | null) => ({ FA: 'Featured article', FL: 'Featured list', GA: 'Good article' }[grade ?? ''] ?? '');

export const deckOf = (card: Article & { why?: FeedCard['why'] }) => (
  card.why?.deal.deck?.label ?? card.collections[0] ?? card.categories[0] ?? 'Wikipedia'
);

// --- Why -------------------------------------------------------------------------------

const did = (signal: Signal): [string, string] => (
  signal.type === 'read' ? ['you read', signal.readMs ? ` for ${duration(signal.readMs)}` : ''] : [`you ${signal.type}`, '']
);

/** The one-line reason, as text with the names in bold. */
export function reason(card: FeedCard): Array<string | { b: string }> {
  const { kind, deck } = card.why.deal;
  const interest = card.why.terms.find((term) => term.key === 'interest');
  const signal = interest?.key === 'interest' ? interest.evidence.signals[0] : undefined;
  const because = signal ? [`, and ${did(signal)[0]} `, { b: signal.title }, did(signal)[1]] : [];
  if (kind === 'queued') return ['You asked for this one as your next card.'];
  if (kind === 'wild' && deck) return ['A ', { b: 'wild card' }, ` from ${deck.label}, a starter deck you don't follow.`];
  if (kind === 'deck' && deck) return ['From your ', { b: deck.label }, ' deck', ...because, '.'];
  if (deck) return ['From the ', { b: deck.label }, ' starter deck', ...because, '.'];
  if (card.collections[0]) return ['From ', { b: card.collections[0] }, ', picked by hand', ...because, '.'];
  return ['From the shelves', ...because, '.'];
}

export function termTitle(term: Term) {
  if (term.key === 'deck') return `Your ${term.label.replace(/^From your | deck$/g, '')} deck`;
  if (term.key === 'interest') return term.label.replace(/^Learned interest/, 'Learned');
  if (term.key === 'quality') return qualityOf(term.evidence.grade) || term.label;
  if (term.key === 'passed') return 'Passed on similar cards';
  return term.label;
}

export function termReason(term: Term, savedInDeck: (deckId: string) => number): string {
  if (term.key === 'deck') {
    const { weight, match, deckId } = term.evidence;
    const saved = savedInDeck(deckId);
    const start = match === 'source' ? 'A deck you picked' : 'Its Wikipedia category matches a deck you picked';
    const turned = weight === 1 ? '' : `, turned ${weight > 1 ? 'up' : 'down'} to ${weight}×`;
    return `${start}${turned}${saved > 0 ? `. You saved ${plural(saved, 'card')} from it` : ''}`;
  }
  if (term.key === 'interest') {
    const [first] = term.evidence.signals;
    if (!first) return 'From what you save and read';
    const [verb, time] = did(first);
    const others = term.evidence.signalCount - 1;
    return `${verb[0].toUpperCase()}${verb.slice(1)} ${first.title}${time} ${when(first.at)}${others > 0 ? `, and ${plural(others, 'more like it', 'more like it')}` : ''}`;
  }
  if (term.key === 'quality') return term.evidence.grade === 'GA' ? "Wikipedia's editors rate it well written" : "Wikipedia's editors count it among their best";
  if (term.key === 'freshness') return `Added to the shelves ${when(term.evidence.addedAt)}`;
  const { count, categories } = term.evidence;
  return `You chose Not for me on ${plural(count, `${categories[0] ? `${categories[0]} ` : ''}card`)}`;
}

const minus = (value: number) => String(Math.abs(value));
export const signed = (value: number) => `${value < 0 ? '−' : '+'}${minus(value)}`;
export const sum = (terms: Term[]) => (
  terms.length === 0 ? 'Nothing added' : terms.map(({ value }, index) => (index === 0 ? `${value < 0 ? '−' : ''}${minus(value)}` : `${value < 0 ? '−' : '+'} ${minus(value)}`)).join(' ')
);

/** Popularity is a public figure for context. It is never part of the score. */
export function readership(percentile: number | null) {
  if (percentile === null) return "Wikipedia has no page-view figure for it.";
  const text = percentile < 50
    ? `Read by fewer people than ${Math.min(99, 100 - percentile)}% of English Wikipedia articles`
    : `Read by more people than ${percentile}% of English Wikipedia articles`;
  return `${text}, which doesn't change the score.`;
}

export const REASONS: Array<{ reason: Exclude<DismissReason, ''>; label: (deck: string) => string; effect: string; history: string }> = [
  { reason: 'topic_now', label: (deck) => `Not into ${deck} right now`, effect: 'mutes it 1 week', history: 'not into this right now' },
  { reason: 'known', label: () => 'I already know this', effect: 'hides this card', history: 'already know this' },
  { reason: 'too_niche', label: () => 'Too niche for me', effect: 'fewer obscure picks', history: 'too niche' },
  { reason: 'poor_article', label: () => 'The article is poor', effect: 'hides this card', history: 'the article is poor' },
];

export const fromDeck = (kind: DealKind | null | undefined, label: string) => (
  kind === 'wild' ? `Wild card from ${label}` : kind === 'queued' ? 'You asked for it' : label
);

const SKIP_NAMES: Record<string, [string, string]> = {
  stub: ['stub', 'stubs'], no_summary: ['without a summary', 'without a summary'],
  disambiguation: ['disambiguation page', 'disambiguation pages'], missing: ['missing page', 'missing pages'],
};
export const skipTotal = (skips: Skips) => Object.values(skips).reduce<number>((total, n) => total + (n ?? 0), 0);
export const skipText = (skips: Skips) => (
  Object.entries(skips).filter(([, n]) => n).map(([why, n]) => plural(n!, ...(SKIP_NAMES[why] ?? [why.replace(/_/g, ' '), why.replace(/_/g, ' ')]))).join(', ') || 'none'
);

/** 0.2 → "1 in 5" */
export function rateText(rate: number) {
  if (rate <= 0) return 'none';
  if (rate >= 1) return 'every card';
  const every = 1 / rate;
  if (Math.abs(every - Math.round(every)) < 0.01) return `1 in ${Math.round(every)}`;
  return `${Math.round(rate * 100)}%`;
}

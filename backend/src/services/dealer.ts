import { db } from '../utils/db';
import { parseJsonValue } from '../utils/json';
import { VISIBLE_TO_READER } from './articles';
import { getDecks, getWildRate } from './decks';
import { ELIGIBLE } from './ingestion';
import { activeMutes } from './mutes';
import { nicheFloor } from './popularity';
import { draw, rank, type Candidate, type MatchedDeck, type Term } from './ranking';
import { loadTaste } from './taste';

const CANDIDATE_LIMIT = 3_000;
const SHARE_WINDOW = 40;

/**
 * deck: one of the reader's decks took its turn. wild: a wild card from a
 * starter deck they do not follow. queued: they asked for it next. library: no
 * deck had a card, so it comes from the collections or starter decks.
 */
export interface Deal {
  kind: 'deck' | 'wild' | 'queued' | 'library';
  deck: { id: string; key: string; label: string } | null;
  /** The share of the feed this deck, or wild cards together, had at that moment. */
  sharePercent: number | null;
  wildRate: number;
}

export interface Why {
  deal: Deal;
  score: number;
  terms: Term[];
}

type Row = { id: string; title: string; grade: string; monthly_views: number | null; fetched_at: string; categories: string; topic_ids: string; curated: number };
type Ranked = Candidate & { title: string; score: number; terms: Term[]; tieBreak: number };

const ROW_COLUMNS = `
  ci.id, ci.title, ci.grade, ci.monthly_views, ci.fetched_at,
  coalesce((select topics from content_features cf where cf.content_item_id = ci.id), '[]') as categories,
  (select json_group_array(topic_id) from topic_articles ta where ta.content_item_id = ci.id) as topic_ids,
  exists (
    select 1 from seed_collection_items sci join seed_collections sc on sc.id = sci.collection_id
    where sci.content_item_id = ci.id and sc.active = 1
  ) as curated`;

/** Unseen articles this session does not hold yet, either from the reader's own decks or from elsewhere. */
function loadRows(userId: string, sessionId: string, own: boolean) {
  return db.query<Row, [string, string, string, string, number]>(`
    select ${ROW_COLUMNS} from content_items ci
    where ${ELIGIBLE} and ${VISIBLE_TO_READER}
      and not exists (
        select 1 from user_article_states s where s.user_id = ? and s.content_item_id = ci.id
          and coalesce(s.first_viewed_at, s.liked_at, s.saved_at, s.dismissed_at, s.read_at) is not null
      )
      and not exists (select 1 from feed_session_items i where i.session_id = ? and i.content_item_id = ci.id)
      and exists (
        select 1 from topic_articles ta join user_topics ut on ut.topic_id = ta.topic_id
        where ta.content_item_id = ci.id and ut.user_id = ?
      ) = ?
    order by ci.quality_score desc, ci.id limit ${CANDIDATE_LIMIT}
  `).all(userId, userId, sessionId, userId, own ? 1 : 0);
}

/** A pile of ranked cards. Cards already dealt from another pile are skipped. */
class Pile {
  private next = 0;
  constructor(private readonly cards: Ranked[], private readonly dealt: Set<string>) {
    cards.sort((a, b) => b.score - a.score || a.tieBreak - b.tieBreak);
  }

  peek() {
    while (this.next < this.cards.length && this.dealt.has(this.cards[this.next].id)) this.next += 1;
    return this.cards[this.next] as Ranked | undefined;
  }

  remaining() {
    return this.cards.filter((card) => !this.dealt.has(card.id)).length;
  }
}

function pickMax<T>(items: T[], value: (item: T) => number): T | undefined {
  let best: T | undefined;
  for (const item of items) if (best === undefined || value(item) > value(best)) best = item;
  return best;
}

/**
 * Deals one feed session. Whose turn it is comes from deck weights and the wild
 * rate; the score only decides which card a deck puts down. That keeps "30% of
 * your feed" true whatever the scores are.
 */
export function createDealer(userId: string, sessionId: string) {
  const now = Date.now();
  const decks = getDecks(userId);
  const activeDecks = decks.filter((deck) => !deck.muted);
  const wildRate = getWildRate(userId);
  const taste = loadTaste(userId);
  const muted = activeMutes(userId);
  for (const deck of decks) if (deck.muted) muted.categories.add(deck.topicLabel.toLowerCase());
  const minViews = nicheFloor(userId)?.minMonthlyViews ?? 0;
  const dealt = new Set<string>();

  const toRanked = (row: Row): Ranked => {
    const topicIds = parseJsonValue<string[]>(row.topic_ids, []);
    const categories = parseJsonValue<string[]>(row.categories, []);
    const names = new Set(categories.map((name) => name.toLowerCase()));
    const matched = activeDecks.flatMap<MatchedDeck>(({ id, key, label, topicLabel, weight }) => {
      if (topicIds.includes(id)) return [{ id, key, label, weight, match: 'source' }];
      return names.has(topicLabel.toLowerCase()) ? [{ id, key, label, weight, match: 'category' }] : [];
    });
    const candidate: Candidate = { id: row.id, decks: matched, categories, grade: row.grade, addedAt: row.fetched_at };
    return { ...candidate, title: row.title, ...rank(candidate, taste, now), tieBreak: draw(`${sessionId}:${row.id}`) };
  };

  // Only curated starter decks and collections may appear unasked. Articles from
  // another member's own topics are not in these rows at all.
  const starters = db.query<{ id: string; key: string; label: string }, [string]>(`
    select id, key, label from topics t
    where starter = 1 and not exists (select 1 from user_topics ut where ut.topic_id = t.id and ut.user_id = ?) order by rowid
  `).all(userId).filter((topic) => !muted.topics.has(topic.id));

  const byDeck = new Map<string, Ranked[]>(activeDecks.map((deck) => [deck.id, []]));
  const byStarter = new Map<string, Ranked[]>(starters.map((topic) => [topic.id, []]));
  const curated: Ranked[] = [];
  const all: Ranked[] = [];
  for (const row of [...loadRows(userId, sessionId, true), ...loadRows(userId, sessionId, false)]) {
    if (row.monthly_views !== null && row.monthly_views < minViews) continue;
    const topicIds = parseJsonValue<string[]>(row.topic_ids, []);
    if (topicIds.some((id) => muted.topics.has(id))) continue;
    const card = toRanked(row);
    if (card.categories.some((name) => muted.categories.has(name.toLowerCase()))) continue;
    all.push(card);
    if (card.decks.length > 0) {
      for (const deck of card.decks) byDeck.get(deck.id)!.push(card);
      continue;
    }
    for (const id of topicIds) byStarter.get(id)?.push(card);
    if (row.curated) curated.push(card);
  }
  const piles = {
    decks: new Map([...byDeck].map(([id, cards]) => [id, new Pile(cards, dealt)])),
    starters: new Map([...byStarter].map(([id, cards]) => [id, new Pile(cards, dealt)])),
    curated: new Pile(curated, dealt),
  };

  const queue = db.query<Row, [string, string]>(`
    select ${ROW_COLUMNS} from feed_queue q join content_items ci on ci.id = q.content_item_id
    where q.user_id = ? and not exists (select 1 from feed_session_items i where i.session_id = ? and i.content_item_id = ci.id)
    order by q.created_at, q.rowid
  `).all(userId, sessionId).map(toRanked);

  // Recent turns, so shares even out within a few dozen cards.
  const turns = db.query<{ deck_id: string }, [string]>(`
    select deck_id from feed_session_items where session_id = ? and json_extract(why, '$.deal.kind') = 'deck'
    order by position desc limit ${SHARE_WINDOW}
  `).all(sessionId).map((row) => row.deck_id).reverse();

  const openDecks = () => activeDecks.filter((deck) => piles.decks.get(deck.id)!.peek());
  const openStarters = () => starters.filter((topic) => piles.starters.get(topic.id)!.peek());
  // At a wild rate of 0, a reader with decks only ever gets those decks.
  const mayRoam = decks.length === 0 || wildRate > 0;

  function finish(card: Ranked, kind: Deal['kind'], deck: Deal['deck'], sharePercent: number | null) {
    dealt.add(card.id);
    const why: Why = {
      deal: { kind, deck: deck && { id: deck.id, key: deck.key, label: deck.label }, sharePercent, wildRate },
      score: card.score,
      terms: card.terms,
    };
    return { id: card.id, why };
  }

  function next(position: number) {
    const asked = queue.shift();
    if (asked) return finish(asked, 'queued', null, null);

    const available = openDecks();
    const seed = `${sessionId}:${position}`;
    const wildTopic = decks.length > 0 && mayRoam ? pickMax(openStarters(), ({ id }) => draw(`${seed}:${id}`)) : undefined;
    // Whichever side has run out leaves the whole feed to the other.
    const wildShare = !wildTopic ? 0 : available.length === 0 ? 1 : wildRate;
    if (wildTopic && draw(seed) < wildShare) {
      return finish(piles.starters.get(wildTopic.id)!.peek()!, 'wild', wildTopic, Math.round(wildShare * 1000) / 10);
    }
    if (available.length > 0) {
      const totalWeight = available.reduce((sum, deck) => sum + deck.weight, 0);
      const counts = new Map(available.map((deck) => [deck.id, turns.filter((id) => id === deck.id).length]));
      const total = [...counts.values()].reduce((sum, count) => sum + count, 0);
      const owed = (deck: (typeof available)[number]) => (deck.weight / totalWeight) * (total + 1) - counts.get(deck.id)!;
      const deck = pickMax(available, owed)!;
      turns.push(deck.id);
      if (turns.length > SHARE_WINDOW) turns.shift();
      const share = (deck.weight / totalWeight) * (1 - wildShare);
      return finish(piles.decks.get(deck.id)!.peek()!, 'deck', deck, Math.round(share * 1000) / 10);
    }
    if (!mayRoam) return null;
    const card = piles.curated.peek();
    if (card) return finish(card, 'library', null, null);
    const topic = pickMax(openStarters(), ({ id }) => draw(`${seed}:${id}`));
    return topic ? finish(piles.starters.get(topic.id)!.peek()!, 'library', topic, null) : null;
  }

  return {
    next,
    hasNext: () => queue.length > 0 || openDecks().length > 0
      || (mayRoam && (piles.curated.peek() !== undefined || openStarters().length > 0)),
    /** Best undealt article with this category or from this deck, for "go deeper". */
    suggest(match: { category: string } | { deckId: string }) {
      const fits = 'category' in match
        ? (card: Ranked) => card.categories.some((name) => name.toLowerCase() === match.category.toLowerCase())
        : (card: Ranked) => card.decks.some((deck) => deck.id === match.deckId);
      const card = pickMax(all.filter((entry) => !dealt.has(entry.id) && fits(entry)), (entry) => entry.score);
      if (card) dealt.add(card.id);
      return card?.id ?? null;
    },
    startersAreLow: () => mayRoam && [...piles.starters.values()].reduce((sum, pile) => sum + pile.remaining(), 0) < 30,
  };
}

export type Dealer = ReturnType<typeof createDealer>;

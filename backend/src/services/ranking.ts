import type { Taste } from './taste';

/**
 * The score is a plain sum of whole-number terms. `why` on each card is this
 * function's own output, so an explanation cannot drift from the real reason.
 */
export interface MatchedDeck {
  id: string;
  key: string;
  label: string;
  weight: number;
  /** "source": fetched for this deck. "category": its Wikipedia category has the same name. */
  match: 'source' | 'category';
}

export interface Candidate {
  id: string;
  decks: MatchedDeck[];
  categories: string[];
  grade: string;
  addedAt: string;
}

export interface Term {
  key: 'deck' | 'interest' | 'quality' | 'freshness' | 'passed';
  label: string;
  value: number;
  evidence: Record<string, unknown>;
}

const DECK_POINTS = 30;
const INTEREST_POINTS = 25;
const PASSED_POINTS = 5;
const PASSED_LIMIT = 4;
const GRADE_POINTS: Record<string, [points: number, label: string]> = {
  FA: [12, 'Wikipedia Featured Article'], FL: [12, 'Wikipedia Featured List'], GA: [8, 'Wikipedia Good Article'],
};
const FRESH_POINTS = 5;
const FRESH_DAYS = 7;

export function rank(candidate: Candidate, taste: Taste, now: number): { score: number; terms: Term[] } {
  const terms: Term[] = candidate.decks.map(({ id, key, label, weight, match }) => ({
    key: 'deck', label: `From your ${label} deck`, value: Math.round(DECK_POINTS * weight), evidence: { deckId: id, deckKey: key, weight, match },
  }));

  const shared = candidate.categories
    .flatMap((name) => taste.liked.get(name.toLowerCase()) ?? [])
    .sort((a, b) => b.strength - a.strength);
  if (shared.length > 0) {
    // tanh flattens the total, so a long history cannot drown out everything else.
    const strength = shared.reduce((sum, interest) => sum + interest.strength, 0);
    const signals = new Map(shared.flatMap((interest) => interest.signals).map((signal) => [`${signal.type}:${signal.articleId}`, signal]));
    terms.push({
      key: 'interest',
      label: `Learned interest: ${shared[0].label}`,
      value: Math.round(INTEREST_POINTS * Math.tanh(strength / 8)),
      evidence: {
        categories: shared.slice(0, 3).map((interest) => interest.label),
        signalCount: signals.size,
        signals: [...signals.values()].sort((a, b) => b.points - a.points || b.at.localeCompare(a.at)).slice(0, 3),
      },
    });
  }

  if (GRADE_POINTS[candidate.grade]) {
    const [value, label] = GRADE_POINTS[candidate.grade];
    terms.push({ key: 'quality', label, value, evidence: { grade: candidate.grade } });
  }

  // Candidates are always unseen, so only the date needs checking.
  if (now - Date.parse(candidate.addedAt) < FRESH_DAYS * 86_400_000) {
    terms.push({ key: 'freshness', label: 'New this week', value: FRESH_POINTS, evidence: { addedAt: candidate.addedAt } });
  }

  const passed = new Map<string, string>();
  const passedCategories: string[] = [];
  for (const name of candidate.categories) {
    const entry = taste.passed.get(name.toLowerCase());
    if (!entry) continue;
    passedCategories.push(entry.label);
    for (const article of entry.articles) passed.set(article.articleId, article.title);
  }
  if (passed.size > 0) {
    terms.push({
      key: 'passed',
      label: `Passed on ${passed.size} similar card${passed.size === 1 ? '' : 's'}`,
      value: -PASSED_POINTS * Math.min(passed.size, PASSED_LIMIT),
      evidence: {
        categories: passedCategories.slice(0, 3),
        count: passed.size,
        articles: [...passed].slice(0, 3).map(([articleId, title]) => ({ articleId, title })),
      },
    });
  }
  return { score: terms.reduce((sum, term) => sum + term.value, 0), terms };
}

/** Deterministic 0..1 value, so one feed session always makes the same draws. */
export function draw(seed: string) {
  return Number(Bun.hash.wyhash(seed) >> 11n) / 2 ** 53;
}

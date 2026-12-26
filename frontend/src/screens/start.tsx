import { useEffect, useRef, useState } from 'preact/hooks';
import { api, type StarterTopic } from '../api';
import { redeal } from '../feed';
import { go } from '../router';
import { complain, decks, loadDecks, me } from '../state';
import { Bar, ErrorCard, Icon, Loading, Mascot, rememberStarters, TopicSearch } from '../ui';
import { plural } from '../words';

/** First run. Every pick becomes a deck at once, so the shelves fill while the reader is still choosing. */
export function Start() {
  const [topics, setTopics] = useState<StarterTopic[]>([]);
  const [error, setError] = useState<unknown>(null);
  // Picks show at once; the server's answer replaces them.
  const [pending, setPending] = useState<Record<string, boolean>>({});
  const work = useRef<Promise<unknown>>(Promise.resolve());
  const mine = decks.value?.decks ?? [];

  const load = () => {
    setError(null);
    Promise.all([api.starterTopics(), loadDecks()]).then(([{ topics }]) => { setTopics(topics); rememberStarters(topics); }, setError);
  };
  useEffect(load, []);
  const filling = mine.some(({ status }) => ['queued', 'filling', 'retrying'].includes(status));
  useEffect(() => {
    if (!filling) return;
    const timer = setInterval(() => { loadDecks().catch(() => {}); }, 2000);
    return () => clearInterval(timer);
  }, [filling]);

  const has = (key: string) => pending[key] ?? mine.some((deck) => deck.key === key);
  const toggle = (key: string) => {
    const on = !has(key);
    setPending((now) => ({ ...now, [key]: on }));
    // One change at a time, in order.
    work.current = work.current.then(async () => {
      try {
        const deck = decks.value?.decks.find((item) => item.key === key);
        if (on) decks.value = await api.addDeck({ key });
        else if (deck) decks.value = await api.removeDeck(deck.id);
      } catch (problem) {
        complain(problem);
      } finally {
        setPending(({ [key]: _done, ...rest }) => rest);
      }
    });
  };
  const start = async () => {
    await work.current;
    if (me.value) me.value = { ...me.value, hasOnboarding: true };
    void redeal();
    go('', { replace: true });
  };

  const count = topics.filter(({ key }) => has(key)).length + mine.filter(({ starter }) => !starter).length;
  const ready = mine.reduce((total, deck) => total + deck.articleCount, 0);
  const target = mine.reduce((total, deck) => total + Math.max(deck.targetCount, deck.articleCount), 0);
  const own = mine.filter(({ starter, key }) => !starter && pending[key] !== false);
  const Chip = ({ topic }: { topic: { key: string; label: string } }) => (
    <button class="chip" aria-pressed={has(topic.key)} onClick={() => toggle(topic.key)}>{has(topic.key) && <Icon name="check" size={14} weight={3} />}{topic.label}</button>
  );
  return (
    <main class="start">
      <h1 tabIndex={-1}>What should we stock for you?</h1>
      <p class="lede">Pick any topics. Your first cards come from them, then the feed follows what you save and read.</p>
      <TopicSearch showLabel label="Search any topic" placeholder="Roman roads, deep sea, jazz…" followed={new Set(mine.map(({ key }) => key))} onPick={({ key }) => { if (!has(key)) toggle(key); }} />
      {own.length > 0 && (
        <>
          <h2 class="eyebrow mono">Your picks</h2>
          <div class="chips">{own.map((deck) => <Chip key={deck.key} topic={deck} />)}</div>
        </>
      )}
      <h2 class="eyebrow mono">Starter decks, picked by hand</h2>
      {error !== null && <ErrorCard error={error} onRetry={load} />}
      {topics.length === 0 && !error && <Loading />}
      <div class="chips">{topics.map((topic) => <Chip key={topic.key} topic={topic} />)}</div>
      <div class="start-bar">
        {count > 0 && (
          <div class="stocking">
            <Mascot height={54} />
            <div role="status">
              <b>{filling ? 'Restocking the shelves' : 'Shelves stocked'}</b>
              <Bar value={target > 0 ? (ready / target) * 100 : 0} />
              <span class="mono">{plural(ready, 'card')} ready{filling ? ' · more on the way' : ''}</span>
            </div>
          </div>
        )}
        <button class="button main" disabled={count === 0} onClick={() => void start()}>
          {count === 0 ? 'Pick a topic to start' : ready === 0 ? 'Start while we restock' : `Start with ${plural(ready, 'card')}`}
        </button>
      </div>
    </main>
  );
}

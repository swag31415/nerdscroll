import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { Deck, FeedCard, Recap, Resurface } from '../api';
import { Actions, CardFront, KeptCard, useSheen } from '../card';
import { answer, asking, currentCard, currentId, entries, feed, jump, more, notForMe, offlineCards, viewed } from '../feed';
import { useKeys } from '../keys';
import { go, link } from '../router';
import { decks, isOffline, loadDecks, toggleSave } from '../state';
import { Bar, Dialog, Icon, Loading, Mascot, Sentinel, Wordmark } from '../ui';
import { ago, foilOf, list, plural, REASONS } from '../words';

const VIEW_MS = 1000;

/** Reports a card once it has been half visible (or has filled half the window) for a second. */
function useViewed(id: string) {
  const ref = useSheen();
  useEffect(() => {
    let timer = 0;
    let inView = false;
    const update = () => {
      clearTimeout(timer);
      if (inView && !document.hidden) timer = window.setTimeout(() => viewed(id, VIEW_MS), VIEW_MS);
    };
    const observer = new IntersectionObserver(([entry]) => {
      const now = entry.isIntersecting && (entry.intersectionRatio >= 0.5 || entry.intersectionRect.height >= innerHeight / 2);
      if (now === inView) return;
      inView = now;
      update();
    }, { threshold: [0, 0.25, 0.4, 0.5, 0.6, 0.75, 1] });
    observer.observe(ref.current!);
    document.addEventListener('visibilitychange', update);
    return () => {
      clearTimeout(timer);
      observer.disconnect();
      document.removeEventListener('visibilitychange', update);
    };
  }, [id]);
  return ref;
}

const cardNode = (id: string) => document.getElementById(`card-${id}`);

/** While a key press scrolls to a card, that card is current, whatever passes by on the way. */
const steering = { until: 0 };
addEventListener('scrollend', () => { steering.until = 0; });

function show(id: string) {
  const node = cardNode(id);
  if (!node) return;
  currentId.value = id;
  steering.until = performance.now() + 1000;
  const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
  node.scrollIntoView({ block: 'start', behavior: calm ? 'instant' : 'smooth' });
  node.focus({ preventScroll: true });
}

function Slot({ card }: { card: FeedCard }) {
  const ref = useViewed(card.id);
  return (
    <section class="slot">
      <article ref={ref} id={`card-${card.id}`} data-article-id={card.id} class={`card ${foilOf(card.grade)}`} tabIndex={-1} aria-labelledby={`name-${card.id}`}>
        <CardFront card={card} onWhy={() => { currentId.value = card.id; go(`card/${encodeURIComponent(card.id)}`); }} />
      </article>
      <Actions card={card} onDismiss={() => { currentId.value = card.id; notForMe(card); }} />
    </section>
  );
}

function RecapCard({ moment }: { moment: Recap }) {
  const titles = moment.reads.map(({ title }) => title);
  const named = titles.length > 3 ? [...titles.slice(0, 3), plural(titles.length - 3, 'more', 'more')] : titles;
  return (
    <section class="moment recap">
      <p class="eyebrow mono">EVERY 20 CARDS · TODAY'S THREAD</p>
      <h2>You read {plural(titles.length, 'card')} about {moment.topic.label}</h2>
      <p>{list(named)} {moment.topic.type === 'category' ? <>share one Wikipedia category: {moment.topic.label}.</> : <>all came up in your {moment.topic.label} deck.</>}</p>
      {moment.goDeeper && <a class="button main" href={link.read(moment.goDeeper.id)}>Go deeper: {moment.goDeeper.title}</a>}
    </section>
  );
}

function ResurfaceCard({ moment }: { moment: Resurface }) {
  return (
    <a class="moment resurface" href={link.read(moment.article.id)}>
      <span class="eyebrow mono">FROM YOUR BINDER, SAVED {ago(moment.savedAt).toUpperCase()} AGO</span>
      <span class="small-name">{moment.article.title}</span>
      <span>You saved it and haven't read it yet. Tap to open it.</span>
    </a>
  );
}

function ReasonSheet({ card }: { card: FeedCard }) {
  // Without a deck the server mutes the card's main category, which it names in the message afterwards.
  const deck = card.why.deal.deck?.label ?? card.categories[0] ?? 'this topic';
  return (
    <Dialog sheet title="Why not this one?" note="Optional. Each answer teaches the feed something different." onClose={() => void answer(card, '')}>
      {REASONS.map(({ reason, label, effect }) => (
        <button key={reason} class="choice" onClick={() => void answer(card, reason)}><span>{label(deck)}</span><small>{effect}</small></button>
      ))}
      <button class="button quiet" onClick={() => void answer(card, '')}>Skip</button>
    </Dialog>
  );
}

const waiting = (deck: Deck) => ['queued', 'filling', 'retrying'].includes(deck.status);

function EndOfFeed() {
  const { loading, error, hasMore, status, retryAfter } = feed.value;
  const empty = entries.value.length === 0;
  const filling = status?.topics.filter(waiting) ?? [];
  const [seconds, setSeconds] = useState(0);
  const waitSeconds = error ? Math.min(120, retryAfter || 30) : !hasMore && status?.filling ? 5 : 0;
  // Wikipedia trouble and restocking both sort themselves out, so keep asking.
  useEffect(() => {
    if (loading || waitSeconds === 0 || (isOffline.value && error)) return;
    let left = waitSeconds;
    setSeconds(left);
    const timer = setInterval(() => {
      left -= 1;
      setSeconds(left);
      if (left <= 0) { clearInterval(timer); void more(); }
    }, 1000);
    return () => clearInterval(timer);
  }, [loading, waitSeconds]);

  if (error) {
    return (
      <div class="panel notice" role="alert">
        <h2>{isOffline.value ? "You're offline" : "The next cards didn't arrive"}</h2>
        <p>{isOffline.value ? "The cards above still work. New ones arrive when you're back." : <>{error} We'll try again{seconds > 0 ? ` in ${plural(seconds, 'second')}` : ' now'}.</>}</p>
        <button class="button" disabled={loading} onClick={() => void more()}>Try now</button>
      </div>
    );
  }
  if (hasMore) return <Loading>{empty ? 'Dealing your first cards…' : 'Dealing more cards…'}</Loading>;
  if (filling.length > 0 && filling.every(({ status }) => status === 'retrying')) {
    const next = Math.max(0, Math.min(...filling.map(({ nextAttemptAt }) => (nextAttemptAt ? Date.parse(nextAttemptAt) : Date.now()))) - Date.now());
    return (
      <div class="panel notice" role="alert">
        <h2>Wikipedia isn't answering</h2>
        <p>Restocking is paused. We'll try again {next > 1000 ? `in ${next < 90_000 ? plural(Math.ceil(next / 1000), 'second') : plural(Math.round(next / 60_000), 'minute')}` : 'any moment now'}.</p>
        <button class="button" disabled={loading} onClick={() => void more()}>Check now</button>
      </div>
    );
  }
  const have = filling.reduce((total, deck) => total + deck.articleCount, 0);
  const target = filling.reduce((total, deck) => total + deck.targetCount, 0);
  const coming = Math.max(0, target - have);
  return (
    <section class="empty">
      <div>
        <Mascot height={150} />
        <h2>{filling.length > 0 ? 'Restocking the shelves' : "That's every card for now"}</h2>
        <p>{filling.length > 0
          ? <>{empty ? 'Your first cards are on their way. ' : "You've seen everything ready for now. "}{coming > 0 ? `Up to ${plural(coming, 'more card')} from ${list(filling.map(({ label }) => label))} ${coming === 1 ? 'is' : 'are'} coming.` : `${list(filling.map(({ label }) => label))} ${filling.length === 1 ? 'is' : 'are'} next.`} New cards appear here by themselves.</>
          : "You've seen everything in your decks. Add a deck, or turn up wild cards, for more."}</p>
        {filling.length > 0 && <Bar value={target > 0 ? (have / target) * 100 : 0} />}
      </div>
      <div class="stack">
        <a class="button main" href="#/binder">Revisit your binder</a>
        <a class="button" href="#/decks">Add another deck</a>
      </div>
    </section>
  );
}

export function useFeedKeys(card: FeedCard | undefined) {
  useKeys(card ? {
    s: () => void toggleSave(card),
    r: () => go(`read/${encodeURIComponent(card.id)}`),
  } : {});
}

export function Feed() {
  const all = entries.value;
  const column = useRef<HTMLDivElement>(null);
  const card = currentCard.value;

  useEffect(() => {
    if (entries.value.length === 0) void more();
    if (!decks.value) loadDecks().catch(() => {});
  }, []);

  // The current card is the one across a line a third of the way down.
  useEffect(() => {
    let frame = 0;
    const update = () => {
      frame = 0;
      if (performance.now() < steering.until) return;
      const line = innerHeight * 0.35;
      for (const slot of column.current?.querySelectorAll<HTMLElement>('.slot') ?? []) {
        const { top, bottom } = slot.getBoundingClientRect();
        if (top <= line && bottom > line) {
          currentId.value = slot.querySelector<HTMLElement>('.card')!.dataset.articleId!;
          return;
        }
      }
    };
    const scrolled = () => { frame ||= requestAnimationFrame(update); };
    addEventListener('scroll', scrolled, { passive: true });
    return () => { removeEventListener('scroll', scrolled); cancelAnimationFrame(frame); };
  }, []);

  useLayoutEffect(() => {
    if (!jump.value) return;
    const { id } = jump.value;
    jump.value = null;
    show(id);
  });

  const step = (by: number) => {
    const ids = all.flatMap((entry) => ('card' in entry ? [entry.card.id] : []));
    const at = ids.indexOf(card?.id ?? '');
    const next = ids[at + by];
    if (next) show(next);
    if (at + by >= ids.length - 3) void more();
  };
  useFeedKeys(card);
  useKeys({
    j: () => step(1),
    k: () => step(-1),
    x: () => { if (card) notForMe(card); },
    w: () => { if (card) go(`card/${encodeURIComponent(card.id)}`); },
  });

  // Once the sheet closes the card is gone, so move focus to the one that took its place.
  const wasAsking = useRef(false);
  useEffect(() => {
    if (wasAsking.current && !asking.value && card) cardNode(card.id)?.focus({ preventScroll: true });
    wasAsking.current = asking.value !== null;
  }, [asking.value]);

  const kept = offlineCards.value;
  return (
    <div class="feed" ref={column}>
      <header class="phone-top">
        <h1 tabIndex={-1} aria-label="NerdScroll feed"><Wordmark /></h1>
        <a class="icon-button" href="#/history" aria-label="History"><Icon name="history" /></a>
      </header>
      {isOffline.value && (kept || all.length > 0) && (
        <p class="offline-note" role="status">You're offline. {kept
          ? <>Showing {plural(kept.length, 'card')} kept on this device. New ones arrive when you're back.</>
          : <>Cards already dealt are still here. New ones arrive when you're back.</>}</p>
      )}
      {kept ? kept.map((item) => <KeptCard key={item.id} card={item} />) : (
        <>
          {all.map((entry) => ('card' in entry ? <Slot key={entry.key} card={entry.card} />
            : entry.moment.type === 'recap' ? <RecapCard key={entry.key} moment={entry.moment} /> : <ResurfaceCard key={entry.key} moment={entry.moment} />))}
          {feed.value.hasMore && !feed.value.error && all.length > 0 && <Sentinel onNear={() => void more()} />}
          <EndOfFeed />
        </>
      )}
      {asking.value && <ReasonSheet card={asking.value} />}
    </div>
  );
}

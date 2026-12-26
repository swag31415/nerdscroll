import { useEffect } from 'preact/hooks';
import { api, type Decks, type FeedCard } from '../api';
import { photoCredit, useSheen } from '../card';
import { currentId, findCard, notForMe, redeal } from '../feed';
import { useKeys } from '../keys';
import { back, go } from '../router';
import { complain, decks, loadDecks, say } from '../state';
import { Bar, Icon } from '../ui';
import { deckOf, foilOf, rateText, readership, signed, sum, termReason, termTitle } from '../words';
import { useFeedKeys } from './feed';

/** "More like this" and "Fewer" change a deck's weight, so they need to know which deck that is. */
function tune(card: FeedCard) {
  const { kind, deck } = card.why.deal;
  if (!deck) return null;
  const run = async (change: () => Promise<Decks>, text: (now: Decks) => string, undo: () => Promise<unknown>) => {
    try {
      const now = await change();
      decks.value = now;
      say(text(now), async () => { await undo(); await loadDecks(); await redeal(); });
      await redeal();
    } catch (error) {
      complain(error);
    }
  };
  const mine = decks.value?.decks.find(({ id }) => id === deck.id);
  if (mine) {
    const adjust = (way: 'more' | 'fewer') => {
      const { min, max } = decks.value!.limits.weight;
      if (way === 'more' ? mine.weight >= max : mine.weight <= min) {
        return say(`${mine.label} is already as ${way === 'more' ? 'high' : 'low'} as it goes`);
      }
      return run(
        () => api.updateDeck(deck.id, { adjust: way }),
        (now) => `${way === 'more' ? 'More' : 'Fewer'} ${mine.label}: now ${Math.round(now.decks.find(({ id }) => id === deck.id)?.sharePercent ?? 0)}% of your feed`,
        () => api.updateDeck(deck.id, { weight: mine.weight }),
      );
    };
    return { more: () => adjust('more'), fewer: () => adjust('fewer'), fewerLabel: `Fewer ${mine.label}` };
  }
  if (!decks.value) return null;
  const rate = decks.value.wildRate;
  return {
    more: () => run(() => api.addDeck({ key: deck.key }), () => `${deck.label} is now one of your decks`, () => api.removeDeck(deck.id)),
    fewer: () => {
      if (kind !== 'wild' || rate === 0) return say(rate === 0 ? 'Wild cards are already off' : `${deck.label} isn't one of your decks`);
      const lower = Math.max(0, Math.round((rate - 0.05) * 100) / 100);
      return run(async () => { await api.setWildRate(lower); return api.decks(); }, () => `Fewer wild cards: ${rateText(lower)}`, () => api.setWildRate(rate));
    },
    fewerLabel: 'Fewer wild cards',
  };
}

export function CardBack({ id }: { id: string }) {
  const card = findCard(id);
  const ref = useSheen();
  useEffect(() => {
    // After a reload there is no dealt card to turn over.
    if (!card) go('', { replace: true });
    else currentId.value = id;
    if (!decks.value) loadDecks().catch(() => {});
  }, [id]);
  const leave = () => back('');
  useFeedKeys(card);
  useKeys({ w: leave, Escape: leave, x: () => { if (card) { leave(); notForMe(card); } } });
  if (!card) return <div ref={ref as never} />;

  const { terms, score, deal } = card.why;
  const most = Math.max(1, ...terms.map(({ value }) => Math.abs(value)));
  const saved = (deckId: string) => decks.value?.decks.find((deck) => deck.id === deckId)?.savedCount ?? 0;
  const tuning = tune(card);
  return (
    <div class="card-back">
      <button class="back-link" aria-keyshortcuts="W" onClick={leave}><Icon name="back" />Back to the card</button>
      <article ref={ref} class={`card turned ${foilOf(card.grade)}`}>
        <div class="stock-back">
          <div class="why-top">
            <div><h1 tabIndex={-1}>Why you got this card</h1><p>{card.title}</p></div>
            <p class="total mono"><b>{score}</b>SCORE</p>
          </div>
          {terms.map((term, index) => (
            <div key={index} class="term">
              <div class="line"><span>{termTitle(term)}</span><span class={`mono ${term.value < 0 ? 'bad' : ''}`}>{signed(term.value)}</span></div>
              <Bar value={(Math.abs(term.value) / most) * 100} bad={term.value < 0} />
              <p>{termReason(term, saved)}</p>
            </div>
          ))}
          {terms.length === 0 && <p class="note">Nothing you've done counts for or against it. {deal.kind === 'wild' ? "That's what wild cards are for." : ''}</p>}
          <div class="sum mono"><span>{sum(terms)}</span><b>= {score}</b></div>
          <p class="note">
            {deal.kind === 'wild' ? `A wild card from ${deckOf(card)}. ` : deal.kind === 'queued' ? 'You asked for it, so it skipped the queue. ' : 'Not a wild card. '}
            {readership(card.popularity.percentile)}
          </p>
        </div>
      </article>
      {tuning && (
        <div class="actions">
          <button class="button main" onClick={() => void tuning.more()}>More like this</button>
          <button class="button" onClick={() => void tuning.fewer()}>{tuning.fewerLabel}</button>
        </div>
      )}
      <p class="fine">
        Your decks take turns by share; the score picks which card a deck puts down. Only what you do here shapes your feed. Page-view figures are Wikipedia's public counts.
      </p>
      <p class="fine">
        Text: <a href={card.url} target="_blank" rel="noreferrer">Wikipedia</a>, <a href={card.textLicense.url} target="_blank" rel="noreferrer">{card.textLicense.name}</a>.
        {card.image && <> Photo, tinted: {card.image.sourceUrl ? <a href={card.image.sourceUrl} target="_blank" rel="noreferrer">{photoCredit(card.image)}</a> : photoCredit(card.image)}, {card.image.licenseUrl
          ? <a href={card.image.licenseUrl} target="_blank" rel="noreferrer">{card.image.license}</a> : card.image.license}.</>}
      </p>
    </div>
  );
}

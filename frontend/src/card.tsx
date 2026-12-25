import { useEffect, useRef, useState } from 'preact/hooks';
import type { Article, FeedCard, OfflineCard, Photo } from './api';
import { link } from './router';
import { isSaved, toggleSave } from './state';
import { Icon, Key } from './ui';
import { deckOf, foilOf, qualityOf, reason } from './words';

/** One colour per deck name, from the night palette. It says nothing about quality or rarity. */
const SHADES = 10;
const shadeOf = (name: string) => [...name].reduce((hash, letter) => (hash * 31 + letter.charCodeAt(0)) >>> 0, 7) % SHADES;

export function Pattern({ name, small = false }: { name: string; small?: boolean }) {
  return (
    <div class={`pattern shade-${shadeOf(name)}`} role={small ? undefined : 'img'} aria-label={small ? undefined : `No lead image: ${name} pattern`}>
      <svg viewBox="0 0 218 24" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
        {[0, 1, 2, 3, 4].map((n) => <g key={n} transform={`translate(${n * 44 + 3} 2)`}><circle cx="9" cy="10" r="6.5" /><circle cx="25" cy="10" r="6.5" /><path d="M15.5 10h3" /></g>)}
      </svg>
      {!small && <span>{name}</span>}
    </div>
  );
}

/** Lead photos are shown in night-and-cream duotone. The credit says so. */
export function LeadPhoto({ image, title, deck, small = false }: { image: Photo | null; title: string; deck: string; small?: boolean }) {
  const [broken, setBroken] = useState(false);
  if (!image || broken) return <Pattern name={deck} small={small} />;
  return (
    <div class="photo">
      <img src={image.url} alt={small ? '' : `Lead photo of ${title}, tinted`} loading="lazy" decoding="async" onError={() => setBroken(true)} />
      {!small && <div class="sheen" />}
    </div>
  );
}

/** Commons often repeats itself, as in "Unknown author Unknown author". */
export const photoCredit = (image: Photo) => (image.artist || image.credit || 'Wikimedia Commons').replace(/^(.{3,}?)\s*\1$/, '$1');

/** Foil follows the pointer, or the tilt of a phone that shares it without asking. Reduced motion turns both off. */
const still = matchMedia('(prefers-reduced-motion: reduce)');
export function useSheen() {
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    const node = ref.current!;
    const shine = (x: number) => { if (!still.matches) node.style.setProperty('--sheen', `${Math.round(x * 100)}%`); };
    const move = (event: PointerEvent) => {
      const box = node.getBoundingClientRect();
      shine((event.clientX - box.left) / box.width);
    };
    const tilt = (event: DeviceOrientationEvent) => { if (event.gamma !== null) shine(0.5 + Math.max(-1, Math.min(1, event.gamma / 40)) / 2); };
    node.addEventListener('pointermove', move);
    addEventListener('deviceorientation', tilt);
    return () => {
      node.removeEventListener('pointermove', move);
      removeEventListener('deviceorientation', tilt);
    };
  }, []);
  return ref;
}

export function Quality({ deck, grade }: { deck: string; grade: string | null }) {
  const quality = qualityOf(grade);
  return <p class="quality">{deck}{quality && <> · <span class={foilOf(grade) === 'gilt' ? 'featured' : ''}>{quality}</span></>}</p>;
}

function Credit({ image }: { image: Photo | null }) {
  return (
    <p class="credit">
      Text: Wikipedia, CC BY-SA 4.0 · {image ? `Photo: ${photoCredit(image)}, ${image.license}, tinted` : 'No lead image'}
    </p>
  );
}

export function CardFront({ card, onWhy }: { card: FeedCard; onWhy: () => void }) {
  const deck = deckOf(card);
  const minutes = card.readMinutes;
  return (
    <div class="stock">
      <div class="name">
        <h2 id={`name-${card.id}`}>{card.title}</h2>
        {card.why.deal.kind === 'wild' && <span class="tag mono">WILD CARD</span>}
      </div>
      <LeadPhoto image={card.image} title={card.title} deck={deck} />
      <Quality deck={deck} grade={card.grade} />
      <p class="summary">{card.summary}</p>
      <button class="reason" aria-keyshortcuts="W" onClick={onWhy}>
        <span>{reason(card).map((part, index) => (typeof part === 'string' ? part : <b key={index}>{part.b}</b>))}</span>
        <span class="why"><Icon name="flip" size={14} weight={2.5} />Why</span>
      </button>
      <p class="score mono">SCORE {card.why.score}{minutes ? ` · ${minutes} MIN READ` : ''}</p>
      <Credit image={card.image} />
    </div>
  );
}

export function KeptCard({ card }: { card: OfflineCard }) {
  const ref = useSheen();
  const deck = card.deck ?? 'Wikipedia';
  return (
    <article ref={ref} class={`card ${foilOf(card.grade)}`}>
      <div class="stock">
        <div class="name"><h2>{card.title}</h2>{card.kind === 'wild' && <span class="tag mono">WILD CARD</span>}</div>
        <LeadPhoto image={card.image} title={card.title} deck={deck} />
        <Quality deck={deck} grade={card.grade} />
        <p class="summary full">{card.summary}</p>
        {card.readMinutes ? <p class="score mono">{card.readMinutes} MIN READ</p> : null}
        <Credit image={card.image} />
      </div>
    </article>
  );
}

export function SaveButton({ article, class: name = 'button main' }: { article: Pick<Article, 'id' | 'state'>; class?: string }) {
  const saved = isSaved(article);
  return (
    <button class={name} aria-pressed={saved} aria-keyshortcuts="S" onClick={() => void toggleSave(article)}>
      <Icon name="save" size={19} weight={2.2} filled={saved} />{saved ? 'Saved' : 'Save'}<Key>S</Key>
    </button>
  );
}

export function Actions({ card, onDismiss }: { card: FeedCard; onDismiss: () => void }) {
  return (
    <div class="actions">
      <button class="button" aria-keyshortcuts="X" onClick={onDismiss}><Icon name="no" size={19} weight={2.2} />Not for me<Key>X</Key></button>
      <SaveButton article={card} />
      <a class="button" aria-keyshortcuts="R" href={link.read(card.id)}><Icon name="read" size={19} weight={2.2} />Read<Key>R</Key></a>
    </div>
  );
}

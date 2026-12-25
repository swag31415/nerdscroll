import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { api, ApiError, type Reader as ReaderData } from '../api';
import { LeadPhoto, photoCredit, Quality, SaveButton } from '../card';
import { addAsNext, findCard } from '../feed';
import { useKeys } from '../keys';
import { back } from '../router';
import { complain, refreshToday, textSize, toggleSave } from '../state';
import { Dialog, ErrorCard, Icon, Loading } from '../ui';
import { deckOf } from '../words';

const HOLD_MS = 500;
const IDLE_MS = 60_000;
const REPORT_MS = 10_000;
const SIZES = ['Small', 'Medium', 'Large', 'Larger', 'Largest'];

/** Counts time while the tab is visible and the reader has done something in the last minute. */
function useReadingTime(articleId: string | undefined) {
  useEffect(() => {
    if (!articleId) return;
    const readId = crypto.randomUUID();
    let active = 0;
    let reported = 0;
    let last = performance.now();
    let touched = last;
    const count = () => {
      const now = performance.now();
      if (!document.hidden && now - touched < IDLE_MS) active += Math.min(now - last, 2000);
      last = now;
    };
    const report = () => {
      count();
      if (active - reported < 1000) return;
      reported = active;
      api.events([{ articleId, type: 'read', readId, activeMs: Math.round(active) }]).catch(() => {});
    };
    const touch = () => { touched = performance.now(); };
    const hide = () => { if (document.hidden) report(); else last = performance.now(); };
    const tick = setInterval(count, 1000);
    const send = setInterval(report, REPORT_MS);
    const actions = ['scroll', 'pointermove', 'pointerdown', 'keydown'] as const;
    for (const name of actions) addEventListener(name, touch, { passive: true });
    document.addEventListener('visibilitychange', hide);
    addEventListener('pagehide', report);
    return () => {
      report();
      clearInterval(tick);
      clearInterval(send);
      for (const name of actions) removeEventListener(name, touch);
      document.removeEventListener('visibilitychange', hide);
      removeEventListener('pagehide', report);
      refreshToday();
    };
  }, [articleId]);
}

/** Tap opens a link here. Holding it, or pressing N on it, offers to deal it as the next card. */
function useLinkHold(onHold: (title: string) => void, ready: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    let timer = 0;
    let start = { x: 0, y: 0 };
    let held = false;
    const titleOf = (target: EventTarget | null) => (target instanceof Element ? target.closest<HTMLElement>('a[data-title]')?.dataset.title : undefined);
    const cancel = () => clearTimeout(timer);
    const down = (event: PointerEvent) => {
      held = false;
      const title = titleOf(event.target);
      cancel();
      if (!title || event.button !== 0) return;
      start = { x: event.clientX, y: event.clientY };
      timer = window.setTimeout(() => { held = true; onHold(title); }, HOLD_MS);
    };
    const move = (event: PointerEvent) => { if (Math.hypot(event.clientX - start.x, event.clientY - start.y) > 10) cancel(); };
    const click = (event: MouseEvent) => {
      cancel();
      if (held) event.preventDefault();
      held = false;
    };
    const menu = (event: Event) => { if (titleOf(event.target) && (held || matchMedia('(pointer: coarse)').matches)) event.preventDefault(); };
    const drag = (event: DragEvent) => event.preventDefault();
    const key = (event: KeyboardEvent) => {
      const title = titleOf(event.target);
      if (!title || event.key.toLowerCase() !== 'n' || event.metaKey || event.ctrlKey || event.altKey) return;
      event.preventDefault();
      onHold(title);
    };
    node.addEventListener('pointerdown', down);
    node.addEventListener('pointermove', move);
    node.addEventListener('pointerup', cancel);
    node.addEventListener('pointercancel', cancel);
    node.addEventListener('click', click);
    node.addEventListener('contextmenu', menu);
    node.addEventListener('dragstart', drag);
    node.addEventListener('keydown', key);
    return () => {
      cancel();
      node.removeEventListener('pointerdown', down);
      node.removeEventListener('pointermove', move);
      node.removeEventListener('pointerup', cancel);
      node.removeEventListener('pointercancel', cancel);
      node.removeEventListener('click', click);
      node.removeEventListener('contextmenu', menu);
      node.removeEventListener('dragstart', drag);
      node.removeEventListener('keydown', key);
    };
  }, [ready]);
  return ref;
}

/** The server allows only safe tags here (docs/api.md), and the page's CSP blocks inline script as well. */
function Section({ index, level, title, html }: { index: number; level: number; title: string; html: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    // Wikipedia puts lead pictures before the first sentence. The lead photo is already above, so begin with words.
    const box = ref.current;
    const words = index === 0 && box?.querySelector(':scope > p');
    if (!box || !words) return;
    words.after(...[...box.children].filter((node) => node.matches('figure') && node.compareDocumentPosition(words) & Node.DOCUMENT_POSITION_FOLLOWING));
  }, [html]);
  useEffect(() => {
    for (const wide of ref.current?.querySelectorAll<HTMLElement>('table, math[display="block"]') ?? []) {
      if (wide.scrollWidth > wide.clientWidth) wide.tabIndex = 0; // Scrollable by keyboard.
    }
  }, [html]);
  const Heading = `h${Math.min(6, Math.max(2, level))}` as 'h2';
  return (
    <section id={`section-${index}`} class="article-section">
      {title && <Heading tabIndex={-1}>{title}</Heading>}
      <div ref={ref} dangerouslySetInnerHTML={{ __html: html }} />
    </section>
  );
}

export function Reader({ id, title }: { id?: string; title?: string }) {
  const [data, setData] = useState<ReaderData | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [tries, setTries] = useState(0);
  const [progress, setProgress] = useState(0);
  const [section, setSection] = useState(0);
  const [held, setHeld] = useState('');
  const [adding, setAdding] = useState(false);
  const [sizing, setSizing] = useState(false);

  useEffect(() => {
    let stale = false;
    setData(null);
    setError(null);
    setHeld('');
    (id ? api.read(id) : api.readTitle(title!)).then(
      (result) => { if (!stale) setData(result); },
      (problem) => { if (!stale) setError(problem); },
    );
    return () => { stale = true; };
  }, [id, title, tries]);

  const article = data?.article;
  useReadingTime(article?.id);
  const body = useLinkHold(setHeld, data !== null);

  // Chapters are the top-level sections; subsections stay with their chapter.
  const chapters = (data?.sections ?? []).map((part, index) => ({ ...part, index })).filter(({ level, index }) => index === 0 || level <= 2);
  useEffect(() => {
    if (!data) return;
    document.title = `${data.article.title} · NerdScroll`;
    let frame = 0;
    const update = () => {
      frame = 0;
      const room = document.documentElement.scrollHeight - innerHeight;
      setProgress(room > 0 ? Math.min(1, scrollY / room) : 1);
      const passed = chapters.filter(({ index }) => (document.getElementById(`section-${index}`)?.getBoundingClientRect().top ?? Infinity) < innerHeight * 0.35);
      setSection(passed.at(-1)?.index ?? 0);
    };
    const scrolled = () => { frame ||= requestAnimationFrame(update); };
    update();
    addEventListener('scroll', scrolled, { passive: true });
    return () => { removeEventListener('scroll', scrolled); cancelAnimationFrame(frame); };
  }, [data]);

  const addNext = async (name: string) => {
    if (adding) return;
    setAdding(true);
    try {
      // Links only carry a title. Looking it up also makes the article available to this reader.
      const { article: target } = await api.readTitle(name);
      await addAsNext(target.id, target.title);
      setHeld('');
    } catch (problem) {
      complain(problem);
    } finally {
      setAdding(false);
    }
  };

  const dealt = article && findCard(article.id);
  const minutes = data?.readMinutes ?? 0;
  const leave = () => back('');
  useKeys({ Escape: () => (held ? setHeld('') : leave()), s: () => { if (article) void toggleSave(article); } });

  const jumpTo = (index: number) => {
    const node = document.getElementById(`section-${index}`)!;
    if (index === 0) scrollTo({ top: 0 });
    else node.scrollIntoView({ block: 'start' });
    node.querySelector<HTMLElement>('h2')?.focus({ preventScroll: true });
  };

  return (
    <div class={`reader size-${textSize.value}`}>
      <header class="reader-top">
        <button class="icon-button bare" aria-label="Back" onClick={leave}><Icon name="back" size={22} /></button>
        <span class="mono">{data ? `${Math.max(1, Math.ceil(progress * minutes))} of ${minutes} min` : ''}</span>
        <button class="icon-button edge" aria-label="Text size" onClick={() => setSizing(true)}>Aa</button>
      </header>
      {!data && !error && <Loading>Opening the article…</Loading>}
      {error !== null && (
        <ErrorCard error={error} onRetry={error instanceof ApiError && error.status === 404 ? undefined : () => setTries(tries + 1)}>
          {error instanceof ApiError && error.code === 'OFFLINE' ? 'Articles need a connection. Your kept cards are still in the feed.' : undefined}
        </ErrorCard>
      )}
      {data && article && (
        <main class="article">
          {article.image && (
            <>
              <LeadPhoto image={article.image} title={article.title} deck={dealt ? deckOf(dealt) : deckOf(article)} />
              <p class="credit">
                Photo: {article.image.sourceUrl ? <a href={article.image.sourceUrl} target="_blank" rel="noreferrer">{photoCredit(article.image)}</a> : photoCredit(article.image)}, {article.image.licenseUrl
                  ? <a href={article.image.licenseUrl} target="_blank" rel="noreferrer">{article.image.license}</a> : article.image.license}, tinted
              </p>
            </>
          )}
          <Quality deck={dealt ? deckOf(dealt) : deckOf(article)} grade={article.grade} />
          <h1 tabIndex={-1}>{article.title}</h1>
          {chapters.length > 1 && (
            <nav class="chapters" aria-label="Sections">
              {chapters.map(({ index, title: name }) => (
                <button key={index} aria-current={index === section ? 'true' : undefined} onClick={() => jumpTo(index)}>{index === 0 ? 'Overview' : name}</button>
              ))}
            </nav>
          )}
          <div ref={body} class="article-text">
            {data.sections.map((part, index) => <Section key={`${article.id}-${index}`} index={index} {...part} />)}
          </div>
          <p class="fine">
            Text: <a href={article.url} target="_blank" rel="noreferrer">Wikipedia</a>, <a href={article.textLicense.url} target="_blank" rel="noreferrer">{article.textLicense.name}</a>.
            Shortened: info boxes, references and galleries are on Wikipedia.
          </p>
        </main>
      )}
      {data && article && (
        <footer class="reader-bottom">
          {held ? (
            <div class="held" role="group" aria-label={`Link: ${held}`}>
              <span>{held}</span>
              <a href={`#article/${encodeURIComponent(held)}`}>Open</a>
              <button ref={(node) => node?.focus({ preventScroll: true })} disabled={adding} onClick={() => void addNext(held)}>{adding ? 'Adding…' : 'Next card'}</button>
              <button class="close" aria-label="Close" onClick={() => setHeld('')}><Icon name="no" size={16} /></button>
            </div>
          ) : <p class="hold-hint">Tap a link to read it here. Hold it<span class="keys-only"> (or press N on it)</span> to add it as your next card.</p>}
          <div class="actions">
            <SaveButton article={article} class="button ink" />
            <a class="button edge" href={article.url} target="_blank" rel="noreferrer"
              onClick={() => { api.events([{ articleId: article.id, type: 'opened' }]).catch(() => {}); }}><Icon name="out" size={18} />Wikipedia</a>
          </div>
        </footer>
      )}
      {sizing && (
        <Dialog sheet title="Text size" onClose={() => setSizing(false)}>
          <div class="sizes" role="radiogroup" aria-label="Text size">
            {SIZES.map((name, index) => (
              <label key={name} class={`size-choice size-${index}`}>
                <input type="radio" name="size" checked={textSize.value === String(index)} onChange={() => { textSize.value = String(index); }} />
                <span aria-hidden="true">Aa</span><small>{name}</small>
              </label>
            ))}
          </div>
          <button class="button main" onClick={() => setSizing(false)}>Done</button>
        </Dialog>
      )}
    </div>
  );
}

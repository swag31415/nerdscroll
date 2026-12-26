import type { ComponentChildren } from 'preact';
import { useEffect, useId, useRef, useState } from 'preact/hooks';
import { api, ApiError, type Suggestion } from './api';
import { back } from './router';
import { message, toast, undoLast } from './state';
import { plural } from './words';

const PATHS = {
  back: <path d="M15 5l-7 7 7 7" />,
  history: <><circle cx="12" cy="12" r="8" /><path d="M12 8v4l3 2" /></>,
  flip: <path d="M4 12a8 8 0 0 1 14-5.3M20 12a8 8 0 0 1-14 5.3M18 3v4h-4M6 21v-4h4" />,
  no: <path d="M6 6l12 12M18 6L6 18" />,
  save: <path d="M6 3h12v18l-6-4-6 4z" />,
  read: <path d="M3 5h7a2 2 0 0 1 2 2v13a2 2 0 0 0-2-2H3zM21 5h-7a2 2 0 0 0-2 2v13a2 2 0 0 1 2-2h7z" />,
  feed: <><rect x="5" y="3" width="14" height="18" rx="2.5" /><path d="M9 8h6M9 12h6" /></>,
  binder: <><rect x="5" y="3" width="15" height="18" rx="2" /><path d="M5 7H3M5 12H3M5 17H3M10 3v18" /></>,
  decks: <><rect x="9" y="4" width="11" height="15" rx="2" transform="rotate(12 14 12)" /><rect x="4" y="5" width="11" height="15" rx="2" /></>,
  tuning: <><circle cx="7" cy="13" r="4" /><circle cx="17" cy="13" r="4" /><path d="M11 13h2M3 13l-1-4M21 13l1-4" /></>,
  search: <><circle cx="11" cy="11" r="7" /><path d="M20 20l-4-4" /></>,
  down: <path d="M6 9l6 6 6-6" />,
  list: <path d="M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01" />,
  grid: <><rect x="4" y="4" width="6.5" height="7" rx="1" /><rect x="13.5" y="4" width="6.5" height="7" rx="1" /><rect x="4" y="14" width="6.5" height="6" rx="1" /><rect x="13.5" y="14" width="6.5" height="6" rx="1" /></>,
  plus: <path d="M12 6v12M6 12h12" />,
  minus: <path d="M6 12h12" />,
  check: <path d="M5 12l5 5 9-10" />,
  mute: <path d="M4 9h4l5-4v14l-5-4H4zM17 9l4 6M21 9l-4 6" />,
  undo: <path d="M9 14L4 9l5-5M4 9h10a6 6 0 0 1 0 12h-3" />,
  account: <><circle cx="12" cy="8" r="4" /><path d="M4 21a8 8 0 0 1 16 0" /></>,
  out: <path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5" />,
  copy: <><rect x="8" y="8" width="12" height="12" rx="2" /><path d="M16 8V5a1 1 0 0 0-1-1H5a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h3" /></>,
};
export type IconName = keyof typeof PATHS;

export function Icon({ name, size = 20, weight = 2, filled = false }: { name: IconName; size?: number; weight?: number; filled?: boolean }) {
  return (
    <svg class="icon" width={size} height={size} viewBox="0 0 24 24" fill={filled ? 'currentColor' : 'none'} stroke="currentColor"
      stroke-width={weight} stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">{PATHS[name]}</svg>
  );
}

/** One file for every pose, so the final cut-out only has to replace img/mascot.png. */
export function Mascot({ height, class: name = '' }: { height: number; class?: string }) {
  return <img class={`mascot ${name}`} src="/img/mascot.png" alt="" height={height} width={Math.round(height * 442 / 540)} />;
}

export function Wordmark({ size = 32 }: { size?: number }) {
  return <span class="wordmark"><img src="/icons/mark-96.png" alt="" width={size} height={size} />nerdscroll</span>;
}

export function Key({ children }: { children: string }) {
  return <span class="key mono" aria-hidden="true">{children}</span>;
}

export function Title({ children, backTo, end }: { children: ComponentChildren; backTo?: string; end?: ComponentChildren }) {
  return (
    <div class={`title ${backTo === undefined ? '' : 'with-back'}`}>
      {backTo !== undefined && <button class="icon-button bare" aria-label="Back" onClick={() => back(backTo)}><Icon name="back" size={22} /></button>}
      <h1 tabIndex={-1}>{children}</h1>
      {end}
    </div>
  );
}

export function Bar({ value, bad = false }: { value: number; bad?: boolean }) {
  return <div class="bar"><div class={bad ? 'bad' : ''} style={{ width: `${Math.max(0, Math.min(100, value))}%` }} /></div>;
}

/** Native dialogs keep focus inside, close on Escape and make the page behind inert. */
export function Dialog({ title, note, onClose, children, sheet = false }: { title: string; note?: ComponentChildren; onClose: () => void; children: ComponentChildren; sheet?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  useEffect(() => {
    const dialog = ref.current!;
    const opener = document.activeElement;
    dialog.showModal();
    return () => {
      dialog.close();
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true });
    };
  }, []);
  return (
    <dialog ref={ref} class={sheet ? 'sheet' : ''} aria-labelledby={id}
      onCancel={(event) => { event.preventDefault(); onClose(); }}
      onClick={(event) => { if (event.target === ref.current) onClose(); }}>
      <div class="dialog-body">
        {sheet && <div class="grabber" aria-hidden="true" />}
        <h2 id={id}>{title}</h2>
        {note && <p class="note">{note}</p>}
        {children}
      </div>
    </dialog>
  );
}

export function Toast() {
  const current = toast.value;
  return (
    <div class="toast-place" role="status">
      {current && (
        <div class={`toast ${current.bad ? 'bad' : ''}`}>
          <span>{current.text}</span>
          {current.undo && <button aria-keyshortcuts="U" onClick={() => void undoLast()}><Icon name="undo" size={15} />Undo</button>}
        </div>
      )}
    </div>
  );
}

export function ErrorCard({ title, error, onRetry, children }: { title?: string; error?: unknown; onRetry?: () => void; children?: ComponentChildren }) {
  const code = error instanceof ApiError ? error.code : '';
  return (
    <div class="panel notice" role="alert">
      <h2>{title ?? { WIKIPEDIA_UNAVAILABLE: "Wikipedia isn't answering", OFFLINE: "You're offline", ARTICLE_NOT_FOUND: 'No such article' }[code] ?? "That didn't work"}</h2>
      <p>{children ?? message(error)}</p>
      {onRetry && <button class="button" onClick={onRetry}>Try now</button>}
    </div>
  );
}

export function Loading({ children = 'Fetching from the shelves…' }: { children?: string }) {
  return <p class="loading" role="status">{children}</p>;
}

type FieldProps = {
  label: string; hint?: string; error?: string; value: string; onValue: (value: string) => void;
  type: 'text' | 'email' | 'password'; autocomplete: string; placeholder?: string; required?: boolean; minLength?: number; maxLength?: number;
};
export function Field({ label, hint, error, value, onValue, ...input }: FieldProps) {
  const id = useId();
  const note = error || hint;
  return (
    <div class="field">
      <label for={id}>{label}</label>
      <input {...(input as object)} id={id} value={value} aria-invalid={error ? true : undefined} aria-describedby={note ? `${id}-note` : undefined}
        onInput={(event) => onValue(event.currentTarget.value)} />
      {note && <span id={`${id}-note`} class={error ? 'error-text' : 'hint'}>{note}</span>}
    </div>
  );
}

/** Runs one async action at a time and keeps its error for the form. */
export function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const run = async (action: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await action();
    } catch (problem) {
      setError(message(problem));
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, setError, run };
}

/** Calls back when the end of a list comes near. */
export function Sentinel({ onNear }: { onNear: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const callback = useRef(onNear);
  callback.current = onNear;
  useEffect(() => {
    const observer = new IntersectionObserver((found) => { if (found.some(({ isIntersecting }) => isIntersecting)) callback.current(); }, { rootMargin: '1500px' });
    observer.observe(ref.current!);
    return () => observer.disconnect();
  });
  return <div ref={ref} class="sentinel" aria-hidden="true" />;
}

// --- Topic search -----------------------------------------------------------------------

const starters: { names: Array<{ key: string; label: string }> } = { names: [] };
export const rememberStarters = (topics: Array<{ key: string; label: string }>) => { starters.names = topics; };

function distance(a: string, b: string) {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const next = [i];
    for (let j = 1; j <= b.length; j += 1) next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length];
}
const close = (text: string) => starters.names
  .map((topic) => ({ topic, off: Math.min(...topic.label.toLowerCase().split(/\s+/).concat(topic.label.toLowerCase()).map((word) => distance(text.toLowerCase(), word))) }))
  .filter(({ off }) => off <= Math.max(1, Math.floor(text.length / 3))).sort((a, b) => a.off - b.off).slice(0, 2).map(({ topic }) => topic);

export function TopicSearch({ label, placeholder, followed, onPick, showLabel = false }: {
  label: string; placeholder?: string; followed: Set<string>; onPick: (topic: { key: string; label: string }) => void; showLabel?: boolean;
}) {
  const [text, setText] = useState('');
  const [found, setFound] = useState<{ for: string; suggestions: Suggestion[]; partial: boolean } | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [tries, setTries] = useState(0);
  const query = text.trim();
  useEffect(() => {
    setError(null);
    if (query.length < 2) { setFound(null); return; }
    let stale = false;
    const timer = setTimeout(() => {
      api.searchTopics(query).then(
        (result) => { if (!stale) setFound({ for: query, ...result }); },
        (problem) => { if (!stale) { setFound(null); setError(problem); } },
      );
    }, 300);
    return () => { stale = true; clearTimeout(timer); };
  }, [query, tries]);

  const pick = (topic: { key: string; label: string }) => {
    onPick(topic);
    setText('');
  };
  const useful = (found?.suggestions ?? []).filter((topic) => topic.type !== 'search' || topic.articleCount !== 0);
  return (
    <div class="topic-search">
      {showLabel && <span class="label" aria-hidden="true">{label}</span>}
      <div class="search-box big">
        <Icon name="search" size={18} />
        <input type="search" value={text} placeholder={placeholder} aria-label={label} autocomplete="off" autocapitalize="off" maxLength={100}
          onInput={(event) => setText(event.currentTarget.value)} />
      </div>
      <div role="status" class="visually-hidden">{found && query ? plural(useful.length, 'topic') + ' found' : ''}</div>
      {query.length >= 2 && useful.length > 0 && (
        <ul class="results">
          {useful.map((topic) => {
            const have = followed.has(topic.key);
            return (
              <li key={topic.key}>
                <button disabled={have} aria-label={have ? `${topic.label}, already a deck` : `Add ${topic.type === 'search' ? 'anything about ' : ''}${topic.label}`} onClick={() => pick(topic)}>
                  <span>{topic.type === 'search' ? <>Anything about “{topic.label}”</> : topic.label}
                    <small>{topic.type === 'starter' ? 'Starter deck' : topic.articleCount === null ? '' : plural(topic.articleCount, 'article')}</small></span>
                  <Icon name={have ? 'check' : 'plus'} size={18} />
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {found && found.for === query && useful.length === 0 && (
        <div class="panel notice">
          <h2>Nothing called “{query}”</h2>
          <p>{found.partial ? "Wikipedia isn't answering, so only starter decks were searched." : close(query).length > 0
            ? <>Did you mean {close(query).map((topic, index) => <>{index > 0 && ' or '}<button class="text-link" onClick={() => pick(topic)}>{topic.label}</button></>)}?</>
            : 'Check the spelling, or try something broader.'}</p>
        </div>
      )}
      {error !== null && <ErrorCard error={error} onRetry={() => setTries(tries + 1)} />}
    </div>
  );
}

import { render } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { cards, currentCard, currentId, offlineCards } from './feed';
import { useKeys } from './keys';
import { readOffline } from './offline';
import { go, restoreScroll, route } from './router';
import { Account } from './screens/account';
import { Admin } from './screens/admin';
import { Binder } from './screens/binder';
import { Decks } from './screens/decks';
import { Forgot, Reset, SignUp, Welcome } from './screens/door';
import { Feed } from './screens/feed';
import { History } from './screens/history';
import { Reader } from './screens/reader';
import { Start } from './screens/start';
import { Tuning } from './screens/tuning';
import { CardBack } from './screens/why';
import { boot, bootError, isOffline, keysOn, me, refreshToday, today, undoLast } from './state';
import { Dialog, ErrorCard, Icon, type IconName, Mascot, Toast, Wordmark } from './ui';
import { deckOf, signed, termTitle } from './words';

const TABS: Array<[path: string, name: string, icon: IconName]> = [['', 'Feed', 'feed'], ['binder', 'Binder', 'binder'], ['decks', 'Decks', 'decks'], ['tuning', 'Tuning', 'tuning']];
const TITLES: Record<string, string> = { binder: 'Your binder', history: 'History', decks: 'Your decks', tuning: 'Tuning', account: 'Account', admin: 'Library admin', card: 'Why this card', signup: 'Create an account', forgot: 'Forgot password', reset: 'New password', start: 'Pick your topics', read: 'Reader', article: 'Reader' };
const KEYS: Array<[string, string]> = [['J', 'next card'], ['K', 'previous card'], ['S', 'save, or unsave'], ['X', 'not for me'], ['U', 'undo'], ['R', 'read'], ['W', 'why, and back'], ['N', 'add a focused link as the next card'], ['Esc', 'go back'], ['?', 'this list']];

const signals = { showKeys: { set: (_on: boolean) => {} } };

function Tabs({ side = false }: { side?: boolean }) {
  const name = route.value.name === 'card' ? 'feed' : route.value.name;
  const tabs = side ? [...TABS, ['history', 'History', 'history'] as (typeof TABS)[number]] : TABS;
  return (
    <nav aria-label="Main" class={side ? 'side-tabs' : 'tabs'}>
      {tabs.map(([path, label, icon]) => (
        <a key={path} href={`#/${path}`} aria-current={name === (path || 'feed') ? 'page' : undefined}><Icon name={icon} size={side ? 20 : 22} />{label}</a>
      ))}
    </nav>
  );
}

function Sidebar() {
  const key = (letter: string) => <span class="mono">{letter}</span>;
  return (
    <aside class="sidebar" aria-label="NerdScroll">
      <a class="home" href="#/" aria-label="NerdScroll, go to the feed"><Wordmark size={38} /></a>
      <Tabs side />
      <div class="side-end">
        <a class="side-account" href="#/account" aria-current={route.value.name === 'account' ? 'page' : undefined}><Icon name="account" />Account</a>
        <Mascot height={90} />
        <p>{key('J K')} next, previous · {key('S')} save<br />{key('X')} not for me · {key('U')} undo<br />{key('R')} read · {key('W')} why · <button class="text-link" aria-keyshortcuts="?" onClick={() => signals.showKeys.set(true)}>{key('?')} all keys</button></p>
      </div>
    </aside>
  );
}

function Rail() {
  const card = currentCard.value;
  const all = cards.value;
  const next = all.slice(all.findIndex(({ id }) => id === card?.id) + 1).slice(0, 3);
  useEffect(() => refreshToday(0), []);
  if (!card || offlineCards.value) return <aside class="rail" aria-label="About this card" />;
  return (
    <aside class="rail" aria-label="About this card">
      <section class="rail-why">
        <div class="line"><h2>Why this card</h2><span class="mono total">{card.why.score}</span></div>
        <dl class="mono">
          {card.why.terms.map((term, index) => <div key={index}><dt>{termTitle(term).replace(/^Your /, '')}</dt><dd class={term.value < 0 ? 'bad' : ''}>{signed(term.value)}</dd></div>)}
        </dl>
        {route.value.name === 'card' ? null : <a class="text-link" aria-keyshortcuts="W" href={`#/card/${encodeURIComponent(card.id)}`} onClick={() => { currentId.value = card.id; }}>Turn the card over</a>}
      </section>
      {next.length > 0 && (
        <section class="panel pad">
          <h2>Up next</h2>
          <ul class="next">
            {next.map((item) => (
              <li key={item.id}><span>{item.title}</span>{item.why.deal.kind === 'wild' ? <small class="mono wild">WILD CARD</small> : <small>{item.why.deal.kind === 'queued' ? 'You asked for it' : deckOf(item)}</small>}</li>
            ))}
          </ul>
        </section>
      )}
      {today.value && <p class="mono today">TODAY · SEEN {today.value.seen} · SAVED {today.value.saved}</p>}
    </aside>
  );
}

function KeysDialog({ onClose }: { onClose: () => void }) {
  return (
    <Dialog title="All keys" note="They work anywhere except while you type." onClose={onClose}>
      <dl class="all-keys">{KEYS.map(([key, what]) => <div key={key}><dt class="mono">{key}</dt><dd>{what}</dd></div>)}</dl>
      <label class="check"><input type="checkbox" checked={keysOn.value === 'on'} onChange={(event) => { keysOn.value = event.currentTarget.checked ? 'on' : 'off'; }} />Use single-key shortcuts</label>
      <button class="button main" onClick={onClose}>Done</button>
    </Dialog>
  );
}

function Screen() {
  const { name, param } = route.value;
  switch (name) {
    case 'card': return <CardBack key={param} id={param} />;
    case 'binder': return <Binder />;
    case 'history': return <History />;
    case 'decks': return <Decks />;
    case 'tuning': return <Tuning />;
    case 'account': return <Account />;
    default: return <Feed />;
  }
}

function SignedIn() {
  const { name, param } = route.value;
  const [keys, setKeys] = useState(false);
  signals.showKeys.set = setKeys;
  useKeys({ u: () => void undoLast(), '?': () => setKeys(true) });
  const help = keys && <KeysDialog onClose={() => setKeys(false)} />;
  if (name === 'start') return <><Start />{help}</>;
  if (name === 'admin' && me.value?.role === 'admin') return <><Admin />{help}</>;
  const reading = name === 'read' || name === 'article';
  const onFeed = !['binder', 'history', 'decks', 'tuning', 'account'].includes(name) && !reading;
  return (
    <div class={`shell ${reading ? 'reading' : ''} ${onFeed ? 'with-rail' : ''}`}>
      <Sidebar />
      {reading ? <Reader key={`${name}/${param}`} {...(name === 'read' ? { id: param } : { title: param })} /> : <main class="middle"><Screen /></main>}
      {onFeed && <Rail />}
      {(onFeed && name !== 'card' || ['binder', 'decks', 'tuning'].includes(name)) && <Tabs />}
      {help}
    </div>
  );
}

function OfflineOnly() {
  return <div class="shell"><main class="middle"><Feed /></main></div>;
}

function App() {
  const { name, param } = route.value;
  const user = me.value;
  const place = `${name}/${param}`;
  const before = useRef('');
  useEffect(() => { void boot(); }, []);
  useEffect(() => {
    if (user === undefined && isOffline.value) void readOffline().then((kept) => { if (kept.length > 0) offlineCards.value = kept; });
    if (user === undefined && !isOffline.value && bootError.value) void boot();
  }, [isOffline.value]);
  useLayoutEffect(() => { restoreScroll(); }, [place, user === undefined]);
  // Tell screen readers and the tab where they are now.
  useEffect(() => {
    document.title = TITLES[name] ? `${TITLES[name]} · NerdScroll` : 'NerdScroll';
    if (before.current && before.current !== place && !document.querySelector('dialog[open]')) {
      const back = name === 'feed' && document.getElementById(`card-${currentId.value}`);
      (back || document.querySelector<HTMLElement>('h1'))?.focus({ preventScroll: true });
    }
    before.current = place;
  }, [place]);
  useEffect(() => {
    if (user === null && !['welcome', 'signup', 'forgot', 'reset'].includes(name)) go('welcome', { replace: true });
    if (user && ['welcome', 'signup', 'forgot'].includes(name)) go(user.hasOnboarding ? '' : 'start', { replace: true });
    if (user && !user.hasOnboarding && name === 'feed') go('start', { replace: true });
  }, [user, name]);

  if (name === 'reset') return <Reset token={param} />;
  if (user === undefined) {
    if (offlineCards.value) return <OfflineOnly />;
    return bootError.value ? <main class="door"><Mascot height={150} /><ErrorCard title={isOffline.value ? "You're offline" : undefined} onRetry={() => void boot()}>{bootError.value}</ErrorCard></main> : <div class="splash"><Mascot height={150} /></div>;
  }
  if (user) return <SignedIn />;
  if (name === 'signup') return <SignUp />;
  if (name === 'forgot') return <Forgot />;
  return <Welcome />;
}

render(<><App /><Toast /></>, document.getElementById('app')!);
if ('serviceWorker' in navigator) addEventListener('load', () => { navigator.serviceWorker.register('/sw.js').catch(() => {}); });

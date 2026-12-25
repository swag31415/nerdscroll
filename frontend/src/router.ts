import { signal } from '@preact/signals';

/** Hash routes: the server needs no fallback, and links inside articles (#article/Title) work as they are. */
export type Route = { name: string; param: string };

function parse(hash: string): Route {
  const text = hash.replace(/^#\/?/, '');
  if (text.startsWith('reset=')) return { name: 'reset', param: text.slice(6) };
  const slash = text.indexOf('/');
  const name = slash < 0 ? text : text.slice(0, slash);
  let param = slash < 0 ? '' : text.slice(slash + 1);
  try { param = decodeURIComponent(param); } catch { /* A stray % in a title. */ }
  return { name: name || 'feed', param };
}

export const route = signal<Route>(parse(location.hash));

// Each history entry gets an index, so going back can restore where the reader was.
const scrolls = new Map<number, number>();
let index: number = history.state?.i ?? 0;
let feedScroll = 0;
let pending = 0;
history.scrollRestoration = 'manual';
history.replaceState({ i: index }, '');

function changed() {
  scrolls.set(index, scrollY);
  if (route.value.name === 'feed') feedScroll = scrollY;
  const next = parse(location.hash);
  const known = history.state?.i as number | undefined;
  if (known === undefined) {
    index += 1;
    history.replaceState({ i: index }, '');
  } else {
    index = known;
  }
  pending = next.name === 'feed' ? feedScroll : known === undefined ? 0 : scrolls.get(index) ?? 0;
  route.value = next;
}
addEventListener('popstate', changed);

/** Called by the shell once the new screen is on the page. */
export function restoreScroll() {
  scrollTo(0, pending);
}

export function forgetFeedScroll() {
  feedScroll = 0;
}

export function go(path: string, { replace = false } = {}) {
  if (replace) {
    history.replaceState({ i: index }, '', `#/${path}`);
    changed();
  } else if (location.hash !== `#/${path}`) {
    location.hash = `#/${path}`;
  }
}

/** Back to where the reader came from, or to `fallback` when this was the first page. */
export function back(fallback = '') {
  if (index > 0) history.back();
  else go(fallback, { replace: true });
}

export const link = {
  read: (id: string) => `#/read/${encodeURIComponent(id)}`,
  card: (id: string) => `#/card/${encodeURIComponent(id)}`,
};

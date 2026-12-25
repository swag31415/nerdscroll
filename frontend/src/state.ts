import { effect, signal } from '@preact/signals';
import { api, ApiError, onSignedOut, type Article, type Decks, type Stats, type User } from './api';
import { clearOffline } from './offline';
import { go } from './router';

/** undefined: not known yet. null: signed out. */
export const me = signal<User | null | undefined>(undefined);
export const bootError = signal('');
export const isOffline = signal(!navigator.onLine);
export const decks = signal<Decks | null>(null);
/** What this page has done since an article was loaded, so every screen agrees. */
export const savedNow = signal<Record<string, boolean>>({});
export const today = signal<Stats | null>(null);

export const isSaved = (article: { id: string; state?: { saved: boolean }; saved?: boolean }) => (
  savedNow.value[article.id] ?? article.state?.saved ?? article.saved ?? false
);

// --- Messages and undo -------------------------------------------------------------

type Undo = () => Promise<unknown> | void;
export const toast = signal<{ text: string; undo?: Undo; bad?: boolean } | null>(null);
let lastUndo: Undo | null = null;
let toastTimer = 0;

export function say(text: string, undo?: Undo, bad = false) {
  toast.value = { text, undo, bad };
  // The U key still works after the message has gone.
  if (undo) lastUndo = undo;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => { toast.value = null; }, undo ? 9000 : 5000);
}

export const message = (error: unknown) => (error instanceof Error ? error.message : 'Something went wrong. Try again.');
export const complain = (error: unknown) => {
  if (error instanceof ApiError && error.code === 'AUTH_REQUIRED') return;
  say(message(error), undefined, true);
};

export async function undoLast() {
  const undo = lastUndo;
  if (!undo) return;
  lastUndo = null;
  toast.value = null;
  try {
    await undo();
    say('Undone');
  } catch (error) {
    complain(error);
  }
}

// --- Actions several screens share ----------------------------------------------------

export async function loadDecks() {
  decks.value = await api.decks();
  return decks.value;
}

export function startOfToday() {
  const date = new Date();
  date.setHours(0, 0, 0, 0);
  return date;
}

let statsTimer = 0;
/** Counts change with every card, so wait for a pause. */
export function refreshToday(delay = 1500) {
  clearTimeout(statsTimer);
  statsTimer = window.setTimeout(() => {
    api.stats(startOfToday().toISOString()).then((stats) => { today.value = stats; }, () => {});
  }, delay);
}

export async function toggleSave(article: Pick<Article, 'id' | 'state'>) {
  const set = async (on: boolean) => {
    const before = savedNow.value[article.id];
    savedNow.value = { ...savedNow.value, [article.id]: on };
    try {
      await api.save(article.id, on);
      refreshToday();
    } catch (error) {
      savedNow.value = { ...savedNow.value, [article.id]: before ?? article.state.saved };
      throw error;
    }
  };
  const on = !isSaved(article);
  const work = set(on);
  // Offered at once, so U works straight after S. The undo waits its turn.
  say(on ? 'Saved to your binder' : 'Taken out of your binder', async () => { await work; await set(!on); });
  try {
    await work;
  } catch (error) {
    lastUndo = null;
    complain(error);
  }
}

// --- Session -----------------------------------------------------------------------------

const resets: Array<() => void> = [];
/** Stores that hold one reader's data empty themselves here. */
export const onReset = (reset: () => void) => resets.push(reset);

export async function boot() {
  bootError.value = '';
  try {
    const { user } = await api.me();
    isOffline.value = false;
    if (!user && me.value !== null) await clearOffline();
    me.value = user;
  } catch (error) {
    if (error instanceof ApiError && error.code === 'OFFLINE') isOffline.value = true;
    bootError.value = message(error);
  }
}

export async function forgetReader() {
  for (const reset of resets) reset();
  me.value = null;
  decks.value = null;
  savedNow.value = {};
  today.value = null;
  toast.value = null;
  lastUndo = null;
  await clearOffline();
}

export async function signOut() {
  try {
    await api.logout();
    await forgetReader();
    go('welcome');
  } catch (error) {
    complain(error);
  }
}

onSignedOut.run = () => {
  if (!me.value) return;
  void forgetReader().then(() => {
    go('welcome');
    say('You were signed out. Sign in again to carry on.');
  });
};

addEventListener('offline', () => { isOffline.value = true; });
addEventListener('online', () => { isOffline.value = false; });

// --- Preferences kept on this device -------------------------------------------------------

function kept(name: string, fallback: string) {
  let initial = fallback;
  try { initial = localStorage.getItem(name) ?? fallback; } catch { /* Private mode. */ }
  const value = signal(initial);
  effect(() => { const next = value.value; try { localStorage.setItem(name, next); } catch { /* Private mode. */ } });
  return value;
}
export const textSize = kept('text-size', '1');
export const keysOn = kept('keys', 'on');
export const binderView = kept('binder-view', 'grid');

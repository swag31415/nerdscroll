import { signal } from '@preact/signals';
import type { OfflineCard } from './api';

/** The last 50 dealt cards and their photos, kept on this device for one reader and cleared on sign-out. */
const CARDS = 'offline-cards';
const PHOTOS = 'offline-photos';
const PATH = '/api/feed/offline?count=50';
const EVERY_MS = 60_000;

export const kept = signal<{ cards: number; bytes: number } | null>(null);
const supported = 'caches' in globalThis;
let lastSync = 0;

const setting = {
  get off() { try { return localStorage.getItem('offline-cards') === 'off'; } catch { return false; } },
  set off(value: boolean) { try { localStorage.setItem('offline-cards', value ? 'off' : 'on'); } catch { /* Private mode. */ } },
};
export const keepsOffline = signal(supported && !setting.off);

export async function readOffline(): Promise<OfflineCard[]> {
  if (!supported) return [];
  try {
    const response = await (await caches.open(CARDS)).match(PATH);
    return response ? (await response.json()).cards : [];
  } catch {
    return [];
  }
}

export async function measureOffline() {
  if (!supported) return;
  const cards = await readOffline();
  const photos = await caches.open(PHOTOS);
  let bytes = JSON.stringify(cards).length;
  for (const request of await photos.keys()) bytes += (await (await photos.match(request))?.blob())?.size ?? 0;
  kept.value = { cards: cards.length, bytes };
}

export async function syncOffline({ now = false } = {}) {
  if (!keepsOffline.value || (!now && Date.now() - lastSync < EVERY_MS)) return;
  lastSync = Date.now();
  try {
    const response = await fetch(PATH);
    if (!response.ok) return;
    const { cards } = await response.clone().json() as { cards: OfflineCard[] };
    await (await caches.open(CARDS)).put(PATH, response);
    const photos = await caches.open(PHOTOS);
    const wanted = new Set(cards.flatMap(({ image }) => image?.url ?? []));
    const have = new Set((await photos.keys()).map(({ url }) => url));
    await Promise.all([...have].filter((url) => !wanted.has(url)).map((url) => photos.delete(url)));
    for (const url of wanted) {
      if (have.has(url)) continue;
      // One missing photo must not cost the rest: the card falls back to its deck's pattern.
      await fetch(url).then((photo) => photo.ok ? photos.put(url, photo) : undefined).catch(() => {});
      if (!keepsOffline.value) return;
    }
  } catch { /* Offline or out of space. The next page of the feed tries again. */ }
}

export async function clearOffline() {
  lastSync = 0;
  if (supported) await Promise.all([caches.delete(CARDS), caches.delete(PHOTOS)]).catch(() => {});
  kept.value = { cards: 0, bytes: 0 };
}

export async function setKeepsOffline(on: boolean) {
  setting.off = !on;
  keepsOffline.value = on;
  if (on) await syncOffline({ now: true });
  else await clearOffline();
  await measureOffline();
}

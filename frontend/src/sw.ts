/// <reference lib="webworker" />
/** Keeps the app itself for offline use. Offline cards are stored by the page (offline.ts), because they belong to one reader. */
declare const SHELL: string[];
declare const VERSION: string;
const worker = self as unknown as ServiceWorkerGlobalScope;
const APP = `app-${VERSION}`;
const CARD_PHOTOS = 'offline-photos';

worker.addEventListener('install', (event) => {
  event.waitUntil(caches.open(APP)
    .then((cache) => cache.addAll(SHELL.map((path) => new Request(path, { cache: 'reload' }))))
    .then(() => worker.skipWaiting()));
});

worker.addEventListener('activate', (event) => {
  event.waitUntil(caches.keys()
    .then((names) => Promise.all(names.filter((name) => name.startsWith('app-') && name !== APP).map((name) => caches.delete(name))))
    .then(() => worker.clients.claim()));
});

async function page(request: Request) {
  try {
    return await fetch(request);
  } catch (error) {
    const kept = await caches.match('/');
    if (kept) return kept;
    throw error;
  }
}

/** Hashed scripts and fonts never change, so a kept copy is always right. */
async function asset(request: Request) {
  const kept = await caches.match(request);
  if (kept) return kept;
  const response = await fetch(request);
  if (response.ok) await (await caches.open(APP)).put(request, response.clone());
  return response;
}

/** Photos come from Wikimedia as usual; the copies kept for offline cards are only a fallback. */
async function photo(request: Request) {
  try {
    return await fetch(request);
  } catch (error) {
    const kept = await (await caches.open(CARD_PHOTOS)).match(request.url);
    if (kept) return kept;
    throw error;
  }
}

worker.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== location.origin) {
    if (request.destination === 'image') event.respondWith(photo(request));
  } else if (request.mode === 'navigate') {
    if (!url.pathname.startsWith('/api/')) event.respondWith(page(request));
  } else if (/^\/(assets|fonts|img|icons)\//.test(url.pathname)) {
    event.respondWith(asset(request));
  }
});

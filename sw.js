// Service worker: makes the app open instantly and offline.
//
// Strategy is stale-while-revalidate for the pages and the data: serve what
// we have, refresh in the background. The first visit after a deploy shows
// the previous version; the next visit shows the new one.
//
// Assets have hashed names and never change, so they are served from the
// cache alone. A deploy removes the old names from the server, hence two
// rules: a page is only stored once the assets it names are, and a missing
// asset means the page asking for it is outdated, so the pages are renewed
// before the 404 is passed on (the page then reloads, see map-loader.ts).

const CACHE = 'bbc-v4';
const PAGES = ['./', './board/'];
const PRECACHE = ['./data/index.json', './manifest.webmanifest', './board/manifest.webmanifest'];
/** Written by the build: the paths of all its assets. */
const ASSET_LIST = './assets.json';

self.addEventListener('install', (event) => {
  event.waitUntil(install());
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET' || !request.url.startsWith(self.registration.scope)) return;
  // The map's tiles file is read by byte range; the Cache API can neither store a 206 nor slice a cached copy.
  if (request.headers.has('range')) return;
  if (isAsset(request.url)) event.respondWith(cachedAsset(event));
  else event.respondWith(staleWhileRevalidate(event));
});

async function install() {
  const cache = await caches.open(CACHE);
  await Promise.all([cache.addAll(PRECACHE), renewPages(cache)]);
  await self.skipWaiting();
}

function isAsset(url) {
  return url.startsWith(`${self.registration.scope}assets/`);
}

async function cachedAsset(event) {
  const { request } = event;
  const cache = await caches.open(CACHE);
  const cached = await cache.match(request);
  if (cached) return cached;
  try {
    const response = await fetch(request);
    if (response.ok) event.waitUntil(cache.put(request, response.clone()));
    else if (response.status === 404) await renewPages(cache);
    return response;
  } catch {
    return offlineResponse();
  }
}

async function staleWhileRevalidate(event) {
  const { request } = event;
  const cache = await caches.open(CACHE);
  const isPage = request.mode === 'navigate';
  // A page is the same file whatever its query (?test=phone), so it is kept once.
  const key = isPage ? pageKey(request.url) : request;
  const cached = await cache.match(key);
  const fresh = fetch(request);
  // Offline, the refresh fails as a matter of course; whatever is cached stays.
  const stored = fresh
    .then((response) => response.ok && (isPage ? storePage(cache, key, response.clone()) : cache.put(key, response.clone())))
    .catch(() => undefined);
  // Keep the worker alive until the background refresh has landed.
  event.waitUntil(stored);
  if (cached) return cached;
  try {
    return await fresh;
  } catch {
    return offlineResponse();
  }
}

function pageKey(url) {
  const { origin, pathname } = new URL(url);
  return `${origin}${pathname}`;
}

async function renewPages(cache) {
  await Promise.all(PAGES.map(async (page) => {
    const url = new URL(page, self.registration.scope).href;
    const response = await fetch(url, { cache: 'no-cache' });
    if (response.ok) await storePage(cache, url, response);
  }));
}

/** Stores the assets the page names, then the page: a failure on the way leaves the previous, complete version. */
async function storePage(cache, key, response) {
  const html = await response.clone().text();
  const assets = [...html.matchAll(/(?:src|href)="([^"]+)"/g)].map(([, path]) => new URL(path, key).href).filter(isAsset);
  await Promise.all(assets.map(async (url) => {
    if (!(await cache.match(url))) await cache.add(url);
  }));
  await cache.put(key, response);
  await pruneAssets(cache);
}

/** Drops the assets of past builds, except the last one's: a page may still be open on it. */
async function pruneAssets(cache) {
  const response = await fetch(ASSET_LIST, { cache: 'no-cache' });
  if (!response.ok) return;
  const current = await response.clone().json();
  const listed = await cache.match(ASSET_LIST);
  const previous = listed ? await listed.json() : undefined;
  if (previous && previous.join() === current.join()) return;
  await cache.put(ASSET_LIST, response);
  // The first list this visitor gets says nothing about the build their page came from.
  if (!previous) return;
  const kept = new Set([...current, ...previous].map((path) => new URL(path, self.registration.scope).href));
  const outdated = (await cache.keys()).filter(({ url }) => isAsset(url) && !kept.has(url));
  await Promise.all(outdated.map((request) => cache.delete(request)));
}

function offlineResponse() {
  return new Response('Offline and not cached', { status: 503, headers: { 'content-type': 'text/plain' } });
}

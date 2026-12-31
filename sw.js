// Offline-first: the kiosk opens instantly from the tablet even with no internet.
// Bump CACHE when files change; the new version is picked up the next time the tablet is online.
const CACHE = 'cogon-kiosk-v17';
const FILES = ['./', './index.html', './app.css', './app.js', './camera.js', './zip.js', './qr.js', './memo.html', './memo.js', './logo.png', './manifest.json', './icon.svg', './icon-192.png', './icon-512.png', './icon-maskable-512.png'];
self.addEventListener('install', (e) => { e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES.map((f) => new Request(f, { cache: 'reload' })))   /* skip the browser's HTTP cache: always the newest files */).then(() => self.skipWaiting())); });
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;   // never touch the Google Sheet calls
  // cache first (fast, offline), then refresh the cache in the background
  e.respondWith(caches.match(e.request, { ignoreSearch: true }).then((hit) => {
    const net = fetch(e.request, { cache: 'no-cache' }).then((r) => { if (r.ok) { const copy = r.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); } return r; }).catch(() => hit);
    return hit || net;
  }));
});

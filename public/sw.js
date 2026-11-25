// Notes service worker: caches static files only. API responses are never cached.
// It works wherever the app is served: at its own address (scope "/") or inside Home (scope "/notes/"), so every
// address is built from the scope. Home shares one origin between several apps: only caches named "notes-" are ours.
const VERSION = '__VERSION__';
const CACHE = 'notes-static-' + VERSION;
const BASE = new URL(self.registration.scope).pathname; // "/" or "/notes/"
const STATIC = ['', 'app.js', 'theme.js', 'kit.css', 'app.css', 'manifest.webmanifest', 'icons/icon-192.png', 'icons/favicon-32.png'].map((p) => BASE + p);
self.addEventListener('install', (e) => { e.waitUntil(caches.open(CACHE).then((c) => c.addAll(STATIC)).then(() => self.skipWaiting())); });
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k.startsWith('notes-') && k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith(BASE + 'api/')) return; // network only
  if (url.pathname.startsWith('/cdn-cgi/')) return; // Cloudflare Access sign-in / sign-out pages: never cached
  const key = e.request.mode === 'navigate' ? BASE : url.pathname;
  if (!STATIC.includes(key)) return;
  // network first (always fresh); cached copy only when offline. When the Access sign-in has run out, the page comes
  // back as a redirect to the sign-in page: not ok, so it is passed through and never cached.
  e.respondWith(fetch(e.request).then((res) => {
    if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(key, copy)); }
    return res;
  }).catch(() => caches.match(key)));
});

// Notes service worker: caches static files only. API responses are never cached.
const VERSION = '__VERSION__';
const CACHE = 'notes-static-' + VERSION;
const STATIC = ['/', '/app.js', '/theme.js', '/app.css', '/manifest.webmanifest', '/icons/icon-192.png', '/icons/favicon-32.png'];
self.addEventListener('install', (e) => { e.waitUntil(caches.open(CACHE).then((c) => c.addAll(STATIC)).then(() => self.skipWaiting())); });
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/api/')) return; // network only
  if (url.pathname.startsWith('/cdn-cgi/')) return; // Cloudflare Access sign-in / sign-out pages: never cached
  const key = e.request.mode === 'navigate' ? '/' : url.pathname;
  if (!STATIC.includes(key)) return;
  // network first (always fresh); cached copy only when offline. When the Access sign-in has run out, the page comes
  // back as a redirect to the sign-in page: not ok, so it is passed through and never cached.
  e.respondWith(fetch(e.request).then((res) => {
    if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(key, copy)); }
    return res;
  }).catch(() => caches.match(key)));
});

// Notes works at its own address and inside Home at /notes/ only if every address its pages use is relative (a path
// starting with "/" would leave /notes/), and its service worker keeps to its own scope and its own caches (Home's
// apps share one origin, and so one cache storage).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const read = (f) => readFileSync(new URL('../public/' + f, import.meta.url), 'utf8');

test('the page loads everything by relative address', () => {
  const refs = [...read('index.html').matchAll(/\b(?:href|src|action)\s*=\s*["']([^"']*)["']/gi)].map((m) => m[1]);
  assert.ok(refs.includes('app.js') && refs.includes('app.css') && refs.includes('manifest.webmanifest'), refs.join(' '));
  for (const r of refs) assert.ok(!r.startsWith('/'), `root-relative address in index.html: ${r}`);
});

test('the script calls the API, links and registers the service worker by relative address', () => {
  const js = read('app.js');
  // the one exception: Access's own sign-out page belongs to the whole hostname, not to the app
  const rooted = [...js.matchAll(/['"`](\/[a-z][^'"`]*)/g)].map((m) => m[1]).filter((u) => !u.startsWith('/cdn-cgi/access/'));
  assert.deepEqual(rooted, []);
  assert.match(js, /serviceWorker\.register\('sw\.js'\)/);
});

test('the manifest is relative: the same identity at the app address, its own one inside Home', () => {
  const m = JSON.parse(read('manifest.webmanifest'));
  for (const k of ['id', 'start_url', 'scope']) assert.equal(m[k], './', k);
  for (const i of m.icons) assert.ok(!i.src.startsWith('/'), i.src);
  // "./" from /manifest.webmanifest is the same as the old "/", so an installed app keeps its identity
  assert.equal(new URL(m.id, 'https://weekly-notes.example/manifest.webmanifest').href, 'https://weekly-notes.example/');
  assert.equal(new URL(m.id, 'https://home.example/notes/manifest.webmanifest').href, 'https://home.example/notes/');
});

// runs public/sw.js with a made-up service worker scope and cache storage
async function runSw(scope, existing) {
  const handlers = {}, store = new Map(existing.map((k) => [k, new Map()]));
  const caches = {
    keys: async () => [...store.keys()], delete: async (k) => store.delete(k),
    open: async (k) => { if (!store.has(k)) store.set(k, new Map()); const c = store.get(k); return { addAll: async (urls) => urls.forEach((u) => c.set(u, 1)), put: async (u) => c.set(u, 1) }; },
    match: async () => undefined,
  };
  const self = { registration: { scope }, addEventListener: (t, f) => (handlers[t] = f), skipWaiting: async () => {}, clients: { claim: async () => {} } };
  vm.runInNewContext(read('sw.js'), { self, caches, URL, location: new URL(scope), fetch: async () => new Response('x'), Promise });
  const wait = []; const ev = { waitUntil: (p) => wait.push(p) };
  handlers.install(ev); handlers.activate(ev); await Promise.all(wait);
  return { store, handlers };
}

test('inside Home the service worker caches under /notes/ and leaves other apps\' caches alone', async () => {
  const { store } = await runSw('https://home.example/notes/', ['run-static-1', 'meals-shell', 'lp-audio-v1', 'notes-static-old']);
  assert.ok(store.has('run-static-1') && store.has('meals-shell') && store.has('lp-audio-v1'), [...store.keys()].join(' '));
  assert.ok(!store.has('notes-static-old'), 'its own old cache is cleared');
  const mine = [...store.keys()].find((k) => k.startsWith('notes-static-'));
  assert.ok([...store.get(mine).keys()].every((u) => u.startsWith('/notes/')), [...store.get(mine).keys()].join(' '));
});

test('at its own address the service worker caches the same files as before', async () => {
  const { store } = await runSw('https://weekly-notes.example/', []);
  const urls = [...store.get([...store.keys()][0]).keys()];
  assert.deepEqual(urls, ['/', '/app.js', '/theme.js', '/app.css', '/manifest.webmanifest', '/icons/icon-192.png', '/icons/favicon-32.png']);
});

/* WADI ERP service worker: keeps the app itself available with no connection.
 * Data lives in IndexedDB (see src/offline.js); this only caches the shell.
 */
const V = 'wadi-erp-v21';
const CORE = [
  './',
  './index.html',
  './app.js',
  './styles.css',
  './manifest.json',
  './icon.svg',
  './fonts/Cairo.ttf'
];

self.addEventListener('install', e => {
  e.waitUntil(
    caches.open(V)
      .then(c => Promise.all(CORE.map(u => c.add(u).catch(() => {}))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(ks => Promise.all(ks.filter(k => k !== V).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

function put(req, res) {
  const copy = res.clone();
  caches.open(V).then(c => c.put(req, copy)).catch(() => {});
}

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return; // supabase calls go straight to the network

  if (req.mode === 'navigate') {
    e.respondWith(
      fetch(req)
        .then(r => { if (r && r.ok) put(req, r.clone()); return r; })
        .catch(() => caches.match(req, { ignoreSearch: true })
          .then(hit => hit || caches.match('./index.html', { ignoreSearch: true })))
    );
    return;
  }

  e.respondWith(
    caches.match(req, { ignoreSearch: true }).then(hit => {
      const net = fetch(req)
        .then(r => { if (r && r.ok) put(req, r.clone()); return r; })
        .catch(() => hit);
      return hit || net;
    })
  );
});

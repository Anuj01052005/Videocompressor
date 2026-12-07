// Minimal offline cache: the app works without a connection after first visit.
const CACHE = 'squeeze-v4';
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k !== CACHE) await caches.delete(k);
    await self.clients.claim();
  })());
});
self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== location.origin) return;
  // Network first (so updates arrive), cache as fallback when offline.
  e.respondWith((async () => {
    try {
      // no-cache: always ask the server whether there's something newer
      // (files keep their names between versions, so the browser's own cache could be stale).
      const res = await fetch(req, { cache: 'no-cache' });
      if (res.ok) (await caches.open(CACHE)).put(req, res.clone());
      else if (res.status === 404) return (await caches.match(req)) || res; // removed by an update: use our copy
      return res;
    } catch {
      return (await caches.match(req)) || (await caches.match('./')) || Response.error();
    }
  })());
});


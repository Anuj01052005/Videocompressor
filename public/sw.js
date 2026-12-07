// Minimal offline cache: the app works without a connection after first visit.
const CACHE = 'squeeze-v5';
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k !== CACHE) await caches.delete(k);
    await self.clients.claim();
  })());
});
// ---- Video streaming for the slow (ProRes) mode ----------------------------
// Handing Safari's player a whole 800 MB file (blob URL) can run the page out
// of memory. Instead the player gets a normal-looking address served from
// here, piece by piece: each request for a byte range is answered with just
// that range, read from the file the page still holds.
const PIECE = 4 * 1024 * 1024;
self.addEventListener('message', (e) => {
  if (e.data?.type === 'media-ping') e.ports[0]?.postMessage({ type: 'media-pong' });
});
async function askPages(clientId, id, start, end) {
  const own = clientId ? await self.clients.get(clientId) : null;
  const all = own ? [own] : await self.clients.matchAll({ type: 'window' });
  for (const c of all) {
    const answer = await new Promise((resolve) => {
      const ch = new MessageChannel();
      const t = setTimeout(() => resolve(null), 15000);
      ch.port1.onmessage = (m) => { clearTimeout(t); resolve(m.data); };
      c.postMessage({ type: 'media-read', id, start, end }, [ch.port2]);
    });
    if (answer) return answer;
  }
  return null;
}
async function serveMedia(e, id) {
  const range = /bytes=(\d*)-(\d*)/.exec(e.request.headers.get('range') || '');
  if (range) {
    let start = range[1] === '' ? null : +range[1];
    let end = range[2] === '' ? null : +range[2];
    if (start === null) { // "last N bytes"
      const head = await askPages(e.clientId, id, 0, 0);
      if (!head) return new Response(null, { status: 404 });
      start = Math.max(0, head.size - end); end = head.size - 1;
    }
    if (end === null || end - start + 1 > PIECE) end = start + PIECE - 1;
    const r = await askPages(e.clientId, id, start, end);
    if (!r) return new Response(null, { status: 404 });
    if (start >= r.size) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${r.size}` } });
    return new Response(r.buf, {
      status: 206,
      headers: {
        'Content-Type': r.type, 'Accept-Ranges': 'bytes', 'Content-Length': String(r.buf.byteLength),
        'Content-Range': `bytes ${start}-${start + r.buf.byteLength - 1}/${r.size}`, 'Cache-Control': 'no-store',
      },
    });
  }
  // No range asked: send the whole file, a piece at a time.
  const head = await askPages(e.clientId, id, 0, 0);
  if (!head) return new Response(null, { status: 404 });
  let at = 0;
  const body = new ReadableStream({
    async pull(ctrl) {
      if (at >= head.size) { ctrl.close(); return; }
      const r = await askPages(e.clientId, id, at, Math.min(head.size, at + PIECE) - 1);
      if (!r) { ctrl.error(new Error('gone')); return; }
      ctrl.enqueue(new Uint8Array(r.buf));
      at += r.buf.byteLength;
    },
  });
  return new Response(body, { headers: { 'Content-Type': head.type, 'Accept-Ranges': 'bytes', 'Content-Length': String(head.size), 'Cache-Control': 'no-store' } });
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  const media = /\/__media\/([\w-]+)$/.exec(new URL(req.url).pathname);
  if (media) { e.respondWith(serveMedia(e, media[1])); return; }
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


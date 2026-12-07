// An address for Safari's player that streams the file in pieces through the
// service worker (see public/sw.js), so the player never takes the whole file
// at once. Falls back to a blob URL when the service worker isn't running.
const files = new Map(); // id -> File
let listening = false;

function listen() {
  if (listening) return;
  listening = true;
  navigator.serviceWorker.addEventListener('message', async (e) => {
    if (e.data?.type !== 'media-read') return;
    const port = e.ports[0];
    const file = files.get(e.data.id);
    if (!file) { port.postMessage(null); return; }
    const end = Math.min(file.size - 1, e.data.end);
    const buf = e.data.start > end ? new ArrayBuffer(0) : await file.slice(e.data.start, end + 1).arrayBuffer();
    port.postMessage({ buf, size: file.size, type: file.type || 'video/quicktime' }, [buf]);
  });
}

function swReady() {
  const sw = navigator.serviceWorker?.controller;
  if (!sw || new URLSearchParams(location.search).has('blobmedia')) return Promise.resolve(false); // testing aid
  return new Promise((resolve) => {
    const ch = new MessageChannel();
    const t = setTimeout(() => resolve(false), 1500);
    ch.port1.onmessage = (m) => { clearTimeout(t); resolve(m.data?.type === 'media-pong'); };
    sw.postMessage({ type: 'media-ping' }, [ch.port2]);
  });
}

export async function mediaUrl(file) {
  if (await swReady()) {
    listen();
    const id = `m${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    if (!new URLSearchParams(location.search).has('badstream')) files.set(id, file); // testing aid: a stream that fails
    return { url: new URL(`./__media/${id}`, location.href).href, streamed: true, release: () => files.delete(id) };
  }
  const url = URL.createObjectURL(file);
  return { url, streamed: false, release: () => URL.revokeObjectURL(url) };
}

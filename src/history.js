// Compression history, kept on this device only.
const KEY = 'squeeze.history.v1';
const MAX = 300;

export function all() {
  try { return JSON.parse(localStorage.getItem(KEY) || '[]'); } catch { return []; }
}
export function add(entry) {
  // Never let a full storage stop the queue: History is nice to have.
  try {
    const items = [entry, ...all()].slice(0, MAX);
    localStorage.setItem(KEY, JSON.stringify(items));
  } catch (err) { console.warn('History not saved:', err); }
}
export function clear() { localStorage.removeItem(KEY); }

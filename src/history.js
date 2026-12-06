// Compression history, kept on this device only.
const KEY = 'squeeze.history.v1';
const MAX = 300;

export function all() {
  try { return JSON.parse(localStorage.getItem(KEY) || '[]'); } catch { return []; }
}
export function add(entry) {
  const items = [entry, ...all()].slice(0, MAX);
  localStorage.setItem(KEY, JSON.stringify(items));
}
export function clear() { localStorage.removeItem(KEY); }

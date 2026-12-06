// "It's done" nudges: chime, haptic tap, vibration, notification, and toasts.
import { wavUrl } from './wav.js';
import { isKeepAliveOn, startKeepAlive } from './background.js';

let chime = null;
function getChime() {
  if (chime) return chime;
  const rate = 22050;
  const tone = (f, d, vol) => Array.from({ length: Math.floor(rate * d) }, (_, i) => {
    const t = i / rate;
    return Math.sin(2 * Math.PI * f * t) * vol * Math.min(1, t * 40) * Math.exp(-t * 6);
  });
  chime = new Audio(wavUrl(Float32Array.from([...tone(880, 0.18, 0.6), ...tone(1318.5, 0.45, 0.6)]), rate));
  chime.preload = 'auto';
  return chime;
}

export function nudge({ sound = true } = {}) {
  // Haptic: Safari on iOS 18+ taps when a switch control is toggled.
  try { document.getElementById('haptic-label')?.click(); } catch {}
  // Vibration (Android and others; iPhone doesn't support it).
  try { navigator.vibrate?.([120, 80, 120]); } catch {}
  if (sound) {
    const keep = isKeepAliveOn();
    const c = getChime();
    c.currentTime = 0;
    c.play().catch(() => {});
    // On iPhone a new sound can pause the background sound; resume it.
    if (keep) c.onended = () => startKeepAlive();
  }
}

export function notifyPermission() {
  if (!('Notification' in self)) return 'unsupported';
  return Notification.permission;
}

export async function askNotifyPermission() {
  if (!('Notification' in self)) return 'unsupported';
  if (Notification.permission === 'default') {
    try { return await Notification.requestPermission(); } catch { return 'denied'; }
  }
  return Notification.permission;
}

export async function notify(title, body) {
  if (notifyPermission() !== 'granted') return;
  const opts = { body, icon: './icon-192.png', badge: './icon-192.png', tag: 'squeeze-done' };
  try {
    const reg = await navigator.serviceWorker?.getRegistration();
    if (reg) return await reg.showNotification(title, opts);
  } catch {}
  try { new Notification(title, opts); } catch {}
}

let toastTimer = null;
export function showToast(title, body = '') {
  const el = document.getElementById('toast');
  el.innerHTML = '<b></b><span></span>';
  el.querySelector('b').textContent = title;
  el.querySelector('span').textContent = body;
  el.hidden = false;
  requestAnimationFrame(() => el.classList.add('show'));
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.classList.remove('show');
    setTimeout(() => { el.hidden = true; }, 300);
  }, 3500);
}

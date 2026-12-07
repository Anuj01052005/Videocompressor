// "It's done" feedback: a chime, a haptic tap, vibration, and toasts.
import { wavUrl } from './wav.js';

let chime = null;
function getChime() {
  if (chime) return chime;
  const rate = 22050;
  const tone = (f, d, vol) => Array.from({ length: Math.floor(rate * d) }, (_, i) => {
    const t = i / rate;
    return Math.sin(2 * Math.PI * f * t) * vol * Math.min(1, t * 40) * Math.exp(-t * 6);
  });
  chime = new Audio(wavUrl(Float32Array.from([...tone(880, 0.18, 0.8), ...tone(1318.5, 0.45, 0.8)]), rate));
  chime.preload = 'auto';
  chime.setAttribute('playsinline', '');
  return chime;
}

// iPhone only lets a page play sound after the person has tapped something,
// and only for audio that was started during such a tap. So on the first taps
// we play the chime silently once; after that it can play by itself.
let unlocked = false;
export function unlockSound() {
  if (unlocked) return;
  const c = getChime();
  c.muted = true;
  c.play().then(() => {
    c.pause();
    c.currentTime = 0;
    c.muted = false;
    unlocked = true;
  }).catch(() => { c.muted = false; });
}

export function nudge({ sound = true } = {}) {
  // Haptic: Safari on iOS 18+ taps when a switch control is toggled.
  try { document.getElementById('haptic-label')?.click(); } catch {}
  // Vibration (Android and others; iPhone doesn't support it).
  try { navigator.vibrate?.([120, 80, 120]); } catch {}
  if (sound) {
    const c = getChime();
    c.muted = false;
    c.currentTime = 0;
    c.play().catch(() => {});
  }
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

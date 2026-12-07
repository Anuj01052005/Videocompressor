// Keeping work going when you switch tabs or apps.
//
// iPhone suspends web pages that go to the background, unless they are
// playing audio. While videos are compressing we loop a silent sound, which
// keeps Safari running the page (and shows progress on the lock screen).
// If iPhone still pauses the encoder, main.js restarts that video
// automatically when you come back.
import { wavUrl } from './wav.js';

let audio = null;

function getAudio() {
  if (audio) return audio;
  const rate = 8000;
  audio = new Audio(wavUrl(new Float32Array(rate * 2), rate)); // 2 s of silence
  audio.loop = true;
  audio.preload = 'auto';
  audio.setAttribute('playsinline', '');
  return audio;
}

export function startKeepAlive() {
  const a = getAudio();
  if (!a.paused) return;
  a.play().catch(() => {}); // needs a tap first on iPhone; retried on the next one
  if ('mediaSession' in navigator) {
    navigator.mediaSession.playbackState = 'playing';
    // Pressing pause on the lock screen shouldn't stop the compression.
    try { navigator.mediaSession.setActionHandler('pause', () => a.play().catch(() => {})); } catch {}
  }
}

export function stopKeepAlive() {
  if (audio && !audio.paused) audio.pause();
  if ('mediaSession' in navigator) {
    navigator.mediaSession.playbackState = 'none';
    navigator.mediaSession.metadata = null;
  }
}

export function isKeepAliveOn() { return !!audio && !audio.paused; }

let lastTitle = '';
export function updateKeepAlive(title, subtitle) {
  if (!('mediaSession' in navigator) || !audio || audio.paused || title === lastTitle) return;
  lastTitle = title;
  try {
    navigator.mediaSession.metadata = new MediaMetadata({
      title, artist: subtitle, album: 'Squeeze',
      artwork: [{ src: './icon-512.png', sizes: '512x512', type: 'image/png' }],
    });
  } catch {}
}

// Keeping the screen on (so iPhone doesn't auto-lock while it works).
// The Screen Wake Lock API is used first; home-screen apps before iOS 18.4
// ignore it, so a tiny muted looping video is played as a fallback.
let wakeLock = null;
let video = null;

export async function startScreenOn() {
  try {
    if (!wakeLock && 'wakeLock' in navigator && !document.hidden) {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    }
  } catch {}
  if (wakeLock) return; // iPhone's own keep-awake works: don't use the video
  if (!video) {
    video = document.createElement('video');
    video.src = './keepawake.mp4';
    video.muted = true;
    video.loop = true;
    video.setAttribute('playsinline', '');
    video.setAttribute('muted', '');
    video.className = 'sr';
    document.body.append(video);
  }
  if (video.paused) video.play().catch(() => {}); // needs a tap first on iPhone
}

export function stopScreenOn() {
  wakeLock?.release().catch(() => {});
  wakeLock = null;
  if (video && !video.paused) video.pause();
}

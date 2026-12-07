// Keeping the screen on while videos compress (iPhone pauses work when it
// locks). The Screen Wake Lock API is used first; home-screen apps before
// iOS 18.4 ignore it, so a tiny muted looping video is the fallback.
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

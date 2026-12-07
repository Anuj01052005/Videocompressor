// Fallback for videos the fast path can't read (ProRes, or a decoder failure).
//
// Safari's video *player* can often show formats that its WebCodecs decoder
// can't (ProRes on iPhone Pro). So we play the video silently, grab each frame
// as it's shown, and feed it to the same hardware encoder. This runs at
// playback speed (a 15 s clip takes about 15 s). If you leave the app, the
// video pauses and simply carries on when you come back: no progress is lost.
//
// Audio is handled by Mediabunny (copied untouched when possible).

import { pickSettings, estimateBytes } from './sizing.js';

export async function compressViaPlayback({ file, outName, settings, meta, onInfo, onProgress, signal, control = {}, container = null }) {
  const {
    Input, Output, Conversion, BlobSource, ALL_FORMATS, Mp4OutputFormat, StreamTarget, BufferTarget,
    VideoSampleSource, VideoSample, Quality, canEncodeVideo, getFirstEncodableVideoCodec,
  } = await import('mediabunny');

  const url = URL.createObjectURL(file);
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.setAttribute('playsinline', '');
  video.setAttribute('muted', '');
  video.preload = 'auto';
  // iPhone only draws (and so only hands us) frames of videos that are visible
  // on screen, so the video is shown as a small preview in the video's card.
  video.className = container ? 'preview' : 'frame-src';
  video.src = url;
  (container || document.body).append(video);
  // iPhone ignores preload: a video only loads once it's told to play.
  // Muted inline playback is always allowed, so start it, then rewind.
  video.play().catch(() => {});

  const cleanup = [];
  cleanup.push(() => { video.pause(); video.removeAttribute('src'); video.load(); video.remove(); URL.revokeObjectURL(url); });

  try {
    await new Promise((resolve, reject) => {
      const ok = () => { if (video.videoWidth) resolve(); };
      video.addEventListener('loadeddata', () => resolve());
      video.addEventListener('playing', ok);
      video.addEventListener('timeupdate', ok);
      video.onerror = () => reject(new Error('Safari couldn’t play this video file.'));
      // Big files from Photos can take a while to open; nudge playback meanwhile.
      const nudge = setInterval(() => { if (video.paused && !document.hidden) video.play().catch(() => {}); }, 1000);
      setTimeout(() => { clearInterval(nudge); reject(new Error('Safari took too long to open this video.')); }, 60000);
      video.addEventListener('loadeddata', () => clearInterval(nudge));
    });
    video.pause();

    // Some browsers play only the sound of formats they can't show.
    if (!video.videoWidth || !video.videoHeight) throw new Error('Safari could play the sound but not the picture of this video.');

    const m = {
      duration: meta?.duration || video.duration,
      width: video.videoWidth,
      height: video.videoHeight,
      fps: meta?.fps || 30,
      audioBitrate: meta?.audioBitrate ?? 192_000,
      size: file.size,
      codec: meta?.codec,
    };
    if (!m.codec) {
      m.codec = (await getFirstEncodableVideoCodec(['hevc', 'avc'], { width: 1920, height: 1080, bitrate: 3e6 }))
        ?? (await getFirstEncodableVideoCodec(['avc', 'vp9', 'av1'], { width: 1280, height: 720, bitrate: 2e6 }));
    }
    const s = pickSettings(m, settings);
    if (s.tooSmall) return { tooSmall: true, minBytes: s.minBytes, meta: m };
    let codec = s.codec;
    if (!(await canEncodeVideo(codec, { width: s.outW, height: s.outH, bitrate: s.bitrate }))) {
      codec = await getFirstEncodableVideoCodec(['avc', 'hevc', 'vp9', 'av1'], { width: s.outW, height: s.outH, bitrate: s.bitrate });
      if (!codec) throw new Error("This device can't encode video at this size.");
    }
    onInfo?.({ ...m, outW: s.outW, outH: s.outH, outFps: s.fps, bitrate: s.bitrate, codec, estimate: estimateBytes(m, s), slow: true });

    // Output: stream to disk when the browser allows it, else keep in memory.
    let target, fileHandle = null;
    try {
      const dir = await navigator.storage.getDirectory();
      fileHandle = await dir.getFileHandle(outName, { create: true });
      const writable = await fileHandle.createWritable();
      target = new StreamTarget(writable, { chunked: true, chunkSize: 4 * 1024 * 1024 });
    } catch {
      fileHandle = null;
      target = new BufferTarget();
    }
    const output = new Output({ format: new Mp4OutputFormat({ fastStart: false }), target });

    const videoSource = new VideoSampleSource({
      codec,
      quality: new Quality({ bitrate: s.bitrate, bitrateMode: s.bitrateMode }),
      sizeChangeBehavior: 'contain',
    });
    output.addVideoTrack(videoSource, { frameRate: s.fps });

    // Audio: let a Conversion copy (or re-encode) it into the same output.
    const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
    cleanup.push(() => input.dispose?.());
    let audioConv = null;
    try {
      audioConv = await Conversion.init({
        input, output, composable: true, tracks: 'primary', showWarnings: false,
        video: { discard: true }, audio: {},
      });
      if (!audioConv.utilizedTracks.length) audioConv = null;
    } catch { audioConv = null; }

    await output.start();
    const audioDone = audioConv ? audioConv.execute() : Promise.resolve();

    // Grab frames while the video plays.
    const canvas = new OffscreenCanvas(s.outW, s.outH);
    const ctx = canvas.getContext('2d');
    const minGap = 1 / s.fps - 0.004;
    let lastT = -Infinity;
    let busy = false;
    let failed = null;

    const canPlay = () => !document.hidden && !video.ended && !control.paused;
    const resumeOnReturn = () => { if (canPlay() && !busy) video.play().catch(() => {}); };
    // Pause / Resume buttons.
    control.pause = () => video.pause();
    control.resume = () => { if (canPlay() && !busy) video.play().catch(() => {}); };
    document.addEventListener('visibilitychange', resumeOnReturn);
    cleanup.push(() => document.removeEventListener('visibilitychange', resumeOnReturn));

    const finished = new Promise((resolve, reject) => {
      const onAbort = () => reject(Object.assign(new Error('canceled'), { canceled: true }));
      if (signal?.aborted) onAbort();
      signal?.addEventListener('abort', onAbort);
      video.onended = resolve;
      video.onerror = () => reject(new Error('Playback failed.'));

      const grab = async (t) => {
        if (busy || t - lastT < minGap) return;
        lastT = t;
        ctx.drawImage(video, 0, 0, s.outW, s.outH);
        const sample = new VideoSample(canvas, { timestamp: t, duration: 1 / s.fps });
        busy = true;
        // Pause while the encoder catches up, so no frames are dropped.
        const wasPlaying = !video.paused;
        const p = videoSource.add(sample);
        const quick = await Promise.race([p.then(() => true), new Promise((r) => setTimeout(() => r(false), 30))]);
        if (!quick) { video.pause(); await p; }
        sample.close();
        busy = false;
        if (!quick && wasPlaying && canPlay()) video.play().catch(() => {});
        onProgress?.(Math.min(0.99, t / m.duration));
      };

      // Frames arrive through requestVideoFrameCallback; a timer also grabs
      // frames in case those callbacks stop (iPhone can throttle them).
      let lastCallback = 0;
      if ('requestVideoFrameCallback' in video) {
        const onFrame = (_now, md) => {
          lastCallback = performance.now();
          grab(md.mediaTime).catch((e) => { failed = e; reject(e); });
          if (!video.ended && !failed) video.requestVideoFrameCallback(onFrame);
        };
        video.requestVideoFrameCallback(onFrame);
      }
      const timer = setInterval(() => {
        if (video.ended || failed) { clearInterval(timer); return; }
        if (video.paused || busy || performance.now() - lastCallback < 250) return;
        grab(video.currentTime).catch((e) => { failed = e; reject(e); });
      }, Math.max(15, 1000 / s.fps / 2));
      cleanup.push(() => clearInterval(timer));
    });

    video.currentTime = 0;
    if (!control.paused) await video.play();
    await finished;
    // The last frame may still be encoding.
    while (busy) await new Promise((r) => setTimeout(r, 20));
    if (lastT === -Infinity) throw new Error('Safari didn’t show any frames of this video.');

    videoSource.close();
    await audioDone;
    await output.finalize();

    const result = fileHandle
      ? await fileHandle.getFile()
      : new File([target.buffer], outName, { type: 'video/mp4' });
    onProgress?.(1);
    return { file: result };
  } finally {
    for (const f of cleanup.reverse()) { try { f(); } catch {} }
  }
}

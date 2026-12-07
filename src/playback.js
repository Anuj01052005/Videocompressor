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
    VideoSampleSource, VideoSample, Quality, canEncodeVideo, getFirstEncodableVideoCodec, canEncodeAudio,
  } = await import('mediabunny');

  const url = URL.createObjectURL(file);
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.setAttribute('playsinline', '');
  video.setAttribute('muted', '');
  video.preload = 'auto';
  // iPhone only draws (and so only hands us) frames of videos that are visible
  // on screen. A preview inside the card can be scrolled away (and then frames
  // go stale), so it floats in a corner of the screen, always in view.
  video.className = 'preview-float';
  video.src = url;
  document.body.append(video);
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
    let sourceCodec = null;
    try {
      sourceCodec = await (await input.getPrimaryVideoTrack())?.getCodec?.();
    } catch {}
    try {
      // ProRes clips carry raw (PCM) audio, which can be half the file: turn it
      // into AAC when the device can; otherwise copy it as it is.
      let audio = {};
      const at = await input.getPrimaryAudioTrack();
      const ac = at ? await at.getCodec() : null;
      if (ac && /^pcm/.test(ac)) {
        const ch = await at.getNumberOfChannels?.() ?? 2;
        const sr = await at.getSampleRate?.() ?? 48000;
        if (await canEncodeAudio('aac', { numberOfChannels: ch, sampleRate: sr, bitrate: 160_000 }).catch(() => false)) {
          audio = { codec: 'aac', quality: new Quality({ bitrate: 160_000 }) };
        }
      }
      audioConv = await Conversion.init({
        input, output, composable: true, tracks: 'primary', showWarnings: false,
        video: { discard: true }, audio,
      });
      if (!audioConv.utilizedTracks.length) audioConv = null;
    } catch { audioConv = null; }

    await output.start();
    const audioDone = audioConv ? audioConv.execute() : Promise.resolve();

    const canvas = new OffscreenCanvas(s.outW, s.outH);
    const ctx = canvas.getContext('2d');
    const frameDur = 1 / s.fps;
    const total = Math.max(1, Math.floor(m.duration * s.fps));
    let grabbed = 0;

    const checkAbort = () => { if (signal?.aborted) throw Object.assign(new Error('canceled'), { canceled: true }); };
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    control.pause = () => video.pause();
    control.resume = () => {};

    // Encode one frame at an exact, evenly spaced timestamp. Waiting for the
    // encoder here means no frame is ever dropped or doubled.
    // Tiny copy of each frame, to notice when Safari hands us the previous
    // picture again (it can report a seek as done before the new frame is ready).
    const probeCanvas = new OffscreenCanvas(24, 24);
    const pctx = probeCanvas.getContext('2d', { willReadFrequently: true });
    let lastSig = null;
    let staleFixed = 0, staleLeft = 0;
    const signature = () => {
      pctx.drawImage(canvas, 0, 0, 24, 24);
      const d = pctx.getImageData(0, 0, 24, 24).data;
      let h = 2166136261;
      for (let i = 0; i < d.length; i += 4) h = Math.imul(h ^ (d[i] | (d[i + 1] << 8) | (d[i + 2] << 16)), 16777619);
      return h >>> 0;
    };
    const nextPaint = (ms) => new Promise((r) => {
      let done = false; const f = () => { if (!done) { done = true; r(); } };
      if ('requestVideoFrameCallback' in video) video.requestVideoFrameCallback(f);
      setTimeout(f, ms);
    });
    // Draw the current picture; in step mode, retry briefly if it's still the old one.
    const drawFresh = async (checkStale) => {
      ctx.drawImage(video, 0, 0, s.outW, s.outH);
      if (!checkStale) return;
      let sig = signature();
      if (sig === lastSig) {
        for (const ms of [16, 33, 50, 100, 150]) {
          await nextPaint(ms);
          ctx.drawImage(video, 0, 0, s.outW, s.outH);
          sig = signature();
          if (sig !== lastSig) { staleFixed++; break; }
        }
        if (sig === lastSig) staleLeft++; // truly identical frames (a still scene)
      }
      lastSig = sig;
    };

    const encodeFrame = async (k, checkStale = false) => {
      await drawFresh(checkStale);
      const sample = new VideoSample(canvas, { timestamp: k * frameDur, duration: frameDur });
      try { await videoSource.add(sample); } finally { sample.close(); }
      grabbed++;
      onProgress?.(Math.min(0.99, (k + 1) / total));
    };

    // ProRes (and other formats where every frame is a full picture) can jump
    // straight to any frame cheaply, so step through frame by frame: exact,
    // smooth, and independent of how fast the phone can play the video.
    const stepMode = !['avc', 'hevc', 'vp8', 'vp9', 'av1'].includes(sourceCodec)
      || new URLSearchParams(location.search).has('step'); // testing aid

    if (stepMode) {
      const seekTo = (t) => new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('Safari stopped responding while reading this video.')), 20000);
        const onSeeked = () => {
          video.removeEventListener('seeked', onSeeked);
          clearTimeout(timeout);
          resolve(); // after 'seeked' the new frame is ready to draw
        };
        video.addEventListener('seeked', onSeeked);
        video.currentTime = t;
      });
      video.pause();
      for (let k = 0; k < total; k++) {
        checkAbort();
        while (control.paused || document.hidden) { await sleep(250); checkAbort(); }
        // Middle of the output frame: picks the right source frame at any fps.
        await seekTo(Math.min(m.duration - 0.001, (k + 0.5) * frameDur));
        await encodeFrame(k, true);
      }
      console.info('[playback] frames', total, 'stale fixed', staleFixed, 'identical kept', staleLeft);
    } else {
      // Long-GOP video (H.264/HEVC that Safari's decoder rejected): play it and
      // capture frames, snapping each to the output frame grid.
      let lastK = -1;
      let busy = false;
      const canPlay = () => !document.hidden && !video.ended && !control.paused;
      control.resume = () => { if (canPlay() && !busy) video.play().catch(() => {}); };
      const onVis = () => control.resume();
      document.addEventListener('visibilitychange', onVis);
      cleanup.push(() => document.removeEventListener('visibilitychange', onVis));
      await new Promise((resolve, reject) => {
        signal?.addEventListener('abort', () => reject(Object.assign(new Error('canceled'), { canceled: true })));
        video.onended = resolve;
        video.onerror = () => reject(new Error('Playback failed.'));
        const take = async (t) => {
          const k = Math.round(t * s.fps);
          if (busy || k <= lastK || k >= total) return;
          lastK = k;
          busy = true;
          video.pause(); // let the encoder keep up, so frames aren't dropped
          try { await encodeFrame(k); } catch (e) { reject(e); return; } finally { busy = false; }
          if (canPlay()) video.play().catch(() => {});
        };
        const onFrame = (_now, md) => {
          take(md.mediaTime);
          if (!video.ended) video.requestVideoFrameCallback(onFrame);
        };
        if ('requestVideoFrameCallback' in video) video.requestVideoFrameCallback(onFrame);
        const timer = setInterval(() => { if (!video.paused) take(video.currentTime); }, 15);
        cleanup.push(() => clearInterval(timer));
        video.currentTime = 0;
        if (!control.paused) video.play().catch((e) => { if (e?.name !== 'AbortError') reject(e); });
      });
      while (busy) await sleep(20);
    }
    if (!grabbed) throw new Error('Safari didn’t show any frames of this video.');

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

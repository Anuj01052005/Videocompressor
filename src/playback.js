// Fallback for videos the fast path can't read (ProRes, or a decoder failure).
//
// Safari's video *player* can often show formats that its WebCodecs decoder
// can't (ProRes on iPhone Pro). So we play the video silently, grab each frame
// as it's shown, and feed it to the same hardware encoder. This runs at about
// playback speed; frames the player skips are fetched by seeking. If you leave
// the app, the video pauses and simply carries on when you come back: no
// progress is lost.
//
// Audio is handled by Mediabunny (copied untouched when possible).

import { pickSettings, estimateBytes } from './sizing.js';
import DiskWorker from './worker.js?worker';

// A stream that writes to a file on disk through a worker, for when this
// browser can't write files from the page itself (iPhone Safari). Keeps the
// result off memory and safe if iPhone reloads the app.
async function workerWritable(outName) {
  const w = new DiskWorker();
  let failed = null, closed = null;
  const opened = new Promise((resolve, reject) => {
    w.onmessage = (e) => {
      const m = e.data;
      if (m.outName !== outName) return;
      if (m.type === 'w-error') { failed = new Error(m.message); reject(failed); closed?.reject(failed); }
      if (m.type === 'w-closed') closed?.resolve();
    };
    w.onerror = () => { failed = new Error('Couldn’t write the video to storage.'); reject(failed); closed?.reject(failed); };
    setTimeout(resolve, 300); // no error by now: it opened
  });
  w.postMessage({ type: 'w-open', outName });
  await opened;
  const writable = new WritableStream({
    write(chunk) {
      if (failed) throw failed;
      const data = chunk.data.slice().buffer; // own copy: the original may be reused
      w.postMessage({ type: 'w-write', outName, data, at: chunk.position }, [data]);
    },
    close() {
      return new Promise((resolve, reject) => {
        closed = { resolve, reject };
        w.postMessage({ type: 'w-close', outName });
      }).finally(() => w.terminate());
    },
    abort() { w.postMessage({ type: 'w-abort', outName }); setTimeout(() => w.terminate(), 1000); },
  });
  return writable;
}
const NOCHECK = new URLSearchParams(location.search).has('nocheck'); // testing aid

export async function compressViaPlayback({ file, outName, settings, meta, onInfo, onProgress, signal, control = {}, container = null, audioLevel = 0 }) {
  const {
    Input, Output, Conversion, BlobSource, ALL_FORMATS, Mp4OutputFormat, StreamTarget, BufferTarget,
    VideoSampleSource, VideoSample, Quality, canEncodeVideo, getFirstEncodableVideoCodec, canEncodeAudio,
  } = await import('mediabunny');

  const url = URL.createObjectURL(file);
  const makeVideo = () => {
    const v = document.createElement('video');
    v.muted = true;
    v.playsInline = true;
    v.setAttribute('playsinline', '');
    v.setAttribute('muted', '');
    v.preload = 'auto';
    // iPhone only draws (and so only hands us) frames of videos that are visible
    // on screen. A preview inside the card can be scrolled away (and then frames
    // go stale), so it floats in a corner of the screen, always in view.
    v.className = 'preview-float';
    v.src = url;
    document.body.append(v);
    // iPhone ignores preload: a video only loads once it's told to play.
    // Muted inline playback is always allowed, so start it, then rewind.
    v.play().catch(() => {});
    return v;
  };
  const dropVideo = (v) => { v.pause(); v.removeAttribute('src'); v.load(); v.remove(); };
  let video = makeVideo();

  // Safari sometimes stops handing new pictures to the canvas: drawing the
  // video then gives the same old picture forever (the result froze after a
  // second). A fresh player fixes it. ?freeze simulates this for testing.
  const FREEZE = new URLSearchParams(location.search).has('freeze');
  let draws = 0, frozenPic = null;
  const drawVideo = (c) => {
    if (FREEZE && ++draws > 20) {
      if (!frozenPic) { frozenPic = new OffscreenCanvas(c.canvas.width, c.canvas.height); frozenPic.getContext('2d').drawImage(video, 0, 0, c.canvas.width, c.canvas.height); }
      c.drawImage(frozenPic, 0, 0);
      return;
    }
    c.drawImage(video, 0, 0, c.canvas.width, c.canvas.height);
  };

  const cleanup = [];
  let finalized = false; // until then, an error must shut the encoder down (or it stays alive and holds memory)
  cleanup.push(() => { dropVideo(video); URL.revokeObjectURL(url); });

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

    const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
    cleanup.push(() => input.dispose?.());
    // The source's own frame rate (e.g. 59.94), to aim inside its frames.
    let srcFps = meta?.fps;
    if (!(srcFps > 0 && isFinite(srcFps))) {
      try { srcFps = (await (await input.getPrimaryVideoTrack()).computePacketStats(120)).averagePacketRate; } catch {}
    }
    if (!(srcFps > 0 && isFinite(srcFps))) srcFps = 30;

    const m = {
      duration: meta?.duration || video.duration,
      width: video.videoWidth,
      height: video.videoHeight,
      fps: srcFps,
      audioBitrate: meta?.audioBitrate ?? 192_000, // PCM already counted as AAC by the worker's probe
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
      let writable;
      const params = new URLSearchParams(location.search);
      try {
        if (params.has('memout') || params.has('workerout')) throw new Error('test'); // testing aids
        writable = await fileHandle.createWritable();
      } catch {
        if (params.has('memout')) throw new Error('test');
        writable = await workerWritable(outName);
      }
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
    let audioConv = null;
    let sourceCodec = null;
    try {
      sourceCodec = await (await input.getPrimaryVideoTrack())?.getCodec?.();
    } catch {}
    try {
      // ProRes clips carry raw (PCM) audio, which can be half the file: turn it
      // into AAC when the device can; otherwise copy it as it is.
      // audioLevel: 0 = best (PCM -> AAC), 1 = copy as it is, 2 = no audio
      // (set by the caller after the audio failed on an earlier try).
      let audio = audioLevel >= 2 ? { discard: true } : {};
      const at = await input.getPrimaryAudioTrack();
      const ac = at ? await at.getCodec() : null;
      if (ac && /^pcm/.test(ac) && audioLevel === 0) {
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
    // If the audio fails, stop right away (not after the whole video has been
    // played through) so the caller can retry with simpler audio.
    let audioErr = null;
    const badAudio = audioLevel === 0 && new URLSearchParams(location.search).has('badaudio'); // testing aid
    const audioDone = audioConv
      ? (badAudio ? new Promise((_, rej) => setTimeout(() => rej(new Error('test')), 1500)) : audioConv.execute()).catch((e) => { audioErr = Object.assign(new Error(`Audio failed: ${e?.message || e}`), { audio: true }); throw audioErr; })
      : Promise.resolve();
    audioDone.catch(() => {});
    cleanup.push(() => { if (!finalized) { audioConv?.cancel().catch(() => {}); output.cancel().catch(() => {}); } });

    const canvas = new OffscreenCanvas(s.outW, s.outH);
    const ctx = canvas.getContext('2d');
    const frameDur = 1 / s.fps;
    const srcFrameDur = 1 / srcFps;
    const total = Math.max(1, Math.floor(m.duration * s.fps));
    let grabbed = 0;

    const checkAbort = () => {
      if (signal?.aborted) throw Object.assign(new Error('canceled'), { canceled: true });
      if (audioErr) throw audioErr;
    };
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    control.pause = () => video.pause();
    control.resume = () => {};

    // Encode one frame at an exact, evenly spaced timestamp. Waiting for the
    // encoder here means no frame is ever dropped or doubled.
    // Tiny grey copy of each frame, to notice when Safari hands us the previous
    // picture again (it can report a seek as done before the new frame is ready,
    // or settle on the frame before the one asked for).
    const PW = 32, PH = 32;
    const probeCanvas = new OffscreenCanvas(PW, PH);
    const pctx = probeCanvas.getContext('2d', { willReadFrequently: true });
    let prevGrey = null;
    let motion = 0; // running average of frame-to-frame change
    let staleFixed = 0, staleLeft = 0, failStreak = 0, skipChecksUntil = -1;
    const grey = () => {
      pctx.drawImage(canvas, 0, 0, PW, PH);
      const d = pctx.getImageData(0, 0, PW, PH).data;
      const g = new Float32Array(PW * PH);
      for (let i = 0, j = 0; i < d.length; i += 4, j++) g[j] = d[i] * 0.3 + d[i + 1] * 0.59 + d[i + 2] * 0.11;
      return g;
    };
    const diff = (a, b) => { let t = 0; for (let i = 0; i < a.length; i++) t += Math.abs(a[i] - b[i]); return t / a.length; };
    const nextPaint = (ms) => new Promise((r) => {
      let done = false; const f = () => { if (!done) { done = true; r(); } };
      if ('requestVideoFrameCallback' in video) video.requestVideoFrameCallback(f);
      setTimeout(f, ms);
    });
    // Draw the current picture; in step mode, if it looks like the previous
    // frame while the video is moving, wait and draw again, then nudge the seek.
    const drawFresh = async (k, checkStale, reseek) => {
      drawVideo(ctx);
      if (!checkStale || NOCHECK) return;
      let g = grey();
      if (prevGrey) {
        let d = diff(g, prevGrey);
        const isStale = (x) => motion > 0.4 && x < motion * 0.25;
        if (isStale(d) && k >= skipChecksUntil) {
          const tries = [16, 33, 66, 'reseek', 33, 66];
          for (const t of tries) {
            if (t === 'reseek') await reseek(); else await nextPaint(t);
            drawVideo(ctx);
            g = grey(); d = diff(g, prevGrey);
            if (!isStale(d)) break;
          }
          if (isStale(d)) {
            staleLeft++;
            // A still moment (not a stale frame): stop checking for a bit.
            if (++failStreak >= 4) { skipChecksUntil = k + 30; failStreak = 0; }
          } else { staleFixed++; failStreak = 0; }
        }
        if (!isStale(d)) motion = motion ? motion * 0.85 + d * 0.15 : d;
      }
      prevGrey = g;
    };

    // Frozen-picture check: real camera video never repeats a picture exactly.
    let lastPic = null, lastSrc = -1, stillUntil = -1, stills = 0;
    const isFrozen = (g, src, k) => !NOCHECK && lastPic && src !== lastSrc && k >= stillUntil && diff(g, lastPic) < 0.02;

    // Replace the player with a fresh one (same file), ready at time t.
    let rebuilds = 0;
    // Each player of a big 4K video holds a lot of memory, and iPhone crashes
    // the page when it runs out: open few of them, slowly, so the old one is
    // released first.
    let lastRebuild = 0;
    const freshPlayer = async (t) => {
      if (rebuilds >= 30) throw new Error('Safari keeps freezing on this video. Try it on its own, or restart the phone.');
      rebuilds++;
      dropVideo(video);
      draws = 0; frozenPic = null;
      await sleep(Math.max(1000, 4000 - (performance.now() - lastRebuild)));
      lastRebuild = performance.now();
      video = makeVideo();
      await new Promise((resolve, reject) => {
        const to = setTimeout(() => reject(new Error('Safari took too long to reopen this video.')), 60000);
        const ok = () => { if (video.readyState >= 2) { clearTimeout(to); resolve(); } };
        video.addEventListener('loadeddata', ok);
        video.addEventListener('playing', ok);
        video.addEventListener('timeupdate', ok);
        ok();
      });
      video.pause();
      await new Promise((r) => { video.addEventListener('seeked', r, { once: true }); video.currentTime = t; setTimeout(r, 5000); });
    };

    const encodeFrame = async (k, checkStale = false, reseek = null) => {
      await drawFresh(k, checkStale, reseek);
      const sample = new VideoSample(canvas, { timestamp: k * frameDur, duration: frameDur });
      try { await videoSource.add(sample); } finally { sample.close(); }
      grabbed++;
      onProgress?.(Math.min(0.99, (k + 1) / total));
    };

    // ProRes (and other formats where every frame is a full picture) can jump
    // straight to any frame cheaply, so step through frame by frame: exact,
    // smooth, and independent of how fast the phone can play the video.
    // Every format uses this now; the old play-and-pause-per-frame way (?oldplay)
    // ran far slower than real time on iPhone (a 38 s 4K60 clip took 6 min).
    const stepMode = !new URLSearchParams(location.search).has('oldplay'); // testing aid

    if (stepMode) {
      // Seek, and learn which frame is actually on screen: the browser reports
      // the shown frame's own timestamp (mediaTime) when it paints it.
      let rvfc = 'requestVideoFrameCallback' in video, rvfcMisses = 0;
      const seekOnce = (t, ms) => new Promise((resolve, reject) => {
        let seeked = false, mt = null, done = false, grace = 0;
        const timeout = setTimeout(() => reject(new Error('Safari stopped responding while reading this video.')), ms);
        const finish = () => { if (done) return; done = true; clearTimeout(timeout); clearTimeout(grace); resolve(mt); };
        if (rvfc) video.requestVideoFrameCallback((_now, md) => { mt = md.mediaTime; rvfcMisses = 0; if (seeked) finish(); });
        const onSeeked = () => {
          video.removeEventListener('seeked', onSeeked);
          seeked = true;
          if (!rvfc || mt !== null) return finish();
          grace = setTimeout(() => { if (++rvfcMisses >= 5) rvfc = false; finish(); }, 150);
        };
        video.addEventListener('seeked', onSeeked);
        video.currentTime = t;
      });
      // Huge 4K ProRes files can take a long time to seek: wait longer and
      // try again (slightly off the same spot) before giving up.
      const seekTo = async (t) => {
        for (let i = 0; ; i++) {
          try { return await seekOnce(i ? Math.max(0, t - 0.001 * i) : t, i ? 60000 : 30000); }
          catch (e) { checkAbort(); if (i >= 2) throw e; }
        }
      };
      // The moment output frame k is taken from: the middle of the first source
      // frame inside it. (The middle of the output frame lands exactly between
      // two source frames when going from 60 to 30 fps, and the browser then
      // picks either.)
      const tAt = (k) => Math.min(m.duration - 0.001, k * frameDur + 0.5 * Math.min(frameDur, srcFrameDur));
      const tol = Math.min(0.004, srcFrameDur * 0.25);

      // Frames go to the encoder through a short queue, so playback never waits
      // for it (a frame drawn to the canvas is copied the moment it's queued).
      let pending = Promise.resolve(), inFlight = 0, encErr = null;
      const sampleOf = (k) => new VideoSample(canvas, { timestamp: k * frameDur, duration: frameDur });
      const submit = (k, sample = sampleOf(k)) => {
        inFlight++;
        pending = pending
          .then(() => (encErr ? null : videoSource.add(sample)))
          .catch((e) => { encErr = encErr || e; })
          .finally(() => { sample.close(); inFlight--; });
        grabbed++;
        onProgress?.(Math.min(0.99, (k + 1) / total));
      };
      const drain = async (max) => { while (inFlight > max) { await pending; } if (encErr) throw encErr; };

      // Slow but exact: seek to the frame, check it's the right one, encode it.
      let verified = 0, corrected = 0, bySeek = 0;
      const seekFrame = async (k) => {
        const t = tAt(k);
        let mt = await seekTo(t);
        // The right frame starts within one source frame before t.
        const early = (x) => x < t - srcFrameDur - 0.002;
        const late = (x) => x > t + 0.002;
        for (let r = 0; r < 4 && mt !== null && (early(mt) || late(mt)); r++) {
          const nudge = early(mt) ? 0.25 : -0.25;
          mt = await seekTo(Math.max(0, Math.min(m.duration - 0.001, t + nudge * srcFrameDur * (r + 1))));
          if (mt !== null && !early(mt) && !late(mt)) corrected++;
        }
        if (mt !== null) verified++;
        // Without timestamps to go on, fall back to comparing pictures.
        await drawFresh(k, mt === null, () => seekTo(Math.min(m.duration - 0.001, t + 0.25 * srcFrameDur)));
        // Exactly the same picture as a different earlier frame: the player is
        // stuck. Open the video afresh and take this frame again.
        const src = Math.floor(t * srcFps + 1e-6);
        let g = grey();
        if (isFrozen(g, src, k)) {
          await freshPlayer(t);
          await seekTo(t);
          drawVideo(ctx);
          g = grey();
          if (isFrozen(g, src, k)) stillUntil = k + 30 * ++stills; // really the same picture (a still moment): check less often
        }
        lastPic = g; lastSrc = src;
        submit(k);
        bySeek++;
        await drain(4);
      };

      // Fast: play the video and take each frame as it's shown. The shown
      // frame's timestamp says exactly which frame it is, so a frame Safari
      // skips is noticed and fetched by seeking, and playback slows down if
      // that keeps happening. Seeking every frame takes about a second per
      // frame on iPhone; this runs at about playback speed.
      const seekOnly = !rvfc || new URLSearchParams(location.search).has('seekonly'); // testing aid
      let next = 0, rate = 1, stalls = 0, byPlay = 0, gaps = 0;
      video.pause();
      while (next < total) {
        checkAbort();
        while (control.paused || document.hidden) { await sleep(250); checkAbort(); }
        if (seekOnly || stalls >= 3) { await seekFrame(next++); continue; }

        const why = await new Promise((resolve) => {
          let stopped = false, clean = 0, lastFrameAt = performance.now();
          // The newest frame is held back until the one after it shows up in
          // order: if a frame was skipped, the browser may have drawn that
          // newer picture instead, so the held frame is fetched by seeking.
          let held = null;
          const commit = () => { for (const [k, smp] of held.items) { submit(k, smp); byPlay++; } held = null; };
          const stop = (w) => {
            if (stopped) return;
            stopped = true;
            if (held && w === 'done') commit();
            if (held) { for (const [, smp] of held.items) smp.close(); next = held.items[0][0]; held = null; }
            clearInterval(watch);
            video.onended = null;
            signal?.removeEventListener('abort', onAbort);
            video.pause();
            resolve(w);
          };
          const onAbort = () => stop('abort');
          signal?.addEventListener('abort', onAbort);
          const onFrame = (_now, md) => {
            if (stopped) return;
            lastFrameAt = performance.now();
            const mt = md.mediaTime;
            if (held) {
              if (mt > held.mt + srcFrameDur + tol || mt < held.mt - tol) return stop('gap');
              if (mt > held.mt + tol) commit();
            }
            if (inFlight > 6) return stop('busy');
            if (control.paused || document.hidden) return stop('paused');
            // An output frame whose moment is before this frame was skipped.
            if (tAt(next) < mt - tol) return stop('gap');
            if (tAt(next) < mt + srcFrameDur - tol) {
              // The player already moved on: the picture drawn now could be
              // the next frame, not this one.
              if (video.currentTime > mt + srcFrameDur - tol) return stop('gap');
              drawVideo(ctx);
              const g = grey();
              const src = Math.round(mt * srcFps);
              if (isFrozen(g, src, next)) return stop('frozen');
              lastPic = g; lastSrc = src;
              // Same picture as last time while things are moving: Safari
              // handed over the old frame. Fetch this one by seeking.
              if (!NOCHECK && next >= skipChecksUntil) {
                if (prevGrey) {
                  const d = diff(g, prevGrey);
                  if (motion > 0.4 && d < motion * 0.25) return stop('gap');
                  motion = motion ? motion * 0.85 + d * 0.15 : d;
                }
                prevGrey = g;
              }
              held = { mt, items: [] };
              do { held.items.push([next, sampleOf(next)]); next++; } while (next < total && tAt(next) < mt + srcFrameDur - tol);
              // Smooth for a while: try going faster again.
              if (++clean % 120 === 0 && rate < 1) video.playbackRate = rate = Math.min(1, rate * 1.5);
            }
            if (next >= total) return stop('done');
            video.requestVideoFrameCallback(onFrame);
          };
          video.requestVideoFrameCallback(onFrame);
          video.onended = () => setTimeout(() => stop('ended'), 200);
          const watch = setInterval(() => { if (performance.now() - lastFrameAt > 3000) stop('stalled'); }, 500);
          video.playbackRate = rate;
          video.play().catch(() => stop('stalled'));
        });

        checkAbort();
        if (why === 'busy') await drain(1);
        else if (why === 'frozen') await freshPlayer(tAt(next));
        else if (why === 'stalled') { stalls++; await seekFrame(next++); }
        else if (why === 'ended') { while (next < total) { checkAbort(); await seekFrame(next++); } }
        else if (why === 'gap') {
          gaps++;
          rate = Math.max(0.25, rate * 0.6);
          // Fetch the skipped frames and the one on screen, then play on.
          const upTo = video.currentTime;
          do { checkAbort(); await seekFrame(next++); } while (next < total && tAt(next) < upTo + srcFrameDur - tol);
        }
      }
      await drain(0);
      console.info('[playback] fresh players', rebuilds, 'frames', total, 'played', byPlay, 'seeked', bySeek, 'gaps', gaps, 'final rate', rate);
      console.info('[playback] verified', verified, 'corrected', corrected, 'stale fixed', staleFixed, 'kept as still', staleLeft);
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
    finalized = true;

    const result = fileHandle
      ? await fileHandle.getFile()
      : new File([target.buffer], outName, { type: 'video/mp4' });
    onProgress?.(1);
    return { file: result, onDisk: !!fileHandle };
  } finally {
    for (const f of cleanup.reverse()) { try { f(); } catch {} }
  }
}

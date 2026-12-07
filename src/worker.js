// Compression worker: one video at a time, entirely on the device.
//
// Why this is fast: frames are decoded and encoded by the device's hardware
// video engine through WebCodecs (via Mediabunny), instead of a software
// encoder compiled to WebAssembly (ffmpeg.wasm), which is typically 5-20x
// slower and pins the CPU.
//
// Why this survives 2 GB files on an iPhone: the input is read from the File
// in small chunks (BlobSource) and the output is streamed straight to disk in
// the Origin Private File System. The whole video is never held in memory.

import {
  Input,
  Output,
  Conversion,
  ConversionCanceledError,
  BlobSource,
  StreamTarget,
  BufferTarget,
  Mp4OutputFormat,
  ALL_FORMATS,
  Quality,
  getFirstEncodableVideoCodec,
  canEncodeVideo,
  canEncodeAudio,
} from 'mediabunny';

// Raw (PCM) audio, as in ProRes clips, can be half the file. It's turned into
// AAC at this bitrate when the device can, so size maths use this, not PCM's.
const PCM_TO_AAC = 160_000;
async function pcmToAac(track) {
  if (!track || !/^pcm/.test(await track.getCodec() || '')) return null;
  const ch = (await track.getNumberOfChannels?.()) ?? 2;
  const sr = (await track.getSampleRate?.()) ?? 48000;
  const ok = await canEncodeAudio('aac', { numberOfChannels: ch, sampleRate: sr, bitrate: PCM_TO_AAC }).catch(() => false);
  return ok ? { codec: 'aac', quality: new Quality({ bitrate: PCM_TO_AAC }) } : null;
}
import { pickSettings, estimateBytes } from './sizing.js';

let current = null; // { id, conversion, canceled, paused, pauseCtl, resume }

// Disk writer for the playback fallback (the main thread on iPhone Safari
// can't write files itself): chunks arrive in order and go straight to disk.
const writers = new Map(); // outName -> Promise<SyncAccessHandle>
async function writerMessage(msg) {
  if (msg.type === 'w-open') {
    writers.set(msg.outName, (async () => {
      const dir = await navigator.storage.getDirectory();
      const access = await (await dir.getFileHandle(msg.outName, { create: true })).createSyncAccessHandle();
      access.truncate(0);
      return access;
    })());
    writers.get(msg.outName).catch((err) => post({ type: 'w-error', outName: msg.outName, message: String(err?.message || err) }));
    return;
  }
  const p = writers.get(msg.outName);
  if (!p) return;
  try {
    const access = await p;
    if (msg.type === 'w-write') access.write(new Uint8Array(msg.data), { at: msg.at });
    else {
      writers.delete(msg.outName);
      access.flush();
      access.close();
      if (msg.type === 'w-close') post({ type: 'w-closed', outName: msg.outName });
    }
  } catch (err) {
    post({ type: 'w-error', outName: msg.outName, message: String(err?.message || err) });
  }
}

self.onmessage = async (e) => {
  const msg = e.data;
  if (msg.type?.startsWith('w-')) { await writerMessage(msg); return; }
  if (msg.type === 'compress') {
    await compress(msg.id, msg.file, msg.outName, msg.settings);
  } else if (msg.type === 'probe') {
    try {
      const input = new Input({ source: new BlobSource(msg.file), formats: ALL_FORMATS });
      const meta = await probe(input, msg.file);
      input.dispose?.();
      post({ type: 'probed', id: msg.id, meta });
    } catch (err) {
      post({ type: 'probed', id: msg.id, meta: null, message: friendly(err) });
    }
  } else if (msg.type === 'store') {
    // Put a finished video held in memory onto disk, so it survives the app closing.
    try {
      const dir = await navigator.storage.getDirectory();
      const fh = await dir.getFileHandle(msg.outName, { create: true });
      const access = await fh.createSyncAccessHandle();
      try {
        access.truncate(0);
        const CH = 8 * 1024 * 1024;
        for (let at = 0; at < msg.file.size; at += CH) {
          access.write(new Uint8Array(await msg.file.slice(at, at + CH).arrayBuffer()), { at });
        }
        access.flush();
      } finally { access.close(); }
      post({ type: 'stored', id: msg.id, file: await fh.getFile() });
    } catch (err) {
      post({ type: 'stored', id: msg.id, file: null, message: String(err?.message || err) });
    }
  } else if (msg.type === 'cancel') {
    if (current && current.id === msg.id) {
      current.canceled = true;
      try { await current.conversion?.cancel(); } catch {}
      current.resume?.();
    }
  } else if (msg.type === 'pause') {
    if (current && !current.paused) {
      current.paused = true;
      current.pauseCtl?.abort();
    }
  } else if (msg.type === 'resume') {
    if (current && current.paused) {
      current.paused = false;
      current.resume?.();
    }
  } else if (msg.type === 'delete') {
    await deleteOutput(msg.outName);
  }
};

const post = (m) => self.postMessage(m);

// ---- Reading the source --------------------------------------------------

async function probe(input, file) {
  const video = await input.getPrimaryVideoTrack();
  if (!video) throw new Error('No video track found in this file.');
  const duration = await input.computeDuration();
  const width = await video.getDisplayWidth();
  const height = await video.getDisplayHeight();
  const fps = (await video.computePacketStats(120)).averagePacketRate;
  let audioBitrate = 0;
  const audio = await input.getPrimaryAudioTrack();
  if (audio) {
    try { audioBitrate = (await audio.computePacketStats(200)).averageBitrate || 0; } catch {}
    if (!isFinite(audioBitrate)) audioBitrate = 0;
    if (!audioBitrate) audioBitrate = 192_000; // safe guess for phone audio
    try { if (await pcmToAac(audio)) audioBitrate = PCM_TO_AAC; } catch {}
  }
  // Codec we'll encode with: HEVC (what iPhones record in, ~40% smaller at the
  // same quality) when the device can encode it, otherwise H.264.
  const codec = (await getFirstEncodableVideoCodec(['hevc', 'avc'], { width: 1920, height: 1080, bitrate: 3e6 }))
    ?? (await getFirstEncodableVideoCodec(['avc', 'hevc', 'vp9', 'av1'], { width: 1280, height: 720, bitrate: 2e6 }));
  return { duration, width, height, fps, audioBitrate, codec, size: file.size };
}

// ---- Output on disk (OPFS) ----------------------------------------------

async function openDiskTarget(outName) {
  if (!navigator.storage?.getDirectory) return null;
  try {
    const dir = await navigator.storage.getDirectory();
    const fh = await dir.getFileHandle(outName, { create: true });
    const access = await fh.createSyncAccessHandle();
    access.truncate(0);
    const writable = new WritableStream({
      write(chunk) {
        access.write(chunk.data, { at: chunk.position });
      },
      close() {
        access.flush();
        access.close();
      },
      abort() {
        try { access.close(); } catch {}
      },
    });
    return { fh, access, target: new StreamTarget(writable, { chunked: true, chunkSize: 4 * 1024 * 1024 }) };
  } catch (err) {
    console.warn('OPFS unavailable, falling back to memory', err);
    return null;
  }
}

async function deleteOutput(outName) {
  try {
    const dir = await navigator.storage.getDirectory();
    await dir.removeEntry(outName);
  } catch {}
}

// ---- Main job ------------------------------------------------------------

async function compress(id, file, outName, settings) {
  current = { id, conversion: null, canceled: false, paused: false, pauseCtl: null, resume: null };
  const started = performance.now();
  let pausedFor = 0;
  let disk = null;
  let input = null;
  try {
    input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
    const meta = await probe(input, file);
    const video = await input.getPrimaryVideoTrack();
    if (!(await video.canDecode())) {
      const err = new Error(`This browser can't decode ${(await video.getCodec()) ?? 'this'} video.`);
      err.code = 'decode';
      throw err;
    }
    if (!meta.codec) throw new Error("This device can't encode video. Update to iOS 17 or later.");

    const s = pickSettings(meta, settings);
    if (s.tooSmall) {
      post({ type: 'too-small', id, minBytes: s.minBytes, meta });
      return;
    }
    let codec = s.codec;
    if (!(await canEncodeVideo(codec, { width: s.outW, height: s.outH, bitrate: s.bitrate }))) {
      codec = await getFirstEncodableVideoCodec(['avc', 'hevc', 'vp9', 'av1'], { width: s.outW, height: s.outH, bitrate: s.bitrate });
      if (!codec) throw new Error("This device can't encode video at this size.");
    }

    post({
      type: 'info', id,
      info: { ...meta, outW: s.outW, outH: s.outH, outFps: s.fps, bitrate: s.bitrate, codec, estimate: estimateBytes(meta, s) },
    });

    disk = await openDiskTarget(outName);
    const target = disk ? disk.target : new BufferTarget();
    const output = new Output({ format: new Mp4OutputFormat({ fastStart: false }), target });

    const conversion = await Conversion.init({
      input,
      output,
      tracks: 'primary',
      showWarnings: false,
      video: {
        width: s.resized ? s.outW : undefined,
        frameRate: meta.fps > s.fps + 1 ? s.fps : undefined, // 60 -> 30 fps halves the work
        codec,
        quality: new Quality({ bitrate: s.bitrate, bitrateMode: s.bitrateMode }),
        forceTranscode: true,
        // Browsers already pick the hardware encoder when one exists; requiring
        // it makes configure() fail on devices/videos the hardware can't take.
        hardwareAcceleration: 'no-preference',
      },
      // Audio is copied untouched when the MP4 can hold it (iPhone AAC can);
      // otherwise it is re-encoded with whatever codec this device supports.
      // (No bitrate here: setting one would force a re-encode.)
      audio: (await pcmToAac(await input.getPrimaryAudioTrack()).catch(() => null)) || {},
    });
    current.conversion = conversion;

    if (!conversion.isValid) {
      const why = conversion.discardedTracks.map((t) => `${t.track.type}: ${t.reason}`).join(', ');
      throw new Error(`Can't convert this file (${why}).`);
    }
    const droppedAudio = conversion.discardedTracks.some((t) => t.track.type === 'audio');

    let lastPost = 0;
    conversion.onProgress = (p) => {
      const now = performance.now();
      if (now - lastPost > 200 || p >= 1) {
        lastPost = now;
        post({ type: 'progress', id, progress: p, elapsed: (now - started - pausedFor) / 1000 });
      }
    };

    // Run, stopping whenever we're asked to pause, until the video is done.
    for (;;) {
      if (current.paused) {
        post({ type: 'paused', id });
        const t = performance.now();
        await new Promise((r) => { current.resume = r; });
        current.resume = null;
        pausedFor += performance.now() - t;
        if (current.canceled) throw new ConversionCanceledError();
        post({ type: 'resumed', id });
      }
      current.pauseCtl = new AbortController();
      if (current.paused) current.pauseCtl.abort();
      await conversion.execute({ pauseSignal: current.pauseCtl.signal });
      if (conversion.state === 'done') break;
      if (current.canceled) throw new ConversionCanceledError();
    }

    let result;
    if (disk) {
      result = await disk.fh.getFile();
    } else {
      result = new File([target.buffer], outName, { type: 'video/mp4' });
    }
    post({
      type: 'done', id, file: result, droppedAudio,
      elapsed: (performance.now() - started - pausedFor) / 1000,
    });
  } catch (err) {
    if (disk) { try { disk.access.close(); } catch {} await deleteOutput(outName); }
    if (current.canceled || err instanceof ConversionCanceledError) {
      post({ type: 'canceled', id });
    } else {
      console.error(err);
      // Decoder problems can often be worked around by the playback fallback.
      const code = err?.code === 'decode' || /decod/i.test(String(err?.message || err)) ? 'decode' : undefined;
      post({ type: 'error', id, message: friendly(err), code });
    }
  } finally {
    try { input?.dispose?.(); } catch {}
    current = null;
  }
}

function friendly(err) {
  const m = String(err?.message || err);
  if (/quota|QuotaExceeded/i.test(m)) return 'Not enough free storage on this device to save the result.';
  if (/unsupported|not supported|format/i.test(m)) return `Unsupported video format. (${m})`;
  return m;
}

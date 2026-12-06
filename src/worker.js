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
} from 'mediabunny';

let current = null; // { id, conversion, canceled }

self.onmessage = async (e) => {
  const msg = e.data;
  if (msg.type === 'compress') {
    await compress(msg.id, msg.file, msg.outName);
  } else if (msg.type === 'cancel') {
    if (current && current.id === msg.id) {
      current.canceled = true;
      try { await current.conversion?.cancel(); } catch {}
    }
  } else if (msg.type === 'delete') {
    await deleteOutput(msg.outName);
  }
};

const post = (m) => self.postMessage(m);

// ---- Auto settings -------------------------------------------------------

// Balanced: cap at 1080p (short edge) / 1920 (long edge), and pick a bitrate
// from the picture size and frame rate. Never go above ~55% of the source
// bitrate, so the result is always meaningfully smaller.
function pickSettings({ width, height, fps, sourceBitrate }) {
  const longEdge = Math.max(width, height);
  const shortEdge = Math.min(width, height);
  const scale = Math.min(1, 1920 / longEdge, 1080 / shortEdge);
  const outW = even(width * scale);
  const outH = even(height * scale);

  const f = fps && isFinite(fps) ? fps : 30;
  // Frames above 30 fps cost less than proportionally (they're very similar).
  const effectiveFps = Math.min(f, 30) + Math.max(0, f - 30) * 0.4;
  const BITS_PER_PIXEL = 0.06; // H.264 @ 1080p30 -> ~3.7 Mbps
  let bitrate = outW * outH * effectiveFps * BITS_PER_PIXEL;
  if (sourceBitrate && isFinite(sourceBitrate)) {
    bitrate = Math.min(bitrate, sourceBitrate * 0.55);
  }
  bitrate = Math.max(bitrate, 500_000);
  return { outW, outH, bitrate: Math.round(bitrate), resized: scale < 1 };
}

const even = (n) => Math.max(2, Math.round(n / 2) * 2);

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

async function compress(id, file, outName) {
  current = { id, conversion: null, canceled: false };
  const started = performance.now();
  let disk = null;
  let input = null;
  try {
    input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
    const video = await input.getPrimaryVideoTrack();
    if (!video) throw new Error('No video track found in this file.');
    if (!(await video.canDecode())) {
      throw new Error(`This browser can't decode ${(await video.getCodec()) ?? 'this'} video.`);
    }

    const duration = await input.computeDuration();
    const width = await video.getDisplayWidth();
    const height = await video.getDisplayHeight();
    const stats = await video.computePacketStats(120);
    const fps = stats.averagePacketRate;
    const sourceBitrate = duration > 0 ? (file.size * 8) / duration : null;

    const s = pickSettings({ width, height, fps, sourceBitrate });
    const codec = await getFirstEncodableVideoCodec(['avc', 'hevc', 'vp9', 'av1'], {
      width: s.outW,
      height: s.outH,
      bitrate: s.bitrate,
    });
    if (!codec) throw new Error("This device can't encode video. Update to iOS 17 or later.");

    post({
      type: 'info', id,
      info: { width, height, outW: s.outW, outH: s.outH, fps, duration, bitrate: s.bitrate, codec },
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
        codec,
        quality: new Quality({ bitrate: s.bitrate, bitrateMode: 'variable' }),
        forceTranscode: true,
        // Browsers already pick the hardware encoder when one exists; requiring
        // it makes configure() fail on devices/videos the hardware can't take.
        hardwareAcceleration: 'no-preference',
      },
      // Audio is copied untouched when the MP4 can hold it (iPhone AAC can);
      // otherwise it is re-encoded with whatever codec this device supports.
      // (No bitrate here: setting one would force a re-encode.)
      audio: {},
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
        post({ type: 'progress', id, progress: p, elapsed: (now - started) / 1000 });
      }
    };

    await conversion.execute();

    let result;
    if (disk) {
      result = await disk.fh.getFile();
    } else {
      result = new File([target.buffer], outName, { type: 'video/mp4' });
    }
    post({
      type: 'done', id, file: result, droppedAudio,
      elapsed: (performance.now() - started) / 1000,
    });
  } catch (err) {
    if (disk) { try { disk.access.close(); } catch {} await deleteOutput(outName); }
    if (current.canceled || err instanceof ConversionCanceledError) {
      post({ type: 'canceled', id });
    } else {
      console.error(err);
      post({ type: 'error', id, message: friendly(err) });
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

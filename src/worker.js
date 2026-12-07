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
  EncodedVideoPacketSource,
  EncodedPacketSink,
} from 'mediabunny';
import { pickSettings, estimateBytes } from './sizing.js';

let current = null; // { id, conversion, canceled, paused, pauseCtl, resume }

self.onmessage = async (e) => {
  const msg = e.data;
  if (msg.type === 'compress') {
    await compress(msg.id, msg.file, msg.outName, msg.settings, msg.parts || []);
  } else if (msg.type === 'probe') {
    try {
      const input = new Input({ source: new BlobSource(msg.file), formats: ALL_FORMATS });
      const meta = await probe(input, msg.file);
      input.dispose?.();
      post({ type: 'probed', id: msg.id, meta });
    } catch (err) {
      post({ type: 'probed', id: msg.id, meta: null, message: friendly(err) });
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

// Videos longer than this are done in pieces, so an interruption only costs
// the current piece instead of the whole video.
const SEGMENT_SECONDS = 30;
const SEGMENT_FROM = 45;

async function compress(id, file, outName, settings, partsDone) {
  current = { id, conversion: null, canceled: false, paused: false, pauseCtl: null, resume: null };
  const started = performance.now();
  let pausedFor = 0;
  let disk = null;
  let input = null;

  // Runs a conversion to the end, stopping whenever we're asked to pause.
  async function run(conversion, mapProgress) {
    current.conversion = conversion;
    let lastPost = 0;
    conversion.onProgress = (p) => {
      const now = performance.now();
      if (now - lastPost > 200 || p >= 1) {
        lastPost = now;
        post({ type: 'progress', id, progress: mapProgress(p), elapsed: (now - started - pausedFor) / 1000 });
      }
    };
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
      if (conversion.state === 'done') return;
      if (current.canceled) throw new ConversionCanceledError();
    }
  }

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

    const videoOptions = {
      width: s.resized ? s.outW : undefined,
      frameRate: meta.fps > 31 ? s.fps : undefined, // 60 -> 30 fps halves the work
      codec,
      quality: new Quality({ bitrate: s.bitrate, bitrateMode: s.bitrateMode }),
      forceTranscode: true,
      // Browsers already pick the hardware encoder when one exists; requiring
      // it makes configure() fail on devices/videos the hardware can't take.
      hardwareAcceleration: 'no-preference',
    };

    const segmented = meta.duration > SEGMENT_FROM && navigator.storage?.getDirectory;
    let droppedAudio = false;

    if (segmented) {
      // 1. Encode the video in pieces; each finished piece is kept on disk.
      const n = Math.ceil(meta.duration / SEGMENT_SECONDS);
      const have = new Set(partsDone);
      for (let i = 0; i < n; i++) {
        if (have.has(i) && (await partExists(outName, i))) continue;
        const pd = await openDiskTarget(partName(outName, i));
        if (!pd) throw new Error('Not enough free storage on this device to save the result.');
        const out = new Output({ format: new Mp4OutputFormat({ fastStart: false }), target: pd.target });
        const conv = await Conversion.init({
          input, output: out, tracks: 'primary', showWarnings: false,
          trim: { start: i * SEGMENT_SECONDS, end: Math.min((i + 1) * SEGMENT_SECONDS, meta.duration) },
          video: videoOptions,
          audio: { discard: true },
        });
        if (!conv.isValid) throw new Error("Can't convert this file.");
        try {
          await run(conv, (p) => ((i + p) / n) * 0.98);
        } catch (err) {
          try { pd.access.close(); } catch {}
          await deleteOutput(partName(outName, i));
          throw err;
        }
        post({ type: 'part', id, i });
      }

      // 2. Join the pieces, and copy the original audio in once.
      post({ type: 'progress', id, progress: 0.985, elapsed: (performance.now() - started - pausedFor) / 1000 });
      disk = await openDiskTarget(outName);
      if (!disk) throw new Error('Not enough free storage on this device to save the result.');
      const output = new Output({ format: new Mp4OutputFormat({ fastStart: false }), target: disk.target });
      droppedAudio = await joinParts({ input, output, outName, n, codec, fps: s.fps });
    } else {
      disk = await openDiskTarget(outName);
      const target = disk ? disk.target : new BufferTarget();
      const output = new Output({ format: new Mp4OutputFormat({ fastStart: false }), target });
      const conversion = await Conversion.init({
        input, output, tracks: 'primary', showWarnings: false,
        video: videoOptions,
        // Audio is copied untouched when the MP4 can hold it (iPhone AAC can);
        // otherwise it is re-encoded with whatever codec this device supports.
        // (No bitrate here: setting one would force a re-encode.)
        audio: {},
      });
      if (!conversion.isValid) {
        const why = conversion.discardedTracks.map((t) => `${t.track.type}: ${t.reason}`).join(', ');
        throw new Error(`Can't convert this file (${why}).`);
      }
      droppedAudio = conversion.discardedTracks.some((t) => t.track.type === 'audio');
      await run(conversion, (p) => p);
      if (!disk) {
        post({ type: 'done', id, file: new File([target.buffer], outName, { type: 'video/mp4' }), droppedAudio,
          elapsed: (performance.now() - started - pausedFor) / 1000 });
        return;
      }
    }

    const result = await disk.fh.getFile();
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

const partName = (outName, i) => `${outName}.part${i}.mp4`;

async function partExists(outName, i) {
  try {
    const dir = await navigator.storage.getDirectory();
    const f = await (await dir.getFileHandle(partName(outName, i))).getFile();
    return f.size > 0;
  } catch { return false; }
}

// Stitch the video pieces back together (no re-encoding) and add the audio
// from the original file. Returns true if the audio had to be dropped.
async function joinParts({ input, output, outName, n, codec, fps }) {
  const dir = await navigator.storage.getDirectory();
  const videoSource = new EncodedVideoPacketSource(codec);
  const parts = [];
  for (let i = 0; i < n; i++) {
    const f = await (await dir.getFileHandle(partName(outName, i))).getFile();
    const pin = new Input({ source: new BlobSource(f), formats: ALL_FORMATS });
    parts.push({ pin, track: await pin.getPrimaryVideoTrack() });
  }
  output.addVideoTrack(videoSource, { rotation: await parts[0].track.getRotation(), frameRate: fps });

  let audioConv = null;
  try {
    audioConv = await Conversion.init({
      input, output, composable: true, tracks: 'primary', showWarnings: false,
      video: { discard: true }, audio: {},
    });
    if (!audioConv.utilizedTracks.length) audioConv = null;
  } catch { audioConv = null; }
  const hadAudio = !!(await input.getPrimaryAudioTrack());

  await output.start();
  const audioDone = audioConv ? audioConv.execute() : Promise.resolve();

  let lastTs = -Infinity;
  let firstPacket = true;
  for (let i = 0; i < n; i++) {
    const { track } = parts[i];
    const config = await track.getDecoderConfig();
    const sink = new EncodedPacketSink(track);
    const first = await sink.getFirstPacket();
    // Pieces may start at 0 or at their real time; line them up either way.
    const offset = first && first.timestamp < i * SEGMENT_SECONDS - 0.5 ? i * SEGMENT_SECONDS : 0;
    const end = (i + 1) * SEGMENT_SECONDS - 1e-4;
    for await (const packet of sink.packets()) {
      const ts = packet.timestamp + offset;
      if (i < n - 1 && ts >= end) continue; // belongs to the next piece
      if (ts <= lastTs) continue;           // duplicate frame at a boundary
      await videoSource.add(packet.clone({ timestamp: ts }), firstPacket ? { decoderConfig: config } : undefined);
      firstPacket = false;
      lastTs = ts;
    }
  }
  videoSource.close();
  await audioDone;
  await output.finalize();
  for (const { pin } of parts) { try { pin.dispose?.(); } catch {} }
  for (let i = 0; i < n; i++) await deleteOutput(partName(outName, i));
  return hadAudio && !audioConv;
}

function friendly(err) {
  const m = String(err?.message || err);
  if (/quota|QuotaExceeded/i.test(m)) return 'Not enough free storage on this device to save the result.';
  if (/unsupported|not supported|format/i.test(m)) return `Unsupported video format. (${m})`;
  return m;
}

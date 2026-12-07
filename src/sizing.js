// Pure size maths, shared by the worker and the screen (no Mediabunny here).

// Bits per pixel per frame for a good-looking result. HEVC needs less.
const BPP = { hevc: 0.045, av1: 0.04, vp9: 0.05, avc: 0.06 };
// Lowest bits per pixel we'll accept before dropping resolution in target mode.
const MIN_BPP = { hevc: 0.018, av1: 0.016, vp9: 0.02, avc: 0.028 };
// Absolute floor for the video stream: below this, video turns to mush.
export const MIN_VIDEO_BITRATE = 150_000;
const OVERHEAD = 1.03; // container + rate-control slack
// Encoders overshoot a little; aim lower so custom sizes land at or under target.
const TARGET_SAFETY = 1.08;
// Standard picture sizes (short side), largest first.
export const SIZE_STEPS = [1080, 720, 540, 480, 360, 240];

const even = (n) => Math.max(2, Math.round(n / 2) * 2);

function fitBox(width, height, shortMax, longMax) {
  const scale = Math.min(1, longMax / Math.max(width, height), shortMax / Math.min(width, height));
  return { outW: even(width * scale), outH: even(height * scale), resized: scale < 1 };
}

/** Smallest custom size (bytes) this video can be given. Includes the same
 *  safety margin the target maths takes off, so asking for exactly this works. */
export function minimumBytes(meta) {
  return Math.ceil(((MIN_VIDEO_BITRATE + meta.audioBitrate) * meta.duration / 8) * TARGET_SAFETY * 1.01);
}

// mode 'auto'  : balanced quality, capped at 1080p / 30 fps.
// mode 'target': hit settings.targetBytes, lowering resolution if needed.
// settings.forceCodec / settings.maxShort are used when the hardware encoder
// failed: a lighter codec and a smaller picture.
export function pickSettings(meta, settings) {
  const codec = settings?.forceCodec || meta.codec || 'avc';
  const maxShort = Math.min(1080, settings?.maxShort || 1080);
  const srcFps = meta.fps && isFinite(meta.fps) ? meta.fps : 30;
  const outFps = settings?.fps60 ? Math.min(srcFps, 60) : (srcFps > 31 ? 30 : srcFps);
  // Twice the frames doesn't need twice the bits: consecutive frames are alike.
  const rateFps = outFps > 31 ? outFps * 0.7 : outFps;
  const sourceBitrate = meta.duration > 0 ? (meta.size * 8) / meta.duration : Infinity;

  if (settings?.mode === 'target') {
    const totalBits = (settings.targetBytes * 8) / TARGET_SAFETY;
    let videoBitrate = totalBits / meta.duration - meta.audioBitrate;
    videoBitrate = Math.min(videoBitrate, sourceBitrate * 0.9);
    if (videoBitrate < MIN_VIDEO_BITRATE) return { tooSmall: true, minBytes: minimumBytes(meta) };
    // scale < 1: an earlier try came out too big, so aim lower (but not below the floor).
    videoBitrate = Math.max(MIN_VIDEO_BITRATE, videoBitrate * (settings.scale || 1));
    // Largest standard size that still gets enough bits per pixel.
    let box = null;
    for (const [shortMax, longMax] of [[1080, 1920], [720, 1280], [540, 960], [480, 854], [360, 640], [240, 426]].filter(([sm]) => sm <= maxShort)) {
      box = fitBox(meta.width, meta.height, shortMax, longMax);
      if (videoBitrate / (box.outW * box.outH * rateFps) >= MIN_BPP[codec]) break;
    }
    return { ...box, fps: outFps, bitrate: Math.round(videoBitrate), codec, bitrateMode: 'constant' };
  }

  const box = fitBox(meta.width, meta.height, maxShort, Math.round(maxShort * 16 / 9));
  let bitrate = box.outW * box.outH * rateFps * BPP[codec];
  bitrate = Math.min(bitrate, sourceBitrate * 0.5);
  bitrate = Math.max(bitrate, 400_000);
  return { ...box, fps: outFps, bitrate: Math.round(bitrate), codec, bitrateMode: 'variable' };
}

/** Predicted output size in bytes for these settings. */
export function estimateBytes(meta, s) {
  return Math.round(((s.bitrate + meta.audioBitrate) * meta.duration / 8) * OVERHEAD);
}

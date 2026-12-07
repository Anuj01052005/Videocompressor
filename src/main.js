import './style.css';
import CompressWorker from './worker.js?worker';
import { pickSettings, estimateBytes } from './sizing.js';
import { startKeepAlive, stopKeepAlive, updateKeepAlive, startScreenOn, stopScreenOn } from './background.js';
import * as history from './history.js';
import { compressViaPlayback } from './playback.js';
import { nudge, showToast, notify, notifyPermission, askNotifyPermission } from './nudge.js';

const MAX_BYTES = 2 * 1024 ** 3; // 2 GB hard limit per file
const MB = 1024 * 1024;
// Testing aid: ?playback forces the slow playback path for every video.
const FORCE_PLAYBACK = new URLSearchParams(location.search).has('playback');
// iPhone/iPad: Safari loses the video decoder when you leave the app, so we
// pause on leave and resume on return instead of letting the job break.
const IS_IOS = /iP(hone|ad|od)/.test(navigator.userAgent) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
let userPaused = false;  // Pause button
let autoPaused = false;  // app is in the background (iPhone)
let lastVisibleAt = 0; // last time the app came back on screen
const RETURN_GRACE_MS = 1500; // codecs can report "unsupported" just after returning
const isPaused = () => userPaused || autoPaused;

const $ = (s) => document.querySelector(s);
const picker = $('#picker');
const list = $('#list');
const summary = $('#summary');
const summaryText = $('#summary-text');
const saveAllBtn = $('#save-all');
const keepOpen = $('#keep-open');

/** @type {Map<string, any>} */
const jobs = new Map();
const queue = [];
let running = null;
let worker = null;
let prober = null;
let seq = 0;

// ---- Settings (remembered between visits) --------------------------------

const settings = Object.assign(
  { mode: 'auto', targetMB: 50, background: true, notify: false },
  JSON.parse(localStorage.getItem('squeeze.settings') || '{}'),
);
const saveSettings = () => localStorage.setItem('squeeze.settings', JSON.stringify(settings));

function jobSettings(job) {
  if (job.targetBytes) return { mode: 'target', targetBytes: job.targetBytes, scale: job.scale || 1 };
  return settings.mode === 'target'
    ? { mode: 'target', targetBytes: settings.targetMB * MB, scale: job.scale || 1 }
    : { mode: 'auto' };
}

function renderSettings() {
  $('#mode-auto').classList.toggle('on', settings.mode === 'auto');
  $('#mode-target').classList.toggle('on', settings.mode === 'target');
  $('#target-box').hidden = settings.mode !== 'target';
  $('#mode-auto-hint').hidden = settings.mode !== 'auto';
  $('#target-mb').value = settings.targetMB;
  for (const c of document.querySelectorAll('.chip')) c.classList.toggle('on', +c.dataset.mb === settings.targetMB);
  $('#opt-bg').checked = settings.background;
  $('#opt-notify').checked = settings.notify && notifyPermission() !== 'denied';
  const perm = notifyPermission();
  $('#bg-hint').textContent = IS_IOS
    ? (settings.background
      ? 'Keeps working in other tabs. If iPhone interrupts it, that video restarts when you come back.'
      : 'Pauses when you leave and continues where it stopped when you come back.')
    : 'Switch tabs or apps while it works';
  $('#notify-hint').textContent =
    perm === 'unsupported' ? 'Sound when finished. For notifications, add this app to your Home Screen first.'
    : perm === 'denied' ? 'Notifications are blocked in Settings. You’ll still get a sound.'
    : 'Sound and notification when finished';
}

function settingsChanged() {
  saveSettings();
  renderSettings();
  // Re-plan everything that hasn't started yet.
  for (const job of jobs.values()) {
    if (job.status === 'queued' || job.status === 'blocked') {
      job.targetBytes = null;
      job.scale = 1;
      job.corrected = false;
      resetParts(job);
      plan(job);
      render(job);
    }
  }
  updateSummary();
  pump();
}

$('#mode-auto').addEventListener('click', () => { settings.mode = 'auto'; settingsChanged(); });
$('#mode-target').addEventListener('click', () => { settings.mode = 'target'; settingsChanged(); });
$('#target-mb').addEventListener('change', (e) => {
  const v = Math.round(parseFloat(e.target.value));
  if (v > 0) { settings.targetMB = v; settingsChanged(); } else renderSettings();
});
for (const c of document.querySelectorAll('.chip')) {
  c.addEventListener('click', () => { settings.targetMB = +c.dataset.mb; settingsChanged(); });
}
$('#opt-bg').addEventListener('change', (e) => {
  settings.background = e.target.checked;
  saveSettings();
  renderSettings();
  if (!settings.background) stopKeepAlive();
  else if (running) startKeepAlive();
});
$('#opt-notify').addEventListener('change', async (e) => {
  settings.notify = e.target.checked;
  if (settings.notify) {
    await askNotifyPermission();
    nudge({ sound: true }); // a test, and it unlocks sound playback on iPhone
  }
  saveSettings();
  renderSettings();
});
renderSettings();

// ---- Capability check ----------------------------------------------------

function checkSupport() {
  if (!('VideoEncoder' in self) || !('VideoDecoder' in self) || !('Worker' in self)) {
    const el = $('#unsupported');
    el.hidden = false;
    el.textContent =
      'This browser can’t compress video. On iPhone, update to iOS 17 or later and open this page in Safari.';
    $('#drop').classList.add('disabled');
    picker.disabled = true;
  }
}
checkSupport();

// ---- Adding files --------------------------------------------------------

// Tapping "Choose videos" counts as a user gesture: start background audio then,
// because iPhone only allows it to start from a tap.
$('#drop').addEventListener('click', () => {
  if (settings.background) startKeepAlive();
  startScreenOn(); // also needs a tap to start on iPhone
});

// ---- Sleep mode: black screen with a small progress line -----------------
// For leaving the phone on the charger overnight. The screen stays on (iPhone
// pauses work when it locks) but is black, which costs very little on OLED.
const sleepEl = $('#sleep');
let sleepTimer = null;
function enterSleep() {
  startScreenOn();
  if (settings.background) startKeepAlive();
  sleepEl.hidden = false;
  updateSleep();
  clearInterval(sleepTimer);
  // Move the text now and then so nothing burns into the screen.
  sleepTimer = setInterval(() => {
    const t = $('#sleep-text');
    t.style.top = `${15 + Math.random() * 65}%`;
    t.style.left = `${5 + Math.random() * 30}%`;
  }, 60_000);
}
function exitSleep() {
  sleepEl.hidden = true;
  clearInterval(sleepTimer);
}
function updateSleep() {
  if (sleepEl.hidden) return;
  const all = [...jobs.values()].filter((j) => j.status !== 'rejected');
  const done = all.filter((j) => j.status === 'done');
  const before = done.reduce((s, j) => s + j.file.size, 0);
  const after = done.reduce((s, j) => s + j.result.size, 0);
  const line1 = running
    ? `Video ${done.length + 1} of ${all.length} · ${Math.floor(running.progress * 100)}%${isPaused() ? ' · paused' : ''}`
    : `All done · ${done.length} of ${all.length}`;
  $('#sleep-1').textContent = line1;
  $('#sleep-2').textContent = done.length ? `Saved ${fmtBytes(Math.max(0, before - after))} so far` : '';
}
$('#sleep-btn').addEventListener('click', enterSleep);
sleepEl.addEventListener('click', exitSleep);

picker.addEventListener('change', () => {
  addFiles([...picker.files]);
  picker.value = '';
});

const drop = $('#drop');
['dragenter', 'dragover'].forEach((t) =>
  drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.add('over'); }));
['dragleave', 'drop'].forEach((t) =>
  drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.remove('over'); }));
drop.addEventListener('drop', (e) => addFiles([...(e.dataTransfer?.files || [])]));

function addFiles(files) {
  for (const file of files) {
    const id = `j${++seq}`;
    const job = {
      id, file, status: 'queued', progress: 0, result: null, error: null,
      outName: `${id}-${baseName(file.name)}-compressed.mp4`,
      el: null, info: null, meta: null, plan: null, elapsed: 0, note: null,
      attempts: 0, wasHidden: false, targetBytes: null,
    };
    if (file.size > MAX_BYTES) {
      job.status = 'rejected';
      job.error = `Too large (${fmtBytes(file.size)}). The limit is 2 GB.`;
    } else if (file.type && !file.type.startsWith('video/') && !/\.(mov|mp4|m4v|mkv|webm)$/i.test(file.name)) {
      job.status = 'rejected';
      job.error = 'Not a video file.';
    } else {
      queue.push(job);
      probeQueue.push(job);
    }
    jobs.set(id, job);
    render(job);
  }
  if (!running && queue.length && settings.background) startKeepAlive();
  nextProbe();
  updateSummary();
  pump();
}

// A second worker just reads video details (duration, size, audio) right away,
// so estimates and "too small" warnings show before compression starts.
// One video at a time: reading 100+ videos at once can run iPhone out of memory.
const probeQueue = [];
let probing = false;
function nextProbe() {
  if (probing) return;
  let job;
  while ((job = probeQueue.shift()) && !jobs.has(job.id));
  if (!job) return;
  probing = true;
  getProber().postMessage({ type: 'probe', id: job.id, file: job.file });
  // Don't let one unreadable video block the rest.
  clearTimeout(probeTimer);
  probeTimer = setTimeout(() => {
    if (!probing) return;
    prober?.terminate(); prober = null; probing = false;
    nextProbe();
  }, 20_000);
}
let probeTimer = null;

function getProber() {
  if (prober) return prober;
  prober = new CompressWorker();
  prober.onerror = () => { prober.terminate(); prober = null; probing = false; nextProbe(); };
  prober.onmessage = (e) => {
    const m = e.data;
    if (m.type !== 'probed') return;
    clearTimeout(probeTimer);
    probing = false;
    nextProbe();
    const job = jobs.get(m.id);
    if (!job || !m.meta) return;
    job.meta = m.meta;
    if (job.status === 'queued' || job.status === 'blocked') plan(job);
    render(job);
    updateSummary();
    pump();
  };
  return prober;
}

// Decide what will happen to a job with the current settings.
function plan(job) {
  if (!job.meta) return;
  const s = jobSettings(job);
  if (s.mode === 'target' && s.targetBytes >= job.file.size) {
    job.plan = { keepOriginal: true };
  } else {
    const p = pickSettings(job.meta, s);
    job.plan = p.tooSmall ? p : { ...p, estimate: estimateBytes(job.meta, p) };
  }
  if (job.plan.tooSmall) {
    job.status = 'blocked';
    const i = queue.indexOf(job);
    if (i >= 0) queue.splice(i, 1);
  } else if (job.status === 'blocked') {
    job.status = 'queued';
    queue.push(job);
  }
}

// ---- Queue: one video at a time (the hardware encoder is shared) ---------

function getWorker() {
  if (worker) return worker;
  worker = new CompressWorker();
  worker.onmessage = onWorkerMessage;
  worker.onerror = (e) => {
    console.error(e);
    const job = running;
    worker.terminate();
    worker = null;
    if (job) failOrRetry(job, 'The compressor crashed.');
  };
  return worker;
}

function pump() {
  if (running) return;
  if (isPaused()) return;
  // On iPhone, a video that already failed while away waits until you're back.
  if (IS_IOS && document.hidden && (!settings.background || queue[0]?.interrupted)) return;
  const sinceVisible = Date.now() - lastVisibleAt;
  if (queue[0]?.interrupted && sinceVisible < RETURN_GRACE_MS) {
    setTimeout(pump, RETURN_GRACE_MS - sinceVisible + 50);
    return;
  }
  const job = queue.shift();
  if (!job) {
    releaseWakeLock();
    stopKeepAlive();
    keepOpen.hidden = true;
    updateSummary();
    return;
  }
  if (job.plan?.keepOriginal) {
    finish(job, { status: 'done', result: job.file, note: 'Already smaller than your target. Kept the original.' }, true);
    return;
  }
  running = job;
  job.status = 'working';
  job.progress = 0;
  job.wasHidden = document.hidden;
  job.interrupted = false;
  job.attempts++;
  job.lastActivity = Date.now();
  if (!job.corrected) job.note = null;
  render(job);
  keepOpen.hidden = false;
  keepOpen.textContent = IS_IOS
    ? (settings.background
      ? 'You can switch tabs. Locking the phone stops it, so for overnight use 🌙 Sleep mode.'
      : 'Compression pauses when you leave and continues when you come back. For overnight use 🌙 Sleep mode.')
    : settings.background
      ? 'You can switch tabs while it works.'
      : 'Keep this tab open while compressing, or turn on “Keep going when I leave”.';
  requestWakeLock();
  if (settings.background) startKeepAlive();
  job.stalled = false;
  if (job.usePlayback || FORCE_PLAYBACK) { runPlayback(job); return; }
  getWorker().postMessage({ type: 'compress', id: job.id, file: job.file, outName: job.outName, settings: jobSettings(job), parts: job.parts || [] });
}

function onWorkerMessage(e) {
  const m = e.data;
  const job = jobs.get(m.id);
  if (!job) return;
  job.lastActivity = Date.now();
  switch (m.type) {
    case 'info':
      job.info = m.info;
      render(job);
      break;
    case 'progress':
      job.progress = m.progress;
      job.elapsed = m.elapsed;
      render(job);
      updateKeepAlive(`Compressing ${Math.floor(m.progress * 100)}%`, job.file.name);
      updateSleep();
      break;
    case 'too-small':
      job.meta = m.meta;
      job.plan = { tooSmall: true, minBytes: m.minBytes };
      job.status = 'blocked';
      running = null;
      render(job);
      updateSummary();
      pump();
      break;
    case 'done': {
      const out = m.file;
      if (out.size >= job.file.size) {
        // Already efficiently compressed: hand back the original, untouched.
        worker?.postMessage({ type: 'delete', outName: job.outName });
        finish(job, { status: 'done', result: job.file, note: 'Already well compressed. Kept the original.' }, true);
      } else if (overTarget(job, out) && !job.corrected) {
        // Came out noticeably over the custom size: re-encode once, slightly lower.
        const target = jobSettings(job).targetBytes;
        worker?.postMessage({ type: 'delete', outName: job.outName });
        job.corrected = true;
        resetParts(job);
        job.scale = (job.scale || 1) * (target / out.size) * 0.97;
        job.status = 'queued';
        job.note = `Came out at ${fmtBytes(out.size)}. Adjusting to fit ${fmtBytes(target)}…`;
        running = null;
        queue.unshift(job);
        render(job);
        pump();
      } else {
        finish(job, {
          status: 'done', result: out, elapsed: m.elapsed,
          note: m.droppedAudio ? 'Audio couldn’t be kept on this device.' : null,
        }, true);
      }
      break;
    }
    case 'canceled':
      finish(job, { status: 'canceled' });
      break;
    case 'part':
      // A finished piece: kept on disk, so an interruption won't redo it.
      job.parts = [...new Set([...(job.parts || []), m.i])];
      break;
    case 'paused':
    case 'resumed':
      job.paused = m.type === 'paused';
      render(job);
      updateSleep();
      break;
    case 'error':
      if (wasInterrupted(job)) failOrRetry(job, m.message);
      else if (/prores/i.test(m.message) && !job.triedPlayback) runPlayback(job);
      else if ((job.fastRetries || 0) < 2) retryFast(job, m.message);
      else if (!job.triedPlayback) runPlayback(job);
      else failOrRetry(job, m.message);
      break;
  }
}

// Safari's decoder sometimes fails to start (busy hardware, just after another
// video). That's usually temporary: retry with a fresh worker after a pause.
function retryFast(job, message) {
  console.warn('Retrying after:', message);
  job.fastRetries = (job.fastRetries || 0) + 1;
  if (worker) { worker.terminate(); worker = null; }
  if (running === job) running = null;
  job.status = 'queued';
  job.info = null;
  queue.unshift(job);
  render(job);
  setTimeout(pump, 1500);
}

// Slow but sure path for ProRes and decoder failures (see playback.js).
async function runPlayback(job) {
  job.triedPlayback = true;
  job.usePlayback = true;
  job.wasHidden = document.hidden;
  worker?.postMessage({ type: 'delete', outName: job.outName });
  running = job;
  job.status = 'working';
  job.progress = 0;
  job.note = null;
  job.started = performance.now();
  job.abort = new AbortController();
  job.control = { paused: isPaused() };
  job.lastActivity = Date.now();
  job.stalled = false;
  job.paused = isPaused();
  render(job);
  try {
    const res = await compressViaPlayback({
      file: job.file,
      outName: job.outName,
      settings: jobSettings(job),
      meta: job.meta,
      signal: job.abort.signal,
      control: job.control,
      onInfo: (info) => { job.info = info; job.lastActivity = Date.now(); render(job); },
      onProgress: (p) => {
        if (job.stalled) return;
        job.lastActivity = Date.now();
        job.progress = p;
        job.elapsed = (performance.now() - job.started) / 1000;
        render(job);
        updateKeepAlive(`Compressing ${Math.floor(p * 100)}%`, job.file.name);
        updateSleep();
      },
    });
    if (job.stalled || job.removed) return;
    if (res.tooSmall) {
      onWorkerMessage({ data: { type: 'too-small', id: job.id, minBytes: res.minBytes, meta: res.meta } });
    } else {
      onWorkerMessage({ data: { type: 'done', id: job.id, file: res.file, elapsed: (performance.now() - job.started) / 1000 } });
    }
  } catch (err) {
    console.error(err);
    if (job.stalled || job.removed) return; // already restarted or removed
    if (err?.canceled) finish(job, { status: 'canceled' });
    else if (wasInterrupted(job)) failOrRetry(job, String(err?.message || err));
    else finish(job, { status: 'error', error: String(err?.message || err) });
  }
}

// iPhone stops the video encoder when Safari goes to the background. If a job
// fails after the app was hidden, restart it automatically instead of failing.
// Did this job's error come from leaving the app (not from the video itself)?
function wasInterrupted(job) {
  return job.wasHidden || document.hidden || Date.now() - lastVisibleAt < RETURN_GRACE_MS + 1500;
}

function failOrRetry(job, message) {
  if (running === job) running = null;
  if (wasInterrupted(job) && job.attempts < 10) {
    worker?.postMessage({ type: 'delete', outName: job.outName });
    job.status = 'queued';
    job.interrupted = true;
    job.note = job.parts?.length ? 'Interrupted while you were away. Continuing…' : 'Interrupted while you were away. Restarting…';
    queue.unshift(job);
    render(job);
    pump();
    return;
  }
  finish(job, { status: 'error', error: message });
}

function overTarget(job, out) {
  const s = jobSettings(job);
  return s.mode === 'target' && out.size > s.targetBytes * 1.03;
}

function finish(job, patch, success = false) {
  Object.assign(job, patch);
  if (running === job) running = null;
  render(job);
  updateSummary();
  if (success) {
    history.add({
      name: job.file.name,
      before: job.file.size,
      after: job.result.size,
      seconds: job.elapsed || 0,
      kept: job.result === job.file,
      res: job.info ? `${job.info.outW}×${job.info.outH}` : '',
      date: Date.now(),
    });
    renderHistory();
    const left = queue.length;
    const body = job.result === job.file
      ? `${job.file.name}: kept the original`
      : `${job.file.name}: ${fmtBytes(job.file.size)} → ${fmtBytes(job.result.size)}`;
    if (settings.notify) {
      nudge({ sound: true });
      if (document.hidden) notify(left ? 'Video compressed' : 'All videos compressed', body);
    }
  }
  pump();
}

// ---- Screen wake lock (while the app is open) -----------------------------

const requestWakeLock = startScreenOn;
const releaseWakeLock = () => { stopScreenOn(); exitSleep(); };
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    if (running) running.wasHidden = true;
    if (IS_IOS && !settings.background) { autoPaused = true; applyPause(); }
  } else {
    lastVisibleAt = Date.now();
    if (running) { running.lastActivity = Date.now(); requestWakeLock(); }
    if (autoPaused) {
      // Give Safari a moment to get its video hardware back.
      setTimeout(() => {
        if (document.hidden) return;
        autoPaused = false;
        lastVisibleAt = Date.now();
        applyPause();
        pump();
      }, 800);
    } else pump();
  }
});

// ---- Watchdog: restart a video that stopped making progress ----------------
// iPhone can silently freeze or kill the background worker; without this the
// video would sit on "Reading video…" forever.
const STALL_MS = 45_000;
setInterval(() => {
  const job = running;
  if (!job || isPaused() || document.hidden) return;
  if (Date.now() - lastVisibleAt < 5000) return;
  if (Date.now() - (job.lastActivity || 0) < STALL_MS) return;
  restartStalled(job);
}, 5000);

function restartStalled(job) {
  console.warn('Video stalled, restarting', job.file.name);
  job.stalled = true;
  if (job.control) job.abort?.abort();
  if (worker) { worker.terminate(); worker = null; }
  running = null;
  if (job.attempts >= 10) {
    finish(job, { status: 'error', error: 'This video keeps getting stuck. Try it again on its own.' });
    return;
  }
  job.status = 'queued';
  job.interrupted = false;
  job.info = null;
  job.note = 'Got stuck. Restarting…';
  queue.unshift(job);
  render(job);
  pump();
}

// ---- Pause / Resume -------------------------------------------------------

function applyPause() {
  const job = running;
  if (job) {
    if (job.control) {
      job.control.paused = isPaused();
      if (isPaused()) job.control.pause?.(); else job.control.resume?.();
      job.paused = isPaused();
      render(job);
    } else if (worker) {
      worker.postMessage({ type: isPaused() ? 'pause' : 'resume' });
    }
  }
  updateSummary();
  updateSleep();
}
const pauseBtn = $('#pause-btn');
pauseBtn.addEventListener('click', () => {
  userPaused = !userPaused;
  if (running) running.lastActivity = Date.now();
  applyPause();
  if (!userPaused) { startScreenOn(); pump(); }
});

// ---- Saving --------------------------------------------------------------

function downloadName(job) {
  return job.result === job.file ? job.file.name : `${baseName(job.file.name)}-compressed.mp4`;
}

async function saveJobs(doneJobs) {
  const files = doneJobs.map((j) =>
    new File([j.result], downloadName(j), { type: j.result.type || 'video/mp4' }));
  const many = files.length > 1;
  // iOS: the share sheet offers "Save Video" (to Photos) and "Save to Files".
  if (navigator.canShare && navigator.canShare({ files })) {
    try {
      await navigator.share({ files });
      showToast(many ? `${files.length} videos saved ✓` : 'Video saved ✓',
        'Find it in your Photos app (or in Files, if you picked Save to Files).');
      for (const j of doneJobs) { j.saved = true; render(j); }
      return;
    } catch (err) {
      if (err?.name === 'AbortError') return; // user closed the share sheet
    }
  }
  for (const f of files) {
    const url = URL.createObjectURL(f);
    const a = Object.assign(document.createElement('a'), { href: url, download: f.name });
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    await new Promise((r) => setTimeout(r, 400));
  }
  for (const j of doneJobs) { j.saved = true; render(j); }
  showToast(many ? `${files.length} videos downloaded ✓` : 'Video downloaded ✓', 'Check your Downloads.');
}

// iPhone's share sheet struggles with dozens of videos at once: save 10 per tap.
const SAVE_BATCH = 10;
saveAllBtn.addEventListener('click', async () => {
  const unsaved = [...jobs.values()].filter((j) => j.status === 'done' && !j.saved);
  if (!unsaved.length) return;
  await saveJobs(unsaved.slice(0, SAVE_BATCH));
  updateSummary();
});

$('#clear').addEventListener('click', () => {
  for (const job of [...jobs.values()]) {
    if (job.status === 'working' || job.status === 'queued') continue;
    removeJob(job);
  }
  updateSummary();
});

function removeJob(job) {
  if (job.status === 'working' && running === job) {
    // Stop it right now, whatever stage it's in (even if the worker is stuck):
    // shut the worker down instead of asking it nicely.
    job.removed = true;
    if (job.control) job.abort?.abort();
    if (worker) { worker.terminate(); worker = null; }
    running = null;
    setTimeout(() => deleteOutputHere(job.outName), 500); // after the worker lets go of it
  }
  const qi = queue.indexOf(job);
  if (qi >= 0) queue.splice(qi, 1);
  if (job.status === 'done' && job.result !== job.file) deleteOutputHere(job.outName);
  resetParts(job);
  job.el?.remove();
  jobs.delete(job.id);
  updateSummary();
  pump();
}

// Forget a job's finished pieces and delete their files.
function resetParts(job) {
  job.parts = [];
  setTimeout(async () => {
    try {
      const dir = await navigator.storage.getDirectory();
      for await (const [name] of dir.entries()) {
        if (name.startsWith(`${job.outName}.part`)) await dir.removeEntry(name).catch(() => {});
      }
    } catch {}
  }, 600);
}

async function deleteOutputHere(name) {
  try { await (await navigator.storage.getDirectory()).removeEntry(name); } catch {}
}

// ---- Rendering a job -----------------------------------------------------

function render(job) {
  if (!job.el) {
    job.el = document.createElement('li');
    job.el.className = 'item';
    job.el.innerHTML = `
      <div class="row">
        <div class="name"></div>
        <button class="x" aria-label="Remove">✕</button>
      </div>
      <div class="meta"></div>
      <div class="bar"><span></span></div>
      <div class="row bottom">
        <div class="status"></div>
        <button class="btn small save" hidden>Save</button>
        <button class="btn small use-min" hidden></button>
        <button class="btn small retry" hidden>Retry</button>
      </div>`;
    job.el.querySelector('.name').textContent = job.file.name;
    job.el.querySelector('.x').addEventListener('click', () => removeJob(job));
    job.el.querySelector('.save').addEventListener('click', () => saveJobs([job]));
    job.el.querySelector('.retry').addEventListener('click', () => {
      Object.assign(job, {
        status: 'queued', error: null, info: null, progress: 0, attempts: 0,
        fastRetries: 0, triedPlayback: false, usePlayback: false, interrupted: false, note: null,
      });
      resetParts(job);
      queue.push(job);
      render(job);
      updateSummary();
      startScreenOn();
      pump();
    });
    job.el.querySelector('.use-min').addEventListener('click', () => {
      job.targetBytes = Math.ceil(job.plan.minBytes / MB) * MB;
      plan(job);
      render(job);
      updateSummary();
      pump();
    });
    list.append(job.el);
  }
  const el = job.el;
  el.dataset.status = job.status;

  const meta = [fmtBytes(job.file.size)];
  const m = job.info || job.meta;
  if (m) {
    const out = job.info || (job.plan && !job.plan.tooSmall && !job.plan.keepOriginal ? job.plan : null);
    meta.push(`${m.width}×${m.height}` + (out && out.outW !== m.width ? ` → ${out.outW}×${out.outH}` : ''));
    if (m.duration) meta.push(fmtTime(m.duration));
  }
  el.querySelector('.meta').textContent = meta.join(' · ');

  const bar = el.querySelector('.bar span');
  const status = el.querySelector('.status');
  const save = el.querySelector('.save');
  const useMin = el.querySelector('.use-min');
  save.hidden = job.status !== 'done';
  save.textContent = job.saved ? 'Saved ✓' : 'Save';
  useMin.hidden = job.status !== 'blocked';
  el.querySelector('.retry').hidden = !(job.status === 'error' || job.status === 'canceled');
  el.querySelector('.x').setAttribute('aria-label', job.status === 'working' ? 'Cancel and remove' : 'Remove');

  const estimate = job.plan?.estimate ? `about ${fmtBytes(job.plan.estimate)}` : '';
  switch (job.status) {
    case 'queued':
      bar.style.width = '0%';
      status.textContent = job.note
        || (job.plan?.keepOriginal ? 'Already under target'
          : estimate ? `Waiting · will be ${estimate}` : 'Waiting…');
      break;
    case 'blocked': {
      bar.style.width = '0%';
      const min = fmtBytes(job.plan.minBytes);
      status.textContent = `Can’t go below ${min} for this ${fmtTime(job.meta.duration)} video.`;
      useMin.textContent = `Use ${fmtBytes(Math.ceil(job.plan.minBytes / MB) * MB)}`;
      break;
    }
    case 'working': {
      const pct = Math.floor(job.progress * 100);
      bar.style.width = `${pct}%`;
      let eta = '';
      if (job.progress > 0.03 && job.elapsed > 2) {
        const left = job.elapsed * (1 - job.progress) / job.progress;
        eta = ` · about ${fmtTime(left)} left`;
      }
      if (job.paused || (isPaused() && job === running)) {
        status.textContent = `Paused at ${pct}%` + (autoPaused && !userPaused ? ' · continues when you come back' : '');
        break;
      }
      status.textContent = job.info
        ? `${job.info.slow ? 'Compressing (ProRes mode, plays through once)' : 'Compressing'} ${pct}%${eta}`
        : 'Compressing…';
      break;
    }
    case 'done': {
      bar.style.width = '100%';
      const saved = 1 - job.result.size / job.file.size;
      status.textContent = job.result === job.file
        ? job.note
        : `${fmtBytes(job.result.size)} · ${Math.round(saved * 100)}% smaller` +
          (job.elapsed ? ` · took ${fmtTime(job.elapsed)}` : '') +
          (job.note ? ` · ${job.note}` : '');
      break;
    }
    case 'canceled':
      bar.style.width = '0%';
      status.textContent = 'Canceled';
      break;
    case 'rejected':
      bar.style.width = '0%';
      status.textContent = job.error;
      break;
    case 'error':
      bar.style.width = '0%';
      status.textContent = `Couldn’t compress this one. ${job.error}`;
      break;
  }
}

function updateSummary() {
  const all = [...jobs.values()].filter((j) => j.status !== 'rejected');
  summary.hidden = jobs.size === 0;
  const done = all.filter((j) => j.status === 'done');
  const pending = all.filter((j) => j.status === 'queued' || j.status === 'working').length;
  const blocked = all.filter((j) => j.status === 'blocked').length;
  const before = done.reduce((s, j) => s + j.file.size, 0);
  const after = done.reduce((s, j) => s + j.result.size, 0);
  let text = `${done.length} of ${all.length} done`;
  if (done.length) text += ` · ${fmtBytes(before)} → ${fmtBytes(after)}`;
  if (pending) text += ` · ${pending} left`;
  if (blocked) text += ` · ${blocked} need a bigger size`;
  summaryText.textContent = text;
  $('#sleep-btn').hidden = !(pending > 0) || userPaused;
  pauseBtn.hidden = !(pending > 0);
  pauseBtn.textContent = userPaused ? '▶ Resume' : '⏸ Pause';
  updateSleep();
  const unsaved = done.filter((j) => !j.saved).length;
  saveAllBtn.hidden = unsaved < 2;
  saveAllBtn.textContent = unsaved > SAVE_BATCH ? `Save next ${SAVE_BATCH} (${unsaved} unsaved)` : `Save all (${unsaved})`;
}

// ---- History -------------------------------------------------------------

function renderHistory() {
  const items = history.all();
  $('#history').hidden = items.length === 0;
  const ul = $('#history-list');
  ul.textContent = '';
  let before = 0, after = 0;
  for (const h of items) {
    before += h.before; after += h.after;
    const li = document.createElement('li');
    li.className = 'hitem';
    const pct = Math.round((1 - h.after / h.before) * 100);
    li.innerHTML = `<div class="hname"></div><div class="hsize"></div><div class="hmeta"></div>`;
    li.querySelector('.hname').textContent = h.name;
    li.querySelector('.hsize').textContent = h.kept
      ? `${fmtBytes(h.before)} · kept original`
      : `${fmtBytes(h.before)} → ${fmtBytes(h.after)} (−${pct}%)`;
    li.querySelector('.hmeta').textContent = [
      new Date(h.date).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }),
      h.res, h.seconds ? `took ${fmtTime(h.seconds)}` : '',
    ].filter(Boolean).join(' · ');
    ul.append(li);
  }
  $('#history-total').textContent =
    `${items.length} video${items.length === 1 ? '' : 's'} · saved ${fmtBytes(Math.max(0, before - after))} in total`;
}
$('#history-clear').addEventListener('click', () => {
  if (confirm('Clear your compression history? Your videos are not affected.')) {
    history.clear();
    renderHistory();
  }
});
renderHistory();

// ---- Helpers -------------------------------------------------------------

function baseName(name) { return name.replace(/\.[^.]+$/, '').replace(/[^\w.\- ]+/g, '_').slice(0, 80) || 'video'; }
function fmtBytes(b) {
  if (b >= 1024 ** 3) return (b / 1024 ** 3).toFixed(2) + ' GB';
  if (b >= 1024 ** 2) return (b / 1024 ** 2).toFixed(b >= 100 * MB ? 0 : 1) + ' MB';
  return Math.max(1, Math.round(b / 1024)) + ' KB';
}
function fmtTime(s) {
  s = Math.max(0, Math.round(s));
  const m = Math.floor(s / 60), r = s % 60;
  return m ? `${m}m ${String(r).padStart(2, '0')}s` : `${r}s`;
}

// Leftover outputs from a previous visit take up storage: clear them.
(async () => {
  try {
    const dir = await navigator.storage.getDirectory();
    for await (const [name] of dir.entries()) {
      if (name.includes('-compressed.mp4')) await dir.removeEntry(name).catch(() => {});
    }
  } catch {}
})();

// Offline support, installable app, and notifications.
if ('serviceWorker' in navigator && import.meta.env.PROD) {
  navigator.serviceWorker.register('./sw.js').catch(() => {});
}

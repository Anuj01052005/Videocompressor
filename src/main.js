import './style.css';
import CompressWorker from './worker.js?worker';

const MAX_BYTES = 2 * 1024 ** 3; // 2 GB hard limit per file

const $ = (s) => document.querySelector(s);
const picker = $('#picker');
const list = $('#list');
const summary = $('#summary');
const summaryText = $('#summary-text');
const saveAllBtn = $('#save-all');
const keepOpen = $('#keep-open');

/** @type {Map<string, Job>} */
const jobs = new Map();
const queue = [];
let running = null;
let worker = null;
let wakeLock = null;
let seq = 0;

// ---- Capability check ----------------------------------------------------

function checkSupport() {
  const missing = [];
  if (!('VideoEncoder' in self) || !('VideoDecoder' in self)) missing.push('WebCodecs');
  if (!('Worker' in self)) missing.push('Web Workers');
  if (missing.length) {
    const el = $('#unsupported');
    el.hidden = false;
    el.textContent =
      'This browser can’t compress video (missing ' + missing.join(', ') +
      '). On iPhone, update to iOS 17 or later and open this page in Safari.';
    $('#drop').classList.add('disabled');
    picker.disabled = true;
    return false;
  }
  return true;
}
checkSupport();

// ---- Adding files --------------------------------------------------------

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
      el: null, info: null, elapsed: 0, note: null,
    };
    if (file.size > MAX_BYTES) {
      job.status = 'rejected';
      job.error = `Too large (${fmtBytes(file.size)}). The limit is 2 GB.`;
    } else if (file.type && !file.type.startsWith('video/') && !/\.(mov|mp4|m4v|mkv|webm)$/i.test(file.name)) {
      job.status = 'rejected';
      job.error = 'Not a video file.';
    } else {
      queue.push(job);
    }
    jobs.set(id, job);
    render(job);
  }
  updateSummary();
  pump();
}

// ---- Queue: one video at a time (the hardware encoder is shared) ---------

function getWorker() {
  if (worker) return worker;
  worker = new CompressWorker();
  worker.onmessage = onWorkerMessage;
  worker.onerror = (e) => {
    console.error(e);
    if (running) finish(running, { status: 'error', error: 'The compressor crashed. Try this video again.' });
    worker.terminate();
    worker = null;
  };
  return worker;
}

function pump() {
  if (running) return;
  const job = queue.shift();
  if (!job) { releaseWakeLock(); keepOpen.hidden = true; updateSummary(); return; }
  running = job;
  job.status = 'working';
  job.started = performance.now();
  render(job);
  keepOpen.hidden = false;
  requestWakeLock();
  getWorker().postMessage({ type: 'compress', id: job.id, file: job.file, outName: job.outName });
}

function onWorkerMessage(e) {
  const m = e.data;
  const job = jobs.get(m.id);
  if (!job) return;
  switch (m.type) {
    case 'info':
      job.info = m.info;
      render(job);
      break;
    case 'progress':
      job.progress = m.progress;
      job.elapsed = m.elapsed;
      render(job);
      break;
    case 'done': {
      const out = m.file;
      if (out.size >= job.file.size) {
        // Already efficiently compressed: hand back the original, untouched.
        worker?.postMessage({ type: 'delete', outName: job.outName });
        finish(job, { status: 'done', result: job.file, note: 'Already well compressed. Keeping the original.' });
      } else {
        finish(job, {
          status: 'done', result: out, elapsed: m.elapsed,
          note: m.droppedAudio ? 'Audio couldn’t be kept on this device.' : null,
        });
      }
      break;
    }
    case 'canceled':
      finish(job, { status: 'canceled' });
      break;
    case 'error':
      finish(job, { status: 'error', error: m.message });
      break;
  }
}

function finish(job, patch) {
  Object.assign(job, patch);
  if (running === job) running = null;
  render(job);
  updateSummary();
  pump();
}

// ---- Wake lock: stop the screen sleeping mid-job --------------------------

async function requestWakeLock() {
  try {
    if (!wakeLock && 'wakeLock' in navigator) {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    }
  } catch {}
}
function releaseWakeLock() { wakeLock?.release().catch(() => {}); wakeLock = null; }
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && running) requestWakeLock();
});

// ---- Saving --------------------------------------------------------------

function downloadName(job) {
  return job.result === job.file ? job.file.name : `${baseName(job.file.name)}-compressed.mp4`;
}

async function saveJobs(doneJobs) {
  const files = doneJobs.map((j) =>
    new File([j.result], downloadName(j), { type: j.result.type || 'video/mp4' }));
  // iOS: the share sheet offers "Save Video" (to Photos) and "Save to Files".
  if (navigator.canShare && navigator.canShare({ files })) {
    try { await navigator.share({ files }); return; }
    catch (err) { if (err?.name === 'AbortError') return; }
  }
  for (const f of files) {
    const url = URL.createObjectURL(f);
    const a = Object.assign(document.createElement('a'), { href: url, download: f.name });
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    await new Promise((r) => setTimeout(r, 400));
  }
}

saveAllBtn.addEventListener('click', () => {
  const done = [...jobs.values()].filter((j) => j.status === 'done');
  if (done.length) saveJobs(done);
});

$('#clear').addEventListener('click', () => {
  for (const job of [...jobs.values()]) {
    if (job.status === 'working' || job.status === 'queued') continue;
    removeJob(job);
  }
  updateSummary();
});

function removeJob(job) {
  if (job.status === 'working') {
    worker?.postMessage({ type: 'cancel', id: job.id });
    return;
  }
  const qi = queue.indexOf(job);
  if (qi >= 0) queue.splice(qi, 1);
  if (job.status === 'done' && job.result !== job.file) {
    getWorker().postMessage({ type: 'delete', outName: job.outName });
  }
  job.el?.remove();
  jobs.delete(job.id);
  updateSummary();
}

// ---- Rendering -----------------------------------------------------------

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
      </div>`;
    job.el.querySelector('.name').textContent = job.file.name;
    job.el.querySelector('.x').addEventListener('click', () => removeJob(job));
    job.el.querySelector('.save').addEventListener('click', () => saveJobs([job]));
    list.append(job.el);
  }
  const el = job.el;
  el.dataset.status = job.status;

  const meta = [fmtBytes(job.file.size)];
  if (job.info) {
    const i = job.info;
    meta.push(`${i.width}×${i.height}` + (i.outW !== i.width ? ` → ${i.outW}×${i.outH}` : ''));
    if (i.duration) meta.push(fmtTime(i.duration));
  }
  el.querySelector('.meta').textContent = meta.join(' · ');

  const bar = el.querySelector('.bar span');
  const status = el.querySelector('.status');
  const save = el.querySelector('.save');
  save.hidden = job.status !== 'done';
  el.querySelector('.x').setAttribute('aria-label', job.status === 'working' ? 'Cancel' : 'Remove');

  switch (job.status) {
    case 'queued':
      bar.style.width = '0%';
      status.textContent = 'Waiting…';
      break;
    case 'working': {
      const pct = Math.floor(job.progress * 100);
      bar.style.width = `${pct}%`;
      let eta = '';
      if (job.progress > 0.03 && job.elapsed > 2) {
        const left = job.elapsed * (1 - job.progress) / job.progress;
        eta = ` · about ${fmtTime(left)} left`;
      }
      status.textContent = job.info ? `Compressing ${pct}%${eta}` : 'Reading video…';
      break;
    }
    case 'done': {
      bar.style.width = '100%';
      const saved = 1 - job.result.size / job.file.size;
      status.textContent = job.note && job.result === job.file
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
    case 'error':
      bar.style.width = '0%';
      status.textContent = job.error;
      break;
  }
}

function updateSummary() {
  const all = [...jobs.values()];
  summary.hidden = all.length === 0;
  const done = all.filter((j) => j.status === 'done');
  const pending = all.filter((j) => j.status === 'queued' || j.status === 'working').length;
  const before = done.reduce((s, j) => s + j.file.size, 0);
  const after = done.reduce((s, j) => s + j.result.size, 0);
  let text = `${done.length} of ${all.length - all.filter((j) => j.status === 'rejected').length} done`;
  if (done.length) text += ` · ${fmtBytes(before)} → ${fmtBytes(after)}`;
  if (pending) text += ` · ${pending} left`;
  summaryText.textContent = text;
  saveAllBtn.hidden = done.length < 2;
}

// ---- Helpers -------------------------------------------------------------

function baseName(name) { return name.replace(/\.[^.]+$/, '').replace(/[^\w.\- ]+/g, '_').slice(0, 80) || 'video'; }
function fmtBytes(b) {
  if (b >= 1024 ** 3) return (b / 1024 ** 3).toFixed(2) + ' GB';
  if (b >= 1024 ** 2) return (b / 1024 ** 2).toFixed(1) + ' MB';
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
      if (name.endsWith('-compressed.mp4')) await dir.removeEntry(name).catch(() => {});
    }
  } catch {}
})();

// Offline support / installable app.
if ('serviceWorker' in navigator && import.meta.env.PROD) {
  navigator.serviceWorker.register('./sw.js').catch(() => {});
}

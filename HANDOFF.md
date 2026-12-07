# Squeeze – notes for a new chat

On-device video compressor for iPhone (home-screen web app). Live at the repo's GitHub Pages site; push to `main` deploys (`.github/workflows/deploy.yml`).

- `src/worker.js` – fast path: Mediabunny + WebCodecs hardware encode (HEVC, else H.264), output streamed to OPFS.
- `src/playback.js` – fallback for ProRes / decoder failures: plays the file in a `<video>` (floating corner preview, must stay visible on iPhone), seeks frame by frame, checks each frame's timestamp (requestVideoFrameCallback mediaTime), draws to a canvas and encodes.
- `src/sizing.js` – bitrate/resolution choice (Auto, Custom size, "Keep 60 fps"). Frame rate is read per video: with "Keep 60 fps" on, 60 stays 60 and 30 stays 30 (never upsampled); each row shows "60 fps" or "60 fps → 30".
- `src/main.js` – queue, pause/resume (auto-pause when iPhone hides the app), retries, encoder fallback ladder, history, sleep mode, sound.
- Branches: `claude/background-mode` (parked background code), `claude/resume-pieces-wip` (parked).

Known iPhone limits: no work while locked/backgrounded; the Photos picker copies all selected videos before the app gets them (pick ~20–30 at a time).

Testing aids: `?playback` forces the fallback, `?step` forces frame-by-frame, `?nocheck` turns off the stale-frame check.

# Squeeze – notes for a new chat

On-device video compressor for iPhone (home-screen web app). Live at the repo's GitHub Pages site; push to `main` deploys (`.github/workflows/deploy.yml`).

- `src/worker.js` – fast path: Mediabunny + WebCodecs hardware encode (HEVC, else H.264), output streamed to OPFS.
- `src/playback.js` – fallback for ProRes / decoder failures: plays the file in a `<video>` (floating corner preview, must stay visible on iPhone), plays it and takes each frame as it's shown (requestVideoFrameCallback mediaTime says which frame it is), draws to a canvas and encodes. Each played frame is held until the next one arrives in order; a skipped frame (or the one before it, which may be the newer picture) is fetched by seeking, and playback slows (down to 0.25x) when frames keep getting skipped. Seeking every frame (now only `?seekonly`) was far slower on iPhone: a 709 MB ProRes 60 fps clip showed 29 min.
- `src/sizing.js` – bitrate/resolution choice (Auto, Custom size, "Keep 60 fps"). Frame rate is read per video: with "Keep 60 fps" on, 60 stays 60 and 30 stays 30 (never upsampled); each row shows "60 fps" or "60 fps → 30".
- Custom size: `minimumBytes` includes the 8% target safety margin (so "Use N MB" works). If a result is >3% over, it is redone up to twice (bitrate scaled by the miss; 2nd retry also one picture size smaller) and then kept with a note. Changing mode/size/60 fps restarts the video being compressed. PCM audio (ProRes) is counted and encoded as 160 kbps AAC.
- `src/main.js` – queue, pause/resume (auto-pause when iPhone hides the app), retries, encoder fallback ladder, history, sleep mode, sound.
- Branches: `claude/background-mode` (parked background code), `claude/resume-pieces-wip` (parked).

Known iPhone limits: no work while locked/backgrounded; the Photos picker copies all selected videos before the app gets them (pick ~20–30 at a time).

Testing aids: `?playback` forces the fallback, `?step` forces the ProRes method on any video, `?nocheck` turns off the stale-frame check, `?seekonly` seeks every frame instead of playing.

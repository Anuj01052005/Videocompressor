# Squeeze – notes for a new chat

On-device video compressor for iPhone (home-screen web app). Live at the repo's GitHub Pages site; push to `main` deploys (`.github/workflows/deploy.yml`).

**Working with the user:** keep replies to ~5–6 short lines. The user said: push fixes to `main` without asking. Test in headless Chromium first.

## Files
- `src/worker.js` – fast path: Mediabunny + WebCodecs hardware encode (HEVC, else H.264), output streamed to OPFS. PCM audio (ProRes) is turned into 160 kbps AAC and counted that way in size maths.
- `src/playback.js` – fallback for ProRes / decoder failures, now used for every format: plays the file in a `<video>` (floating corner preview, must stay visible on iPhone) and takes each frame as it's shown (requestVideoFrameCallback mediaTime says which frame it is), draws to a canvas, encodes through a short queue. Each played frame is held until the next arrives in order; skipped frames (and the one before, which may be the newer picture) are fetched by seeking. Playback slows (down to 0.25x) on skips and speeds back up. Seeks wait 30 s, then retry twice with 60 s.
- `src/sizing.js` – bitrate/resolution (Auto, Custom size, "Keep 60 fps"). Frame rate is per video: with Keep 60 on, 60 stays 60 and 30 stays 30. `minimumBytes` includes the 8% target safety margin so "Use N MB" works.
- `src/main.js` – queue, pause/resume (auto-pause when iPhone hides the app), retries, encoder fallback ladder, history, sleep mode, sound.
  - Custom size: >3% over target → redone up to twice (2nd time one picture size smaller), then kept with a note.
  - Changing mode/size/60 fps restarts the video being compressed.
  - Stall watchdog: 45 s without progress, 3 min once at ≥98%.
  - Finished videos persist across app restarts (`squeeze.kept` in localStorage + OPFS files) until removed with × or Clear. On open, an unlisted file that is a complete MP4 (box chain ends with `moov`) is recovered (name/size from History); incomplete leftovers are deleted. Playback output streams to OPFS: createWritable where available, else chunks posted to a worker that writes with a sync access handle ('w-open/w-write/w-close'); 'store' copies an in-memory result as a last resort. iPhone can reload the page under memory pressure (looks like videos vanishing at 100%); queued inputs can't survive that, finished outputs do.
- Fallback shuts down its encoder/output on any error (it used to leak, which likely made iPhone restart the app on the next video). Audio failing in the fallback stops it at once and retries: PCM→AAC, then copy, then no audio (`?badaudio` simulates it). Fresh compress worker per video; prober is closed when idle.
- Videos queued/in progress are listed in `squeeze.pending`; after a restart they show as "add it again" cards.
- Parked branches: `claude/background-mode`, `claude/resume-pieces-wip`.

## Known iPhone limits
No work while locked/backgrounded. The Photos picker copies each video before the app gets it; big files can fail silently in the picker (tell the user: Options → Current, download from iCloud first, or Save to Files then Choose File).

## Open items
- User's report (Dec 7): first video of a batch (38 s, likely 4K ProRes) errors after 7–8 min; app restarted after video 2. Ask for the exact error text if it still happens.
- Not yet confirmed on iPhone: speed/smoothness of the play-and-fill fallback, the 866 MB 4K ProRes retry, Custom size retries on Safari's encoder.
- Updates: worker and lazy chunk have fixed names (`assets/worker.js`, `assets/src.js`) so an app left open across a deploy still works (hashed names 404'd → "The compressor crashed" on every video). Old hashed files from earlier versions are kept in `public/assets/`. The app reloads itself into a new version when it's idle (on return to the app, every 5 min). SW fetches with `no-cache` and falls back to its copy on 404.

## Testing
Aids: `?playback` forces the fallback, `?seekonly` seeks every frame, `?oldplay` uses the old play-and-pause path, `?nocheck` turns off the stale-frame check, `?memout` keeps the fallback's result in memory, `?workerout` forces the worker disk writer, `?badaudio` makes the fallback's audio fail once.
Frame accuracy: make a clip with each frame's number as a binary barcode (ffmpeg `geq`), run it through the app with Playwright, read the barcodes back from the output.

## Dec 7 note
A frozen-picture guard (reopening the <video> when Safari's canvas picture stops updating) was tried and reverted: on iPhone it left a video stuck at 4% and may have caused "A problem repeatedly occurred" crashes. The freeze itself (IMG_5772: output froze after 0.8 s) is still open; it needs debugging on a real iPhone.
"AccessHandle is closed" (866 MB IMG_5772 ProRes): each attempt now writes its own file (`<id>-<try>-name-compressed.mp4`), so a late delete of an earlier attempt cannot hit it; one automatic retry on that error. Not reproducible in Chromium.
Code review fixes (user approved each): start-up cleanup skips files changed in the last 15 min (another tab may be writing); slow-mode stall limit 3 min; a video's app copy is deleted right after it's saved (share sheet) or 1 min after download; History/settings read-write can't break the app; auto-update waits while errors, "Use N MB" or kept-original cards are listed.
Slow mode memory/freeze (Dec 7, late): Safari's player now gets the video through the service worker in 4 MB range pieces (`src/mediaurl.js`, `/__media/<id>` in `public/sw.js`; the page answers each range from the File) instead of a blob URL of the whole 800 MB file. If that won't play within 25 s it falls back to the blob URL. Chromium shows no memory difference (its player buffers the same either way); the benefit, if any, is Safari-only and unconfirmed. Frozen-frame guard: a picture exactly equal to a different earlier source frame is retaken (seek away/back, brief play); after 25 such frames in a row the video errors ("stopped instead of saving a frozen video") and retries once. Test aids: `?freeze`, `?freezehard`, `?badstream`, `?blobmedia`. Tested with an 868 MB 4K file in Chromium.
Review pass (Dec 26): frozen-picture check only counts after real motion, so a black or still start no longer fails (a regression from the streaming commit, found with a black-leader test clip, `?playback` on it). Stale frames don't lower the motion estimate; a real freeze after 150 still frames errors. Stylesheet now has a fixed name (`assets/index.css`). Lint (eslint, no-undef) clean on src and sw.js. Known slow path: long black/still starts take a seek per frame (8 s black+motion clip: 40 s).

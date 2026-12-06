# Squeeze: video compressor for iPhone

A video compressor that runs entirely on your phone (or computer). Nothing is uploaded and there is no server.

- **Multiple files at once.** Pick several videos and they're compressed one after another.
- **Up to 2 GB per video.** Larger files are refused with a clear message.
- **Automatic settings.** Videos are capped at 1080p, and the bitrate is picked from the resolution and frame rate. It never goes above about 55% of the original bitrate. A typical iPhone video ends up 70–90% smaller. If a video is already well compressed, you get the original back unchanged.
- **Fast.** It uses the device's hardware video encoder (WebCodecs), not a software encoder.
- **Works offline** once opened, and can be added to the iPhone home screen like an app.

## Using it on iPhone

1. Open the site in **Safari** (iOS 17 or later).
2. Tap **Share → Add to Home Screen**.
3. Open **Squeeze** from your home screen, tap **Choose videos**, and select one or more videos.
4. Keep the screen open while it works. iOS pauses web apps in the background.
5. Tap **Save** (or **Save all**), then choose **Save Video** to put it back in Photos, or **Save to Files**.

Tip: in the photo picker, tap **Options** and choose **Current** format, so iOS doesn't spend time converting the video before handing it over.

## Why other web compressors are slow

Most in-browser compressors run **ffmpeg.wasm**: FFmpeg compiled to WebAssembly. It encodes every frame in software on the CPU and never uses the phone's video chip. It also usually loads the whole file into memory, which crashes Safari on large videos. Squeeze avoids both problems:

| | ffmpeg.wasm-style | Squeeze |
|---|---|---|
| Encoder | Software H.264 on the CPU, in WebAssembly | Hardware encoder through WebCodecs |
| Memory | Whole file loaded into memory | Read in chunks, result streamed to disk (OPFS) |
| Download | About 30 MB of WebAssembly before you start | About 200 KB (gzipped) |

## Development

```bash
npm install
npm run dev      # local dev server
npm run build    # production build in dist/
```

Pushing to `main` deploys to GitHub Pages through `.github/workflows/deploy.yml`.

Main files:
- `src/worker.js`: the compression engine (reads the input, picks the settings, encodes, writes to disk).
- `src/main.js`: the screen, the queue, the 2 GB check, saving and sharing.

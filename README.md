# ASCII MOTION

**Every frame. Every pixel. Reimagined.**

Turn any video into real-time ASCII art, entirely in your browser. No backend, no build step, no dependencies, and your video is never uploaded.

## Features

- Drag-and-drop or click-to-upload video (MP4, WebM, MOV where the browser can decode them)
- Real-time conversion: each video frame is read from a canvas, converted to brightness (`0.299R + 0.587G + 0.114B`) and drawn as characters
- Character sets: Standard, Detailed, Minimal, Blocks, Custom, plus reverse mapping
- Modes: Monochrome, Green terminal, Coloured, Inverted, Custom theme
- Full playback controls: play, pause, stop, seek, time, volume, mute, speed (0.25×–2×), fullscreen
- Settings: columns, output scale, font size, character and line spacing, density, brightness, contrast, saturation, colours, presets
- Export: PNG of the current frame, plain-text frame, and recording of the ASCII playback (with audio where supported)
- Adaptive rendering lowers the column count if the device can't keep up

## Run locally

Option A: double-click `index.html` to open it in your browser.

Option B (recommended): serve the folder so every browser behaves the same:

```bash
python3 -m http.server 8000
# then open http://localhost:8000
```

Python is only used here as a convenient static file server; the app itself is plain HTML, CSS and JavaScript.

## Upload to GitHub

1. Create a new **public** repository named `ASCII-MOTION` on github.com (no README, no licence; this repo has its own).
2. Either:
   - **Web upload:** open the empty repo, choose *uploading an existing file*, drag in `index.html`, `style.css`, `script.js`, `README.md` and `LICENSE`, then *Commit changes*.
   - **Command line:**
     ```bash
     cd ASCII-MOTION
     git init
     git add .
     git commit -m "ASCII MOTION"
     git branch -M main
     git remote add origin https://github.com/YOUR-USERNAME/ASCII-MOTION.git
     git push -u origin main
     ```
3. In `index.html`, replace `YOUR-USERNAME` in the header GitHub link with your username and commit again.

## Deploy with GitHub Pages

1. Open the repository on GitHub, then **Settings → Pages**.
2. Under **Build and deployment**, set **Source** to **Deploy from a branch**.
3. Choose branch **main** and folder **/ (root)**, then **Save**.
4. After a minute or two the site is live at `https://YOUR-USERNAME.github.io/ASCII-MOTION/`.

All asset paths are relative, so it works under that sub-path.

## Browser notes and limitations

- **Codecs:** the browser decodes the video, so support varies. MP4 (H.264) and WebM work almost everywhere. MOV works only if the codec inside is supported. HEVC/H.265 is unreliable outside Safari.
- **Recording:** needs `canvas.captureStream()` and `MediaRecorder` (Chrome, Edge, Firefox on desktop). Safari support is partial. Audio capture from the video element (`video.captureStream`) is not available everywhere; the app tells you when a recording has no audio. Keep the video unmuted while recording.
- **Fullscreen:** iPhone Safari doesn't allow fullscreen for web pages; the app shows a message instead.
- **Performance:** high column counts on large videos cost more per frame. The adaptive mode reduces columns automatically and shows a badge when it does. No frame rate is guaranteed; it depends on your device.
- **Large files:** videos are streamed from a local object URL, so multi-GB files load, but seeking can be slow depending on the format.
- **Cross-origin:** only local files are used, so canvas pixel reads aren't blocked. If you ever point the player at a remote URL without CORS headers, the browser will block pixel access.

## Keyboard shortcuts

`Space` play/pause · `←` `→` seek 5 s · `M` mute · `F` fullscreen

## Files

```
ASCII-MOTION/
├── index.html
├── style.css
├── script.js
├── README.md
└── LICENSE
```

## Licence

MIT. See `LICENSE`.

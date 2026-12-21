/* ASCII MOTION — frontend-only video → ASCII player.
 * Pipeline per frame: <video> → tiny offscreen canvas (1 px per character)
 * → getImageData → brightness → character index → draw text on output canvas. */
(() => {
'use strict';

const $ = (s) => document.querySelector(s);
const MONO = 'ui-monospace,"SF Mono",Menlo,Consolas,"DejaVu Sans Mono",monospace';

// Character sets are ordered from DENSEST (index 0) to LIGHTEST.
const RAMPS = {
  standard: '@%#*+=-:.',
  detailed: "$@B%8&WM#*oahkbdpqwmZO0QLCJUYXzcvunxrjft/\\|()1{}[]?-_+~<>i!lI;:,\"^`'.",
  minimal: '#+=-:.',
  blocks: '█▓▒░',
};
const PRESETS = { low: { cols: 60, font: 12 }, balanced: { cols: 110, font: 10 }, high: { cols: 160, font: 9 }, ultra: { cols: 240, font: 8 } };
const MAX_CANVAS_W = 3840;   // sensible ceiling for output canvas width (px)
const MIN_ADAPT = 0.4;       // adaptive rendering never goes below 40% of the chosen columns

// ---- State ---------------------------------------------------------------
const S = { mode: 'mono', set: 'standard', custom: '', reverse: true, cols: 110, outScale: 1, font: 10,
  spacing: 0, lineH: 1, density: 1, bright: 0, contrast: 0, sat: 100, fg: '#ffffff', bg: '#000000' };

const video = $('#video'), out = $('#out'), octx = out.getContext('2d', { alpha: false });
const off = document.createElement('canvas');
const sctx = off.getContext('2d', { willReadFrequently: true });
const LS = 'letterSpacing' in octx;   // canvas letterSpacing support (lets us draw whole runs at once)

let url = null, hasVideo = false, dirty = true, raf = 0, lastT = -1, seeking = false;
let adapt = 1, ema = 8, goodFrames = 0;
let idx = new Uint16Array(0), ck = new Uint16Array(0), last = null, ramp = [];
let rec = null, recChunks = [], noticeTimer = 0;

// Quantised colour strings (4 bits/channel) so colour mode can reuse fillStyle runs.
const COLORS = [];
for (let i = 0; i < 4096; i++) COLORS.push(`rgb(${(i >> 8) * 17},${((i >> 4) & 15) * 17},${(i & 15) * 17})`);

// ---- Helpers -------------------------------------------------------------
const fmtTime = (s) => {
  if (!isFinite(s)) return '0:00';
  s = Math.floor(s); const h = (s / 3600) | 0, m = ((s % 3600) / 60) | 0, x = s % 60;
  return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(x).padStart(2, '0');
};
const fmtBytes = (n) => n >= 1e9 ? (n / 1e9).toFixed(2) + ' GB' : n >= 1e6 ? (n / 1e6).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1e3)) + ' KB';

function notice(msg, kind = 'info', ms = 0) {
  const el = $('#notice'); clearTimeout(noticeTimer);
  if (!msg) { el.hidden = true; return; }
  el.textContent = msg; el.className = kind; el.hidden = false;
  if (ms) noticeTimer = setTimeout(() => { el.hidden = true; }, ms);
}
function download(blob, name) {
  const a = document.createElement('a'), u = URL.createObjectURL(blob);
  a.href = u; a.download = name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(u), 4000);
}
const stamp = () => new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);

// ---- Settings ------------------------------------------------------------
function theme() {
  switch (S.mode) {
    case 'green': return { fg: '#39ff6a', bg: '#030a05', color: false };
    case 'color': return { fg: '#ffffff', bg: '#000000', color: true };
    case 'custom': return { fg: S.fg, bg: S.bg, color: false };
    default: return { fg: '#ffffff', bg: '#000000', color: false };
  }
}
function buildRamp() {
  const src = S.set === 'custom' ? S.custom : RAMPS[S.set];
  ramp = Array.from(src && src.length ? src : RAMPS.standard);
}
function syncUI() {
  document.querySelectorAll('[data-s]').forEach((el) => {
    const o = el.parentElement.querySelector('output'); if (o) o.textContent = el.value;
  });
  $('#customRow').hidden = S.set !== 'custom';
  const custom = S.mode === 'custom';
  $('#fg').disabled = $('#bg').disabled = !custom;
  $('#sat').disabled = S.mode !== 'color';
  $('#colorHint').textContent = custom ? 'Applied to the ASCII text and canvas background.' : 'Choose “Custom theme” as the mode to use these.';
}
document.querySelectorAll('[data-s]').forEach((el) => {
  const key = el.dataset.s;
  const onChange = () => {
    S[key] = el.type === 'checkbox' ? el.checked : el.type === 'range' ? parseFloat(el.value) : el.value;
    if (['cols', 'font'].includes(key)) document.querySelectorAll('#presets button').forEach((b) => b.classList.remove('on'));
    if (key === 'cols') adapt = 1;
    buildRamp(); syncUI(); requestRedraw();
  };
  el.addEventListener('input', onChange);
  el.addEventListener('change', onChange);
});
document.querySelectorAll('#presets button').forEach((b) => b.addEventListener('click', () => {
  const p = PRESETS[b.dataset.preset];
  S.cols = p.cols; S.font = p.font; adapt = 1;
  $('#cols').value = p.cols; $('#font').value = p.font;
  document.querySelectorAll('#presets button').forEach((x) => x.classList.toggle('on', x === b));
  syncUI(); requestRedraw();
}));

// ---- Rendering engine ----------------------------------------------------
function geometry(vw, vh) {
  const cols = Math.max(10, Math.round(S.cols * adapt));
  sctx.font = `${S.font}px ${MONO}`;
  const cw0 = sctx.measureText('M').width + S.spacing;   // cell width at base font size
  const ch0 = S.font * S.lineH;                          // cell height at base font size
  let k = S.outScale * (S.cols / cols);                  // keep canvas size steady when adapt < 1
  if (cols * cw0 * k > MAX_CANVAS_W) k = MAX_CANVAS_W / (cols * cw0);
  const cw = cw0 * k, ch = ch0 * k;
  // Rows chosen so the picture keeps the video's aspect ratio given non-square character cells.
  const rows = Math.max(1, Math.round(cols * (vh / vw) * (cw / ch)));
  return { cols, rows, cw, ch, fs: S.font * k, ls: S.spacing * k };
}

function renderFrame() {
  const vw = video.videoWidth, vh = video.videoHeight;
  if (!vw || !vh) return;
  const g = geometry(vw, vh), th = theme(), n = g.cols * g.rows;

  // 1) Downscale the video frame to one pixel per character and read it.
  if (off.width !== g.cols || off.height !== g.rows) { off.width = g.cols; off.height = g.rows; }
  sctx.drawImage(video, 0, 0, g.cols, g.rows);
  const px = sctx.getImageData(0, 0, g.cols, g.rows).data;   // throws SecurityError if canvas is tainted

  // 2) Brightness → character index (index 0 = densest glyph).
  if (idx.length < n) { idx = new Uint16Array(n); ck = new Uint16Array(n); }
  const rev = S.reverse !== (S.mode === 'inverted');
  const bAdd = S.bright * 2.55, cf = 1 + S.contrast / 100, sat = S.sat / 100, inv = 1 / S.density, L = ramp.length - 1;
  for (let i = 0, p = 0; i < n; i++, p += 4) {
    let r = (px[p] - 128) * cf + 128 + bAdd, gr = (px[p + 1] - 128) * cf + 128 + bAdd, b = (px[p + 2] - 128) * cf + 128 + bAdd;
    r = r < 0 ? 0 : r > 255 ? 255 : r; gr = gr < 0 ? 0 : gr > 255 ? 255 : gr; b = b < 0 ? 0 : b > 255 ? 255 : b;
    const lum = 0.299 * r + 0.587 * gr + 0.114 * b;           // luminance
    if (th.color) {
      r = lum + (r - lum) * sat; gr = lum + (gr - lum) * sat; b = lum + (b - lum) * sat;
      r = r < 0 ? 0 : r > 255 ? 255 : r; gr = gr < 0 ? 0 : gr > 255 ? 255 : gr; b = b < 0 ? 0 : b > 255 ? 255 : b;
      ck[i] = ((r >> 4) << 8) | ((gr >> 4) << 4) | (b >> 4);
    }
    let ink = rev ? lum / 255 : 1 - lum / 255;                 // 1 = wants the densest glyph
    if (inv !== 1) ink = Math.pow(ink, inv);
    idx[i] = Math.round((1 - ink) * L);
  }

  // 3) Paint characters. Runs of equal colour are drawn as one string.
  const W = Math.round(g.cols * g.cw), H = Math.round(g.rows * g.ch);
  if (out.width !== W || out.height !== H) { out.width = W; out.height = H; }
  octx.fillStyle = th.bg; octx.fillRect(0, 0, W, H);
  octx.font = `${g.fs}px ${MONO}`; octx.textBaseline = 'top';
  if (LS) octx.letterSpacing = g.ls + 'px';
  const put = (s, x, y) => {
    if (LS) octx.fillText(s, x, y);
    else { let c = 0; for (const chr of s) octx.fillText(chr, x + (c++) * g.cw, y); }
  };
  for (let r = 0; r < g.rows; r++) {
    const y = r * g.ch; let run = '', start = 0, cur = -1;
    for (let c = 0; c < g.cols; c++) {
      const i = r * g.cols + c, key = th.color ? ck[i] : 0;
      if (key !== cur) {
        if (run) put(run, start * g.cw, y);
        cur = key; start = c; run = '';
        octx.fillStyle = th.color ? COLORS[key] : th.fg;
      }
      run += ramp[idx[i]];
    }
    if (run) put(run, start * g.cw, y);
  }
  last = { cols: g.cols, rows: g.rows };
}

// Draw once (used when paused: seeking, changing settings, first frame).
function drawNow() {
  if (!hasVideo || video.readyState < 2) return;
  try { renderFrame(); dirty = false; lastT = video.currentTime; }
  catch (e) {
    if (e && e.name === 'SecurityError') notice('The browser blocked reading this video’s pixels (cross-origin restriction). Load a local file instead.', 'err');
    else notice('Rendering failed: ' + (e && e.message ? e.message : e), 'err');
  }
}
function requestRedraw() { dirty = true; if (hasVideo && (video.paused || video.ended)) drawNow(); }

// Playback loop: only runs while playing. Skips ticks where the video hasn't produced a new frame.
function tick() {
  raf = requestAnimationFrame(tick);
  if (video.readyState < 2) return;
  const t = video.currentTime;
  updateTime();
  if (t === lastT && !dirty) return;
  const t0 = performance.now();
  drawNow();
  const dt = performance.now() - t0;
  // Adaptive rendering: shrink columns if frames are slow, restore slowly once the device keeps up.
  ema = ema * 0.9 + dt * 0.1;
  if (ema > 30 && adapt > MIN_ADAPT) { adapt = Math.max(MIN_ADAPT, adapt * 0.85); ema = 12; goodFrames = 0; dirty = true; showBadge(); }
  else if (ema < 9 && adapt < 1 && ++goodFrames > 120) { adapt = Math.min(1, adapt / 0.85); goodFrames = 0; dirty = true; showBadge(); }
}
function startLoop() { if (!raf) raf = requestAnimationFrame(tick); }
function stopLoop() { cancelAnimationFrame(raf); raf = 0; }
function showBadge() {
  const b = $('#badge');
  if (adapt >= 0.999) { b.hidden = true; return; }
  b.hidden = false; b.textContent = `Adaptive: ${Math.round(S.cols * adapt)} columns`;
}

// ---- Loading / removing video -------------------------------------------
function setLoading(on, text, pct) {
  $('#loading').hidden = !on;
  if (text) $('#loadText').textContent = text;
  $('#barFill').style.width = (pct || 0) + '%';
}
function enableControls(on) {
  ['btnPlay', 'btnStop', 'seek', 'btnMute', 'speed', 'btnRemove', 'btnPng', 'btnTxt', 'btnRec'].forEach((id) => { $('#' + id).disabled = !on; });
}
function loadFile(file) {
  if (!file) return;
  if (!(file.type.startsWith('video/') || /\.(mp4|webm|mov|m4v|ogv|mkv)$/i.test(file.name))) {
    notice(`“${file.name}” isn’t a video file. Choose an MP4, WebM or MOV file.`, 'err'); return;
  }
  clearVideo();
  notice(file.size > 1.5e9 ? 'This is a large file. Loading and seeking may be slow on some devices.' : '', 'info');
  url = URL.createObjectURL(file);
  $('#mName').textContent = file.name; $('#mSize').textContent = fmtBytes(file.size);
  setLoading(true, 'Loading ' + file.name, 0);
  video.src = url; video.load();
}
function clearVideo() {
  stopRecording(); stopLoop(); video.pause();
  if (url) { URL.revokeObjectURL(url); url = null; }
  video.removeAttribute('src'); video.load();
  hasVideo = false; lastT = -1; adapt = 1; showBadge();
  out.hidden = true; $('#drop').hidden = false; setLoading(false); enableControls(false);
  $('#meta').hidden = true; $('#metaEmpty').hidden = false;
  $('#seek').value = 0; $('#tCur').textContent = $('#tDur').textContent = '0:00';
  $('#btnPlay').textContent = '▶ Play'; notice('');
}
video.addEventListener('loadedmetadata', () => {
  if (!url) return;
  if (!video.videoWidth) { notice('This file has no video track that the browser can decode.', 'err'); clearVideo(); return; }
  $('#mDim').textContent = `${video.videoWidth} × ${video.videoHeight}`;
  $('#mDur').textContent = fmtTime(video.duration); $('#tDur').textContent = fmtTime(video.duration);
  $('#meta').hidden = false; $('#metaEmpty').hidden = true;
  video.playbackRate = parseFloat($('#speed').value); video.volume = parseFloat($('#vol').value);
});
video.addEventListener('progress', () => {
  if (!url || !video.duration || !video.buffered.length) return;
  setLoading(!hasVideo, null, (video.buffered.end(video.buffered.length - 1) / video.duration) * 100);
});
video.addEventListener('loadeddata', () => {
  if (!url) return;
  hasVideo = true; setLoading(false); $('#drop').hidden = true; out.hidden = false;
  enableControls(true); dirty = true; drawNow();
});
video.addEventListener('error', () => {
  if (!url) return;
  const c = video.error ? video.error.code : 0;
  const msg = { 1: 'Loading was cancelled.', 2: 'A network error stopped the video from loading.',
    3: 'The browser couldn’t decode this video (it may be damaged).', 4: 'This browser doesn’t support the video’s format or codec. Try MP4 (H.264) or WebM.' }[c] || 'The video could not be loaded.';
  clearVideo(); notice(msg, 'err');
});
video.addEventListener('play', () => { $('#btnPlay').textContent = '❚❚ Pause'; startLoop(); });
video.addEventListener('pause', () => { $('#btnPlay').textContent = '▶ Play'; stopLoop(); updateTime(); drawNow(); });
video.addEventListener('ended', () => { $('#btnPlay').textContent = '▶ Play'; stopLoop(); updateTime(); stopRecording(); });
video.addEventListener('seeked', () => { dirty = true; drawNow(); updateTime(); });
video.addEventListener('timeupdate', updateTime);
video.addEventListener('volumechange', () => { $('#btnMute').textContent = video.muted || video.volume === 0 ? 'Muted' : 'Vol'; });

// ---- Playback controls ---------------------------------------------------
function updateTime() {
  $('#tCur').textContent = fmtTime(video.currentTime);
  if (!seeking && video.duration) $('#seek').value = Math.round((video.currentTime / video.duration) * 1000);
}
function togglePlay() {
  if (!hasVideo) return;
  if (video.paused || video.ended) {
    if (video.ended) video.currentTime = 0;
    video.play().catch((e) => notice('Playback was blocked: ' + e.message, 'err'));
  } else video.pause();
}
$('#btnPlay').addEventListener('click', togglePlay);
$('#btnStop').addEventListener('click', () => { video.pause(); video.currentTime = 0; stopRecording(); });
$('#seek').addEventListener('input', (e) => {
  seeking = true; if (video.duration) video.currentTime = (e.target.value / 1000) * video.duration;
  $('#tCur').textContent = fmtTime(video.currentTime);
});
$('#seek').addEventListener('change', () => { seeking = false; });
$('#vol').addEventListener('input', (e) => { video.volume = parseFloat(e.target.value); video.muted = video.volume === 0; });
$('#btnMute').addEventListener('click', () => { video.muted = !video.muted; });
$('#speed').addEventListener('change', (e) => { video.playbackRate = parseFloat(e.target.value); });
out.addEventListener('click', togglePlay);

const player = $('#player');
const fsElement = () => document.fullscreenElement || document.webkitFullscreenElement;
function toggleFullscreen() {
  const req = player.requestFullscreen || player.webkitRequestFullscreen;
  if (!req) { notice('This browser doesn’t support fullscreen for web pages (common on iPhone).', 'err', 6000); return; }
  if (fsElement()) (document.exitFullscreen || document.webkitExitFullscreen).call(document);
  else Promise.resolve(req.call(player)).catch((e) => notice('Fullscreen was blocked: ' + e.message, 'err', 6000));
}
$('#btnFs').addEventListener('click', toggleFullscreen);
['fullscreenchange', 'webkitfullscreenchange'].forEach((ev) => document.addEventListener(ev, () => {
  $('#btnFs').textContent = fsElement() ? 'Exit fullscreen' : 'Fullscreen'; requestRedraw();
}));
document.addEventListener('keydown', (e) => {
  if (e.target.matches('input[type=text],select') || e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.target.matches('button') && e.key === ' ') return;   // let a focused button handle Space itself
  if (e.key === ' ') { e.preventDefault(); togglePlay(); }
  else if (!hasVideo) return;
  else if (e.key === 'ArrowRight') video.currentTime = Math.min(video.duration, video.currentTime + 5);
  else if (e.key === 'ArrowLeft') video.currentTime = Math.max(0, video.currentTime - 5);
  else if (e.key === 'm' || e.key === 'M') video.muted = !video.muted;
  else if (e.key === 'f' || e.key === 'F') toggleFullscreen();
});

// ---- Upload: click, keyboard, drag and drop -----------------------------
const fileInput = $('#file'), drop = $('#drop'), stage = $('#stage'), mask = $('#dragmask');
drop.addEventListener('click', () => fileInput.click());
drop.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileInput.click(); } });
$('#btnReplace').addEventListener('click', () => fileInput.click());
$('#btnRemove').addEventListener('click', clearVideo);
fileInput.addEventListener('change', () => { loadFile(fileInput.files[0]); fileInput.value = ''; });
let dragDepth = 0;
// Prevent the browser from navigating to a dropped file anywhere on the page.
['dragover', 'drop'].forEach((ev) => window.addEventListener(ev, (e) => e.preventDefault()));
stage.addEventListener('dragenter', (e) => { e.preventDefault(); dragDepth++; mask.hidden = false; drop.classList.add('over'); });
stage.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; mask.hidden = true; drop.classList.remove('over'); } });
stage.addEventListener('drop', (e) => {
  e.preventDefault(); dragDepth = 0; mask.hidden = true; drop.classList.remove('over');
  const f = e.dataTransfer && e.dataTransfer.files[0];
  if (f) loadFile(f);
});

// ---- Export --------------------------------------------------------------
$('#btnPng').addEventListener('click', () => {
  if (!hasVideo) return;
  drawNow();
  out.toBlob((b) => b ? (download(b, `ascii-motion-${stamp()}.png`), notice('PNG saved.', 'ok', 3000)) : notice('Could not create the PNG.', 'err'), 'image/png');
});
$('#btnTxt').addEventListener('click', () => {
  if (!hasVideo) return;
  drawNow(); if (!last) return;
  const lines = [];
  for (let r = 0; r < last.rows; r++) {
    let s = ''; for (let c = 0; c < last.cols; c++) s += ramp[idx[r * last.cols + c]];
    lines.push(s.replace(/\s+$/, ''));
  }
  download(new Blob([lines.join('\n') + '\n'], { type: 'text/plain;charset=utf-8' }), `ascii-motion-${stamp()}.txt`);
  notice('Text frame saved.', 'ok', 3000);
});

const GEOM_IDS = ['cols', 'outScale', 'font', 'spacing', 'lineH'];
function stopRecording() { if (rec && rec.state !== 'inactive') rec.stop(); }
$('#btnRec').addEventListener('click', () => {
  if (rec && rec.state !== 'inactive') { stopRecording(); return; }
  if (!hasVideo) return;
  if (!out.captureStream || !window.MediaRecorder) {
    notice('Recording isn’t supported in this browser (it needs canvas.captureStream and MediaRecorder). Try Chrome, Edge or Firefox on a computer.', 'err'); return;
  }
  const stream = out.captureStream(30);
  let audio = false;
  try {
    const vs = (video.captureStream || video.mozCaptureStream).call(video);
    vs.getAudioTracks().forEach((t) => { stream.addTrack(t); audio = true; });
  } catch (e) { /* audio capture unavailable */ }
  const types = ['video/mp4;codecs=avc1', 'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'];
  const mime = types.find((t) => MediaRecorder.isTypeSupported(t)) || '';
  try { rec = new MediaRecorder(stream, mime ? { mimeType: mime, videoBitsPerSecond: 6e6 } : undefined); }
  catch (e) { notice('Could not start recording: ' + e.message, 'err'); return; }
  recChunks = [];
  rec.ondataavailable = (e) => { if (e.data.size) recChunks.push(e.data); };
  rec.onstop = () => {
    const type = rec.mimeType || mime || 'video/webm';
    if (recChunks.length) { download(new Blob(recChunks, { type }), `ascii-motion-${stamp()}.${type.includes('mp4') ? 'mp4' : 'webm'}`); notice('Recording saved.' + (audio ? '' : ' It has no audio.'), 'ok', 5000); }
    else notice('Nothing was recorded.', 'err');
    stream.getTracks().forEach((t) => t.stop());
    $('#btnRec').textContent = '● Record playback'; $('#btnRec').classList.remove('rec');
    GEOM_IDS.forEach((id) => { $('#' + id).disabled = false; });
    if (!video.paused) video.pause();
    rec = null;
  };
  GEOM_IDS.forEach((id) => { $('#' + id).disabled = true; });   // canvas size must stay fixed while recording
  rec.start(250);
  $('#btnRec').textContent = '■ Stop and save'; $('#btnRec').classList.add('rec');
  notice(audio ? 'Recording… the video must stay unmuted for audio to be captured.' : 'Recording without audio: this browser can’t capture the video’s sound.', 'info');
  if (video.paused || video.ended) { if (video.ended) video.currentTime = 0; video.play().catch(() => {}); }
});

// ---- Init ----------------------------------------------------------------
buildRamp(); syncUI(); enableControls(false);
window.addEventListener('beforeunload', () => { if (url) URL.revokeObjectURL(url); });
})();

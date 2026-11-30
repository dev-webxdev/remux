// Écran Couper / rogner : aperçu image par image, bande chronologique, rognage.

import {
  h, $, setText, toast, invoke, errorText, pickFiles, isEditable as isEditableEl,
  fmtClock, fmtShortClock, fmtDuration, parseClock, clamp, samePath,
} from './util.js';
import { on, ui, gpuEncoderActive, sourceLine } from './state.js';
import { queue, addFiles, editableItems, isEditable, applyEdits } from './queue.js';

const STRIP_COUNT = 16;
const MIN_LEN = 0.1;
const MIN_CROP = 32;
const PREVIEW_WIDTH = 960;
const STRIP_WIDTH = 160;

const RATIOS = [
  { id: null, label: 'Aucun' },
  { id: 'free', label: 'Libre' },
  { id: '16:9', label: '16:9', r: 16 / 9 },
  { id: '9:16', label: '9:16', r: 9 / 16 },
  { id: '1:1', label: '1:1', r: 1 },
  { id: '4:3', label: '4:3', r: 4 / 3 },
  { id: '21:9', label: '21:9', r: 21 / 9 },
];

const PLAY_D = 'M8 5v14l11-7z';
const PAUSE_D = 'M6 5h4v14H6zM14 5h4v14h-4z';

let item = null;
let waitingItem = null;
let choosing = false;
let emptyRefreshPending = false;
let session = 0;

const st = {
  dur: 0, start: 0, end: 0, head: 0, precise: false,
  ratio: null, crop: null, srcW: 0, srcH: 0, hasVideo: false,
};

// Chargement des images : une seule requête à la fois, l'aperçu est prioritaire.
let previewWanted = null;
let stripQueue = [];
let pumping = false;
let previewErrorShown = false;

let playing = false;
let playRaf = 0;
let playLast = 0;

let stripDrag = null;
let cropDrag = null;

const els = {};

/* ============================================================== Public API */

export function trimTitle() {
  return item ? item.name : null;
}

export function openTrim(it) {
  if (!it || !queue.includes(it)) return;
  if (it.state === 'probing') {
    waitingItem = it;
    closeEditor();
    ui.go('trim');
    renderEmpty(`Analyse de ${it.name}…`);
    return;
  }
  if (!isEditable(it)) {
    toast(it.info ? 'Ce fichier est en cours de conversion ou déjà converti.' : 'Ce fichier n\'a pas pu être lu.', 'info');
    return;
  }
  load(it);
  ui.go('trim');
}

export function onShowTrim() {
  if (item) {
    els.empty.hidden = true;
    els.body.hidden = false;
    requestAnimationFrame(layoutPreview);
  } else {
    renderEmpty();
  }
  refreshHeaderButtons();
}

export function onLeaveTrim() {
  stopPlay();
}

/* ============================================================ État vide */

let lastPickSig = '';
const pickSignature = () => editableItems().map((i) => i.id).join(',');

function renderEmpty(busyText = choosing ? 'Ouverture…' : '') {
  els.body.hidden = true;
  els.empty.hidden = false;
  const items = editableItems();
  lastPickSig = items.map((i) => i.id).join(',');
  els.pickList.replaceChildren(...items.map((it) => h('button', {
    type: 'button',
    class: 'trim-pick',
    onclick: () => openTrim(it),
  },
  h('span', { class: 'dot', style: { background: it.color } }),
  h('span', { class: 'q-text' },
    h('span', { class: 'q-name', text: it.name }),
    h('span', { class: 'q-sub', text: sourceLine(it.info, it.path) })))));
  const btn = els.choose;
  if (busyText) {
    btn.disabled = true;
    setText(btn, busyText);
  } else {
    btn.disabled = false;
    setText(btn, items.length ? 'Choisir une autre vidéo' : 'Choisir une vidéo');
  }
  refreshHeaderButtons();
}

async function chooseVideo() {
  const paths = await pickFiles({ multiple: false, title: 'Choisir une vidéo à couper' });
  if (!paths.length) return;
  const path = paths[0];
  choosing = true;
  els.choose.disabled = true;
  setText(els.choose, 'Ouverture…');
  try {
    let fresh = await addFiles([path]);
    if (!fresh.length) fresh = queue.filter((i) => samePath(i.path, path));
    const it = fresh[0];
    if (!it) return;
    if (it.state === 'error') {
      toast(it.error || `Impossible de lire ${it.name}.`, 'error');
      return;
    }
    if (ui.current === 'trim') openTrim(it);
  } finally {
    choosing = false;
    if (!item && !waitingItem && ui.current === 'trim') renderEmpty();
  }
}

/* ============================================================== Chargement */

function load(it) {
  stopPlay();
  session++;
  item = it;
  waitingItem = null;
  previewWanted = null;
  stripQueue = [];
  previewErrorShown = false;

  const info = it.info || {};
  st.dur = Math.max(0, Number(info.duration) || 0);
  st.hasVideo = !!(info.video && info.video.width > 0 && info.video.height > 0);
  st.srcW = st.hasVideo ? info.video.width : 0;
  st.srcH = st.hasVideo ? info.video.height : 0;

  st.start = 0;
  st.end = st.dur;
  if (it.trim) {
    st.start = clamp(Number(it.trim.start) || 0, 0, st.dur);
    st.end = clamp(Number(it.trim.end) || st.dur, st.start, st.dur);
    if (st.end - st.start < MIN_LEN) { st.start = 0; st.end = st.dur; }
  }
  st.precise = !!(it.trim && it.trim.precise);
  st.crop = it.crop && st.hasVideo ? { ...it.crop } : null;
  st.ratio = st.crop ? (it.cropRatio || 'free') : null;
  st.head = st.start;

  els.empty.hidden = true;
  els.body.hidden = false;
  els.cropBlock.hidden = !st.hasVideo;
  els.img.hidden = true;
  els.img.removeAttribute('src');
  els.placeholder.hidden = false;
  setText(els.placeholder, st.hasVideo ? 'Chargement de l\'aperçu…' : 'Fichier audio : pas d\'aperçu image. Tu peux quand même le couper.');

  buildStrip();
  buildLabels();
  layoutPreview();
  renderAll();
  if (st.hasVideo) {
    wantPreview(st.head);
    for (let i = 0; i < STRIP_COUNT; i++) {
      stripQueue.push({ idx: i, t: st.dur > 0 ? ((i + 0.5) * st.dur) / STRIP_COUNT : 0 });
    }
    pump();
  }
  ui.refreshChrome();
}

function closeEditor() {
  stopPlay();
  session++;
  item = null;
  previewWanted = null;
  stripQueue = [];
  ui.refreshChrome();
}

/* ======================================================== Images (frame_at) */

function wantPreview(t) {
  if (!st.hasVideo) return;
  previewWanted = t;
  pump();
}

async function pump() {
  if (pumping) return;
  pumping = true;
  try {
    while (item) {
      const mySession = session;
      const path = item.path;
      let job;
      if (previewWanted != null) {
        job = { kind: 'preview', t: previewWanted };
        previewWanted = null;
      } else if (stripQueue.length) {
        job = { kind: 'strip', ...stripQueue.shift() };
      } else {
        break;
      }
      const time = Math.max(0, Math.min(job.t, Math.max(0, st.dur - 0.05)));
      let url = null;
      try {
        url = await invoke('frame_at', { path, time, width: job.kind === 'preview' ? PREVIEW_WIDTH : STRIP_WIDTH });
      } catch (e) {
        if (mySession === session && job.kind === 'preview' && !previewErrorShown) {
          previewErrorShown = true;
          setText(els.placeholder, 'Aperçu indisponible pour ce fichier.');
          els.placeholder.hidden = false;
          toast(`Aperçu impossible : ${errorText(e)}`, 'error');
        }
      }
      if (mySession !== session || !url) continue;
      if (job.kind === 'preview') {
        els.img.src = url;
        els.img.hidden = false;
        els.placeholder.hidden = true;
      } else {
        const cell = els.frames.children[job.idx];
        if (cell) cell.replaceChildren(h('img', { src: url, alt: '', draggable: 'false' }));
      }
    }
  } finally {
    pumping = false;
  }
}

/* ================================================================ Rendu */

function buildStrip() {
  const cells = [];
  for (let i = 0; i < STRIP_COUNT; i++) cells.push(h('div', { class: 'strip-frame' }));
  els.frames.replaceChildren(...cells);
}

function buildLabels() {
  const n = 5;
  const labels = [];
  for (let i = 0; i < n; i++) labels.push(h('span', { text: fmtShortClock((st.dur * i) / (n - 1)) }));
  els.labels.replaceChildren(...labels);
}

function layoutPreview() {
  if (!item || els.body.hidden) return;
  const W = els.wrap.clientWidth - 24;
  const H = els.wrap.clientHeight - 24;
  if (W <= 0 || H <= 0) return;
  const aspect = st.hasVideo ? st.srcW / st.srcH : 16 / 9;
  let w = Math.min(W, H * aspect);
  let hh = w / aspect;
  if (hh > H) { hh = H; w = hh * aspect; }
  els.box.style.width = `${Math.floor(w)}px`;
  els.box.style.height = `${Math.floor(hh)}px`;
}

function renderAll() {
  renderTimeline();
  renderInputs();
  renderRatios();
  renderCrop();
  renderMode();
  renderNote();
  renderPlay();
  refreshHeaderButtons();
}

function renderTimeline() {
  const d = st.dur || 1;
  const ps = (st.start / d) * 100;
  const pe = (st.end / d) * 100;
  const ph = (st.head / d) * 100;
  els.shadeL.style.width = `${ps}%`;
  els.shadeR.style.width = `${100 - pe}%`;
  els.sel.style.left = `${ps}%`;
  els.sel.style.right = `${100 - pe}%`;
  els.head.style.left = `${ph}%`;
  setSlider(els.inH, 0, st.end, st.start);
  setSlider(els.outH, st.start, st.dur, st.end);
  setSlider(els.head, 0, st.dur, st.head);
  setText(els.time, `${fmtClock(st.head)} / ${fmtClock(st.dur)}`);
}

function setSlider(el, min, max, now) {
  el.setAttribute('aria-valuemin', String(Math.round(min * 1000) / 1000));
  el.setAttribute('aria-valuemax', String(Math.round(max * 1000) / 1000));
  el.setAttribute('aria-valuenow', String(Math.round(now * 1000) / 1000));
  el.setAttribute('aria-valuetext', fmtClock(now, true));
}

function renderInputs() {
  if (document.activeElement !== els.start) els.start.value = fmtClock(st.start, true);
  if (document.activeElement !== els.end) els.end.value = fmtClock(st.end, true);
  setText(els.kept, fmtDuration(Math.max(0, st.end - st.start)));
}

function renderRatios() {
  for (const b of els.ratios.children) {
    const id = b.dataset.ratio === '' ? null : b.dataset.ratio;
    b.setAttribute('aria-pressed', String(id === st.ratio));
  }
}

function ratioValue() {
  const def = RATIOS.find((r) => r.id === st.ratio);
  return def && def.r ? def.r : null;
}

function renderCrop() {
  const show = st.hasVideo && !!st.crop;
  els.crop.hidden = !show;
  if (!show) return;
  const c = st.crop;
  els.crop.style.left = `${(c.x / st.srcW) * 100}%`;
  els.crop.style.top = `${(c.y / st.srcH) * 100}%`;
  els.crop.style.width = `${(c.w / st.srcW) * 100}%`;
  els.crop.style.height = `${(c.h / st.srcH) * 100}%`;
  const label = st.ratio === 'free' ? 'Libre' : st.ratio;
  setText(els.cropLabel, `${label} · ${c.w} × ${c.h}`);
}

function renderMode() {
  els.modeFast.setAttribute('aria-checked', String(!st.precise));
  els.modePrecise.setAttribute('aria-checked', String(st.precise));
  els.modeFast.tabIndex = st.precise ? -1 : 0;
  els.modePrecise.tabIndex = st.precise ? 0 : -1;
}

function trimActive() {
  return st.dur > 0 && (st.start > 0.01 || st.end < st.dur - 0.01);
}

function renderNote() {
  let msg = '';
  if (st.crop) {
    msg = `Le rognage demande un réencodage ${gpuEncoderActive() ? 'par la carte graphique' : 'par le processeur'}.`;
  } else if (st.precise && trimActive()) {
    msg = 'La coupe précise réencode le début et la fin du passage gardé : un peu plus lent.';
  }
  els.note.hidden = !msg;
  setText(els.noteText, msg);
}

function renderPlay() {
  const canPlay = st.hasVideo && st.dur > 0;
  els.playBig.hidden = playing || !!st.crop || !canPlay;
  els.play.disabled = !canPlay;
  els.playIcon.setAttribute('d', playing ? PAUSE_D : PLAY_D);
  const label = playing ? 'Mettre l\'aperçu en pause' : 'Lire l\'aperçu';
  els.play.setAttribute('aria-label', label);
  els.play.title = label;
}

function refreshHeaderButtons() {
  const apply = $('#trim-apply');
  if (apply) apply.disabled = !item;
}

/* ============================================================ Découpe */

function setStart(t, moveHead) {
  st.start = clamp(t, 0, Math.max(0, st.end - MIN_LEN));
  if (moveHead) { st.head = st.start; wantPreview(st.head); }
  renderTimeline();
  renderInputs();
  renderNote();
}

function setEnd(t, moveHead) {
  st.end = clamp(t, Math.min(st.dur, st.start + MIN_LEN), st.dur);
  if (moveHead) { st.head = st.end; wantPreview(st.head); }
  renderTimeline();
  renderInputs();
  renderNote();
}

function seek(t) {
  st.head = clamp(t, 0, st.dur);
  wantPreview(st.head);
  renderTimeline();
}

function setInAtHead() {
  if (!item) return;
  if (st.head >= st.end - MIN_LEN) { toast('Le début doit être avant la fin.', 'info'); return; }
  setStart(st.head, false);
}

function setOutAtHead() {
  if (!item) return;
  if (st.head <= st.start + MIN_LEN) { toast('La fin doit être après le début.', 'info'); return; }
  setEnd(st.head, false);
}

function commitTimeInput(input, which) {
  const v = parseClock(input.value);
  if (!Number.isFinite(v)) {
    input.setAttribute('aria-invalid', 'true');
    toast('Format attendu : hh:mm:ss.mmm (par exemple 00:01:30.500).', 'info');
    input.value = fmtClock(which === 'start' ? st.start : st.end, true);
    setTimeout(() => input.removeAttribute('aria-invalid'), 1500);
    return;
  }
  input.removeAttribute('aria-invalid');
  if (which === 'start') setStart(v, true);
  else setEnd(v, true);
  input.value = fmtClock(which === 'start' ? st.start : st.end, true);
}

/* ============================================================ Lecture */

function togglePlay() {
  if (playing) stopPlay();
  else startPlay();
}

function startPlay() {
  if (!st.hasVideo || !st.dur) return;
  if (st.head >= st.end - 0.05 || st.head < st.start) st.head = st.start;
  playing = true;
  playLast = performance.now();
  renderPlay();
  playRaf = requestAnimationFrame(playStep);
}

function playStep(now) {
  if (!playing) return;
  const dt = Math.min(0.25, (now - playLast) / 1000);
  playLast = now;
  st.head = Math.min(st.end, st.head + dt);
  wantPreview(st.head);
  renderTimeline();
  if (st.head >= st.end) { stopPlay(); return; }
  playRaf = requestAnimationFrame(playStep);
}

function stopPlay() {
  if (!playing) return;
  playing = false;
  cancelAnimationFrame(playRaf);
  renderPlay();
}

/* ========================================================== Bande : souris */

function xToTime(clientX, rect) {
  return clamp((clientX - rect.left) / rect.width, 0, 1) * st.dur;
}

function onStripDown(e) {
  if (e.button !== 0 || !item || !st.dur) return;
  e.preventDefault();
  const handle = e.target.closest('[data-handle]');
  const mode = handle ? handle.dataset.handle : 'head';
  stopPlay();
  stripDrag = { mode, rect: els.strip.getBoundingClientRect() };
  try { els.strip.setPointerCapture(e.pointerId); } catch { /* ignoré */ }
  ({ in: els.inH, out: els.outH, head: els.head })[mode].focus({ preventScroll: true });
  stripDragTo(e.clientX);
}

function stripDragTo(clientX) {
  const t = xToTime(clientX, stripDrag.rect);
  if (stripDrag.mode === 'in') setStart(t, true);
  else if (stripDrag.mode === 'out') setEnd(t, true);
  else seek(t);
}

function onSliderKey(e, which) {
  if (!item || !st.dur) return;
  const step = e.shiftKey ? 10 : (e.altKey ? 0.1 : 1);
  let target;
  const cur = which === 'in' ? st.start : which === 'out' ? st.end : st.head;
  switch (e.key) {
    case 'ArrowLeft': case 'ArrowDown': target = cur - step; break;
    case 'ArrowRight': case 'ArrowUp': target = cur + step; break;
    case 'PageDown': target = cur - 60; break;
    case 'PageUp': target = cur + 60; break;
    case 'Home': target = 0; break;
    case 'End': target = st.dur; break;
    default: return;
  }
  e.preventDefault();
  stopPlay();
  if (which === 'in') setStart(target, true);
  else if (which === 'out') setEnd(target, true);
  else seek(target);
}

/* ========================================================== Rognage */

const evenSize = (v) => Math.max(2, Math.floor(v / 2) * 2);
const evenPos = (v) => Math.max(0, Math.floor(v / 2) * 2);

function fitRatio(r, prev) {
  let w = st.srcW;
  let hh = w / r;
  if (hh > st.srcH) { hh = st.srcH; w = hh * r; }
  w = evenSize(Math.min(w, st.srcW));
  hh = evenSize(Math.min(hh, st.srcH));
  const cx = prev ? prev.x + prev.w / 2 : st.srcW / 2;
  const cy = prev ? prev.y + prev.h / 2 : st.srcH / 2;
  return {
    x: evenPos(clamp(cx - w / 2, 0, st.srcW - w)),
    y: evenPos(clamp(cy - hh / 2, 0, st.srcH - hh)),
    w,
    h: hh,
  };
}

function setRatio(id) {
  if (!st.hasVideo) return;
  const def = RATIOS.find((r) => r.id === id);
  st.ratio = id;
  if (!id) {
    st.crop = null;
  } else if (id === 'free') {
    if (!st.crop) {
      const w = evenSize(st.srcW * 0.8);
      const hh = evenSize(st.srcH * 0.8);
      st.crop = { x: evenPos((st.srcW - w) / 2), y: evenPos((st.srcH - hh) / 2), w, h: hh };
    }
  } else {
    st.crop = fitRatio(def.r, st.crop);
  }
  stopPlay();
  renderRatios();
  renderCrop();
  renderNote();
  renderPlay();
}

function onCropDown(e) {
  if (e.button !== 0 || !st.crop) return;
  e.preventDefault();
  e.stopPropagation();
  const cornerEl = e.target.closest('[data-corner]');
  const rect = els.box.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  stopPlay();
  cropDrag = {
    corner: cornerEl ? cornerEl.dataset.corner : null,
    sx: e.clientX,
    sy: e.clientY,
    orig: { ...st.crop },
    rect,
    kx: st.srcW / rect.width,
    ky: st.srcH / rect.height,
  };
  try { els.crop.setPointerCapture(e.pointerId); } catch { /* ignoré */ }
  els.crop.focus({ preventScroll: true });
}

function onCropMove(e) {
  if (!cropDrag) return;
  const d = cropDrag;
  const o = d.orig;
  if (!d.corner) {
    const x = clamp(o.x + (e.clientX - d.sx) * d.kx, 0, st.srcW - o.w);
    const y = clamp(o.y + (e.clientY - d.sy) * d.ky, 0, st.srcH - o.h);
    st.crop = { x: evenPos(x), y: evenPos(y), w: o.w, h: o.h };
  } else {
    const px = clamp((e.clientX - d.rect.left) * d.kx, 0, st.srcW);
    const py = clamp((e.clientY - d.rect.top) * d.ky, 0, st.srcH);
    st.crop = resizeFromCorner(d.corner, o, px, py);
  }
  renderCrop();
}

function resizeFromCorner(corner, o, px, py) {
  const west = corner.includes('w');
  const north = corner.includes('n');
  const ax = west ? o.x + o.w : o.x;
  const ay = north ? o.y + o.h : o.y;
  const maxW = west ? ax : st.srcW - ax;
  const maxH = north ? ay : st.srcH - ay;
  const minSize = Math.min(MIN_CROP, maxW, maxH);
  let w = clamp(west ? ax - px : px - ax, minSize, maxW);
  let hh = clamp(north ? ay - py : py - ay, minSize, maxH);
  const r = ratioValue();
  if (r) {
    if (w / hh > r) hh = w / r; else w = hh * r;
    if (w > maxW) { w = maxW; hh = w / r; }
    if (hh > maxH) { hh = maxH; w = hh * r; }
  }
  w = evenSize(w);
  hh = evenSize(hh);
  return {
    x: evenPos(west ? ax - w : ax),
    y: evenPos(north ? ay - hh : ay),
    w,
    h: hh,
  };
}

function onCropKey(e) {
  if (!st.crop) return;
  const stepX = Math.max(2, Math.round(st.srcW * (e.shiftKey ? 0.1 : 0.01)));
  const stepY = Math.max(2, Math.round(st.srcH * (e.shiftKey ? 0.1 : 0.01)));
  let { x, y } = st.crop;
  switch (e.key) {
    case 'ArrowLeft': x -= stepX; break;
    case 'ArrowRight': x += stepX; break;
    case 'ArrowUp': y -= stepY; break;
    case 'ArrowDown': y += stepY; break;
    default: return;
  }
  e.preventDefault();
  st.crop = {
    ...st.crop,
    x: evenPos(clamp(x, 0, st.srcW - st.crop.w)),
    y: evenPos(clamp(y, 0, st.srcH - st.crop.h)),
  };
  renderCrop();
}

/* ======================================================= Valider / annuler */

const round3 = (v) => Math.round(v * 1000) / 1000;

function apply() {
  if (!item) return;
  if (!isEditable(item)) {
    toast('Ce fichier est déjà en cours de conversion : la coupe ne peut plus être modifiée.', 'error');
    return;
  }
  const trim = trimActive() ? { start: round3(st.start), end: round3(st.end), precise: st.precise } : null;
  let crop = null;
  if (st.hasVideo && st.crop) {
    const c = st.crop;
    const full = c.x <= 0 && c.y <= 0 && c.w >= st.srcW - 1 && c.h >= st.srcH - 1;
    if (!full) crop = { w: c.w, h: c.h, x: c.x, y: c.y };
  }
  const it = item;
  it.cropRatio = crop ? st.ratio : null;
  if (!applyEdits(it, { trim, crop })) {
    toast('Impossible d\'enregistrer la coupe pour ce fichier.', 'error');
    return;
  }
  toast(trim || crop ? `Coupe enregistrée pour ${it.name}.` : `${it.name} sera converti en entier.`, 'success');
  closeEditor();
  ui.go('queue');
}

function cancel() {
  closeEditor();
  ui.go('queue');
}

/* ===================================================================== Init */

export function initTrim() {
  Object.assign(els, {
    empty: $('#trim-empty'),
    body: $('#trim-body'),
    pickList: $('#trim-pick-list'),
    choose: $('#trim-choose'),
    wrap: $('#preview-wrap'),
    box: $('#preview-box'),
    img: $('#preview-img'),
    placeholder: $('#preview-placeholder'),
    crop: $('#crop-rect'),
    cropLabel: $('#crop-label'),
    cropBlock: $('#crop-block'),
    playBig: $('#trim-play-big'),
    play: $('#trim-play'),
    playIcon: $('#trim-play-icon'),
    time: $('#trim-time'),
    strip: $('#strip'),
    frames: $('#strip-frames'),
    shadeL: $('#strip-shade-l'),
    shadeR: $('#strip-shade-r'),
    sel: $('#strip-sel'),
    inH: $('#strip-in'),
    outH: $('#strip-out'),
    head: $('#strip-head'),
    labels: $('#strip-labels'),
    start: $('#trim-start'),
    end: $('#trim-end'),
    kept: $('#trim-kept'),
    ratios: $('#crop-ratios'),
    modeFast: $('#mode-fast'),
    modePrecise: $('#mode-precise'),
    note: $('#trim-note'),
    noteText: $('#trim-note-text'),
  });

  els.img.addEventListener('dragstart', (e) => e.preventDefault());

  // Ratios
  els.ratios.replaceChildren(...RATIOS.map((r) => h('button', {
    type: 'button',
    class: 'pill-btn',
    'data-ratio': r.id || '',
    'aria-pressed': 'false',
    onclick: () => setRatio(r.id),
  }, r.label)));

  // Bande chronologique
  els.strip.addEventListener('pointerdown', onStripDown);
  els.strip.addEventListener('pointermove', (e) => { if (stripDrag) stripDragTo(e.clientX); });
  const endStrip = () => { stripDrag = null; };
  els.strip.addEventListener('pointerup', endStrip);
  els.strip.addEventListener('pointercancel', endStrip);
  els.strip.addEventListener('lostpointercapture', endStrip);
  els.inH.addEventListener('keydown', (e) => onSliderKey(e, 'in'));
  els.outH.addEventListener('keydown', (e) => onSliderKey(e, 'out'));
  els.head.addEventListener('keydown', (e) => onSliderKey(e, 'head'));

  // Rognage
  els.crop.addEventListener('pointerdown', onCropDown);
  els.crop.addEventListener('pointermove', onCropMove);
  const endCrop = () => { cropDrag = null; };
  els.crop.addEventListener('pointerup', endCrop);
  els.crop.addEventListener('pointercancel', endCrop);
  els.crop.addEventListener('lostpointercapture', endCrop);
  els.crop.addEventListener('keydown', onCropKey);

  // Champs
  for (const [input, which] of [[els.start, 'start'], [els.end, 'end']]) {
    input.addEventListener('change', () => commitTimeInput(input, which));
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); commitTimeInput(input, which); input.select(); }
      if (e.key === 'Escape') { input.value = fmtClock(which === 'start' ? st.start : st.end, true); input.blur(); }
    });
  }
  $('#trim-set-in').addEventListener('click', setInAtHead);
  $('#trim-set-out').addEventListener('click', setOutAtHead);

  // Lecture
  els.play.addEventListener('click', togglePlay);
  els.playBig.addEventListener('click', togglePlay);

  // Mode de coupe
  const setPrecise = (v) => { st.precise = v; renderMode(); renderNote(); };
  els.modeFast.addEventListener('click', () => setPrecise(false));
  els.modePrecise.addEventListener('click', () => setPrecise(true));
  for (const b of [els.modeFast, els.modePrecise]) {
    b.addEventListener('keydown', (e) => {
      if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key)) {
        e.preventDefault();
        setPrecise(!st.precise);
        (st.precise ? els.modePrecise : els.modeFast).focus();
      }
    });
  }

  // En-tête
  $('#trim-apply').addEventListener('click', apply);
  $('#trim-cancel').addEventListener('click', cancel);
  els.choose.addEventListener('click', chooseVideo);

  // Raccourcis clavier I / O / espace
  document.addEventListener('keydown', (e) => {
    if (ui.current !== 'trim' || !item || e.ctrlKey || e.altKey || e.metaKey || e.repeat) return;
    if (isEditableEl(e.target)) return;
    const k = e.key.toLowerCase();
    if (k === 'i') { e.preventDefault(); setInAtHead(); }
    else if (k === 'o') { e.preventDefault(); setOutAtHead(); }
    else if (k === ' ' && !(e.target instanceof HTMLButtonElement)) { e.preventDefault(); togglePlay(); }
  });

  new ResizeObserver(() => layoutPreview()).observe(els.wrap);

  // Synchronisation avec la file
  on('item-updated', (it) => {
    if (waitingItem === it && it.state !== 'probing') {
      waitingItem = null;
      if (ui.current !== 'trim') return;
      if (isEditable(it)) load(it);
      else { toast(it.error || `Impossible d'ouvrir ${it.name}.`, 'error'); renderEmpty(); }
      return;
    }
    if (item === it && !isEditable(it)) {
      toast(`La conversion de ${it.name} a démarré : la coupe n'a pas été modifiée.`, 'info');
      closeEditor();
      if (ui.current === 'trim') renderEmpty();
      return;
    }
    // Liste de choix à jour (états changeant), regroupée par image.
    if (!item && !waitingItem && ui.current === 'trim' && !emptyRefreshPending) {
      emptyRefreshPending = true;
      requestAnimationFrame(() => {
        emptyRefreshPending = false;
        if (!item && !waitingItem && ui.current === 'trim' && pickSignature() !== lastPickSig) renderEmpty();
      });
    }
  });
  on('queue-changed', () => {
    if (item && !queue.includes(item)) {
      closeEditor();
      if (ui.current === 'trim') renderEmpty();
    } else if (waitingItem && !queue.includes(waitingItem)) {
      waitingItem = null;
      if (ui.current === 'trim' && !item) renderEmpty();
    } else if (!item && ui.current === 'trim' && !waitingItem) {
      renderEmpty();
    }
  });
}

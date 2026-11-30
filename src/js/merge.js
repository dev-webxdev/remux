// Écran Fusionner : liste ordonnée de clips, vérification, fusion.

import {
  h, $, icon, setText, toast, invoke, tryInvoke, errorText, pickFiles, pickSavePath,
  fmtBytes, fmtDuration, fmtShortClock, fmtNumber, plural, basename, dirname, extname, stem, joinPath,
  samePath, runLimited, newId,
} from './util.js';
import { system, gpuEncoderActive, METHOD_BADGES, codecLabel, resolutionLabel, on } from './state.js';
import { addHistory } from './history.js';

const SEG_COLORS = ['#FDD3B5', '#F9C1D9', '#E5C6F3', '#D3C8FA', '#FFE3CC', '#CFE3F7'];
let colorIdx = 0;

/** @type {Array<{id:string,path:string,name:string,info:object|null,thumb:string|null,color:string,probing:boolean}>} */
const clips = [];
let check = null;
let checkError = null;
let checking = false;
let checkSeq = 0;
let nameTouched = false;
let customDir = null;
let job = null;
let thumbBusy = false;
let drag = null;
let adding = 0;

const els = {};

const isRunning = () => !!(job && job.state === 'running');
const readyClips = () => clips.filter((c) => c.info);
const anyProbing = () => clips.some((c) => c.probing);

/* ================================================================== Ajout */

export async function addClips(rawPaths) {
  const paths = (rawPaths || []).filter(Boolean);
  if (!paths.length) return;
  if (isRunning()) {
    toast('Attends la fin de la fusion en cours pour ajouter des clips.', 'info');
    return;
  }
  adding++;
  try {
    const expanded = await tryInvoke('expand_paths', { paths }, { context: 'Ajout impossible' });
    if (!expanded) return;
    if (!expanded.length) {
      toast('Aucune vidéo prise en charge dans ta sélection.', 'info');
      return;
    }
    clearFinishedJob();
    const fresh = expanded.map((p) => ({
      id: newId('c'), path: p, name: basename(p), info: null, thumb: null,
      color: SEG_COLORS[colorIdx++ % SEG_COLORS.length], probing: true,
    }));
    clips.push(...fresh);
    render();
    await runLimited(fresh, 3, async (c) => {
      try {
        c.info = await invoke('probe', { path: c.path });
      } catch (e) {
        const i = clips.indexOf(c);
        if (i >= 0) clips.splice(i, 1);
        toast(`${c.name} ignoré : ${errorText(e)}`, 'error');
      } finally {
        c.probing = false;
      }
      render();
    });
  } finally {
    adding--;
  }
  loadThumbs();
  runCheck();
}

async function openAddDialog() {
  const paths = await pickFiles({ multiple: true, title: 'Ajouter des clips à fusionner' });
  if (paths.length) addClips(paths);
}

/* ============================================================= Vérification */

async function runCheck() {
  const seq = ++checkSeq;
  const ready = readyClips();
  checkError = null;
  if (ready.length < 2 || anyProbing()) {
    check = null;
    checking = false;
    render();
    return;
  }
  checking = true;
  render();
  try {
    const res = await invoke('check_merge', { paths: ready.map((c) => c.path) });
    if (seq !== checkSeq) return;
    check = res || null;
  } catch (e) {
    if (seq !== checkSeq) return;
    check = null;
    checkError = errorText(e);
  } finally {
    if (seq === checkSeq) {
      checking = false;
      render();
    }
  }
}

/* =============================================================== Vignettes */

async function loadThumbs() {
  if (thumbBusy) return;
  thumbBusy = true;
  try {
    for (;;) {
      const c = clips.find((x) => x.info && x.info.video && x.thumb == null);
      if (!c) break;
      c.thumb = '';
      const dur = Number(c.info.duration) || 0;
      try {
        c.thumb = await invoke('frame_at', { path: c.path, time: Math.min(dur * 0.1, 5), width: 112 });
      } catch {
        c.thumb = '';
      }
      updateThumb(c);
    }
  } finally {
    thumbBusy = false;
  }
}

function thumbFor(c) {
  const el = h('div', { class: 'c-thumb', style: { background: c.color } });
  if (c.thumb) el.append(h('img', { src: c.thumb, alt: '', draggable: 'false' }));
  return el;
}

function updateThumb(c) {
  const row = els.list.querySelector(`[data-id="${c.id}"]`);
  const holder = row && row.querySelector('.c-thumb');
  if (holder) holder.replaceWith(thumbFor(c));
}

/* ================================================================== Ordre */

function clearFinishedJob() {
  if (job && job.state !== 'running') job = null;
}

function afterChange() {
  clearFinishedJob();
  if (!clips.length) { customDir = null; nameTouched = false; }
  render();
  runCheck();
}

function moveClip(c, delta, refocus) {
  if (isRunning()) return;
  const i = clips.indexOf(c);
  const j = i + delta;
  if (i < 0 || j < 0 || j >= clips.length) return;
  [clips[i], clips[j]] = [clips[j], clips[i]];
  afterChange();
  if (refocus) {
    const btn = els.list.querySelector(`[data-id="${c.id}"] ${refocus}`);
    if (btn && !btn.disabled) btn.focus();
    else {
      const grip = els.list.querySelector(`[data-id="${c.id}"] .grip`);
      if (grip) grip.focus();
    }
  }
}

function removeClip(c) {
  if (isRunning()) return;
  const i = clips.indexOf(c);
  if (i < 0) return;
  clips.splice(i, 1);
  afterChange();
}

function startDrag(e, c) {
  if (e.button !== 0 || isRunning() || clips.length < 2) return;
  e.preventDefault();
  const row = e.currentTarget.closest('.crow');
  drag = { clip: c, row, moved: false };
  row.classList.add('dragging');
  window.addEventListener('pointermove', onDragMove);
  window.addEventListener('pointerup', endDrag);
  window.addEventListener('pointercancel', endDrag);
}

function onDragMove(e) {
  if (!drag) return;
  const list = els.list;
  const prev = drag.row.previousElementSibling;
  const next = drag.row.nextElementSibling;
  // On déplace les voisins (et non la ligne tenue) pour garder le pointeur stable.
  if (prev) {
    const r = prev.getBoundingClientRect();
    if (e.clientY < r.top + r.height / 2) {
      list.insertBefore(prev, drag.row.nextElementSibling);
      drag.moved = true;
      renumber();
      return;
    }
  }
  if (next) {
    const r = next.getBoundingClientRect();
    if (e.clientY > r.top + r.height / 2) {
      list.insertBefore(next, drag.row);
      drag.moved = true;
      renumber();
    }
  }
  // Défilement automatique près des bords
  const lr = list.getBoundingClientRect();
  if (e.clientY < lr.top + 24) list.scrollTop -= 8;
  else if (e.clientY > lr.bottom - 24) list.scrollTop += 8;
}

function renumber() {
  Array.from(els.list.children).forEach((row, i) => {
    const num = row.querySelector('.c-num');
    if (num) num.textContent = String(i + 1);
  });
}

function endDrag() {
  window.removeEventListener('pointermove', onDragMove);
  window.removeEventListener('pointerup', endDrag);
  window.removeEventListener('pointercancel', endDrag);
  if (!drag) return;
  const { row, moved } = drag;
  drag = null;
  row.classList.remove('dragging');
  if (!moved) return;
  const order = Array.from(els.list.children).map((r) => r.dataset.id);
  clips.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
  afterChange();
}

function onGripKey(e, c) {
  if (e.key === 'ArrowUp') { e.preventDefault(); moveClip(c, -1, '.grip'); }
  else if (e.key === 'ArrowDown') { e.preventDefault(); moveClip(c, 1, '.grip'); }
}

/* ================================================================== Sortie */

function defaultName() {
  const first = clips[0];
  if (!first) return '';
  return `${stem(first.path)}_fusion.${extname(first.path) || 'mp4'}`;
}

function outDir() {
  if (customDir) return customDir;
  return clips[0] ? dirname(clips[0].path) : '';
}

function currentName() {
  const v = els.name.value.trim();
  return v || defaultName();
}

async function changeDir() {
  if (!clips.length) return;
  const name = currentName();
  const ext = extname(name) || extname(clips[0].path) || 'mp4';
  const p = await pickSavePath({
    title: 'Enregistrer la vidéo fusionnée',
    defaultPath: joinPath(outDir(), name),
    filters: [{ name: 'Vidéo', extensions: [ext] }],
  });
  if (!p) return;
  customDir = dirname(p);
  els.name.value = basename(p);
  nameTouched = true;
  render();
}

function estimateSeconds() {
  if (!check) return null;
  if (check.compatible) {
    const bytes = Number(check.estBytes) || 0;
    return Math.max(1, bytes / (250 * 1024 * 1024));
  }
  const dur = Number(check.totalDuration) || 0;
  return Math.max(1, dur / (gpuEncoderActive() ? 6 : 1.5));
}

function fmtApprox(sec) {
  if (sec < 60) {
    const s = Math.max(1, Math.round(sec));
    return `≈ ${plural(s, 'seconde')}`;
  }
  return `≈ ${fmtDuration(sec)}`;
}

function mergeMethod() {
  if (!check) return null;
  if (check.compatible) return 'remux';
  return gpuEncoderActive() ? 'gpu' : 'cpu';
}

async function startMerge() {
  const ready = readyClips();
  if (ready.length < 2 || anyProbing() || isRunning() || checking) return;
  if (system.info && system.info.ffmpegFound === false) {
    toast('FFmpeg est introuvable : impossible de fusionner.', 'error');
    return;
  }
  let name = els.name.value.trim() || defaultName();
  if (/[<>:"/\\|?*\u0000-\u001f]/.test(name) || /^\.+$/.test(name)) {
    toast('Le nom du fichier contient des caractères interdits (< > : " / \\ | ? *).', 'error');
    els.name.focus();
    return;
  }
  if (!extname(name)) name += `.${extname(ready[0].path) || 'mp4'}`;
  els.name.value = name;
  const outPath = joinPath(outDir(), name);
  if (ready.some((c) => samePath(c.path, outPath))) {
    toast('Le fichier fusionné ne peut pas remplacer un des clips : choisis un autre nom.', 'error');
    els.name.focus();
    return;
  }

  const j = {
    id: newId('m'), state: 'running', pct: 0, speed: 0, eta: null, started: false,
    startedAt: performance.now(), outPath, result: null, error: null, method: mergeMethod(),
  };
  job = j;
  render();
  try {
    const res = (await invoke('start_merge', { id: j.id, paths: ready.map((c) => c.path), outPath })) || {};
    j.state = 'done';
    j.pct = 100;
    j.result = {
      outPath: res.outPath || outPath,
      seconds: Number.isFinite(res.seconds) ? res.seconds : (performance.now() - j.startedAt) / 1000,
      bytes: Number.isFinite(res.bytes) ? res.bytes : null,
    };
    addHistory({
      outPath: j.result.outPath,
      srcName: plural(ready.length, 'clip'),
      method: j.method,
      seconds: j.result.seconds,
      bytes: j.result.bytes,
      kind: 'merge',
    });
    toast(`Fusion terminée : ${basename(j.result.outPath)}.`, 'success');
  } catch (e) {
    const msg = errorText(e);
    if (msg === 'cancelled') j.state = 'cancelled';
    else { j.state = 'error'; j.error = msg; }
  } finally {
    if (job === j) render();
  }
}

async function cancelMerge() {
  if (!isRunning() || job.cancelling) return;
  job.cancelling = true;
  renderProgress();
  try {
    await invoke('cancel_job', { id: job.id });
  } catch (e) {
    if (job) job.cancelling = false;
    renderProgress();
    toast(`Annulation impossible : ${errorText(e)}`, 'error');
  }
}

/** Renvoie true si l'événement concerne la fusion en cours. */
export function onMergeProgress(p) {
  if (!job || !p || p.id !== job.id) return false;
  if (job.state !== 'running') return true;
  const pct = Number(p.pct);
  const speed = Number(p.speed);
  const eta = p.etaSeconds == null ? null : Number(p.etaSeconds);
  job.started = true;
  if (Number.isFinite(pct)) job.pct = Math.min(100, Math.max(0, pct));
  job.speed = Number.isFinite(speed) && speed > 0 ? speed : 0;
  job.eta = Number.isFinite(eta) && eta >= 0 ? eta : null;
  renderProgress();
  return true;
}

/* =================================================================== Rendu */

function clipMeta(c) {
  if (!c.info) return 'Analyse…';
  const i = c.info;
  const parts = [];
  if (i.video) {
    parts.push(codecLabel(i.video.codec));
    let res = resolutionLabel(i.video.width, i.video.height);
    if (i.video.fps > 0) res += ` ${fmtNumber(i.video.fps, i.video.fps % 1 ? 2 : 0)} i/s`;
    if (res.trim()) parts.push(res.trim());
  }
  if (i.audio) parts.push(codecLabel(i.audio.codec));
  if (Number.isFinite(i.sizeBytes)) parts.push(fmtBytes(i.sizeBytes));
  return parts.filter(Boolean).join(' · ');
}

function rowFor(c, idx) {
  const locked = isRunning();
  const n = clips.length;
  return h('div', { class: 'cgrid crow', role: 'listitem', 'data-id': c.id },
    h('button', {
      type: 'button',
      class: 'grip',
      'aria-label': `Déplacer ${c.name} : glisse, ou utilise les flèches haut et bas`,
      title: 'Glisser pour déplacer',
      disabled: locked,
      onpointerdown: (e) => startDrag(e, c),
      onkeydown: (e) => onGripKey(e, c),
    }, icon('grip', { size: 14, stroke: 3 })),
    h('span', { class: 'c-num', text: String(idx + 1) }),
    h('div', { class: 'c-clip' },
      thumbFor(c),
      h('div', { class: 'c-text' },
        h('span', { class: 'c-name', text: c.name, title: c.path }),
        h('span', { class: 'c-meta', text: clipMeta(c) }))),
    h('span', { class: 'c-dur', text: c.info ? fmtShortClock(Number(c.info.duration) || 0) : '…' }),
    h('div', { class: 'c-actions' },
      h('button', {
        type: 'button', class: 'icon-btn c-up', 'aria-label': `Monter ${c.name}`, title: 'Monter',
        disabled: locked || idx === 0, onclick: () => moveClip(c, -1, '.c-up'),
      }, icon('up', { size: 15 })),
      h('button', {
        type: 'button', class: 'icon-btn c-down', 'aria-label': `Descendre ${c.name}`, title: 'Descendre',
        disabled: locked || idx === n - 1, onclick: () => moveClip(c, 1, '.c-down'),
      }, icon('down', { size: 15 })),
      h('button', {
        type: 'button', class: 'icon-btn', 'aria-label': `Retirer ${c.name}`, title: 'Retirer',
        disabled: locked, onclick: () => removeClip(c),
      }, icon('close', { size: 15 }))),
  );
}

function renderBanner() {
  const ready = readyClips();
  let ok = false;
  let title;
  let desc;
  if (!clips.length) {
    title = 'Mets tes clips bout à bout';
    desc = 'Ajoute au moins deux vidéos. Remux vérifie si elles peuvent être fusionnées sans réencodage.';
  } else if (anyProbing() || adding) {
    title = 'Analyse des clips…';
    desc = 'Lecture des codecs, de la résolution et du son.';
  } else if (ready.length < 2) {
    title = 'Encore un clip';
    desc = 'Ajoute au moins un deuxième clip pour pouvoir fusionner.';
  } else if (checking) {
    title = 'Vérification de la compatibilité…';
    desc = 'Remux compare les codecs, la résolution et le son des clips.';
  } else if (checkError) {
    title = 'Vérification impossible';
    desc = checkError;
  } else if (check && check.compatible) {
    ok = true;
    title = 'Fusion instantanée possible';
    desc = check.reason || `Les ${ready.length} clips ont le même codec, la même résolution et le même son : aucun réencodage.`;
  } else if (check) {
    title = 'Réencodage nécessaire';
    desc = check.reason || 'Les clips n\'ont pas tous le même format : Remux va les réencoder.';
  } else {
    title = 'Prêt';
    desc = '';
  }
  els.banner.classList.toggle('ok', ok);
  els.bannerIcon.replaceChildren(ok
    ? icon('bolt', { size: 16, fill: true, color: '#F472B6' })
    : icon(check && !check.compatible ? 'info' : 'layers', { size: 16 }));
  setText(els.bannerTitle, title);
  setText(els.bannerDesc, desc);
  els.bannerDesc.hidden = !desc;
}

function renderResultBar() {
  const ready = readyClips();
  const total = ready.reduce((s, c) => s + (Number(c.info.duration) || 0), 0);
  els.bar.replaceChildren(...ready.map((c) => {
    const d = Number(c.info.duration) || 0;
    const idx = clips.indexOf(c) + 1;
    return h('div', {
      class: 'seg',
      title: `${idx}. ${c.name} · ${fmtShortClock(d)}`,
      style: { flex: `${Math.max(d, total * 0.01, 0.001)} 1 0`, background: c.color },
    }, String(idx));
  }));
  const shown = check && Number.isFinite(check.totalDuration) ? check.totalDuration : total;
  setText(els.totalTop, ready.length ? fmtDuration(shown) : '–');
}

function renderSide() {
  const ready = readyClips();
  const locked = isRunning();

  if (!nameTouched && document.activeElement !== els.name) els.name.value = defaultName();
  els.name.disabled = locked || !clips.length;
  els.name.placeholder = clips.length ? defaultName() : 'Ajoute des clips';

  const dir = outDir();
  setText(els.dir, dir ? `Dossier : ${basename(dir) || dir}` : 'Dossier : celui du premier clip');
  els.dir.title = dir || '';
  els.dirChange.disabled = locked || !clips.length;

  const total = ready.reduce((s, c) => s + (Number(c.info.duration) || 0), 0);
  const size = ready.reduce((s, c) => s + (Number(c.info.sizeBytes) || 0), 0);
  const dur = check && Number.isFinite(check.totalDuration) ? check.totalDuration : total;
  const bytes = check && Number.isFinite(check.estBytes) ? check.estBytes : size;
  setText(els.sumDur, ready.length ? fmtDuration(dur) : '–');
  setText(els.sumSize, ready.length ? `≈ ${fmtBytes(bytes)}` : '–');

  const m = mergeMethod();
  if (m) {
    const b = METHOD_BADGES[m];
    els.sumMethod.replaceChildren(h('span', { class: `badge ${b.cls}`, text: m === 'remux' ? 'Remux' : `Réencodage ${b.label}` }));
  } else {
    els.sumMethod.replaceChildren(document.createTextNode(checking ? '…' : '–'));
  }

  const est = estimateSeconds();
  setText(els.estValue, est != null ? fmtApprox(est) : '–');

  const startBtn = $('#merge-start');
  setText(startBtn, ready.length >= 2 ? `Fusionner les ${ready.length} clips →` : 'Fusionner les clips →');
  startBtn.disabled = ready.length < 2 || anyProbing() || checking || locked;
  $('#merge-add').disabled = locked;
}

function renderProgress() {
  const show = !!job;
  els.progress.hidden = !show;
  els.est.hidden = show;
  if (!show) return;
  const j = job;
  els.progressFill.style.width = `${j.pct}%`;
  els.progressFill.classList.toggle('indeterminate', j.state === 'running' && !j.started);
  els.progressTrack.setAttribute('aria-valuenow', String(Math.floor(j.pct)));
  setText(els.progressPct, `${Math.floor(j.pct)} %`);
  els.progressStatus.classList.toggle('err', j.state === 'error');

  const actions = [];
  if (j.state === 'running') {
    setText(els.progressTitle, j.cancelling ? 'Annulation…' : 'Fusion en cours');
    const parts = [];
    if (j.speed > 0) parts.push(`×${fmtNumber(j.speed, j.speed >= 10 ? 0 : 1)}`);
    if (j.eta != null) parts.push(`reste ${fmtDuration(j.eta)}`);
    setText(els.progressStatus, j.started ? (parts.join(' · ') || 'Fusion…') : 'Démarrage…');
    actions.push(h('button', { type: 'button', class: 'btn btn-ghost btn-sm', disabled: !!j.cancelling, onclick: cancelMerge }, 'Annuler'));
  } else if (j.state === 'done') {
    setText(els.progressTitle, 'Fusion terminée');
    const r = j.result || {};
    setText(els.progressStatus, `Terminé en ${fmtDuration(r.seconds)}${Number.isFinite(r.bytes) ? ` · ${fmtBytes(r.bytes)}` : ''}`);
    actions.push(h('button', {
      type: 'button', class: 'btn btn-primary btn-sm',
      onclick: () => tryInvoke('reveal', { path: r.outPath }, { context: 'Impossible d\'afficher le fichier' }),
    }, 'Afficher'));
    actions.push(h('button', {
      type: 'button', class: 'btn btn-ghost btn-sm',
      onclick: () => { clips.length = 0; job = null; afterChange(); },
    }, 'Nouvelle fusion'));
  } else {
    setText(els.progressTitle, j.state === 'cancelled' ? 'Fusion annulée' : 'Échec de la fusion');
    setText(els.progressStatus, j.state === 'cancelled' ? 'Aucun fichier n\'a été créé.' : (j.error || 'Erreur inconnue'));
    actions.push(h('button', { type: 'button', class: 'btn btn-ghost btn-sm', onclick: () => { job = null; render(); } }, 'Fermer'));
  }
  const key = `${j.state}|${!!j.cancelling}`;
  if (els.progressActions.dataset.key !== key) {
    els.progressActions.dataset.key = key;
    els.progressActions.replaceChildren(...actions);
  }
}

function render() {
  if (!drag) {
    const focusedId = document.activeElement && document.activeElement.closest && document.activeElement.closest('.crow')
      ? document.activeElement.closest('.crow').dataset.id : null;
    const focusedCls = focusedId ? Array.from(document.activeElement.classList).find((k) => ['grip', 'c-up', 'c-down'].includes(k)) : null;
    els.list.replaceChildren(...clips.map(rowFor));
    if (focusedId && focusedCls) {
      const el = els.list.querySelector(`[data-id="${focusedId}"] .${focusedCls}`);
      if (el && !el.disabled) el.focus();
    }
  }
  els.empty.hidden = clips.length > 0;
  renderBanner();
  renderResultBar();
  renderSide();
  renderProgress();
}

/* ===================================================================== Init */

export function initMerge() {
  Object.assign(els, {
    list: $('#clip-list'),
    empty: $('#clip-empty'),
    banner: $('#merge-banner'),
    bannerIcon: $('#merge-banner-icon'),
    bannerTitle: $('#merge-banner-title'),
    bannerDesc: $('#merge-banner-desc'),
    bar: $('#merge-bar'),
    totalTop: $('#merge-total-top'),
    name: $('#merge-name'),
    dir: $('#merge-dir'),
    dirChange: $('#merge-dir-change'),
    sumDur: $('#merge-sum-dur'),
    sumSize: $('#merge-sum-size'),
    sumMethod: $('#merge-sum-method'),
    est: $('#merge-est'),
    estValue: $('#merge-est-value'),
    progress: $('#merge-progress'),
    progressTitle: $('#merge-progress-title'),
    progressPct: $('#merge-progress-pct'),
    progressTrack: $('#merge-progress-track'),
    progressFill: $('#merge-progress-fill'),
    progressStatus: $('#merge-progress-status'),
    progressActions: $('#merge-progress-actions'),
  });

  $('#merge-add').addEventListener('click', openAddDialog);
  $('#clip-empty-add').addEventListener('click', openAddDialog);
  $('#merge-start').addEventListener('click', startMerge);
  els.dirChange.addEventListener('click', changeDir);
  els.name.addEventListener('input', () => { nameTouched = els.name.value.trim() !== ''; });
  els.name.addEventListener('blur', () => {
    if (!els.name.value.trim()) { nameTouched = false; els.name.value = defaultName(); }
  });
  els.name.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); startMerge(); }
  });

  // La méthode estimée dépend de la carte graphique et du réglage « processeur ».
  on('settings-changed', (keys) => { if (keys.includes('cpuOnly')) render(); });
  on('system-info', () => render());

  render();
}

// File d'attente : ajout, analyse, planification, exécution, statistiques.

import {
  h, $, icon, setText, toast, invoke, tryInvoke, errorText, pickFiles, pickFolder,
  fmtBytes, fmtDuration, fmtNumber, fmtTimeOfDay, plural, basename, extname, runLimited, newId,
} from './util.js';
import {
  settings, updateSettings, on, emit, ui, system, FORMAT_PILLS, LIMITS, METHOD_BADGES, sourceLine,
} from './state.js';
import { addHistory } from './history.js';

/** @type {Array<object>} */
export const queue = [];

let runState = 'idle'; // 'idle' | 'running' | 'paused'
const runIds = new Set(); // éléments inclus dans la session de conversion en cours / dernière
const rows = new Map(); // id -> références DOM
const dirty = new Set();
let rafPending = false;
let gpuBusy = false;

const DOT_COLORS = ['#A78BFA', '#F472B6', '#FDBA8C', '#60A5FA', '#34D399', '#F59E7A'];
let colorIdx = 0;

const MAX_SAMPLES = 30;
const samples = { speed: [], remaining: [], size: [] };

const PRESET_UI = [
  { id: 'all', title: 'Compatible tout appareil', desc: 'H.264 + AAC, lit partout', color: '#FDBA8C' },
  { id: 'small', title: 'Petit fichier', desc: 'H.265, environ 2× plus léger', color: '#F472B6' },
  { id: 'max', title: 'Qualité max', desc: 'Sans perte visible, garde le son d’origine (plus rapide)', color: '#A78BFA' },
  { id: 'share', title: 'WhatsApp / Discord', desc: 'Tient sous une taille limite', color: '#60A5FA' },
];

export const isActive = (it) => it.state === 'running' || it.state === 'paused';
const isWaiting = (it) => it.state === 'pending' || it.state === 'probing';
export const getRunState = () => runState;

/* ================================================================ Options */

export function baseOpts() {
  return {
    format: settings.format,
    preset: settings.preset,
    limitMb: settings.limitMb,
    keepSubs: settings.keepSubs,
    overwrite: settings.overwrite,
    outDir: settings.outDir || null,
    cpuOnly: settings.cpuOnly,
  };
}

function itemOpts(item) {
  return { ...baseOpts(), trim: item.trim || null, crop: item.crop || null };
}

/* ========================================================== Ajout / analyse */

function createItem(path) {
  return {
    id: newId('j'),
    path,
    name: basename(path),
    info: null,
    plan: null,
    planError: null,
    planning: false,
    planSeq: 0,
    state: 'probing',
    pct: 0,
    speed: 0,
    eta: null,
    started: false,
    startedAt: 0,
    cancelling: false,
    error: null,
    result: null,
    runFormat: null,
    trim: null,
    crop: null,
    color: DOT_COLORS[colorIdx++ % DOT_COLORS.length],
  };
}

/**
 * Ajoute des fichiers / dossiers à la file. Résout avec les nouveaux éléments
 * une fois analysés et planifiés.
 */
export async function addFiles(rawPaths, { autoStart = false } = {}) {
  const paths = (rawPaths || []).filter((p) => typeof p === 'string' && p);
  if (!paths.length) return [];

  const expanded = await tryInvoke('expand_paths', { paths }, { context: 'Ajout impossible' });
  if (!expanded) return [];
  if (!expanded.length) {
    toast('Aucun fichier vidéo ou audio pris en charge dans ta sélection.', 'info');
    return [];
  }

  const taken = new Set(queue.filter((i) => isWaiting(i) || isActive(i)).map((i) => i.path.toLowerCase()));
  const fresh = [];
  let duplicates = 0;
  for (const p of expanded) {
    const key = p.toLowerCase();
    if (taken.has(key)) { duplicates++; continue; }
    taken.add(key);
    const item = createItem(p);
    queue.push(item);
    fresh.push(item);
  }
  if (duplicates) toast(`${plural(duplicates, 'fichier était déjà', 'fichiers étaient déjà')} dans la file.`, 'info');
  renderQueue();

  await runLimited(fresh, 4, prepareItem);
  if (autoStart && fresh.length) startQueue({ quiet: true });
  return fresh;
}

async function prepareItem(item) {
  try {
    item.info = await invoke('probe', { path: item.path });
  } catch (e) {
    if (!queue.includes(item)) return;
    item.state = 'error';
    item.error = `Lecture impossible : ${errorText(e)}`;
    updateRow(item);
    scheduleRefresh();
    return;
  }
  if (!queue.includes(item) || item.state !== 'probing') return;
  item.state = 'pending';
  updateRow(item);
  await planItem(item);
  if (runState === 'running' && item.state === 'pending') startItem(item);
}

async function planItem(item) {
  const seq = ++item.planSeq;
  item.planning = true;
  updateRow(item);
  try {
    const plan = await invoke('plan_job', { path: item.path, opts: itemOpts(item) });
    if (seq !== item.planSeq) return;
    item.plan = plan || null;
    item.planError = null;
  } catch (e) {
    if (seq !== item.planSeq) return;
    item.plan = null;
    item.planError = errorText(e);
  } finally {
    if (seq === item.planSeq) {
      item.planning = false;
      if (queue.includes(item)) { updateRow(item); scheduleRefresh(); }
    }
  }
}

function replanPending() {
  for (const it of queue) if (it.state === 'pending') planItem(it);
}

export async function openFilesDialog() {
  const paths = await pickFiles({ multiple: true, title: 'Ajouter des vidéos' });
  if (!paths.length) return [];
  if (ui.current !== 'queue') ui.go('queue');
  return addFiles(paths);
}

/* ================================================================ Exécution */

export function startQueue({ quiet = false } = {}) {
  if (system.info && system.info.ffmpegFound === false) {
    toast('FFmpeg est introuvable : impossible de convertir.', 'error');
    return;
  }
  if (runState === 'paused') {
    if (!quiet) resumeQueue();
    return;
  }
  const pending = queue.filter((i) => i.state === 'pending');
  const probing = queue.some((i) => i.state === 'probing');
  if (runState === 'running') {
    pending.forEach(startItem);
    return;
  }
  if (!pending.length && !probing) {
    if (!quiet) toast(queue.length ? 'Tout est déjà converti. Ajoute d\'autres fichiers.' : 'Ajoute des fichiers à convertir.', 'info');
    return;
  }
  runIds.clear();
  for (const k of Object.keys(samples)) samples[k] = [];
  runState = 'running';
  pending.forEach(startItem);
  for (const it of queue) if (it.state === 'probing') runIds.add(it.id);
  refreshAll();
}

function startItem(item) {
  if (item.state !== 'pending') return;
  runIds.add(item.id);
  if (!item.plan && item.planError) {
    item.state = 'error';
    item.error = item.planError;
    updateRow(item);
    checkFinished();
    return;
  }
  Object.assign(item, {
    state: 'running', pct: 0, speed: 0, eta: null, started: false, cancelling: false,
    error: null, result: null, startedAt: performance.now(), runFormat: settings.format,
  });
  updateRow(item);

  invoke('start_job', { id: item.id, path: item.path, opts: itemOpts(item) })
    .then((res) => {
      const r = res || {};
      item.state = 'done';
      item.pct = 100;
      item.result = {
        outPath: r.outPath || (item.plan && item.plan.outPath) || '',
        seconds: Number.isFinite(r.seconds) ? r.seconds : (performance.now() - item.startedAt) / 1000,
        bytes: Number.isFinite(r.bytes) ? r.bytes : null,
      };
      if (item.result.outPath) {
        addHistory({
          outPath: item.result.outPath,
          srcName: item.name,
          method: item.plan ? item.plan.method : null,
          seconds: item.result.seconds,
          bytes: item.result.bytes,
        });
      }
    })
    .catch((e) => {
      const msg = errorText(e);
      if (msg === 'cancelled') {
        item.state = 'cancelled';
      } else {
        item.state = 'error';
        item.error = msg;
      }
    })
    .finally(() => {
      item.cancelling = false;
      item.speed = 0;
      if (!queue.includes(item)) return;
      updateRow(item);
      checkFinished();
    });
}

function checkFinished() {
  if (runState !== 'idle') {
    const busy = queue.some((i) => isActive(i) || (runState === 'running' && isWaiting(i)));
    if (!busy) {
      runState = 'idle';
      const ran = queue.filter((i) => runIds.has(i.id));
      const done = ran.filter((i) => i.state === 'done').length;
      const failed = ran.filter((i) => i.state === 'error').length;
      if (failed) toast(`${plural(done, 'fichier converti', 'fichiers convertis')}, ${plural(failed, 'erreur')}.`, 'error');
      else if (done) toast(`${plural(done, 'fichier converti', 'fichiers convertis')}.`, 'success');
    }
  }
  refreshAll();
}

export async function pauseQueue() {
  if (runState !== 'running') return;
  runState = 'paused';
  const running = queue.filter((i) => i.state === 'running');
  running.forEach((i) => { i.state = 'paused'; i.speed = 0; updateRow(i); });
  refreshAll();
  await Promise.all(running.map(async (i) => {
    try {
      await invoke('pause_job', { id: i.id });
    } catch (e) {
      if (i.state === 'paused') { i.state = 'running'; updateRow(i); }
      toast(`Pause impossible pour ${i.name} : ${errorText(e)}`, 'error');
    }
  }));
  refreshAll();
}

export async function resumeQueue() {
  if (runState !== 'paused') return;
  runState = 'running';
  const paused = queue.filter((i) => i.state === 'paused');
  paused.forEach((i) => { i.state = 'running'; updateRow(i); });
  refreshAll();
  await Promise.all(paused.map(async (i) => {
    try {
      await invoke('resume_job', { id: i.id });
    } catch (e) {
      toast(`Reprise impossible pour ${i.name} : ${errorText(e)}`, 'error');
    }
  }));
  queue.filter((i) => i.state === 'pending').forEach(startItem);
  refreshAll();
}

async function cancelItem(item) {
  if (!isActive(item) || item.cancelling) return;
  item.cancelling = true;
  updateRow(item);
  try {
    await invoke('cancel_job', { id: item.id });
  } catch (e) {
    item.cancelling = false;
    updateRow(item);
    toast(`Annulation impossible pour ${item.name} : ${errorText(e)}`, 'error');
  }
}

async function cancelAll() {
  const active = queue.filter(isActive);
  runState = 'idle';
  refreshAll();
  await Promise.all(active.map(cancelItem));
}

function removeItem(item) {
  if (isActive(item)) return;
  const idx = queue.indexOf(item);
  if (idx < 0) return;
  queue.splice(idx, 1);
  item.planSeq++;
  runIds.delete(item.id);
  renderQueue();
}

function clearQueue() {
  for (let i = queue.length - 1; i >= 0; i--) {
    if (!isActive(queue[i])) {
      queue[i].planSeq++;
      runIds.delete(queue[i].id);
      queue.splice(i, 1);
    }
  }
  renderQueue();
}

function resetItem(item) {
  Object.assign(item, {
    error: null, pct: 0, speed: 0, eta: null, started: false, result: null, cancelling: false, runFormat: null,
  });
  item.state = item.info ? 'pending' : 'probing';
}

function retryItem(item) {
  if (item.state !== 'error' && item.state !== 'cancelled') return;
  resetItem(item);
  updateRow(item);
  scheduleRefresh();
  if (item.state === 'probing') {
    prepareItem(item);
    return;
  }
  planItem(item).then(() => {
    if (runState === 'running' && item.state === 'pending') startItem(item);
  });
}

/** Éléments qu'on peut ouvrir dans l'écran Couper. */
export function editableItems() {
  return queue.filter((i) => i.info && (i.state === 'pending' || i.state === 'error' || i.state === 'cancelled'));
}

export function isEditable(item) {
  return queue.includes(item) && !!item.info && (item.state === 'pending' || item.state === 'error' || item.state === 'cancelled');
}

/** Enregistre coupe / rognage sur un élément et le replanifie. */
export function applyEdits(item, { trim, crop }) {
  if (!isEditable(item)) return false;
  item.trim = trim || null;
  item.crop = crop || null;
  if (item.state !== 'pending') resetItem(item);
  updateRow(item);
  planItem(item).then(() => {
    if (runState === 'running' && item.state === 'pending') startItem(item);
  });
  return true;
}

/* ============================================================ Progression */

/** Renvoie true si l'événement concerne un élément de la file. */
export function onProgress(p) {
  if (!p || p.id == null) return false;
  const item = queue.find((i) => i.id === p.id);
  if (!item) return false;
  if (!isActive(item)) return true;
  const pct = Number(p.pct);
  const speed = Number(p.speed);
  const eta = p.etaSeconds == null ? null : Number(p.etaSeconds);
  item.started = true;
  if (Number.isFinite(pct)) item.pct = Math.min(100, Math.max(0, pct));
  if (item.state === 'running') item.speed = Number.isFinite(speed) && speed > 0 ? speed : 0;
  item.eta = Number.isFinite(eta) && eta >= 0 ? eta : null;
  dirty.add(item);
  scheduleRefresh();
  return true;
}

function scheduleRefresh() {
  if (rafPending) return;
  rafPending = true;
  requestAnimationFrame(() => {
    rafPending = false;
    for (const it of dirty) if (queue.includes(it)) updateRow(it);
    dirty.clear();
    refreshStats();
    refreshHeader();
  });
}

/* ================================================================== Rendu */

function dotColor(item) {
  if (item.state === 'done') return '#22C55E';
  if (item.state === 'error') return '#EF4444';
  if (item.state === 'cancelled') return '#C9C9CF';
  return item.color;
}

function outFormat(item) {
  if (item.state === 'done' && item.result && item.result.outPath) {
    const ext = extname(item.result.outPath);
    if (ext) return ext;
  }
  return item.runFormat || settings.format;
}

function planLabel(item) {
  if (item.plan && item.plan.label) return item.plan.label;
  if (item.planning) return 'Calcul de la méthode…';
  if (item.planError) return 'Méthode indisponible';
  return '';
}

function badgeFor(item) {
  if (item.state === 'error') return { label: 'Erreur', cls: 'badge-err' };
  if (item.plan && METHOD_BADGES[item.plan.method]) return METHOD_BADGES[item.plan.method];
  if (item.plan) return { label: String(item.plan.method || '?').toUpperCase(), cls: 'badge-cpu' };
  return { label: '…', cls: 'badge-wait' };
}

const fmtSpeed = (x) => fmtNumber(x, x >= 10 ? 0 : 1);

function statusFor(item) {
  switch (item.state) {
    case 'probing':
      return { text: 'Analyse du fichier…' };
    case 'pending':
      if (item.planError && !item.plan) return { text: item.planError, err: true };
      if (item.plan && Number.isFinite(item.plan.estSeconds)) return { text: `En attente · ≈ ${fmtDuration(Math.max(item.plan.estSeconds, 0.1))}` };
      return { text: 'En attente' };
    case 'running': {
      if (item.cancelling) return { text: 'Annulation…' };
      if (!item.started) return { text: 'En attente de démarrage…' };
      const parts = [];
      if (item.speed > 0) parts.push(`×${fmtSpeed(item.speed)}`);
      if (item.eta != null) parts.push(`reste ${fmtDuration(item.eta)}`);
      return { text: parts.length ? parts.join(' · ') : 'Conversion…' };
    }
    case 'paused':
      return { text: item.cancelling ? 'Annulation…' : 'En pause' };
    case 'done': {
      const r = item.result || {};
      let t = `Terminé en ${fmtDuration(r.seconds)}`;
      if (Number.isFinite(r.bytes)) t += ` · ${fmtBytes(r.bytes)}`;
      return { text: t, title: r.outPath || t };
    }
    case 'error':
      return { text: item.error || 'Erreur', err: true };
    case 'cancelled':
      return { text: 'Annulé' };
    default:
      return { text: '' };
  }
}

function displayPct(item) {
  if (item.state === 'done') return 100;
  if (isActive(item)) return item.pct;
  return 0;
}

function pctText(item) {
  if (item.state === 'done') return '100';
  if (item.state === 'error' || item.state === 'cancelled') return '–';
  return String(Math.floor(displayPct(item)));
}

function iconButton(name, label, onclick, opts = {}) {
  return h('button', {
    type: 'button', class: 'icon-btn', 'aria-label': label, title: label, onclick, disabled: opts.disabled || false,
  }, icon(name, { size: 15 }));
}

function actionsFor(item) {
  const out = [];
  const name = item.name;
  switch (item.state) {
    case 'probing':
      out.push(iconButton('close', `Retirer ${name}`, () => removeItem(item)));
      break;
    case 'pending':
      out.push(iconButton('scissors', `Couper ou rogner ${name}`, () => emit('open-trim', item), { disabled: !item.info }));
      out.push(iconButton('close', `Retirer ${name}`, () => removeItem(item)));
      break;
    case 'running':
    case 'paused':
      out.push(iconButton('close', `Annuler la conversion de ${name}`, () => cancelItem(item), { disabled: item.cancelling }));
      break;
    case 'done':
      out.push(h('button', {
        type: 'button',
        class: 'text-btn',
        title: `Afficher le fichier converti dans l'Explorateur`,
        onclick: () => {
          const p = item.result && item.result.outPath;
          if (p) tryInvoke('reveal', { path: p }, { context: 'Impossible d\'afficher le fichier' });
        },
      }, 'Afficher'));
      break;
    case 'error':
    case 'cancelled':
      out.push(iconButton('retry', `Réessayer ${name}`, () => retryItem(item)));
      out.push(iconButton('close', `Retirer ${name}`, () => removeItem(item)));
      break;
    default:
      break;
  }
  return out;
}

function buildRow(item) {
  const r = {};
  r.dot = h('span', { class: 'dot' });
  r.name = h('span', { class: 'q-name' });
  r.src = h('span', { class: 'q-sub' });
  r.dst = h('span', { class: 'q-dst' });
  r.label = h('span', { class: 'q-sub' });
  r.badge = h('span', { class: 'badge' });
  r.fill = h('div', { class: 'bar-fill' });
  r.track = h('div', { class: 'bar', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-label': `Progression de ${item.name}` }, r.fill);
  r.status = h('span', { class: 'q-status' });
  r.pct = h('span', { class: 'q-pct' });
  r.actions = h('div', { class: 'q-actions' });
  r.row = h('div', { class: 'qgrid qrow', role: 'listitem' },
    h('div', { class: 'q-file' }, r.dot, h('div', { class: 'q-text' }, r.name, r.src)),
    h('div', { class: 'q-out' }, r.dst, r.label),
    h('div', null, r.badge),
    h('div', { class: 'q-prog' }, r.track, r.status),
    r.pct,
    r.actions,
  );
  r.actionsKey = '';
  r.dstKey = '';
  return r;
}

function updateRow(item) {
  const r = rows.get(item.id);
  if (r) {
    r.dot.style.background = dotColor(item);
    setText(r.name, item.name);
    r.name.title = item.path;
    setText(r.src, item.info ? sourceLine(item.info, item.path) : (item.state === 'probing' ? 'Analyse…' : ''));

    const fmt = outFormat(item).toUpperCase();
    const dstKey = `${fmt}|${!!item.trim}|${!!item.crop}`;
    if (r.dstKey !== dstKey) {
      r.dstKey = dstKey;
      r.dst.replaceChildren(...[`→ ${fmt}`,
        item.trim ? h('span', { class: 'tag tag-soft', text: 'coupé' }) : null,
        item.crop ? h('span', { class: 'tag tag-soft', text: 'rogné' }) : null].filter(Boolean));
    }
    const label = planLabel(item);
    setText(r.label, label);
    r.label.title = label;

    const b = badgeFor(item);
    r.badge.className = `badge ${b.cls}`;
    setText(r.badge, b.label);

    const pct = displayPct(item);
    r.fill.style.width = `${pct}%`;
    r.fill.classList.toggle('indeterminate', item.state === 'running' && !item.started && !item.cancelling);
    r.fill.classList.toggle('paused', item.state === 'paused');
    r.track.setAttribute('aria-valuenow', String(Math.floor(pct)));

    const st = statusFor(item);
    setText(r.status, st.text);
    r.status.classList.toggle('err', !!st.err);
    r.status.title = st.title || st.text;
    setText(r.pct, pctText(item));

    const key = `${item.state}|${item.cancelling}|${!!item.info}`;
    if (r.actionsKey !== key) {
      r.actionsKey = key;
      const hadFocus = r.actions.contains(document.activeElement);
      r.actions.replaceChildren(...actionsFor(item));
      if (hadFocus) {
        const first = r.actions.querySelector('button:not(:disabled)');
        if (first) first.focus();
      }
    }
  }
  emit('item-updated', item);
}

export function renderQueue() {
  const list = $('#queue-list');
  for (const [id, r] of rows) {
    if (!queue.some((i) => i.id === id)) { r.row.remove(); rows.delete(id); }
  }
  queue.forEach((item, idx) => {
    let r = rows.get(item.id);
    if (!r) { r = buildRow(item); rows.set(item.id, r); }
    if (list.children[idx] !== r.row) list.insertBefore(r.row, list.children[idx] || null);
    updateRow(item);
  });
  $('#queue-empty').hidden = queue.length > 0;
  refreshAll();
  emit('queue-changed');
}

function refreshAll() {
  for (const it of queue) updateRow(it);
  refreshStats();
  refreshHeader();
}

/* ========================================================= Statistiques */

function statScope() {
  if (runState !== 'idle') return queue.filter((i) => runIds.has(i.id) || isWaiting(i) || isActive(i));
  const waiting = queue.filter(isWaiting);
  if (waiting.length) return waiting;
  return queue.filter((i) => runIds.has(i.id));
}

function itemRemaining(it) {
  if (it.eta != null && Number.isFinite(it.eta)) return it.eta;
  const est = it.plan && it.plan.estSeconds;
  if (Number.isFinite(est)) return est * (1 - it.pct / 100);
  return null;
}

function computeStats() {
  const scope = statScope();
  // Temps restant
  let remaining = null;
  if (runState !== 'idle') {
    const started = scope.filter((i) => isActive(i) && i.started);
    const waiting = scope.filter((i) => isWaiting(i) || (isActive(i) && !i.started));
    let maxRun = 0;
    for (const it of started) { const r = itemRemaining(it); if (r != null) maxRun = Math.max(maxRun, r); }
    const waitSum = waiting.reduce((s, i) => s + ((i.plan && Number.isFinite(i.plan.estSeconds)) ? i.plan.estSeconds : 0), 0);
    remaining = maxRun + waitSum / Math.max(1, started.length);
  } else {
    const pend = scope.filter((i) => i.state === 'pending' && i.plan && Number.isFinite(i.plan.estSeconds));
    if (pend.length) remaining = pend.reduce((s, i) => s + i.plan.estSeconds, 0);
  }

  // Vitesse
  const running = queue.filter((i) => i.state === 'running' && i.started && i.speed > 0);
  const speed = running.length ? running.reduce((s, i) => s + i.speed, 0) / running.length : null;
  const methods = new Set(queue.filter((i) => i.state === 'running' && i.plan).map((i) => i.plan.method));

  // Taille
  let est = 0; let src = 0; let n = 0;
  for (const it of scope) {
    if (it.state === 'error' || it.state === 'cancelled') continue;
    const b = it.state === 'done' && it.result && Number.isFinite(it.result.bytes)
      ? it.result.bytes
      : (it.plan && Number.isFinite(it.plan.estBytes) ? it.plan.estBytes : null);
    if (b == null) continue;
    est += b; n++;
    if (it.info && Number.isFinite(it.info.sizeBytes)) src += it.info.sizeBytes;
  }

  const total = scope.length;
  const finished = scope.filter((i) => i.state === 'done' || i.state === 'error' || i.state === 'cancelled').length;
  const done = scope.filter((i) => i.state === 'done').length;
  return { scope, remaining, speed, methods, est: n ? est : null, src, total, finished, done };
}

function overallPct(scope) {
  let wsum = 0; let acc = 0;
  for (const it of scope) {
    const w = (it.plan && it.plan.estSeconds > 0 ? it.plan.estSeconds : 0) || (it.info && it.info.duration > 0 ? it.info.duration : 0) || 1;
    const p = (it.state === 'done' || it.state === 'error' || it.state === 'cancelled') ? 100 : (isActive(it) ? it.pct : 0);
    wsum += w; acc += w * p;
  }
  return wsum ? Math.floor(acc / wsum) : 0;
}

function sparkPath(values) {
  if (values.length < 2) return 'M2 30L108 30';
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min;
  return values.map((v, i) => {
    const x = 2 + (i * 106) / (values.length - 1);
    const y = span ? 34 - ((v - min) / span) * 28 : 20;
    return `${i ? 'L' : 'M'}${x.toFixed(1)} ${y.toFixed(1)}`;
  }).join(' ');
}

function setSpark(id, values) {
  const path = document.getElementById(id);
  if (!path) return;
  path.setAttribute('d', sparkPath(values));
  path.closest('svg').classList.toggle('flat', values.length < 2);
}

function pushSample(key, v) {
  const arr = samples[key];
  arr.push(v);
  if (arr.length > MAX_SAMPLES) arr.shift();
}

const PILL_BY_METHOD = { gpu: 'pill-gpu', remux: 'pill-remux', audio: 'pill-audio', cpu: 'pill-neutral' };

function refreshStats() {
  const s = computeStats();

  setText($('#stat-remaining'), s.remaining != null ? fmtDuration(s.remaining) : '–');
  const remPill = $('#stat-remaining-pill');
  if (runState !== 'idle') setText(remPill, `${plural(s.finished, 'fichier')} sur ${s.total}`);
  else {
    const waiting = queue.filter(isWaiting).length;
    setText(remPill, waiting ? `${plural(waiting, 'fichier')} en attente` : (s.done ? `${plural(s.done, 'fichier converti', 'fichiers convertis')}` : 'rien en attente'));
  }

  setText($('#stat-speed'), s.speed != null ? `×${fmtSpeed(s.speed)}` : '–');
  const speedPill = $('#stat-speed-pill');
  const m = s.methods.size === 1 ? [...s.methods][0] : (s.methods.has('gpu') ? 'gpu' : [...s.methods][0]);
  if (runState === 'running' && m) {
    setText(speedPill, `temps réel · ${(METHOD_BADGES[m] || { label: m }).label}`);
    speedPill.className = `pill ${PILL_BY_METHOD[m] || 'pill-neutral'}`;
  } else {
    setText(speedPill, runState === 'paused' ? 'en pause' : 'temps réel');
    speedPill.className = 'pill pill-neutral';
  }

  setText($('#stat-size'), s.est != null ? fmtBytes(s.est) : '–');
  const sizePill = $('#stat-size-pill');
  if (s.est != null && s.src > 0) {
    const delta = Math.round(((s.est - s.src) / s.src) * 100);
    setText(sizePill, `${delta < 0 ? '−' : '+'}${Math.abs(delta)} % vs. sources`);
    sizePill.className = `pill ${delta <= 0 ? 'pill-remux' : 'pill-neutral'}`;
  } else {
    setText(sizePill, 'estimation');
    sizePill.className = 'pill pill-neutral';
  }

  setSpark('spark-remaining', samples.remaining);
  setSpark('spark-speed', samples.speed);
  setSpark('spark-size', samples.size);
  return s;
}

function sampleTick() {
  if (runState !== 'running') return;
  const s = computeStats();
  pushSample('speed', s.speed || 0);
  if (s.remaining != null) pushSample('remaining', s.remaining);
  if (s.est != null) pushSample('size', s.est);
  refreshStats();
  refreshHeader();
}

/* =================================================================== En-tête */

const PLAY_D = 'M7 4v16l13-8z';
const PAUSE_D = 'M6 5h4v14H6zM14 5h4v14h-4z';

function refreshHeader() {
  const scope = statScope();
  const title = $('#hs-title');
  const sub = $('#hs-sub');
  const waiting = queue.filter(isWaiting);
  const total = scope.length;
  const finished = scope.filter((i) => i.state === 'done' || i.state === 'error' || i.state === 'cancelled').length;
  const current = Math.min(total, finished + 1);

  if (runState === 'running' || runState === 'paused') {
    const pct = overallPct(scope);
    setText(title, runState === 'running' ? `Conversion en cours · ${pct} %` : `En pause · ${pct} %`);
    let line = `Fichier ${current} sur ${total}`;
    if (runState === 'running') {
      const { remaining } = computeStats();
      if (remaining != null && remaining > 0) line += ` · fin vers ${fmtTimeOfDay(new Date(Date.now() + remaining * 1000))}`;
    }
    setText(sub, line);
  } else if (waiting.length) {
    setText(title, `Prêt · ${plural(waiting.length, 'fichier')}`);
    const bytes = waiting.reduce((s, i) => s + (i.info && Number.isFinite(i.info.sizeBytes) ? i.info.sizeBytes : 0), 0);
    setText(sub, bytes ? `${fmtBytes(bytes)} à convertir` : 'Analyse en cours…');
  } else if (queue.length) {
    const done = queue.filter((i) => i.state === 'done').length;
    setText(title, done ? 'Terminé' : 'En attente');
    setText(sub, done ? plural(done, 'fichier converti', 'fichiers convertis') : 'Rien à convertir');
  } else {
    setText(title, 'File vide');
    setText(sub, 'Ajoute des fichiers pour commencer');
  }

  // Bouton principal
  const runBtn = $('#q-run');
  const runLabel = $('#q-run-label');
  const runIcon = $('#q-run-icon path');
  if (runState === 'running') {
    setText(runLabel, 'Mettre en pause');
    runIcon.setAttribute('d', PAUSE_D);
    runBtn.disabled = false;
  } else if (runState === 'paused') {
    setText(runLabel, 'Reprendre');
    runIcon.setAttribute('d', PLAY_D);
    runBtn.disabled = false;
  } else {
    setText(runLabel, 'Convertir');
    runIcon.setAttribute('d', PLAY_D);
    runBtn.disabled = !queue.some((i) => i.state === 'pending' || i.state === 'probing');
  }

  const cancelBtn = $('#q-cancel-all');
  const anyActive = queue.some(isActive);
  setText(cancelBtn, anyActive ? 'Tout annuler' : 'Vider la file');
  cancelBtn.disabled = queue.length === 0;

  // Résumé de la carte
  const totalBytes = queue.reduce((s, i) => s + (i.info && Number.isFinite(i.info.sizeBytes) ? i.info.sizeBytes : 0), 0);
  setText($('#queue-summary'), queue.length
    ? `${plural(queue.length, 'fichier')} · ${fmtBytes(totalBytes)} · glisse-dépose pour en ajouter`
    : 'Aucun fichier · glisse-dépose pour en ajouter');

  // Barre latérale
  const count = $('#nav-queue-count');
  setText(count, queue.length ? String(queue.length) : '');
  count.classList.toggle('busy', runState === 'running');

  const nowGpu = queue.some((i) => i.state === 'running' && i.started && i.plan && i.plan.method === 'gpu');
  if (nowGpu !== gpuBusy) {
    gpuBusy = nowGpu;
    emit('gpu-busy', gpuBusy);
  }
}

/* ================================================================= Options UI */

function buildOptions() {
  const fp = $('#format-pills');
  fp.replaceChildren(...FORMAT_PILLS.map((f) => h('button', {
    type: 'button', class: 'pill-btn', 'data-format': f, 'aria-pressed': 'false',
    onclick: () => updateSettings({ format: f }),
  }, f.toUpperCase())));

  const pl = $('#preset-list');
  pl.replaceChildren(...PRESET_UI.map((p) => h('button', {
    type: 'button', class: 'preset', 'data-preset': p.id, 'aria-pressed': 'false',
    onclick: () => updateSettings({ preset: p.id }),
  },
  h('span', { class: 'dot', style: { background: p.color } }),
  h('span', { class: 'preset-text' },
    h('span', { class: 'preset-title', text: p.title }),
    h('span', { class: 'preset-desc', text: p.desc })),
  icon('check', { size: 16, stroke: 2.2, cls: 'preset-check' }))));

  const lc = $('#limit-chips');
  lc.replaceChildren(...LIMITS.map((mb) => h('button', {
    type: 'button', class: 'limit-chip', 'data-limit': String(mb), 'aria-pressed': 'false',
    onclick: () => updateSettings({ limitMb: mb }),
  }, `${mb} Mo`)));

  $('#opt-keepsubs').addEventListener('click', () => updateSettings({ keepSubs: !settings.keepSubs }));
  $('#opt-dest-change').addEventListener('click', async () => {
    const dir = await pickFolder('Dossier de destination');
    if (dir) updateSettings({ outDir: dir });
  });
  $('#opt-dest-reset').addEventListener('click', () => updateSettings({ outDir: null }));
}

function refreshOptions() {
  for (const b of document.querySelectorAll('#format-pills [data-format]')) {
    b.setAttribute('aria-pressed', String(b.dataset.format === settings.format));
  }
  for (const b of document.querySelectorAll('#preset-list [data-preset]')) {
    b.setAttribute('aria-pressed', String(b.dataset.preset === settings.preset));
  }
  $('#limit-chips').hidden = settings.preset !== 'share';
  for (const b of document.querySelectorAll('#limit-chips [data-limit]')) {
    b.setAttribute('aria-pressed', String(Number(b.dataset.limit) === settings.limitMb));
  }
  $('#opt-keepsubs').setAttribute('aria-checked', String(settings.keepSubs));
  const label = $('#opt-dest-label');
  if (settings.outDir) {
    setText(label, `Dossier : ${basename(settings.outDir)}`);
    label.title = settings.outDir;
  } else {
    setText(label, 'Dossier : même que la source');
    label.title = '';
  }
  $('#opt-dest-reset').hidden = !settings.outDir;
}

/* ===================================================================== Init */

export function initQueue() {
  buildOptions();
  refreshOptions();

  $('#q-run').addEventListener('click', () => {
    if (runState === 'running') pauseQueue();
    else if (runState === 'paused') resumeQueue();
    else startQueue();
  });
  $('#q-cancel-all').addEventListener('click', () => {
    if (queue.some(isActive)) cancelAll();
    else clearQueue();
  });
  $('#queue-add').addEventListener('click', openFilesDialog);
  $('#queue-empty-add').addEventListener('click', openFilesDialog);

  on('settings-changed', () => {
    refreshOptions();
    replanPending();
    refreshAll();
  });

  setInterval(sampleTick, 1000);
  renderQueue();
}

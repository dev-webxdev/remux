// Remux — point d'entrée de l'interface.

import {
  h, $, $$, setText, toast, tryInvoke, listen, isTauri, getWindow, getWebviewWindow,
  pickFiles, pickFolder, isEditable as isEditableEl, errorText,
} from './js/util.js';
import {
  settings, updateSettings, system, on, emit, ui, encoderVendor, FORMATS, PRESETS,
} from './js/state.js';
import { initHistory, renderHistory } from './js/history.js';
import { initQueue, addFiles, onProgress, isEditable } from './js/queue.js';
import { initTrim, openTrim, onShowTrim, onLeaveTrim, trimTitle } from './js/trim.js';
import { initMerge, addClips, onMergeProgress } from './js/merge.js';
import { initSettings, onShowSettings } from './js/settings.js';

const SCREENS = {
  home: 'Accueil',
  queue: 'File d\'attente',
  trim: 'Couper / rogner',
  merge: 'Fusionner',
  history: 'Historique',
  settings: 'Réglages',
};

let gpuBusy = false;

/* ============================================================ Navigation */

function go(name) {
  if (!SCREENS[name]) name = 'home';
  const prev = ui.current;
  if (prev === 'trim' && name !== 'trim') onLeaveTrim();
  ui.current = name;

  for (const s of $$('.screen')) s.hidden = s.dataset.screen !== name;
  for (const b of $$('.nav-item')) {
    if (b.dataset.nav === name) b.setAttribute('aria-current', 'page');
    else b.removeAttribute('aria-current');
  }

  if (name === 'trim') onShowTrim();
  else if (name === 'history') renderHistory();
  else if (name === 'settings') onShowSettings();

  refreshChrome();
}

function refreshChrome() {
  const name = ui.current;
  const parts = ['Remux', SCREENS[name]];
  if (name === 'trim' && trimTitle()) parts.push(trimTitle());
  const crumbs = $('#crumbs');
  const nodes = [];
  parts.forEach((p, i) => {
    if (i) nodes.push(h('span', { 'aria-hidden': 'true', 'data-tauri-drag-region': true }, '›'));
    const last = i === parts.length - 1;
    nodes.push(h('span', {
      class: last ? 'current' : null,
      'aria-current': last ? 'page' : null,
      title: last ? p : null,
      'data-tauri-drag-region': true,
    }, p));
  });
  crumbs.replaceChildren(...nodes);

  $('#header-status').hidden = name !== 'queue';
  for (const g of $$('.ha-group')) g.hidden = g.dataset.for !== name;
}

/* ================================================================ Fenêtre */

function setupWindowButtons() {
  const win = getWindow();
  const run = (fn, label) => async () => {
    if (!win) return;
    try { await fn(win); } catch (e) { toast(`${label} : ${errorText(e)}`, 'error'); }
  };
  $('#win-min').addEventListener('click', run((w) => w.minimize(), 'Réduction impossible'));
  $('#win-max').addEventListener('click', run((w) => w.toggleMaximize(), 'Agrandissement impossible'));
  $('#win-close').addEventListener('click', run((w) => w.close(), 'Fermeture impossible'));
  // Double-clic sur la barre de titre : agrandir / restaurer
  $('.titlebar').addEventListener('dblclick', (e) => {
    if (e.target.closest('button, input')) return;
    if (!e.target.closest('[data-tauri-drag-region]')) return;
    run((w) => w.toggleMaximize(), 'Agrandissement impossible')();
  });
}

async function focusWindow() {
  const win = getWindow();
  if (!win) return;
  try {
    if (typeof win.unminimize === 'function') await win.unminimize();
    if (typeof win.setFocus === 'function') await win.setFocus();
  } catch (e) {
    console.warn('Mise au premier plan impossible', e);
  }
}

/* ========================================================= Glisser-déposer */

function showDropOverlay(show) {
  const overlay = $('#drop-overlay');
  if (show) {
    setText($('#drop-overlay-title'), ui.current === 'merge'
      ? 'Dépose pour ajouter à la fusion'
      : ui.current === 'trim' ? 'Dépose pour ouvrir la vidéo' : 'Dépose pour ajouter à la file');
  }
  overlay.hidden = !show;
  $('#home-dropzone').classList.toggle('hot', show);
}

async function handleDrop(paths) {
  const list = (paths || []).filter((p) => typeof p === 'string' && p);
  if (!list.length) return;
  if (ui.current === 'merge') {
    await addClips(list);
    return;
  }
  if (ui.current === 'trim') {
    const fresh = await addFiles(list);
    const first = fresh.find((i) => isEditable(i));
    if (first && ui.current === 'trim') openTrim(first);
    return;
  }
  if (ui.current !== 'queue') go('queue');
  await addFiles(list);
}

async function setupDragDrop() {
  // Évite que le WebView ouvre un fichier lâché hors de la gestion Tauri.
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => e.preventDefault());

  const wv = getWebviewWindow();
  if (!wv || typeof wv.onDragDropEvent !== 'function') return;
  try {
    await wv.onDragDropEvent((event) => {
      const p = (event && event.payload) || {};
      if (p.type === 'enter' || p.type === 'over') showDropOverlay(true);
      else if (p.type === 'leave') showDropOverlay(false);
      else if (p.type === 'drop') {
        showDropOverlay(false);
        handleDrop(p.paths).catch((e) => toast(errorText(e), 'error'));
      }
    });
  } catch (e) {
    console.error('Glisser-déposer indisponible', e);
  }
}

/* ============================================================== Accueil */

function setupHome() {
  $('#home-pick-files').addEventListener('click', async () => {
    const paths = await pickFiles({ multiple: true, title: 'Choisir des vidéos' });
    if (!paths.length) return;
    go('queue');
    addFiles(paths);
  });
  $('#home-pick-folder').addEventListener('click', async () => {
    const dir = await pickFolder('Choisir un dossier de vidéos');
    if (!dir) return;
    go('queue');
    addFiles([dir]);
  });
}

/* ============================================================ Système / GPU */

function primaryEncoder(info) {
  const enc = info && info.encoders;
  return enc ? (enc.h264 || enc.hevc || enc.av1 || null) : null;
}

function renderGpu() {
  const stateEl = $('#gpu-state');
  const fill = $('#gpu-fill');
  const text = $('#gpu-text');
  stateEl.classList.remove('ok');
  fill.classList.remove('active');

  if (!system.loaded) {
    setText(stateEl, 'Détection…');
    setText(text, 'Recherche de l\'encodeur…');
    return;
  }
  const info = system.info;
  const enc = primaryEncoder(info);
  if (!info) {
    setText(stateEl, 'Inconnue');
    setText(text, 'Détection impossible');
  } else if (enc && settings.cpuOnly) {
    setText(stateEl, 'Désactivée');
    setText(text, `${info.gpuName ? `${info.gpuName} · ` : ''}processeur forcé dans les réglages`);
  } else if (enc) {
    const v = encoderVendor(enc);
    stateEl.classList.add('ok');
    setText(stateEl, gpuBusy ? 'Active' : 'Prête');
    setText(text, `${info.gpuName || 'Carte graphique'} · ${v.api} ${gpuBusy ? 'en cours' : 'détecté'}`);
    fill.classList.toggle('active', gpuBusy);
  } else {
    setText(stateEl, 'Absente');
    setText(text, `${info.gpuName ? `${info.gpuName} · ` : ''}conversion par le processeur`);
  }
}

function renderSystemBits() {
  const info = system.info;
  const missing = system.loaded && info && info.ffmpegFound === false;
  for (const el of $$('[data-ffmpeg-warning]')) el.hidden = !missing;

  const enc = primaryEncoder(info);
  const vendor = enc ? encoderVendor(enc).vendor : null;
  for (const el of $$('.vendor')) el.classList.toggle('on', !!vendor && el.dataset.vendor === vendor);
  setText($('#home-gpu-title'), !system.loaded || enc ? 'Carte graphique détectée' : 'Accélération matérielle');
  renderGpu();
}

async function loadSystemInfo() {
  const info = await tryInvoke('get_system_info', undefined, { context: 'Détection du système impossible' });
  system.info = info;
  system.loaded = true;
  emit('system-info', info);
}

/* ========================================================= Fichiers externes */

function handleOpenFiles(payload) {
  if (!payload || !Array.isArray(payload.paths) || !payload.paths.length) return;
  const patch = {};
  const fmt = typeof payload.format === 'string' ? payload.format.toLowerCase() : null;
  if (fmt && FORMATS.includes(fmt)) patch.format = fmt;
  const preset = typeof payload.preset === 'string' ? payload.preset.toLowerCase() : null;
  if (preset && PRESETS.includes(preset)) patch.preset = preset;
  if (Object.keys(patch).length) updateSettings(patch);
  go('queue');
  focusWindow();
  // « Ouvrir dans Remux » (sans format) ajoute seulement les fichiers ; les autres entrées du clic droit lancent la conversion.
  addFiles(payload.paths, { autoStart: !!fmt }).catch((e) => toast(errorText(e), 'error'));
}

async function installFfmpeg(btn) {
  btn.disabled = true;
  const label = btn.textContent;
  btn.textContent = 'Installation…';
  try {
    await window.__TAURI__.core.invoke('install_ffmpeg');
    await loadSystemInfo();
    if (system.info && system.info.ffmpegFound) toast('FFmpeg est installé.', 'success');
    else toast("FFmpeg est installé mais introuvable. Relance Remux.", 'error');
  } catch (e) {
    toast(errorText(e), 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = label;
  }
}

/* ==================================================================== Init */

async function init() {
  ui.go = go;
  ui.refreshChrome = refreshChrome;

  initHistory();
  initQueue();
  initTrim();
  initMerge();
  initSettings();

  for (const b of $$('.nav-item')) b.addEventListener('click', () => go(b.dataset.nav));
  setupWindowButtons();
  setupHome();

  on('open-trim', (item) => openTrim(item));
  on('system-info', renderSystemBits);
  for (const b of $$('[data-install-ffmpeg]')) b.addEventListener('click', () => installFfmpeg(b));
  on('settings-changed', (keys) => { if (keys.includes('cpuOnly')) renderGpu(); });
  on('gpu-busy', (busy) => { gpuBusy = busy; renderGpu(); });

  // Menu contextuel du navigateur : seulement dans les champs de saisie.
  document.addEventListener('contextmenu', (e) => {
    if (!isEditableEl(e.target)) e.preventDefault();
  });

  window.addEventListener('unhandledrejection', (e) => {
    console.error('Promesse rejetée', e.reason);
    e.preventDefault();
  });

  go('home');
  renderSystemBits();

  if (!isTauri) {
    toast('Interface Tauri introuvable : lance Remux depuis l\'application.', 'error');
    return;
  }

  await listen('job-progress', (e) => {
    const p = e.payload;
    if (!onMergeProgress(p)) onProgress(p);
  });
  await listen('open-files', (e) => handleOpenFiles(e.payload));
  await setupDragDrop();

  loadSystemInfo();
  setTimeout(checkForUpdate, 4000);
  // signal anonyme du jour (version + langue), désactivable dans Réglages
  if (isTauri()) setTimeout(() => window.__TAURI__.core.invoke('usage_ping', { enabled: settings.usageStats, lang: (navigator.language || 'fr').toLowerCase().startsWith('fr') ? 'fr' : 'en' }).catch(() => {}), 6000);

  const startup = await tryInvoke('take_startup_files', undefined, { context: 'Lecture des fichiers à ouvrir impossible' });
  handleOpenFiles(startup);
}

// Mise à jour automatique : au démarrage, Remux regarde sur GitHub s'il existe une version plus récente,
// la télécharge en arrière-plan, puis propose de redémarrer. Sinon, elle s'installe à la fermeture.
async function checkForUpdate() {
  if (!isTauri()) return;
  const invoke = window.__TAURI__.core.invoke;
  try {
    const meta = await invoke('check_update');
    if (!meta) return;
    await invoke('download_update');
    showUpdateBanner(meta);
  } catch (e) {
    console.warn('Mise à jour :', e);
  }
}

function showUpdateBanner(meta) {
  const later = h('button', { type: 'button', class: 'btn btn-ghost btn-sm', text: 'Plus tard' });
  const now = h('button', { type: 'button', class: 'btn btn-primary btn-sm', text: 'Redémarrer' });
  const el = h('div', { class: 'update-banner', role: 'status' },
    h('div', { class: 'update-logo', 'aria-hidden': 'true' }),
    h('div', { class: 'update-text' },
      h('b', { text: `Remux ${meta.version} est prêt` }),
      h('span', { text: 'Redémarre maintenant, ou la mise à jour s'installera quand tu fermeras Remux.' })),
    h('div', { class: 'update-acts' }, later, now));
  later.onclick = () => el.remove();
  now.onclick = async () => {
    now.disabled = true; now.textContent = 'Redémarrage…';
    try { await window.__TAURI__.core.invoke('apply_update', { restart: true }); }
    catch (e) { now.disabled = false; now.textContent = 'Redémarrer'; toast(`Mise à jour impossible : ${errorText(e)}`, 'error'); }
  };
  document.body.append(el);
}

init().catch((e) => {
  console.error(e);
  toast(`Erreur au démarrage : ${errorText(e)}`, 'error');
});

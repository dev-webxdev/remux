// Remux — point d'entrée de l'interface.

import {
  h, $, $$, setText, toast, invoke, tryInvoke, listen, isTauri, getWindow, getWebviewWindow,
  pickFiles, pickFolder, isTextField, errorText, plural,
} from './js/util.js';
import {
  settings, system, on, emit, ui, encoderVendor, FORMATS, PRESETS,
} from './js/state.js';
import { initHistory, renderHistory } from './js/history.js';
import {
  initQueue, addFiles, addFilesOrExisting, addInterrupted, onProgress, isEditable, hasActiveJobs,
} from './js/queue.js';
import { initTrim, openTrim, onShowTrim, onLeaveTrim, trimTitle } from './js/trim.js';
import { initMerge, addClips, onMergeProgress, isMergeRunning } from './js/merge.js';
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
  const close = run((w) => w.close(), 'Fermeture impossible');
  $('#win-close').addEventListener('click', async () => {
    // Fermer arrête les conversions en cours (ffmpeg est tué) : on demande d'abord.
    if (busyWork() && !(await confirmDialog({
      title: 'Fermer Remux ?',
      text: 'Des conversions sont en cours. Fermer Remux les arrête maintenant.',
      ok: 'Fermer quand même',
      cancel: 'Continuer',
    }))) return;
    close();
  });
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
    // Fichier déjà dans la file : on l'ouvre quand même (openTrim explique s'il n'est plus modifiable).
    const items = await addFilesOrExisting(list);
    const first = items.find((i) => isEditable(i)) || items[0];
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
  } else if (info.gpuName) {
    // carte présente mais aucun encodeur utilisable (ex. Nvidia GTX 10xx : pilote trop ancien pour FFmpeg 9)
    setText(stateEl, 'Non prise en charge');
    setText(text, `${info.gpuName} · trop ancienne pour accélérer : conversion par le processeur`);
  } else {
    setText(stateEl, 'Absente');
    setText(text, 'conversion par le processeur');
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
  if (!payload || !Array.isArray(payload.paths) || !payload.paths.length) return Promise.resolve();
  // Format / préréglage du clic droit : options de ces fichiers seulement (les réglages restent intacts).
  const overrides = {};
  const fmt = typeof payload.format === 'string' ? payload.format.toLowerCase() : null;
  if (fmt && FORMATS.includes(fmt)) overrides.format = fmt;
  const preset = typeof payload.preset === 'string' ? payload.preset.toLowerCase() : null;
  if (preset && PRESETS.includes(preset)) overrides.preset = preset;
  go('queue');
  focusWindow();
  // « Ouvrir dans Remux » (sans format) ajoute seulement les fichiers ; les autres entrées du clic droit
  // lancent la conversion de ces fichiers-là, sans toucher au reste de la file.
  return addFiles(payload.paths, { autoStart: !!overrides.format, overrides })
    .catch((e) => toast(errorText(e), 'error'));
}

/** Conversions coupées par la fermeture de Remux : remises dans la file et relancées. */
async function resumeInterrupted() {
  const list = await tryInvoke('take_interrupted', undefined, { silent: true, fallback: [] });
  if (!Array.isArray(list) || !list.length) return;
  go('queue');
  const items = await addInterrupted(list);
  if (items.length) {
    toast(`${plural(items.length, 'conversion interrompue reprise', 'conversions interrompues reprises')}.`, 'info');
  }
}

async function installFfmpeg(btn) {
  btn.disabled = true;
  const label = btn.textContent;
  btn.textContent = 'Téléchargement…';
  const un = await listen('ffmpeg-progress', (e) => { if (typeof e.payload === 'number') btn.textContent = `Téléchargement… ${e.payload} %`; });
  try {
    await invoke('install_ffmpeg');
    await loadSystemInfo();
    if (system.info && system.info.ffmpegFound) toast('FFmpeg est installé.', 'success');
    else toast('FFmpeg est installé mais introuvable. Relance Remux.', 'error');
  } catch (e) {
    toast(errorText(e), 'error');
  } finally {
    if (typeof un === 'function') un();
    btn.disabled = false;
    btn.textContent = label;
  }
}

/* ===================================================== Travail en cours */

/** Une conversion ou une fusion tourne (fermer ou redémarrer l'arrêterait). */
function busyWork() {
  return hasActiveJobs() || isMergeRunning();
}

/**
 * Petite boîte de confirmation dans l'interface (pas window.confirm).
 * Résout true si l'utilisateur confirme.
 */
function confirmDialog({ title, text, ok = 'OK', cancel = 'Annuler' }) {
  return new Promise((resolve) => {
    const prevFocus = document.activeElement;
    const cancelBtn = h('button', { type: 'button', class: 'btn btn-ghost btn-sm', text: cancel });
    const okBtn = h('button', { type: 'button', class: 'btn btn-primary btn-sm', text: ok });
    const titleId = `dlg-${Date.now().toString(36)}`;
    const box = h('div', { class: 'confirm-box', role: 'alertdialog', 'aria-modal': 'true', 'aria-labelledby': titleId },
      h('b', { id: titleId, class: 'confirm-title', text: title }),
      h('p', { class: 'confirm-text', text }),
      h('div', { class: 'confirm-acts' }, cancelBtn, okBtn));
    const overlay = h('div', { class: 'confirm-overlay' }, box);
    const onKey = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); done(false); }
      else if (e.key === 'Tab') {
        // Garde le focus dans la boîte.
        e.preventDefault();
        (document.activeElement === okBtn ? cancelBtn : okBtn).focus();
      }
    };
    const done = (value) => {
      document.removeEventListener('keydown', onKey, true);
      overlay.remove();
      if (prevFocus && typeof prevFocus.focus === 'function') prevFocus.focus();
      resolve(value);
    };
    cancelBtn.addEventListener('click', () => done(false));
    okBtn.addEventListener('click', () => done(true));
    overlay.addEventListener('pointerdown', (e) => { if (e.target === overlay) done(false); });
    document.addEventListener('keydown', onKey, true);
    document.body.append(overlay);
    cancelBtn.focus();
  });
}

/* ==================================================================== Init */

const USAGE_PING_DELAY_MS = 60_000;
const UPDATE_RETRY_MS = 60_000;

/** Lance un module sans que son erreur empêche le reste de l'interface de démarrer. */
function safeInit(name, fn) {
  try {
    fn();
  } catch (e) {
    console.error(`Initialisation ${name}`, e);
    toast(`Erreur au démarrage (${name}) : ${errorText(e)}`, 'error');
  }
}

async function init() {
  ui.go = go;
  ui.refreshChrome = refreshChrome;

  // Le plus tôt possible : la détection ne dépend d'aucun écran. Les écouteurs « system-info »
  // sont posés ci-dessous de façon synchrone, avant que la réponse puisse arriver.
  const systemReady = isTauri ? loadSystemInfo() : Promise.resolve();

  safeInit('historique', initHistory);
  safeInit('file', initQueue);
  safeInit('couper', initTrim);
  safeInit('fusion', initMerge);
  safeInit('réglages', initSettings);

  safeInit('interface', () => {
    for (const b of $$('.nav-item')) b.addEventListener('click', () => go(b.dataset.nav));
    setupWindowButtons();
    setupHome();
  });

  on('open-trim', (item) => openTrim(item));
  on('system-info', renderSystemBits);
  for (const b of $$('[data-install-ffmpeg]')) b.addEventListener('click', () => installFfmpeg(b));
  on('settings-changed', (keys) => { if (keys.includes('cpuOnly')) renderGpu(); });
  on('gpu-busy', (busy) => { gpuBusy = busy; renderGpu(); });

  // Menu contextuel du navigateur : seulement dans les champs de saisie.
  document.addEventListener('contextmenu', (e) => {
    if (!isTextField(e.target)) e.preventDefault();
  });

  window.addEventListener('unhandledrejection', (e) => {
    console.error('Promesse rejetée', e.reason);
    e.preventDefault();
  });

  safeInit('accueil', () => { go('home'); renderSystemBits(); });

  // L'interface est utilisable : boot.js n'affichera pas son message d'erreur.
  window.__remuxBooted = true;

  if (!isTauri) {
    toast('Interface Tauri introuvable : lance Remux depuis l\'application.', 'error');
    return;
  }

  await listen('job-progress', (e) => {
    const p = e.payload;
    if (!onMergeProgress(p)) onProgress(p);
  });
  await listen('open-files', (e) => handleOpenFiles(e.payload));
  // moteur vidéo remplacé par la bonne version en arrière-plan : il sert au prochain démarrage
  await listen('ffmpeg-updated', () => toast('Moteur vidéo mis à jour : redémarre Remux pour l’utiliser.', 'info', 15000));
  await setupDragDrop();

  setTimeout(checkForUpdate, 4000);
  // Signal anonyme du jour (version + langue), désactivable dans Réglages. Seulement après une minute
  // d'ouverture : le temps de voir l'option avant le premier envoi.
  setTimeout(() => {
    const lang = (navigator.language || 'fr').toLowerCase().startsWith('fr') ? 'fr' : 'en';
    invoke('usage_ping', { enabled: settings.usageStats, lang }).catch(() => {});
  }, USAGE_PING_DELAY_MS);

  const startup = await tryInvoke('take_startup_files', undefined, { context: 'Lecture des fichiers à ouvrir impossible' });
  await systemReady;
  await handleOpenFiles(startup);
  // Après les infos système (FFmpeg présent ?) et les fichiers du clic droit.
  await resumeInterrupted();
}

// Mise à jour automatique : au démarrage, Remux regarde sur GitHub s'il existe une version plus récente,
// la télécharge en arrière-plan, puis propose de redémarrer. Sinon, elle s'installe à la fermeture.
async function checkForUpdate(retry = true) {
  if (!isTauri) return;
  try {
    const meta = await invoke('check_update');
    if (!meta) return;
    await invoke('download_update');
    showUpdateBanner(meta);
  } catch (e) {
    console.warn('Mise à jour :', e);
    // Réseau instable : un seul nouvel essai (le Rust garde la mise à jour en attente). Sinon, au prochain lancement.
    if (retry === true) setTimeout(() => checkForUpdate(false), UPDATE_RETRY_MS);
  }
}

const BUSY_UPDATE_MSG = 'Une conversion est en cours : termine-la ou annule-la avant de redémarrer. Sinon, la mise à jour s\'installera quand tu fermeras Remux.';

function showUpdateBanner(meta) {
  if (document.querySelector('.update-banner')) return;
  const later = h('button', { type: 'button', class: 'btn btn-ghost btn-sm', text: 'Plus tard' });
  const now = h('button', { type: 'button', class: 'btn btn-primary btn-sm', text: 'Redémarrer' });
  const el = h('div', { class: 'update-banner', role: 'status' },
    h('div', { class: 'update-logo', 'aria-hidden': 'true' }),
    h('div', { class: 'update-text' },
      h('b', { text: `Remux ${meta && meta.version ? meta.version : ''} est prêt` }),
      h('span', { text: 'Redémarre maintenant, ou la mise à jour s’installera quand tu fermeras Remux.' })),
    h('div', { class: 'update-acts' }, later, now));
  later.onclick = () => el.remove();
  now.onclick = async () => {
    // Le Rust refuse aussi pendant une conversion ; on prévient sans essayer.
    if (busyWork()) { toast(BUSY_UPDATE_MSG, 'info'); return; }
    now.disabled = true; now.textContent = 'Redémarrage…';
    try { await invoke('apply_update', { restart: true }); }
    catch (e) { now.disabled = false; now.textContent = 'Redémarrer'; toast(`Mise à jour impossible : ${errorText(e)}`, 'error'); }
  };
  document.body.append(el);
}

init().catch((e) => {
  console.error(e);
  toast(`Erreur au démarrage : ${errorText(e)}`, 'error');
});

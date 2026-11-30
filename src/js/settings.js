// Écran Réglages.

import { $, setText, toast, invoke, errorText, pickFolder } from './util.js';
import { settings, updateSettings, on, system, encoderVendor } from './state.js';

let ctxState = 'unknown'; // 'unknown' | 'loading' | 'ready' | 'error'

function refreshSettings() {
  const desc = $('#set-dest-desc');
  setText(desc, settings.outDir || 'Même dossier que la source');
  desc.title = settings.outDir || '';
  $('#set-dest-reset').hidden = !settings.outDir;
  $('#set-keepsubs').setAttribute('aria-checked', String(settings.keepSubs));
  $('#set-overwrite').setAttribute('aria-checked', String(settings.overwrite));
  $('#set-cpu').setAttribute('aria-checked', String(settings.cpuOnly));
  $('#set-usage').setAttribute('aria-checked', String(settings.usageStats));
}

function encoderText(enc) {
  if (!enc) return 'Processeur (logiciel)';
  const v = encoderVendor(enc);
  return v.api && v.api !== enc ? `${enc} · ${v.api}` : enc;
}

export function renderSystemInfo() {
  const ff = $('#info-ffmpeg');
  if (!system.loaded) {
    setText(ff, 'Détection…');
    return;
  }
  const info = system.info;
  ff.classList.toggle('bad', !info || !info.ffmpegFound);
  if (!info) {
    setText(ff, 'Détection impossible');
    for (const id of ['#info-gpu', '#info-h264', '#info-hevc', '#info-av1']) setText($(id), '–');
    return;
  }
  setText(ff, info.ffmpegFound ? (info.ffmpegVersion || 'Installé') : 'Introuvable');
  setText($('#info-gpu'), info.gpuName || 'Non détectée');
  const enc = info.encoders || {};
  setText($('#info-h264'), encoderText(enc.h264));
  setText($('#info-hevc'), encoderText(enc.hevc));
  setText($('#info-av1'), encoderText(enc.av1));
}

async function loadContextMenu() {
  if (ctxState === 'loading') return;
  const sw = $('#set-ctx');
  ctxState = 'loading';
  sw.disabled = true;
  try {
    const enabled = await invoke('get_context_menu');
    sw.setAttribute('aria-checked', String(!!enabled));
    ctxState = 'ready';
  } catch (e) {
    ctxState = 'error';
    toast(`Lecture du menu contextuel impossible : ${errorText(e)}`, 'error');
  } finally {
    sw.disabled = false;
  }
}

async function toggleContextMenu() {
  const sw = $('#set-ctx');
  if (sw.disabled) return;
  const next = sw.getAttribute('aria-checked') !== 'true';
  sw.disabled = true;
  try {
    await invoke('set_context_menu', { enabled: next });
    sw.setAttribute('aria-checked', String(next));
    ctxState = 'ready';
    toast(next ? 'Remux apparaît maintenant dans le clic droit de l\'Explorateur.' : 'Remux a été retiré du clic droit de l\'Explorateur.', 'success');
  } catch (e) {
    toast(`Modification du menu contextuel impossible : ${errorText(e)}`, 'error');
  } finally {
    sw.disabled = false;
  }
}

export function onShowSettings() {
  refreshSettings();
  renderSystemInfo();
  if (ctxState !== 'ready') loadContextMenu();
}

export function initSettings() {
  $('#set-dest-change').addEventListener('click', async () => {
    const dir = await pickFolder('Dossier de destination par défaut');
    if (dir) updateSettings({ outDir: dir });
  });
  $('#set-dest-reset').addEventListener('click', () => updateSettings({ outDir: null }));
  $('#set-keepsubs').addEventListener('click', () => updateSettings({ keepSubs: !settings.keepSubs }));
  $('#set-overwrite').addEventListener('click', () => updateSettings({ overwrite: !settings.overwrite }));
  $('#set-cpu').addEventListener('click', () => updateSettings({ cpuOnly: !settings.cpuOnly }));
  $('#set-usage').addEventListener('click', () => updateSettings({ usageStats: !settings.usageStats }));
  $('#set-ctx').addEventListener('click', toggleContextMenu);

  on('settings-changed', refreshSettings);
  on('system-info', renderSystemInfo);
  refreshSettings();
  renderSystemInfo();
}

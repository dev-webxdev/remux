// Utilitaires partagés : accès Tauri, notifications, formats français, DOM, chemins.

const TAURI = window.__TAURI__ || null;

export const isTauri = !!(TAURI && TAURI.core && typeof TAURI.core.invoke === 'function');

/* ------------------------------------------------------------------ Tauri */

export function errorText(e) {
  if (e == null) return 'Erreur inconnue';
  if (typeof e === 'string') return e;
  if (e instanceof Error) return e.message || String(e);
  if (typeof e.message === 'string') return e.message;
  try { return JSON.stringify(e); } catch { return String(e); }
}

export function invoke(cmd, args) {
  if (!isTauri) return Promise.reject(new Error('Remux doit être lancé depuis l\'application.'));
  try {
    return Promise.resolve(TAURI.core.invoke(cmd, args));
  } catch (e) {
    return Promise.reject(e);
  }
}

/** invoke() qui affiche l'erreur dans une notification et renvoie `fallback`. */
export async function tryInvoke(cmd, args, { context = '', fallback = null, silent = false } = {}) {
  try {
    return await invoke(cmd, args);
  } catch (e) {
    if (!silent) toast(context ? `${context} : ${errorText(e)}` : errorText(e), 'error');
    else console.warn(cmd, e);
    return fallback;
  }
}

/** Affiche un fichier dans l'Explorateur (erreur en notification). */
export function reveal(path) {
  if (!path) return Promise.resolve(null);
  return tryInvoke('reveal', { path }, { context: 'Impossible d\'afficher le fichier' });
}

/** Lit un événement job-progress : { pct, speed, eta } (valeurs invalides → null / 0). */
export function readProgress(p) {
  const pct = Number(p.pct);
  const speed = Number(p.speed);
  const eta = p.etaSeconds == null ? null : Number(p.etaSeconds);
  return {
    pct: Number.isFinite(pct) ? clamp(pct, 0, 100) : null,
    speed: Number.isFinite(speed) && speed > 0 ? speed : 0,
    eta: Number.isFinite(eta) && eta >= 0 ? eta : null,
  };
}

/** Normalise le résultat de start_job / start_merge. */
export function jobResult(res, fallbackOutPath, startedAt) {
  const r = res || {};
  return {
    outPath: r.outPath || fallbackOutPath || '',
    seconds: Number.isFinite(r.seconds) ? r.seconds : (performance.now() - startedAt) / 1000,
    bytes: Number.isFinite(r.bytes) ? r.bytes : null,
  };
}

export async function listen(eventName, handler) {
  if (!isTauri || !TAURI.event) return () => {};
  try {
    return await TAURI.event.listen(eventName, (e) => {
      try { handler(e); } catch (err) { console.error(`Gestionnaire ${eventName}`, err); }
    });
  } catch (e) {
    console.error(`Écoute ${eventName} impossible`, e);
    return () => {};
  }
}

export function getWindow() {
  try { return TAURI && TAURI.window ? TAURI.window.getCurrentWindow() : null; } catch { return null; }
}

export function getWebviewWindow() {
  try { return TAURI && TAURI.webviewWindow ? TAURI.webviewWindow.getCurrentWebviewWindow() : null; } catch { return null; }
}

/* ---------------------------------------------------------------- Dialogs */

export const MEDIA_EXTENSIONS = [
  'mp4', 'mkv', 'avi', 'mov', 'webm', 'wmv', 'flv', 'm4v', 'mpg', 'mpeg', 'ts', 'm2ts', 'mts', '3gp',
  'ogv', 'vob', 'divx', 'asf', 'rm', 'rmvb', 'f4v', 'mxf', 'gif', 'mp3', 'wav', 'm4a', 'flac', 'aac',
  'ogg', 'opus', 'wma', 'ac3', 'aif', 'aiff', 'mka',
];

function dialogApi() {
  if (!TAURI || !TAURI.dialog) throw new Error('Boîte de dialogue indisponible');
  return TAURI.dialog;
}

function normalizePaths(res) {
  if (!res) return [];
  const list = Array.isArray(res) ? res : [res];
  return list.map((p) => (typeof p === 'string' ? p : (p && p.path) || '')).filter(Boolean);
}

export async function pickFiles({ multiple = true, title } = {}) {
  try {
    const res = await dialogApi().open({
      multiple,
      directory: false,
      title,
      filters: [{ name: 'Vidéos et audio', extensions: MEDIA_EXTENSIONS }],
    });
    return normalizePaths(res);
  } catch (e) {
    toast(`Impossible d'ouvrir la sélection de fichiers : ${errorText(e)}`, 'error');
    return [];
  }
}

export async function pickFolder(title) {
  try {
    const res = await dialogApi().open({ directory: true, multiple: false, title });
    return normalizePaths(res)[0] || null;
  } catch (e) {
    toast(`Impossible d'ouvrir la sélection de dossier : ${errorText(e)}`, 'error');
    return null;
  }
}

export async function pickSavePath({ defaultPath, filters, title } = {}) {
  try {
    const res = await dialogApi().save({ defaultPath, filters, title });
    return normalizePaths(res)[0] || null;
  } catch (e) {
    toast(`Impossible d'ouvrir la boîte d'enregistrement : ${errorText(e)}`, 'error');
    return null;
  }
}

/* ------------------------------------------------------------------ Toast */

const TOAST_ICONS = {
  error: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 8v5M12 16v.01',
  info: 'info',
  success: 'check',
};

export function toast(message, kind = 'error', timeout) {
  const host = document.getElementById('toasts');
  if (!host) { console.log(`[${kind}]`, message); return; }
  if (kind === 'error') console.error(message);

  const el = h('div', { class: `toast toast-${kind}`, role: kind === 'error' ? 'alert' : 'status' },
    kind === 'error'
      ? icon(TOAST_ICONS.error, { size: 16, cls: 'toast-icon', raw: true })
      : icon(TOAST_ICONS[kind] || TOAST_ICONS.info, { size: 16, cls: 'toast-icon' }),
    h('span', { class: 'toast-msg', text: message }),
  );
  let timer = 0;
  const dismiss = () => {
    clearTimeout(timer);
    el.classList.add('leaving');
    setTimeout(() => el.remove(), 200);
  };
  el.append(h('button', { type: 'button', class: 'toast-close', 'aria-label': 'Fermer la notification', onclick: dismiss },
    icon('close', { size: 12 })));
  host.append(el);
  while (host.children.length > 4) host.firstElementChild.remove();
  const ms = timeout ?? (kind === 'error' ? 8000 : 4500);
  const arm = () => { timer = setTimeout(dismiss, ms); };
  el.addEventListener('mouseenter', () => clearTimeout(timer));
  el.addEventListener('mouseleave', arm);
  arm();
}

/* -------------------------------------------------------------------- DOM */

const URL_ATTRS = new Set(['href', 'src', 'action', 'formaction', 'xlink:href', 'srcdoc', 'data']);
// Espaces et caractères de contrôle ignorés par le navigateur avant le schéma.
// eslint-disable-next-line no-control-regex
const UNSAFE_URL = /^[\u0000- ]*(javascript|vbscript|data:text\/html)/i;

/**
 * Crée un élément. Les valeurs `null`, `undefined` et `false` sont ignorées :
 * pour les attributs ARIA booléens, passer des chaînes ('true' / 'false').
 */
export function h(tag, props, ...children) {
  const el = document.createElement(tag);
  if (props) {
    for (const [k, v] of Object.entries(props)) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'text') el.textContent = v;
      else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
      else if (k === 'dataset') Object.assign(el.dataset, v);
      else if (/^on/i.test(k)) {
        // Jamais d'attribut on* : seulement des fonctions, en écouteurs.
        if (typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
        else console.warn(`h() : ${k} ignoré (fonction attendue)`);
      } else if (URL_ATTRS.has(k.toLowerCase()) && UNSAFE_URL.test(String(v))) {
        console.warn(`h() : ${k} ignoré (URL non autorisée)`);
      } else if (v === true) el.setAttribute(k, '');
      else el.setAttribute(k, String(v));
    }
  }
  for (const c of children.flat(Infinity)) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

export function setText(el, text) {
  if (el && el.textContent !== text) el.textContent = text;
}

/** Champ de saisie (input, textarea, select, contenteditable). */
export function isTextField(el) {
  if (!el || !(el instanceof Element)) return false;
  return el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName);
}

/* ------------------------------------------------------------------ Icônes */

export const ICONS = {
  bolt: 'M13 2L4 14h7l-1 8 9-12h-7l1-8z',
  plus: 'M12 5v14M5 12h14',
  close: 'M18 6L6 18M6 6l12 12',
  check: 'M5 12l5 5L20 7',
  scissors: 'M6 4a3 3 0 1 0 0 6 3 3 0 0 0 0-6zM6 14a3 3 0 1 0 0 6 3 3 0 0 0 0-6zM8.6 8.6L20 20M8.6 15.4L20 4',
  folder: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
  retry: 'M20 11a8 8 0 0 0-14.3-4.9L4 8M4 4v4h4M4 13a8 8 0 0 0 14.3 4.9L20 16M20 20v-4h-4',
  up: 'M12 19V5M6 11l6-6 6 6',
  down: 'M12 5v14M6 13l6 6 6-6',
  grip: 'M9 6h.01M15 6h.01M9 12h.01M15 12h.01M9 18h.01M15 18h.01',
  info: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 11v5M12 8v.01',
  layers: 'M12 3l9 5-9 5-9-5 9-5zM3 13l9 5 9-5',
  play: 'M8 5v14l11-7z',
  pause: 'M6 5h4v14H6zM14 5h4v14h-4z',
  film: 'M4 5h16v14H4zM8 5v14M16 5v14M4 9.5h4M4 14.5h4M16 9.5h4M16 14.5h4',
  music: 'M9 18V5l11-2v13M9 18a3 3 0 1 1-6 0 3 3 0 0 1 6 0zM20 16a3 3 0 1 1-6 0 3 3 0 0 1 6 0z',
};

const SVG_NS = 'http://www.w3.org/2000/svg';

/** Icône SVG au trait (style des maquettes). `name` est une clé d'ICONS ou un chemin brut avec raw:true. */
export function icon(name, { size = 16, stroke = 1.8, fill = false, cls = '', raw = false, color } = {}) {
  const d = raw ? name : ICONS[name];
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('width', size);
  svg.setAttribute('height', size);
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  if (cls) svg.setAttribute('class', cls);
  if (fill) {
    svg.setAttribute('fill', color || 'currentColor');
  } else {
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', color || 'currentColor');
    svg.setAttribute('stroke-width', stroke);
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
  }
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', d || '');
  svg.append(path);
  return svg;
}

/* --------------------------------------------------------------- Formats */

const nfCache = new Map();
function nf(min, max) {
  const key = `${min}-${max}`;
  if (!nfCache.has(key)) nfCache.set(key, new Intl.NumberFormat('fr-FR', { minimumFractionDigits: min, maximumFractionDigits: max }));
  return nfCache.get(key);
}

/** Nombre au format français (virgule décimale). */
export function fmtNumber(x, maxDec = 1, minDec = 0) {
  if (!Number.isFinite(x)) return '–';
  return nf(minDec, maxDec).format(x);
}

/** Vitesse de conversion : « 14 » ou « 1,5 » (sans le ×). */
export const fmtSpeed = (x) => fmtNumber(x, x >= 10 ? 0 : 1);

/** 1,4 Go · 612 Mo · 8,5 Mo · 340 Ko */
export function fmtBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '–';
  const units = ['o', 'Ko', 'Mo', 'Go', 'To'];
  let v = bytes;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  let dec = 0;
  if (i >= 3) dec = v >= 100 ? 0 : 1;
  else if (i >= 1 && v < 10) dec = 1;
  return `${fmtNumber(v, dec, i >= 3 ? dec : 0)} ${units[i]}`;
}

const pad2 = (n) => String(n).padStart(2, '0');

/** 0,8 s · 38 s · 1 min 04 s · 1 h 05 min */
export function fmtDuration(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '–';
  if (sec < 9.95) return `${fmtNumber(Math.round(sec * 10) / 10, 1)} s`;
  const s = Math.round(sec);
  const hh = Math.floor(s / 3600);
  const mm = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  if (hh) return `${hh} h ${pad2(mm)} min`;
  if (mm) return `${mm} min ${pad2(ss)} s`;
  return `${ss} s`;
}

/** 00:41:18 (ou 00:41:18.250 avec ms) */
export function fmtClock(sec, withMs = false) {
  if (!Number.isFinite(sec) || sec < 0) sec = 0;
  let ms = Math.round(sec * 1000);
  const hh = Math.floor(ms / 3600000); ms -= hh * 3600000;
  const mm = Math.floor(ms / 60000); ms -= mm * 60000;
  const ss = Math.floor(ms / 1000); ms -= ss * 1000;
  const base = `${pad2(hh)}:${pad2(mm)}:${pad2(ss)}`;
  return withMs ? `${base}.${String(ms).padStart(3, '0')}` : base;
}

/** 0:00 · 25:00 · 1:42:05 */
export function fmtShortClock(sec) {
  if (!Number.isFinite(sec) || sec < 0) sec = 0;
  const s = Math.round(sec);
  const hh = Math.floor(s / 3600);
  const mm = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  return hh ? `${hh}:${pad2(mm)}:${pad2(ss)}` : `${mm}:${pad2(ss)}`;
}

/** Accepte « hh:mm:ss.mmm », « mm:ss », « ss » (virgule ou point). Renvoie NaN si invalide. */
export function parseClock(text) {
  const t = String(text || '').trim().replace(',', '.');
  if (!t) return NaN;
  const parts = t.split(':');
  if (parts.length > 3) return NaN;
  let total = 0;
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i].trim();
    const last = i === parts.length - 1;
    if (!(last ? /^\d+(\.\d+)?$/ : /^\d+$/).test(p)) return NaN;
    total = total * 60 + Number(p);
  }
  return total;
}

/** « 14 h 32 » */
export function fmtTimeOfDay(date) {
  return `${date.getHours()} h ${pad2(date.getMinutes())}`;
}

const dateFmt = new Intl.DateTimeFormat('fr-FR', { day: 'numeric', month: 'short' });
const dateFmtYear = new Intl.DateTimeFormat('fr-FR', { day: 'numeric', month: 'short', year: 'numeric' });

export function fmtDate(ts) {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '–';
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1).toDateString() === d.toDateString();
  let day;
  if (sameDay) day = 'Aujourd\'hui';
  else if (yesterday) day = 'Hier';
  else day = (d.getFullYear() === now.getFullYear() ? dateFmt : dateFmtYear).format(d);
  return `${day} · ${fmtTimeOfDay(d)}`;
}

export function plural(n, singular, pluralForm) {
  return `${n} ${n > 1 ? (pluralForm || `${singular}s`) : singular}`;
}

/* ---------------------------------------------------------------- Chemins */

export function basename(p) {
  const parts = String(p || '').split(/[\\/]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : String(p || '');
}

export function dirname(p) {
  const s = String(p || '');
  const i = Math.max(s.lastIndexOf('\\'), s.lastIndexOf('/'));
  if (i < 0) return '';
  if (i === 2 && s[1] === ':') return s.slice(0, 3); // « C:\ »
  return s.slice(0, i);
}

export function extname(p) {
  const b = basename(p);
  const i = b.lastIndexOf('.');
  return i > 0 ? b.slice(i + 1).toLowerCase() : '';
}

export function stem(p) {
  const b = basename(p);
  const i = b.lastIndexOf('.');
  return i > 0 ? b.slice(0, i) : b;
}

export function joinPath(dir, name) {
  if (!dir) return name;
  const sep = dir.includes('/') && !dir.includes('\\') ? '/' : '\\';
  return /[\\/]$/.test(dir) ? dir + name : dir + sep + name;
}

export function samePath(a, b) {
  return String(a || '').replace(/\//g, '\\').toLowerCase() === String(b || '').replace(/\//g, '\\').toLowerCase();
}

/* ------------------------------------------------------------------ Divers */

export const clamp = (v, min, max) => Math.min(max, Math.max(min, v));

export function loadJSON(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

export function saveJSON(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch (e) {
    console.warn('Sauvegarde locale impossible', e);
  }
}

/** Exécute `fn` sur chaque élément avec au plus `limit` appels simultanés. */
export async function runLimited(items, limit, fn) {
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const item = items[next++];
      try { await fn(item); } catch (e) { console.error(e); }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

let idSeq = 0;
export function newId(prefix = 'j') {
  idSeq += 1;
  return `${prefix}${Date.now().toString(36)}${idSeq.toString(36)}`;
}

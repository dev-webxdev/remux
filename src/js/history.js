// Historique des conversions terminées (session + localStorage).

import { h, $, loadJSON, saveJSON, fmtBytes, fmtDuration, fmtDate, plural, basename, extname, reveal, setText } from './util.js';
import { METHOD_BADGES } from './state.js';

const KEY = 'remux.history.v1';
const MAX_ENTRIES = 300;

const num = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);
const str = (v) => (typeof v === 'string' ? v : '');
const methodOf = (m) => (typeof m === 'string' && Object.hasOwn(METHOD_BADGES, m) ? m : null);

/** Valide chaque champ : localStorage peut contenir n'importe quoi (ancienne version, édition manuelle). */
function sanitizeEntry(e) {
  if (!e || typeof e !== 'object' || typeof e.outPath !== 'string' || !e.outPath) return null;
  return {
    outPath: e.outPath,
    name: str(e.name) || basename(e.outPath),
    srcName: str(e.srcName),
    format: str(e.format) || (extname(e.outPath) || '').toUpperCase(),
    method: methodOf(e.method),
    seconds: num(e.seconds),
    bytes: num(e.bytes),
    kind: e.kind === 'merge' ? 'merge' : 'convert',
    date: num(e.date),
  };
}

function sanitize(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.map(sanitizeEntry).filter(Boolean).slice(0, MAX_ENTRIES);
}

// Après les définitions ci-dessus (const : pas de hissage).
let entries = sanitize(loadJSON(KEY, []));

/**
 * Ajoute une conversion terminée.
 * @param {{outPath:string, srcName?:string, method?:string|null, seconds?:number, bytes?:number, kind?:'convert'|'merge'}} e
 */
export function addHistory(e) {
  const entry = sanitizeEntry({ ...e, name: null, format: null, date: Date.now() });
  if (!entry) return;
  entries.unshift(entry);
  if (entries.length > MAX_ENTRIES) entries.length = MAX_ENTRIES;
  saveJSON(KEY, entries);
  renderHistory();
}

export function clearHistory() {
  entries = [];
  saveJSON(KEY, entries);
  renderHistory();
}

export function historyCount() {
  return entries.length;
}

export function renderHistory() {
  const list = $('#history-list');
  if (!list) return;
  list.replaceChildren(...entries.map(rowFor));
  $('#history-empty').hidden = entries.length > 0;
  const clearBtn = $('#history-clear');
  if (clearBtn) clearBtn.disabled = entries.length === 0;
  const total = entries.reduce((s, e) => s + (e.bytes || 0), 0);
  setText($('#history-summary'), entries.length
    ? `${plural(entries.length, 'fichier')} · ${fmtBytes(total)} produits`
    : 'Tes conversions terminées');
}

function rowFor(e) {
  const m = methodOf(e.method) ? METHOD_BADGES[e.method] : null;
  const badge = m
    ? h('span', { class: `badge ${m.cls}`, text: m.label })
    : h('span', { class: 'badge badge-cpu', text: '–' });
  let sub = '';
  if (e.kind === 'merge') sub = e.srcName ? `Fusion de ${e.srcName}` : 'Fusion de clips';
  else if (e.srcName) sub = `depuis ${e.srcName}`;

  return h('div', { class: 'hgrid hrow', role: 'listitem' },
    h('div', { class: 'q-text' },
      h('span', { class: 'q-name', text: e.name, title: e.outPath }),
      h('span', { class: 'q-sub', text: sub })),
    h('span', { class: 'q-dst', text: e.format || '–' }),
    h('div', null, badge),
    h('span', { class: 'h-num', text: e.seconds != null ? fmtDuration(e.seconds) : '–', title: 'Temps de conversion' }),
    h('span', { class: 'h-num', text: e.bytes != null ? fmtBytes(e.bytes) : '–' }),
    h('span', { class: 'h-date', text: e.date ? fmtDate(e.date) : '–' }),
    h('div', { class: 'h-actions' },
      h('button', {
        type: 'button',
        class: 'text-btn',
        title: `Afficher ${e.name} dans l'Explorateur`,
        onclick: () => reveal(e.outPath),
      }, 'Afficher')),
  );
}

export function initHistory() {
  const btn = $('#history-clear');
  btn.addEventListener('click', () => {
    if (!entries.length) return;
    clearHistory();
  });
  renderHistory();
}

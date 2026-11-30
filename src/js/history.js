// Historique des conversions terminées (session + localStorage).

import { h, $, loadJSON, saveJSON, fmtBytes, fmtDuration, fmtDate, plural, basename, extname, tryInvoke, setText } from './util.js';
import { METHOD_BADGES } from './state.js';

const KEY = 'remux.history.v1';
const MAX_ENTRIES = 300;

let entries = sanitize(loadJSON(KEY, []));

function sanitize(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.filter((e) => e && typeof e === 'object' && typeof e.outPath === 'string').slice(0, MAX_ENTRIES);
}

/**
 * Ajoute une conversion terminée.
 * @param {{outPath:string, srcName?:string, method?:string|null, seconds?:number, bytes?:number, kind?:'convert'|'merge'}} e
 */
export function addHistory(e) {
  if (!e || !e.outPath) return;
  entries.unshift({
    outPath: e.outPath,
    name: basename(e.outPath),
    srcName: e.srcName || '',
    format: (extname(e.outPath) || '').toUpperCase(),
    method: e.method || null,
    seconds: Number.isFinite(e.seconds) ? e.seconds : null,
    bytes: Number.isFinite(e.bytes) ? e.bytes : null,
    kind: e.kind || 'convert',
    date: Date.now(),
  });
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
  const m = METHOD_BADGES[e.method];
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
    h('span', { class: 'h-date', text: fmtDate(e.date) }),
    h('div', { class: 'h-actions' },
      h('button', {
        type: 'button',
        class: 'text-btn',
        title: `Afficher ${e.name} dans l'Explorateur`,
        onclick: () => tryInvoke('reveal', { path: e.outPath }, { context: 'Impossible d\'afficher le fichier' }),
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

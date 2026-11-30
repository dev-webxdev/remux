// État partagé : réglages persistés, infos système, bus d'événements, navigation.

import { loadJSON, saveJSON, fmtBytes, extname } from './util.js';

export const FORMATS = ['mp4', 'mkv', 'avi', 'mov', 'webm', 'gif', 'mp3', 'wav', 'm4a', 'flac'];
export const FORMAT_PILLS = ['mp4', 'mkv', 'avi', 'mov', 'webm', 'gif', 'mp3', 'wav'];
export const AUDIO_FORMATS = ['mp3', 'wav', 'm4a', 'flac'];
export const PRESETS = ['all', 'small', 'max', 'share'];
export const LIMITS = [10, 25, 50, 100];

const SETTINGS_KEY = 'remux.settings.v1';

const DEFAULT_SETTINGS = {
  format: 'mp4',
  preset: 'all',
  limitMb: 25,
  keepSubs: true,
  overwrite: false,
  cpuOnly: false,
  usageStats: true,
  outDir: null,
};

function sanitize(raw) {
  const s = { ...DEFAULT_SETTINGS };
  if (!raw || typeof raw !== 'object') return s;
  if (FORMATS.includes(raw.format)) s.format = raw.format;
  if (PRESETS.includes(raw.preset)) s.preset = raw.preset;
  if (LIMITS.includes(raw.limitMb)) s.limitMb = raw.limitMb;
  for (const k of ['keepSubs', 'overwrite', 'cpuOnly', 'usageStats']) if (typeof raw[k] === 'boolean') s[k] = raw[k];
  if (typeof raw.outDir === 'string' && raw.outDir.trim()) s.outDir = raw.outDir;
  return s;
}

export const settings = sanitize(loadJSON(SETTINGS_KEY, null));

/** Modifie des réglages, les enregistre et prévient les écrans. */
export function updateSettings(patch) {
  const changed = [];
  for (const [k, v] of Object.entries(patch)) {
    if (settings[k] !== v) { settings[k] = v; changed.push(k); }
  }
  if (!changed.length) return;
  saveJSON(SETTINGS_KEY, settings);
  emit('settings-changed', changed);
}

/** Infos renvoyées par get_system_info (null tant que non chargées). */
export const system = { info: null, loaded: false };

export function gpuEncoderActive() {
  const enc = system.info && system.info.encoders;
  return !!(enc && enc.h264) && !settings.cpuOnly;
}

/* -------------------------------------------------------------- Bus */

const handlers = new Map();

export function on(evt, fn) {
  if (!handlers.has(evt)) handlers.set(evt, new Set());
  handlers.get(evt).add(fn);
  return () => handlers.get(evt).delete(fn);
}

export function emit(evt, data) {
  const set = handlers.get(evt);
  if (!set) return;
  for (const fn of Array.from(set)) {
    try { fn(data); } catch (e) { console.error(`Événement ${evt}`, e); }
  }
}

/* ------------------------------------------------------- Navigation */

/** Rempli par app.js : ui.go(nomÉcran), ui.current, ui.refreshChrome(). */
export const ui = {
  current: 'home',
  go: () => {},
  refreshChrome: () => {},
};

/* ------------------------------------------------- Infos média */

const CODEC_NAMES = {
  h264: 'H.264', hevc: 'HEVC', h265: 'HEVC', av1: 'AV1', vp9: 'VP9', vp8: 'VP8', mpeg4: 'MPEG4',
  msmpeg4v3: 'DivX 3', msmpeg4v2: 'MS-MPEG4', mpeg2video: 'MPEG-2', mpeg1video: 'MPEG-1', prores: 'ProRes',
  wmv3: 'WMV9', wmv2: 'WMV8', vc1: 'VC-1', mjpeg: 'MJPEG', theora: 'Theora', gif: 'GIF', dnxhd: 'DNxHD',
  flv1: 'FLV', h263: 'H.263', rv40: 'RealVideo', cinepak: 'Cinepak',
  aac: 'AAC', ac3: 'AC3', eac3: 'E-AC3', mp3: 'MP3', mp2: 'MP2', opus: 'Opus', vorbis: 'Vorbis', flac: 'FLAC',
  dts: 'DTS', truehd: 'TrueHD', alac: 'ALAC', wmav2: 'WMA', wmapro: 'WMA Pro', amr_nb: 'AMR',
};

export function codecLabel(codec) {
  if (!codec) return '';
  const c = String(codec).toLowerCase();
  if (CODEC_NAMES[c]) return CODEC_NAMES[c];
  if (c.startsWith('pcm_')) return 'PCM';
  return String(codec).toUpperCase();
}

export function resolutionLabel(w, h) {
  if (!w || !h) return '';
  const long = Math.max(w, h);
  const short = Math.min(w, h);
  if (long >= 3800 || short >= 2100) return '4K';
  if (long >= 2500 || short >= 1400) return '1440p';
  if (long >= 1900 || short >= 1000) return '1080p';
  if (long >= 1260 || short >= 700) return '720p';
  return `${short}p`;
}

export function channelsLabel(n) {
  if (!n) return '';
  if (n === 1) return 'mono';
  if (n === 2) return 'stéréo';
  if (n === 6) return '5.1';
  if (n === 8) return '7.1';
  return `${n} canaux`;
}

/** « AVI · MPEG4 · 720p · 1,4 Go » ou « MP3 · stéréo · 8,2 Mo » */
export function sourceLine(info, path) {
  if (!info) return '';
  const parts = [];
  const ext = extname(path || info.path || info.name || '');
  parts.push((ext || String(info.container || '').split(',')[0] || '?').toUpperCase());
  if (info.video) {
    parts.push(codecLabel(info.video.codec));
    const res = resolutionLabel(info.video.width, info.video.height);
    if (res) parts.push(res);
  } else if (info.audio) {
    parts.push(codecLabel(info.audio.codec));
    const ch = channelsLabel(info.audio.channels);
    if (ch) parts.push(ch);
  }
  if (Number.isFinite(info.sizeBytes)) parts.push(fmtBytes(info.sizeBytes));
  return parts.filter(Boolean).join(' · ');
}

export const METHOD_BADGES = {
  remux: { label: 'Remux', cls: 'badge-remux' },
  audio: { label: 'Audio seul', cls: 'badge-audio' },
  gpu: { label: 'GPU', cls: 'badge-gpu' },
  cpu: { label: 'CPU', cls: 'badge-cpu' },
};

export function encoderVendor(enc) {
  const e = String(enc || '').toLowerCase();
  if (e.includes('nvenc')) return { api: 'NVENC', vendor: 'nvidia' };
  if (e.includes('amf')) return { api: 'AMF', vendor: 'amd' };
  if (e.includes('qsv')) return { api: 'Quick Sync', vendor: 'intel' };
  if (e.endsWith('_mf')) return { api: 'Media Foundation', vendor: null };
  if (e.includes('vaapi')) return { api: 'VA-API', vendor: null };
  return { api: enc || '', vendor: null };
}

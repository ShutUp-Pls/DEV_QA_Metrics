// features/common.js — NEXO COMÚN de features/.
// Conserva intactas las secciones 2 (rutas), 3 (ServerHandles), 4 (IDB/permisos) y 5 (config.json).

import { descargarBlob } from '../components/index.js';

/* ══════════════════════════════════════════════════════════════════════
 * 2 · Utilidades y constantes genéricas de rutas
 * ══════════════════════════════════════════════════════════════════════ */

export const SKIP_DIRS = new Set([
  '.git', 'node_modules', '.venv', 'venv', '__pycache__',
  '.pytest_cache', 'dist', 'build', '.mypy_cache', '.tox', 'migrations'
]);

export const normalizeRelPath = p =>
  String(p || '').replace(/\\/g, '/').replace(/^\/+|^\.\//g, '').trim();

export function cleanInputPath(raw) {
  const s = String(raw ?? '').trim();
  if (s.length >= 2 && s[0] === s[s.length - 1] && (s[0] === '"' || s[0] === "'")) {
    return s.slice(1, -1).trim();
  }
  return s;
}

export function joinFsPath(base, name) {
  if (!base) return name;
  const sep = base.includes('\\') && !base.includes('/') ? '\\' : '/';
  return base.replace(/[\\/]+$/, '') + sep + name;
}

/* ══════════════════════════════════════════════════════════════════════
 * 3 · Adaptadores de handles locales vía server.py
 * ══════════════════════════════════════════════════════════════════════ */

export class ServerFileHandle {
  constructor(fullPath, name) {
    this.kind = 'file';
    this.fullPath = fullPath;
    this.name = name || fullPath.split(/[\\/]/).filter(Boolean).pop() || fullPath;
    this.isServerHandle = true;
  }

  async queryPermission() { return 'granted'; }
  async requestPermission() { return 'granted'; }

  async getFile() {
    const resp = await fetch(`/api/fs/read?path=${encodeURIComponent(this.fullPath)}`, { cache: 'no-store' });
    const data = await resp.json();
    if (!resp.ok || !data.ok) throw new Error(data.error || `No se pudo leer ${this.name}`);
    const content = data.content ?? '';
    return { name: this.name, text: async () => content };
  }

  async createWritable() {
    let buffer = '';
    const targetPath = this.fullPath;
    return {
      async write(chunk) {
        buffer += typeof chunk === 'string' ? chunk : String(chunk ?? '');
      },
      async close() {
        const resp = await fetch('/api/fs/write', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: targetPath, content: buffer })
        });
        const data = await resp.json();
        if (!resp.ok || !data.ok) throw new Error(data.error || 'No se pudo escribir el archivo');
      }
    };
  }
}

export class ServerDirHandle {
  constructor(fullPath, name) {
    this.kind = 'directory';
    this.fullPath = fullPath;
    this.name = name || fullPath.split(/[\\/]/).filter(Boolean).pop() || fullPath;
    this.isServerHandle = true;
  }

  async queryPermission() { return 'granted'; }
  async requestPermission() { return 'granted'; }

  async *entries() {
    const resp = await fetch(`/api/fs/list?path=${encodeURIComponent(this.fullPath)}`, { cache: 'no-store' });
    const data = await resp.json();
    if (!resp.ok || !data.ok) throw new Error(data.error || 'No se pudo listar la carpeta');
    for (const item of data.entries || []) {
      const h = item.kind === 'directory'
        ? new ServerDirHandle(item.path, item.name)
        : new ServerFileHandle(item.path, item.name);
      yield [item.name, h];
    }
  }

  async getDirectoryHandle(name, opts = {}) {
    const target = joinFsPath(this.fullPath, name);
    if (opts?.create) {
      return new ServerDirHandle(target, name);
    }
    const resp = await fetch(`/api/fs/stat?path=${encodeURIComponent(target)}&kind=directory`, { cache: 'no-store' });
    const data = await resp.json();
    if (!resp.ok || !data.ok || !data.exists) throw new Error(`No existe el directorio: ${name}`);
    return new ServerDirHandle(data.path, data.name);
  }

  async getFileHandle(name, opts = {}) {
    const target = joinFsPath(this.fullPath, name);
    if (opts?.create) {
      return new ServerFileHandle(target, name);
    }
    const resp = await fetch(`/api/fs/stat?path=${encodeURIComponent(target)}&kind=file`, { cache: 'no-store' });
    const data = await resp.json();
    if (!resp.ok || !data.ok || !data.exists) throw new Error(`No existe el archivo: ${name}`);
    return new ServerFileHandle(data.path, data.name);
  }

  async removeEntry(name) {
    const target = joinFsPath(this.fullPath, name);
    const resp = await fetch('/api/fs/delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: target })
    });
    const data = await resp.json();
    if (!resp.ok || !data.ok) throw new Error(data.error || `No se pudo eliminar: ${name}`);
  }
}

/* ══════════════════════════════════════════════════════════════════════
 * 4 · Persistencia local (IndexedDB) y permisos del navegador
 * ══════════════════════════════════════════════════════════════════════ */

export const IDB = {
  open() {
    return new Promise((res, rej) => {
      const req = indexedDB.open('qa_metricas_routes_v1', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('kv');
      req.onsuccess = () => res(req.result);
      req.onerror = () => rej(req.error);
    });
  },
  async get(key) {
    const db = await this.open();
    return new Promise((res, rej) => {
      const req = db.transaction('kv', 'readonly').objectStore('kv').get(key);
      req.onsuccess = () => res(req.result ?? null);
      req.onerror = () => rej(req.error);
    });
  },
  async set(key, val) {
    const db = await this.open();
    return new Promise((res, rej) => {
      const tx = db.transaction('kv', 'readwrite');
      tx.objectStore('kv').put(val, key);
      tx.oncomplete = () => res();
      tx.onerror = () => rej(tx.error);
    });
  },
  async del(key) {
    const db = await this.open();
    return new Promise((res, rej) => {
      const tx = db.transaction('kv', 'readwrite');
      tx.objectStore('kv').delete(key);
      tx.oncomplete = () => res();
      tx.onerror = () => rej(tx.error);
    });
  }
};

/** Verifica (y opcionalmente solicita) permiso de lectura/escritura sobre un handle. */
export async function ensurePermission(handle, ask = false) {
  if (!handle) return false;
  try {
    const opts = { mode: 'readwrite' };
    if (await handle.queryPermission(opts) === 'granted') return true;
    if (ask && await handle.requestPermission(opts) === 'granted') return true;
  } catch (_) {
    return false;
  }
  return false;
}

/* ══════════════════════════════════════════════════════════════════════
 * 5 · Configuración del proyecto (config.json): defaults, lectura y escritura
 * ══════════════════════════════════════════════════════════════════════ */

export const FALLBACK_CFG = {
  EXCLUDED_COLS: ['duracion_total'],
  SHORT: {},
  DUP_OK: 2,
  DUP_RISK: 10,
  REF_MODE: 'mediana',
  PISO: {},
  AUTO_NO_APLICA: [
    {
      id: 'sin_db',
      cuando_cero: ['consultas_db', 'tiempo_db_total_s'],
      metricas: [
        'consultas_db',
        'consultas_lectura',
        'consultas_escritura',
        'tiempo_db_total_s',
        'tiempo_db_promedio_s',
        'consulta_mas_lenta_s',
        'consultas_duplicadas'
      ],
      motivo: 'Sin acceso a la BD'
    }
  ],
  METRIC_SECTIONS: [
    {
      id: 'tiempos',
      title: 'Métricas de tiempo',
      default: true,
      metricas: [
        'duracion_setup',
        'duracion_call',
        'duracion_teardown'
      ]
    },
    {
      id: 'memoria',
      title: 'Métricas de memoria',
      metricas: [
        'memoria_peak_mb',
        'memoria_final_mb'
      ]
    },
    {
      id: 'base_datos',
      title: 'Métricas de base de datos',
      metricas: [
        'consultas_db',
        'consultas_lectura',
        'consultas_escritura',
        'tiempo_db_total_s',
        'tiempo_db_promedio_s',
        'consulta_mas_lenta_s',
        'consultas_duplicadas'
      ]
    }
  ],
  COLOR: {
    Ideal: [187, 247, 208],
    'No aceptable': [254, 202, 202],
    Saludable: [187, 247, 208],
    Aceptable: [236, 252, 203],
    'En riesgo': [254, 215, 170],
    'Crítica': [254, 202, 202],
    'Test fallando': [254, 202, 202],
    'Test omitido': [229, 231, 235],
    'Sin ejecuciones': [229, 231, 235]
  },
  SOLID: {
    Saludable: '#16a34a',
    Aceptable: '#84cc16',
    'En riesgo': '#f59e0b',
    'Crítica': '#dc2626',
    'Test fallando': '#7f1d1d',
    'Test omitido': '#9ca3af',
    'Sin ejecuciones': '#9ca3af'
  },
  METODOLOGIA: [],
  PDF_MAP: { '•': '-', '→': '->', '≥': '>=', '≤': '<=', '≠': '!=', '—': '-', '–': '-', '…': '...', '\u00a0': ' ' }
};

export let CFG = structuredClone(FALLBACK_CFG);

export function setCFG(cfg = {}) {
  const { RUTAS_DEFECTO: _ignoredRoutes, ...restCfg } = cfg || {};
  CFG = {
    ...FALLBACK_CFG,
    ...restCfg,
    REF_MODE: restCfg.REF_MODE === 'promedio' ? 'promedio' : FALLBACK_CFG.REF_MODE,
    EXCLUDED_COLS: Array.isArray(restCfg.EXCLUDED_COLS) ? restCfg.EXCLUDED_COLS : FALLBACK_CFG.EXCLUDED_COLS,
    SHORT: { ...FALLBACK_CFG.SHORT, ...(restCfg.SHORT || {}) },
    PISO: { ...FALLBACK_CFG.PISO, ...(restCfg.PISO || {}) },
    AUTO_NO_APLICA: Array.isArray(restCfg.AUTO_NO_APLICA) ? restCfg.AUTO_NO_APLICA : FALLBACK_CFG.AUTO_NO_APLICA,
    METRIC_SECTIONS: Array.isArray(restCfg.METRIC_SECTIONS) && restCfg.METRIC_SECTIONS.length
      ? restCfg.METRIC_SECTIONS
      : FALLBACK_CFG.METRIC_SECTIONS,
    COLOR: { ...FALLBACK_CFG.COLOR, ...(restCfg.COLOR || {}) },
    SOLID: { ...FALLBACK_CFG.SOLID, ...(restCfg.SOLID || {}) },
    PDF_MAP: { ...FALLBACK_CFG.PDF_MAP, ...(restCfg.PDF_MAP || {}) },
    METODOLOGIA: Array.isArray(restCfg.METODOLOGIA) ? restCfg.METODOLOGIA : FALLBACK_CFG.METODOLOGIA
  };
}

let lastConfigSnapshot = null;

/** Lee config.json desde la raíz del proyecto sin depender de src/. */
export async function readConfigJson() {
  const urls = [];
  try { urls.push(new URL('../config.json', import.meta.url).href); } catch (_) {}
  urls.push('./config.json');

  let lastErr = null;
  for (const url of [...new Set(urls)]) {
    try {
      const resp = await fetch(url, { cache: 'no-store' });
      if (!resp.ok) {
        lastErr = new Error(`HTTP ${resp.status} al cargar ${url}`);
        continue;
      }
      const data = await resp.json();
      lastConfigSnapshot = structuredClone(data);
      return { ok: true, data, url };
    } catch (e) {
      lastErr = e;
    }
  }
  return {
    ok: false,
    data: lastConfigSnapshot ? structuredClone(lastConfigSnapshot) : null,
    error: lastErr
  };
}

/** Carga config.json e hidrata `CFG` en memoria. */
export async function loadConfig() {
  const res = await readConfigJson();
  if (res.ok && res.data) {
    setCFG(res.data);
    return { ok: true, url: res.url, data: CFG };
  }
  console.warn('[config] No se pudo cargar config.json, usando valores por defecto:', res.error);
  return { ok: false, error: res.error, data: CFG };
}

/**
 * Escribe un objeto completo en config.json: vía server.py, mediante FileHandle
 * guardado en IndexedDB, con selector de archivos o descarga de respaldo.
 * @returns {Promise<{ mode: 'direct'|'saved'|'aborted'|'download', handle: any }>}
 */
export async function writeConfigJson(cfgData, { configFileHandle = null } = {}) {
  const jsonText = JSON.stringify(cfgData, null, 2) + '\n';
  lastConfigSnapshot = structuredClone(cfgData);

  // 1) Guardado directo vía server.py
  try {
    const resp = await fetch('/api/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: jsonText
    });
    if (resp.ok) {
      const data = await resp.json();
      if (data.ok) return { mode: 'direct', handle: configFileHandle };
    }
  } catch (_) { /* servidor local no activo; usar respaldo del navegador */ }

  // 2) Handle conocido de config.json
  let handle = configFileHandle;
  if (!handle) {
    try { handle = await IDB.get('configFile'); } catch (_) {}
  }
  if (handle && await ensurePermission(handle, true)) {
    const w = await handle.createWritable();
    await w.write(jsonText);
    await w.close();
    return { mode: 'direct', handle };
  }

  // 3) Selector de guardado del navegador
  if ('showSaveFilePicker' in window) {
    try {
      const picked = await window.showSaveFilePicker({
        suggestedName: 'config.json',
        types: [{ description: 'Configuración JSON', accept: { 'application/json': ['.json'] } }]
      });
      const w = await picked.createWritable();
      await w.write(jsonText);
      await w.close();
      try { await IDB.set('configFile', picked); } catch (_) {}
      return { mode: 'saved', handle: picked };
    } catch (e) {
      if (e.name === 'AbortError') return { mode: 'aborted', handle };
    }
  }

  // 4) Respaldo por descarga
  const blob = new Blob([jsonText], { type: 'application/json;charset=utf-8' });
  descargarBlob(blob, 'config.json');
  return { mode: 'download', handle };
}

/**
 * Lee el config.json actual, aplica una transformación parcial sin perder el resto
 * de las secciones, persiste el resultado y sincroniza `CFG`.
 */
export async function updateConfigJson(updater, opts = {}) {
  const readRes = await readConfigJson();
  const base = readRes.data || structuredClone(CFG);
  const next = typeof updater === 'function' ? updater(structuredClone(base)) : { ...base, ...updater };
  const writeRes = await writeConfigJson(next, opts);
  if (writeRes.mode !== 'aborted') setCFG(next);
  return { ...writeRes, config: next };
}

/* ══════════════════════════════════════════════════════════════════════
 * 6 · Constantes y utilidades puras propias del proyecto QA
 * ══════════════════════════════════════════════════════════════════════ */

export const DUP = 'consultas_duplicadas';
export const ABSOLUTE = new Set([DUP]);

export const label = c => CFG.SHORT[c] || c.replace(/_/g, ' ');
export const piso = c => CFG.PISO[c] || 0;
export const estadoDe = s => (s >= 80 ? 'Saludable' : s >= 60 ? 'Aceptable' : s >= 40 ? 'En riesgo' : 'Crítica');

export const isSkip = r => String(r?.resultado_final || '').trim().toUpperCase() === 'SKIPPED';
export const isPass = r => String(r?.resultado_final || '').trim().toUpperCase() === 'PASSED';
export const isFail = r => !isSkip(r) && !isPass(r);
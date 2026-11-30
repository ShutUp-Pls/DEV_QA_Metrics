// src/core.js — base del runtime: configuración, estado, persistencia y acceso a archivos.
//
// CAPA: aplicación (src/). Es la raíz del grafo de dependencias: no importa
// ningún otro módulo, por lo que cualquier capa superior puede consumirlo.
//
//   components/, charts/, runner/  ──► (nada: los componentes son autónomos)
//   js/app.js                      ──► componentes (composición y API pública)
//   src/core.js                    ──► (nada: es la base)
//   src/domain.js                  ──► src/core.js
//   src/{views,editor,export}.js   ──► src/* + js/app.js
//   src/app.js                     ──► src/* + js/app.js  (coordina, no implementa)
//
// La pila es estricta: components/ → js/app.js → src/. Cada capa solo conoce
// la de abajo: los componentes no importan nada, js/app.js los mezcla y expone,
// y src/ solo importa de js/app.js (y de sus propios módulos).
//
// En core.js vive SOLO lo que no depende de una pantalla: ni plantillas, ni
// estilos, ni lógica de dominio. Si una función necesita saber cómo se ve o
// cómo se comporta una pantalla, no pertenece aquí.

export const FALLBACK_CFG = {
  RUTAS_DEFECTO: { proyecto: '' },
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
  CFG = {
    ...FALLBACK_CFG,
    ...cfg,
    REF_MODE: cfg.REF_MODE === 'promedio' ? 'promedio' : FALLBACK_CFG.REF_MODE,
    RUTAS_DEFECTO: { ...FALLBACK_CFG.RUTAS_DEFECTO, ...(cfg.RUTAS_DEFECTO || {}) },
    EXCLUDED_COLS: Array.isArray(cfg.EXCLUDED_COLS) ? cfg.EXCLUDED_COLS : FALLBACK_CFG.EXCLUDED_COLS,
    SHORT: { ...FALLBACK_CFG.SHORT, ...(cfg.SHORT || {}) },
    PISO: { ...FALLBACK_CFG.PISO, ...(cfg.PISO || {}) },
    AUTO_NO_APLICA: Array.isArray(cfg.AUTO_NO_APLICA) ? cfg.AUTO_NO_APLICA : FALLBACK_CFG.AUTO_NO_APLICA,
    METRIC_SECTIONS: Array.isArray(cfg.METRIC_SECTIONS) && cfg.METRIC_SECTIONS.length
      ? cfg.METRIC_SECTIONS
      : FALLBACK_CFG.METRIC_SECTIONS,
    COLOR: { ...FALLBACK_CFG.COLOR, ...(cfg.COLOR || {}) },
    SOLID: { ...FALLBACK_CFG.SOLID, ...(cfg.SOLID || {}) },
    PDF_MAP: { ...FALLBACK_CFG.PDF_MAP, ...(cfg.PDF_MAP || {}) },
    METODOLOGIA: Array.isArray(cfg.METODOLOGIA) ? cfg.METODOLOGIA : FALLBACK_CFG.METODOLOGIA
  };
}

/** Carga config.json probando rutas relativas al módulo y a la raíz del sitio. */
export async function loadConfig() {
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
      setCFG(await resp.json());
      return { ok: true, url };
    } catch (e) {
      lastErr = e;
    }
  }
  console.warn('[config] No se pudo cargar config.json, usando valores por defecto:', lastErr);
  return { ok: false, error: lastErr };
}

/* ══════════════════════════════════════════════════════════════════════
 * 2 · Estado global
 * ══════════════════════════════════════════════════════════════════════ */

export const state = {
  // Carpeta raíz conectada, ruta explícita, bloqueo y handle de config.json.
  project: {
    dirHandle: null,
    fullPath: '',
    locked: false,
    configFileHandle: null,
    pendingHandle: null
  },
  // Pares x-us-yy detectados y par activo.
  pairs: {
    map: new Map(),
    activeKey: ''
  },
  // Resultado del análisis del CSV (el "informe" en memoria).
  report: {
    data: null
  },
  // Documentación .md del par activo.
  md: {
    docs: {},
    usTitle: '',
    usStory: '',
    raw: '',
    savedRaw: '',
    fileName: '',
    dirty: false,
    ruta: ''
  },
  // Registro canónico de tests y ACs del par activo (metadatos protegidos al guardar).
  registry: {
    usTitle: '',
    usStory: '',
    ruta: '',
    acs: new Map(),
    tests: new Map()
  },
  // Estado de la interfaz: pestaña activa, selección, ediciones y plegado de tablas.
  ui: {
    tab: 'resumen',
    refMode: 'mediana',
    docViewMode: 'vista',
    expandedTests: new Set(),
    heatmapTableState: { sections: {}, inactive: {} },
    detailTableState: { sections: {}, inactive: {} },
    noteOpen: false,
    docField: null,
    diag: null,
    chartEditCols: new Set(),
    sessionAjustes: new Map(),
    testIdx: 0
  },
  // Editor de código: archivos abiertos, vista activa, rango de la función y diff.
  editor: {
    mode: 'full',
    diff: false,
    range: null,
    offset: 0,
    files: new Map(),
    activeKey: null,
    resolution: null
  },
  // Editor directo de documentación .md (panel izquierdo).
  mdEditor: {
    mode: 'full',
    diff: false,
    range: null,
    offset: 0
  }
};

/* ══════════════════════════════════════════════════════════════════════
 * 3 · Constantes de dominio
 * ══════════════════════════════════════════════════════════════════════ */

export const PAIR_RE = /^([a-z0-9]+-us-\d+)\.(csv|md)$/i;
export const DUP = 'consultas_duplicadas';
export const ABSOLUTE = new Set([DUP]);
export const SMALL_MARGIN = { top: 5, bottom: 5, left: 8, right: 8 };
export const SKIP_DIRS = new Set(['.git','node_modules','.venv','venv','__pycache__','.pytest_cache','dist','build','.mypy_cache','.tox','migrations']);

/* ══════════════════════════════════════════════════════════════════════
 * 4 · Utilidades puras
 * ══════════════════════════════════════════════════════════════════════ */

export const $ = id => document.getElementById(id);
export const label = c => CFG.SHORT[c] || c.replace(/_/g, ' ');
export const piso  = c => CFG.PISO[c] || 0;
export const median = a => { const s = [...a].sort((x,y)=>x-y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m-1]+s[m])/2; };
export const mean = a => a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0;
export const clamp = (x,a,b) => Math.max(a, Math.min(b, x));
export const approxEq = (a, b) => a != null && b != null && Math.abs(a - b) <= Math.max(1e-9, Math.abs(b) * 1e-6);
export const estadoDe = s => s>=80?'Saludable':s>=60?'Aceptable':s>=40?'En riesgo':'Crítica';
export const rgb = c => `rgb(${(c||[229,231,235]).join(',')})`;
export const escapeHtml = s => String(s??'').replace(/[&<>"']/g, m => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[m]));
export const escapeRegExp = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export const fmt = v => v==null?'-':v===0?'0':Math.abs(v)<0.0001?v.toExponential(1):String(Number(v.toPrecision(3)));

export const defaultRouteName = () => {
  const d = CFG.RUTAS_DEFECTO || {};
  return (d.proyecto || d.pares || '').trim();
};

export const cleanInputPath = raw => {
  const s = String(raw ?? '').trim();
  if (s.length >= 2 && s[0] === s[s.length - 1] && (s[0] === '"' || s[0] === "'")) {
    return s.slice(1, -1).trim();
  }
  return s;
};

export const isSkip = r => String(r?.resultado_final||'').trim().toUpperCase()==='SKIPPED';
export const isPass = r => String(r?.resultado_final||'').trim().toUpperCase()==='PASSED';
export const isFail = r => !isSkip(r) && !isPass(r);

export const normalizeLineEndings = s => String(s ?? '').replace(/\r\n?/g, '\n');

export const normalizeRelPath = p =>
  String(p || '').replace(/\\/g, '/').replace(/^\/+|^\.\//g, '').trim();

export const stripParamSuffix = s =>
  String(s || '').replace(/\[.*\]$/, '').trim();

/* ══════════════════════════════════════════════════════════════════════
 * 5 · Persistencia local (IndexedDB)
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
 * 6 · Adaptador de handles locales vía server.py (rutas explícitas)
 * ══════════════════════════════════════════════════════════════════════ */

function joinFsPath(base, name) {
  if (!base) return name;
  const sep = base.includes('\\') && !base.includes('/') ? '\\' : '/';
  return base.replace(/[\\/]+$/, '') + sep + name;
}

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
}

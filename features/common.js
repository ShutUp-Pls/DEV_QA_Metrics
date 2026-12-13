// features/common.js — NEXO COMÚN de features/.
// Conserva intactas las secciones 2 (rutas), 3 (ServerHandles), 4 (permisos) y 5 (config.json).

import { scoreColor } from '../components/index.js';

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
 * 4 · Permisos sobre handles
 * ══════════════════════════════════════════════════════════════════════ */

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
  EXCLUDED_COLS: [],
  SHORT: {},
  DUP_OK: 2,
  DUP_RISK: 10,
  REF_MODE: 'mediana',
  FALLO_UMBRAL: 0.5,
  TOPE_SALUD_FALLANDO: 39,
  OMITIR_AUTO: true,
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
        'duracion_ejecucion',
        'duracion_verificacion'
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
    FALLO_UMBRAL: typeof restCfg.FALLO_UMBRAL === 'number' && restCfg.FALLO_UMBRAL >= 0 && restCfg.FALLO_UMBRAL < 1
      ? restCfg.FALLO_UMBRAL
      : FALLBACK_CFG.FALLO_UMBRAL,
    TOPE_SALUD_FALLANDO: typeof restCfg.TOPE_SALUD_FALLANDO === 'number' && restCfg.TOPE_SALUD_FALLANDO >= 0 && restCfg.TOPE_SALUD_FALLANDO <= 100
      ? restCfg.TOPE_SALUD_FALLANDO
      : FALLBACK_CFG.TOPE_SALUD_FALLANDO,
    OMITIR_AUTO: restCfg.OMITIR_AUTO !== false,
    EXCLUDED_COLS: Array.isArray(restCfg.EXCLUDED_COLS) ? restCfg.EXCLUDED_COLS : FALLBACK_CFG.EXCLUDED_COLS,
    SHORT: { ...FALLBACK_CFG.SHORT, ...(restCfg.SHORT || {}) },
    PISO: { ...FALLBACK_CFG.PISO, ...(restCfg.PISO || {}) },
    AUTO_NO_APLICA: Array.isArray(restCfg.AUTO_NO_APLICA) ? restCfg.AUTO_NO_APLICA : FALLBACK_CFG.AUTO_NO_APLICA,
    METRIC_SECTIONS: Array.isArray(restCfg.METRIC_SECTIONS) && restCfg.METRIC_SECTIONS.length
      ? restCfg.METRIC_SECTIONS
      : FALLBACK_CFG.METRIC_SECTIONS,
    PDF_MAP: { ...FALLBACK_CFG.PDF_MAP, ...(restCfg.PDF_MAP || {}) },
    METODOLOGIA: Array.isArray(restCfg.METODOLOGIA) ? restCfg.METODOLOGIA : FALLBACK_CFG.METODOLOGIA
  };
}

let lastConfigSnapshot = null;

/** Lee config.json desde la raíz del proyecto sin depender de src/. */
export async function readConfigJson() {
  const url = new URL('../config.json', import.meta.url).href;
  try {
    const resp = await fetch(url, { cache: 'no-store' });
    if (!resp.ok) throw new Error(`HTTP ${resp.status} al cargar ${url}`);
    const data = await resp.json();
    lastConfigSnapshot = structuredClone(data);
    return { ok: true, data, url };
  } catch (e) {
    return {
      ok: false,
      data: lastConfigSnapshot ? structuredClone(lastConfigSnapshot) : null,
      error: e
    };
  }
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

/** Escribe un objeto completo en config.json vía server.py. */
export async function writeConfigJson(cfgData) {
  const jsonText = JSON.stringify(cfgData, null, 2) + '\n';
  try {
    const resp = await fetch('/api/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: jsonText
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || !data.ok) {
      return { ok: false, mode: 'error', error: data.error || `HTTP ${resp.status} al guardar config.json` };
    }
    lastConfigSnapshot = structuredClone(cfgData);
    return { ok: true, mode: 'direct' };
  } catch (e) {
    return { ok: false, mode: 'error', error: e?.message || 'No se pudo conectar con server.py para guardar config.json.' };
  }
}

/**
 * Lee el config.json actual, aplica una transformación parcial sin perder el resto
 * de las secciones, persiste el resultado y sincroniza `CFG`.
 */
export async function updateConfigJson(updater) {
  const readRes = await readConfigJson();
  const base = readRes.data || structuredClone(CFG);
  const next = typeof updater === 'function' ? updater(structuredClone(base)) : { ...base, ...updater };
  const writeRes = await writeConfigJson(next);
  if (writeRes.ok) setCFG(next);
  return { ...writeRes, config: next };
}

/* ══════════════════════════════════════════════════════════════════════
 * 6 · Constantes y utilidades puras propias del proyecto QA
 * ══════════════════════════════════════════════════════════════════════ */

export const DUP = 'consultas_duplicadas';
export const ABSOLUTE = new Set([DUP]);

export const label = c => CFG.SHORT[c] || c.replace(/_/g, ' ');
export const piso = c => CFG.PISO[c] || 0;
export const isSkip = r => String(r?.resultado_final || '').trim().toUpperCase() === 'SKIPPED';
export const isPass = r => String(r?.resultado_final || '').trim().toUpperCase() === 'PASSED';
export const isFail = r => !isSkip(r) && !isPass(r);

/** ¿La métrica se muestra en gris? (test sin ejecuciones, omitido o métrica no aplicable). */
export const metricaOculta = (t, m) => Boolean(m.ignored || t.unexecuted || (t.skipping && !m.abs));

/** Resultado del test en el último commit (desenlace de pytest, no una etiqueta de salud). */
export const resultadoTest = t =>
  t?.unexecuted ? 'Sin ejecuciones' : t?.skipping ? 'Omitido' : t?.failing ? 'Fallando' : 'Exitoso';

/** Ciclo de vida que la herramienta deduce del historial de cada test (se documenta en el panel de administración). */
export const CICLO_VIDA = Object.freeze([
  Object.freeze({ value: 'Nunca falló', regla: 'Ningún commit fallido: todo su historial cuenta como "después" del punto de solución.' }),
  Object.freeze({ value: 'Sin resolver', regla: 'Falló y nunca volvió a pasar: todo su historial cuenta como "antes".' }),
  Object.freeze({ value: 'Resuelto', regla: 'Falló y después pasó. El punto de solución es el primer commit PASSED posterior a un fallo.' }),
  Object.freeze({ value: 'Regresión (volvió a fallar)', regla: 'Ya había pasado tras fallar y el último commit vuelve a fallar.' }),
  Object.freeze({ value: 'Omitido', regla: 'En el último commit la mayoría de las repeticiones fue SKIPPED. Los commits omitidos no cuentan como fallo ni como solución.' }),
  Object.freeze({ value: 'Sin ejecuciones', regla: 'Existe en el .md o el .py pero no tiene filas en el .csv.' })
]);

/** Resultado del test en el último commit (desenlace de pytest). */
export const RESULTADOS_TEST = Object.freeze([
  Object.freeze({ value: 'Exitoso', regla: 'El último commit no falla ni se omite.' }),
  Object.freeze({ value: 'Fallando', regla: 'En el último commit falló más del umbral de repeticiones. Limita la salud del test.' }),
  Object.freeze({ value: 'Omitido', regla: 'En el último commit se omitió más del umbral de repeticiones. No entra en la salud global.' }),
  Object.freeze({ value: 'Sin ejecuciones', regla: 'Sin filas en el .csv. Se muestra en gris y no entra en ningún cálculo.' })
]);

/** Color de fondo para celdas sin salud evaluable (omitidos, sin ejecuciones, no aplica). */
export const COLOR_SIN_DATOS = Object.freeze(scoreColor(null));

/**
 * Color de una salud 0-100: verde especial en 100, rojo especial en 0 y, de 99 a 1,
 * degradado continuo de verde a rojo pasando por amarillo en 50 (sin intervalos ni etiquetas).
 */
export function colorSalud(score, { solid = false } = {}) {
  return scoreColor(score, { min: 0, max: 100, solid });
}

/** Color de la salud de un test (gris si está omitido o sin ejecuciones). */
export const colorTest = (t, opts) =>
  colorSalud(t && !t.skipping && !t.unexecuted ? t.score : null, opts);

/** Color de la salud de una métrica de un test (gris si está oculta). */
export const colorMetrica = (t, m, opts) =>
  colorSalud(m && !metricaOculta(t, m) ? m.score : null, opts);

/* ══════════════════════════════════════════════════════════════════════
 * 7 · Etiqueta y observación QA (campos del caso de prueba en el .md)
 *     La etiqueta es una de QA_PRIORIDADES; "Omitido" además marca el test con skip en el .py.
 * ══════════════════════════════════════════════════════════════════════ */

/** Columna heredada del .csv: ya no se lee ni se escribe, solo se tolera en el esquema de CSV antiguos. */
export const QA_OBS_COLUMN = 'qa_observacion';

/** Etiqueta que, además de registrarse en el .md, añade la marca skip al código del test. */
export const QA_ETIQUETA_OMITIDO = 'Omitido';

export const QA_PRIORIDADES = Object.freeze([
  Object.freeze({ value: 'Crítica', rank: 0, tone: 'danger', color: [254, 202, 202] }),
  Object.freeze({ value: 'Alta', rank: 1, tone: 'warn', color: [254, 215, 170] }),
  Object.freeze({ value: 'Media', rank: 2, tone: 'info', color: [219, 234, 254] }),
  Object.freeze({ value: 'Baja', rank: 3, tone: 'neutral', color: [229, 231, 235] }),
  Object.freeze({ value: QA_ETIQUETA_OMITIDO, rank: 4, tone: 'neutral', color: [209, 213, 219] })
]);

const normObsKey = s => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toLowerCase();

/** ¿La etiqueta indicada es "Omitido" (sin importar mayúsculas ni tildes)? */
export const esEtiquetaOmitida = raw => normObsKey(raw) === normObsKey(QA_ETIQUETA_OMITIDO);

/** Información de presentación de una prioridad (acepta mayúsculas y tildes en cualquier forma). */
export function prioridadQaInfo(raw) {
  const txt = String(raw ?? '').trim();
  if (!txt) return { value: 'Sin prioridad', rank: 98, tone: 'neutral', color: [229, 231, 235] };
  const key = normObsKey(txt);
  const hit = QA_PRIORIDADES.find(p => normObsKey(p.value) === key);
  return hit ? { ...hit } : { value: txt, rank: 99, tone: 'neutral', color: [229, 231, 235] };
}

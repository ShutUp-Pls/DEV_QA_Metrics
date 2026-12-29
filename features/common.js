// features/common.js — NEXO COMÚN de features/.
// Conserva intactas las secciones 2 (rutas), 3 (ServerHandles), 4 (permisos) y 5 (config.json).

import { fmt, scoreColor } from '../components/index.js';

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
 * 5 · Configuración (config.json + config.local.json): defaults, lectura y escritura.
 *     server.py los une al leer y, al guardar, deja en config.local.json (fuera de git) lo propio del equipo.
 * ══════════════════════════════════════════════════════════════════════ */

export const FALLBACK_CFG = {
  SHORT: {},
  // Unidad y significado físico por métrica: { unidad, mide }. Sin definir, la unidad sale del nombre de la columna
  UNIDADES: {},
  DUP_OK: 2,
  DUP_RISK: 10,
  REF_MODE: 'mediana',
  // Al terminar una corrida sin errores en la consola pytest se vuelven a leer los datos del proyecto
  ACTUALIZAR_AL_TERMINAR: true,
  PISO: {},
  // Piso de la tolerancia de ruido por métrica (la estimada desde la serie nunca baja de aquí)
  TOLERANCIA_MIN: {},
  // 'relativa': el límite de 0 puntos es el objetivo + una fracción de él (ESCALA_RELATIVA);
  // 'historica': el límite de 0 puntos es el máximo histórico exitoso.
  ESCALA_SALUD: 'relativa',
  ESCALA_RELATIVA: { default: 0.5 },
  // Commits exitosos seguidos que debe mantenerse una bajada para fijar un mínimo especial (y un escalón para informarse)
  MIN_ESPECIAL_PERSISTENCIA: 2,
  // Con menos commits exitosos que estos, el informe avisa que el objetivo de un test aún no se asentó (0 = sin aviso)
  OBJETIVO_MIN_COMMITS: 5,
  // Aviso cuando las consultas se multiplican o dividen por este factor o más entre dos commits exitosos (0 = sin aviso)
  AVISO_SALTO_CONSULTAS: 3,
  ETIQUETAS: [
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
    },
    {
      id: 'sin_implementacion',
      excluye_test: true,
      resalta_fila: 'gris',
      corto: 'S/IMPL',
      badge: 'Sin implementación',
      motivo: 'Funcionalidad no implementada en el proyecto'
    },
    {
      id: 'posible_falso_positivo',
      excluye_test: true,
      resalta_fila: 'amarillo',
      corto: 'P/FP',
      badge: 'Posible falso positivo',
      motivo: 'El análisis QA no pudo descartar que su resultado o su salud sea un falso positivo: el test sale de la salud de la historia y de la global hasta resolverlo. El motivo va en las Notas del caso.'
    },
    {
      id: 'omitido',
      omite_test: true,
      marca_skip: true,
      motivo: 'Omitido por el QA: sale de la salud y se marca con @pytest.mark.skip'
    },
    {
      id: 'ajuste_salud',
      dinamica: 'ajuste_salud',
      motivo: 'Corrige la salud de una métrica penalizada o favorecida injustamente: <metrica>:sum_N la sube un N % de lo que le falta para 100 y <metrica>:res_N la baja un N % de lo que tiene. El motivo va en las Notas del caso.'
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
    SHORT: { ...FALLBACK_CFG.SHORT, ...(restCfg.SHORT || {}) },
    UNIDADES: { ...FALLBACK_CFG.UNIDADES, ...(restCfg.UNIDADES || {}) },
    PISO: { ...FALLBACK_CFG.PISO, ...(restCfg.PISO || {}) },
    TOLERANCIA_MIN: { ...FALLBACK_CFG.TOLERANCIA_MIN, ...(restCfg.TOLERANCIA_MIN || {}) },
    ESCALA_SALUD: restCfg.ESCALA_SALUD === 'historica' ? 'historica' : FALLBACK_CFG.ESCALA_SALUD,
    ESCALA_RELATIVA: { ...FALLBACK_CFG.ESCALA_RELATIVA, ...(restCfg.ESCALA_RELATIVA || {}) },
    ETIQUETAS: Array.isArray(restCfg.ETIQUETAS) ? restCfg.ETIQUETAS : FALLBACK_CFG.ETIQUETAS,
    METRIC_SECTIONS: Array.isArray(restCfg.METRIC_SECTIONS) && restCfg.METRIC_SECTIONS.length
      ? restCfg.METRIC_SECTIONS
      : FALLBACK_CFG.METRIC_SECTIONS,
    PDF_MAP: { ...FALLBACK_CFG.PDF_MAP, ...(restCfg.PDF_MAP || {}) },
    METODOLOGIA: Array.isArray(restCfg.METODOLOGIA) ? restCfg.METODOLOGIA : FALLBACK_CFG.METODOLOGIA
  };
}

let lastConfigSnapshot = null;

/** Lee la configuración ya unida (config.json + config.local.json) vía server.py. */
export async function readConfigJson() {
  const url = '/api/config';
  try {
    const resp = await fetch(url, { cache: 'no-store' });
    if (resp.status === 404) throw new Error('server.py es de una versión anterior: reinícialo');
    const body = await resp.json().catch(() => ({}));
    if (!resp.ok || !body.config) throw new Error(body.error || `HTTP ${resp.status} al leer la configuración`);
    const data = body.config;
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

/** Carga la configuración e hidrata `CFG` en memoria. */
export async function loadConfig() {
  const res = await readConfigJson();
  if (res.ok && res.data) {
    setCFG(res.data);
    return { ok: true, url: res.url, data: CFG };
  }
  console.warn('[config] No se pudo cargar la configuración, usando valores por defecto:', res.error);
  return { ok: false, error: res.error, data: CFG };
}

/** Guarda la configuración completa vía server.py, que la reparte entre los dos archivos. */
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
      return { ok: false, mode: 'error', error: data.error || `HTTP ${resp.status} al guardar la configuración` };
    }
    lastConfigSnapshot = structuredClone(cfgData);
    return { ok: true, mode: 'direct' };
  } catch (e) {
    return { ok: false, mode: 'error', error: e?.message || 'No se pudo conectar con server.py para guardar la configuración.' };
  }
}

/**
 * Lee la configuración actual, aplica una transformación parcial sin perder el resto
 * de las secciones, persiste el resultado y sincroniza `CFG`. Si no se puede leer, no
 * guarda nada: escribir sobre los valores por defecto borraría las demás secciones.
 */
export async function updateConfigJson(updater) {
  const readRes = await readConfigJson();
  if (!readRes.ok) {
    return { ok: false, mode: 'error', error: `No se pudo leer la configuración: ${readRes.error?.message || readRes.error}`, config: CFG };
  }
  const base = readRes.data;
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

/** Unidad de los valores de una métrica ('' si no se conoce): la de UNIDADES o, si falta, la que dice su nombre. */
export const unidad = c => CFG.UNIDADES[c]?.unidad
  ?? (/_mb$/i.test(c) ? 'MB' : /_ms$/i.test(c) ? 'ms' : /^(?:duracion|tiempo)_|_s$/i.test(c) ? 's' : /^consultas_/i.test(c) ? 'consultas' : '');

/** Qué mide una métrica, en una frase ('' si UNIDADES no lo dice). */
export const mide = c => CFG.UNIDADES[c]?.mide || '';

/** Nombre corto con su unidad: "Ejecución (s)", "Duplicadas (abs., consultas)". */
export const labelU = c => {
  const [l, u] = [label(c), unidad(c)];
  return !u ? l : l.endsWith(')') ? `${l.slice(0, -1)}, ${u})` : `${l} (${u})`;
};

/** Valor de una métrica con su unidad: "0.0123 s". */
export const fmtU = (v, c) => (v == null || !Number.isFinite(v) || !unidad(c) ? fmt(v) : `${fmt(v)} ${unidad(c)}`);
export const isSkip = r => String(r?.resultado_final || '').trim().toUpperCase() === 'SKIPPED';
export const isPass = r => String(r?.resultado_final || '').trim().toUpperCase() === 'PASSED';
export const isFail = r => !isSkip(r) && !isPass(r);

/** ¿La métrica se muestra en gris? (test sin ejecuciones, omitido, excluido por etiqueta o métrica no aplicable). */
export const metricaOculta = (t, m) => Boolean(m.ignored || t.unexecuted || t.excluded || (t.skipping && !m.abs));



/** Color de fondo para celdas sin salud evaluable (omitidos, sin ejecuciones, no aplica). */
export const COLOR_SIN_DATOS = Object.freeze(scoreColor(null));

/**
 * Color de una salud 0-100: verde especial en 100, rojo especial en 0 y, de 99 a 1,
 * degradado continuo de verde a rojo pasando por amarillo en 50 (sin intervalos ni etiquetas).
 */
export function colorSalud(score, { solid = false } = {}) {
  return scoreColor(score, { min: 0, max: 100, solid });
}

/** Color de la salud de un test (gris si está omitido, excluido por etiqueta o sin ejecuciones). */
export const colorTest = (t, opts) =>
  colorSalud(t && !t.skipping && !t.unexecuted && !t.excluded ? t.score : null, opts);

/** Color de la salud de una métrica de un test (gris si está oculta). */
export const colorMetrica = (t, m, opts) =>
  colorSalud(m && !metricaOculta(t, m) ? m.score : null, opts);

/* ══════════════════════════════════════════════════════════════════════
 * 7 · Etiqueta y observación QA (campos del caso de prueba en el .md)
 *     La etiqueta es una de QA_PRIORIDADES. Omitir un test es la etiqueta del sistema `omitido`.
 * ══════════════════════════════════════════════════════════════════════ */

/** Columna heredada del .csv: ya no se lee ni se escribe, solo se tolera en el esquema de CSV antiguos. */
export const QA_OBS_COLUMN = 'qa_observacion';

/**
 * Valor heredado del campo Etiqueta QA: "Omitido" ya no es una prioridad sino la etiqueta del
 * sistema `omitido`. Solo se reconoce para migrar los casos que aún lo tengan en ese campo.
 */
export const QA_ETIQUETA_OMITIDO = 'Omitido';

export const QA_PRIORIDADES = Object.freeze([
  Object.freeze({ value: 'Crítica', rank: 0, tone: 'danger', color: [254, 202, 202] }),
  Object.freeze({ value: 'Alta', rank: 1, tone: 'warn', color: [254, 215, 170] }),
  Object.freeze({ value: 'Media', rank: 2, tone: 'info', color: [219, 234, 254] }),
  Object.freeze({ value: 'Baja', rank: 3, tone: 'neutral', color: [204, 251, 241] }),
  Object.freeze({ value: 'Sano', rank: 4, tone: 'ok', color: [187, 247, 208] })
]);

const normObsKey = s => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toLowerCase();

/** ¿El valor heredado del campo Etiqueta QA es "Omitido" (sin importar mayúsculas ni tildes)? */
export const esEtiquetaOmitida = raw => normObsKey(raw) === normObsKey(QA_ETIQUETA_OMITIDO);

/** Información de presentación de una prioridad (acepta mayúsculas y tildes en cualquier forma). */
export function prioridadQaInfo(raw) {
  const txt = String(raw ?? '').trim();
  if (!txt) return { value: 'Sin prioridad', rank: 98, tone: 'neutral', color: [229, 231, 235] };
  const key = normObsKey(txt);
  const hit = QA_PRIORIDADES.find(p => normObsKey(p.value) === key);
  return hit ? { ...hit } : { value: txt, rank: 99, tone: 'neutral', color: [229, 231, 235] };
}

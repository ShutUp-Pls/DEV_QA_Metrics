// src/domain.js — base de src/: estado compartido, motor de salud de métricas
// y modelo de documentación .md (sin DOM).
//
// CAPA: aplicación (src/). No toca el DOM ni conoce los componentes visuales.
// Es la base del grafo interno de src/:
//
//   src/domain.js    ──► components/index.js (utilidades puras), features/index.js (config/constantes QA)
//   src/workspace.js ──► src/domain.js
//   src/views.js     ──► src/{domain,workspace}.js
//   src/export.js    ──► src/{domain,views}.js
//   src/app.js       ──► src/{domain,workspace,views,export}.js

import {
  median, mean, clamp, approxEq, escapeRegExp, fmt
} from '../components/index.js';
import {
  CFG, label, piso, DUP, ABSOLUTE, estadoDe, isFail, isSkip, normalizeRelPath
} from '../features/index.js';

/* ══════════════════════════════════════════════════════════════════════
 * 0 · Estado compartido de la aplicación en src/
 * ══════════════════════════════════════════════════════════════════════ */

export const state = {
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
  // Estado global de navegación/análisis de la aplicación.
  ui: {
    tab: 'resumen',
    refMode: 'mediana',
    sessionAjustes: new Map(),
    testIdx: 0
  }
};

/* ══════════════════════════════════════════════════════════════════════
 * 1 · Motor de salud de métricas
 * ══════════════════════════════════════════════════════════════════════ */

const minMax = a => a.length ? { min: Math.min(...a), max: Math.max(...a) } : { min: null, max: null };
const normRefMode = m => (m === 'promedio' ? 'promedio' : 'mediana');

/**
 * Métrica absoluta (no evoluciona): sólo cuenta y umbrales fijos.
 * Se usa para las consultas duplicadas, que no entran en la salud del test.
 */
function absMetric(vals, preVals, postVals, col, ok, refMode = state.ui.refMode) {
  const n = vals.length, v = vals[n - 1];
  const passVals = ok ? vals.filter((_, k) => ok[k]) : vals;
  const okLim = CFG.DUP_OK;
  const riskLim = CFG.DUP_RISK;
  const score = v <= okLim ? 100 : v <= riskLim ? 50 : 0;
  const estado = v <= okLim ? 'Ideal' : v <= riskLim ? 'En riesgo' : 'No aceptable';
  return {
    v,
    hMin: passVals.length ? Math.min(...passVals) : null,
    hMax: passVals.length ? Math.max(...passVals) : Math.max(...vals),
    passMed: passVals.length ? median(passVals) : null,
    passAvg: passVals.length ? mean(passVals) : null,
    refMode: normRefMode(refMode),
    refVal: null,
    minEspecial: null,
    target: null,
    targetKind: null,
    ok: okLim,
    risk: riskLim,
    pre: minMax(preVals),
    post: minMax(postVals),
    delta: null,
    score,
    estado,
    ref: 'absoluta',
    vals,
    hasPost: false,
    band: { min: 0, max: 0 },
    abs: true,
    custom: null,
    isCustom: false,
    customReason: '',
    auto: { ok: okLim, risk: riskLim, score, estado }
  };
}

/**
 * Métrica evolutiva basada en 3 puntos sobre commits exitosos:
 *  - Mínimo y máximo histórico (hMin, hMax) en commits donde el test pasó.
 *  - Referencia elegida (mediana por defecto, o promedio) sobre esos commits.
 *  - Mínimo especial: si tras haber alcanzado/superado la referencia la métrica
 *    logró bajar por debajo de ella sin fallar, ese mínimo se vuelve el objetivo
 *    de 100 puntos; en caso contrario el objetivo es la referencia.
 */
function scoreMetric(vals, preVals, postVals, col, ok, refMode = state.ui.refMode) {
  const mode = normRefMode(refMode);
  const v = vals.at(-1);
  const passVals = ok ? vals.filter((_, k) => ok[k]) : vals;
  const fl = piso(col);

  if (!passVals.length) {
    return {
      v,
      hMin: null,
      hMax: null,
      passMed: null,
      passAvg: null,
      refMode: mode,
      refVal: null,
      minEspecial: null,
      target: null,
      targetKind: null,
      pre: minMax(preVals),
      post: minMax(postVals),
      delta: null,
      score: 0,
      estado: estadoDe(0),
      ref: mode,
      vals,
      hasPost: false,
      band: { min: 0, max: 0 },
      abs: false,
      custom: null,
      isCustom: false,
      customReason: '',
      auto: {
        hMin: null, hMax: null, target: null, targetKind: null,
        score: 0, estado: estadoDe(0), delta: null, band: { min: 0, max: 0 }
      }
    };
  }

  const hMin = Math.min(...passVals);
  const hMax = Math.max(...passVals);
  const passMed = median(passVals);
  const passAvg = mean(passVals);
  const refVal = mode === 'promedio' ? passAvg : passMed;

  // Detectar si hubo disminución real por debajo de la referencia tras haberla alcanzado
  let reachedRef = false;
  let minEspecial = null;
  for (const y of passVals) {
    if (y >= refVal) {
      reachedRef = true;
    } else if (reachedRef && (refVal - y) > fl) {
      if (minEspecial === null || y < minEspecial) minEspecial = y;
    }
  }

  const target = minEspecial !== null ? minEspecial : refVal;
  const targetKind = minEspecial !== null ? 'min_especial' : mode;

  let score;
  if (v <= target + fl) {
    score = 100;
  } else if (hMax - target <= fl) {
    score = 0;
  } else {
    score = Math.round(clamp(100 * (hMax - v) / (hMax - target), 0, 100));
  }

  const delta = target !== 0
    ? ((v - target) / Math.abs(target)) * 100
    : (v > fl ? Infinity : 0);

  return {
    v,
    hMin,
    hMax,
    passMed,
    passAvg,
    refMode: mode,
    refVal,
    minEspecial,
    target,
    targetKind,
    pre: minMax(preVals),
    post: minMax(postVals),
    delta,
    score,
    estado: estadoDe(score),
    ref: targetKind,
    vals,
    hasPost: false,
    band: { min: target, max: hMax },
    abs: false,
    custom: null,
    isCustom: false,
    customReason: '',
    auto: {
      hMin, hMax, target, targetKind,
      score, estado: estadoDe(score), delta, band: { min: target, max: hMax }
    }
  };
}

/** Métrica vacía para tests recién añadidos en .md/.py que aún no tienen ejecuciones en el CSV. */
function unexecutedMetric(col, refMode = state.ui.refMode) {
  const mode = normRefMode(refMode);
  const abs = ABSOLUTE.has(col);
  const okLim = CFG.DUP_OK;
  const riskLim = CFG.DUP_RISK;
  return {
    v: null,
    hMin: null,
    hMax: null,
    passMed: null,
    passAvg: null,
    refMode: mode,
    refVal: null,
    minEspecial: null,
    target: null,
    targetKind: null,
    ok: okLim,
    risk: riskLim,
    pre: { min: null, max: null },
    post: { min: null, max: null },
    delta: null,
    score: 0,
    estado: 'Sin ejecuciones',
    ref: abs ? 'absoluta' : mode,
    vals: [],
    hasPost: false,
    band: { min: 0, max: 0 },
    abs,
    custom: null,
    isCustom: false,
    customReason: '',
    auto: abs
      ? { ok: okLim, risk: riskLim, score: 0, estado: 'Sin ejecuciones' }
      : {
          hMin: null, hMax: null, target: null, targetKind: null,
          score: 0, estado: 'Sin ejecuciones', delta: null, band: { min: 0, max: 0 }
        }
  };
}

/**
 * Recalcula los puntajes en memoria al cambiar entre mediana y promedio
 * sin necesidad de volver a leer ni parsear el CSV.
 */
export function recalcularPuntuaciones(R = state.report.data, refMode = state.ui.refMode) {
  if (!R) return;
  const mode = normRefMode(refMode);
  R.refMode = mode;
  for (const t of R.tests) {
    if (t.unexecuted) {
      for (const c of R.cols) t.metrics[c].refMode = mode;
      continue;
    }
    const okMask = t.states.map(s => s === 'pass');
    for (const c of R.cols) {
      if (ABSOLUTE.has(c)) {
        t.metrics[c].refMode = mode;
        continue;
      }
      const prev = t.metrics[c];
      const next = scoreMetric(prev.vals, [], [], c, okMask, mode);
      next.pre = prev.pre;
      next.post = prev.post;
      t.metrics[c] = next;
    }
  }
  aplicarAlcanceMetricas(R);
}

/**
 * Analiza las filas del CSV y devuelve el informe completo.
 * También incorpora tests documentados en `state.md.docs` que aún no tienen
 * registros en el CSV (marcados con `unexecuted: true`).
 * @param {object[]} rows filas ya parseadas con `dynamicTyping`.
 */
export function analyze(rows, refMode = state.ui.refMode) {
  const mode = normRefMode(refMode);
  const excluded = new Set(CFG.EXCLUDED_COLS || []);
  const validRows = (rows || []).filter(r => r.git_version != null && String(r.git_version).trim() !== '');
  const sampleRow = validRows[0] || {};
  let cols = Object.keys(sampleRow).filter(
    k => k !== 'git_version'
      && !excluded.has(k)
      && !/(^|_)id$/i.test(k)
      && validRows.some(r => typeof r[k] === 'number' && Number.isFinite(r[k]))
  );
  if (!cols.length) {
    cols = [...new Set((CFG.METRIC_SECTIONS || []).flatMap(s => s.metricas || []))]
      .filter(c => !excluded.has(c));
  }

  const cm = new Map();
  validRows.forEach(r => {
    const hash = String(r.git_version).trim();
    const f = String(r.fecha_ejecucion), c = cm.get(hash);
    if (!c || f < c.fecha) cm.set(hash, { hash, fecha: f });
  });
  const commits = [...cm.values()];
  const idx = new Map(commits.map((c, i) => [c.hash, i]));
  const bt = new Map();
  validRows.forEach(r => {
    const hash = String(r.git_version).trim();
    if (!r.nombre_caso_prueba) return;
    const t = bt.get(r.nombre_caso_prueba) || new Map();
    bt.set(r.nombre_caso_prueba, t);
    const i = idx.get(hash), e = t.get(i) || { i, reps: [] };
    e.reps.push(r);
    t.set(i, e);
  });

  const last = commits.length - 1, tests = [];
  for (const name of [...bt.keys()].sort()) {
    const ent = [...bt.get(name).values()].sort((a, b) => a.i - b.i).map(e => {
      const failCount = e.reps.filter(isFail).length, skipCount = e.reps.filter(isSkip).length;
      const vals = Object.fromEntries(cols.map(c => [c, median(e.reps.map(r => +r[c] || 0))]));
      const em = {};
      e.reps.filter(isFail).forEach(r => { const m = String(r.mensaje_error || '').trim(); if (m) em[m] = (em[m] || 0) + 1; });
      const ems = Object.entries(em).sort((a, b) => b[1] - a[1]);
      const sample = e.reps.at(-1) || {};
      return {
        i: e.i,
        failed: failCount / e.reps.length > 0.5,
        skipped: skipCount / e.reps.length > 0.5,
        vals, nf: failCount, ns: skipCount, nr: e.reps.length,
        err: ems[0]?.[0] || '', errN: ems.length,
        rutaCompleta: String(sample.ruta_completa || '').trim(),
        moduloArchivo: String(sample.modulo_archivo || '').trim(),
        marcadores: String(sample.marcadores || '').trim()
      };
    });

    let seen = false, fixPos = -1;
    ent.forEach((e, k) => { if (e.failed) seen = true; else if (!e.skipped && seen && fixPos < 0) fixPos = k; });
    const util = e => !e.failed && !e.skipped;
    const pre = (fixPos >= 0 ? ent.slice(0, fixPos) : (seen ? ent : [])).filter(util);
    const post = (fixPos >= 0 ? ent.slice(fixPos) : (seen ? [] : ent)).filter(util);
    const lastE = ent.at(-1), failing = lastE.failed, skipping = lastE.skipped;
    const fase = skipping ? 'Omitido' : !seen ? 'Nunca falló' : fixPos < 0 ? 'Sin resolver' : failing ? 'Regresión (volvió a fallar)' : 'Resuelto';
    const okMask = ent.map(util);
    const metrics = Object.fromEntries(cols.map(c => [
      c,
      (ABSOLUTE.has(c) ? absMetric : scoreMetric)(
        ent.map(e => e.vals[c]),
        pre.map(e => e.vals[c]),
        post.map(e => e.vals[c]),
        c,
        okMask,
        mode
      )
    ]));
    const rutaParts = lastE.rutaCompleta ? lastE.rutaCompleta.split('::') : [];
    const filePath = (rutaParts[0] || lastE.moduloArchivo || '').replace(/\\/g, '/').trim();
    const nodeFunc = String((rutaParts.length > 1 ? rutaParts.at(-1) : name) || name).replace(/\[.*\]$/, '').trim();

    tests.push({
      name, fase, failing, skipping, unexecuted: false,
      errMsg: failing ? lastE.err : '', errRatio: `${lastE.nf}/${lastE.nr}`, errDistinct: lastE.errN,
      absent: last >= 0 ? lastE.i !== last : false, score: 100, estado: 'Saludable',
      fixCommit: fixPos >= 0 ? commits[ent[fixPos].i] : null, nCommits: ent.length, metrics,
      dup: 0, xs: ent.map(e => e.i),
      states: ent.map(e => e.failed ? 'fail' : e.skipped ? 'skip' : 'pass'),
      fixK: fixPos >= 0 ? fixPos : null, rutaCompleta: lastE.rutaCompleta, filePath, nodeFunc,
      moduloArchivo: lastE.moduloArchivo, marcadores: lastE.marcadores
    });
  }

  // Incorporar casos declarados en el .md (con firma) que aún no tienen ejecuciones en el CSV
  const presentNames = new Set(tests.map(t => t.name.replace(/\[.*\]$/, '').toLowerCase()));
  const presentIds = new Set(tests.map(t => mdInfoDe(t)?.id).filter(Boolean));
  for (const [id, doc] of Object.entries(state.md.docs || {})) {
    const firma = String(doc?.firmaImpl || '').replace(/\[.*\]$/, '').trim();
    if (!firma) continue;
    if (presentNames.has(firma.toLowerCase()) || presentIds.has(id)) continue;
    presentNames.add(firma.toLowerCase());
    presentIds.add(id);

    const filePath = (doc.rutaImpl || state.md.ruta || '').replace(/\\/g, '/').trim();
    const moduloArchivo = filePath ? filePath.split('/').pop() : '';
    const metrics = Object.fromEntries(cols.map(c => [c, unexecutedMetric(c, mode)]));
    tests.push({
      name: firma,
      fase: 'Sin ejecuciones',
      failing: false,
      skipping: false,
      unexecuted: true,
      errMsg: '',
      errRatio: '0/0',
      errDistinct: 0,
      absent: commits.length > 0,
      score: 0,
      estado: 'Sin ejecuciones',
      fixCommit: null,
      nCommits: 0,
      metrics,
      dup: 0,
      xs: [],
      states: [],
      fixK: null,
      rutaCompleta: filePath ? `${filePath}::${firma}` : firma,
      filePath,
      nodeFunc: firma,
      moduloArchivo,
      marcadores: ''
    });
  }

  tests.sort((a, b) => a.name.localeCompare(b.name));

  const R = {
    cols, commits, last: last >= 0 ? commits[last] : null, tests, global: 0, estadoGlobal: '',
    refMode: mode,
    failing: tests.filter(t => t.failing).length,
    skipping: tests.filter(t => t.skipping && !t.unexecuted).length,
    dupTests: 0,
    perCommit: commits.map((_, i) => {
      let n = 0, f = 0, s = 0;
      tests.forEach(t => {
        const k = t.xs.indexOf(i);
        if (k >= 0) { n++; if (t.states[k] === 'fail') f++; else if (t.states[k] === 'skip') s++; }
      });
      return { n, f, s };
    })
  };
  aplicarAlcanceMetricas(R);
  return R;
}

/* ══════════════════════════════════════════════════════════════════════
 * 1b · Alcance de métricas por test (sección "Métricas (No aplicables)" del .md)
 * ══════════════════════════════════════════════════════════════════════ */

/** Normaliza un nombre de métrica para comparar: minúsculas, sin tildes ni separadores. */
const normMetrica = s => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9*]+/g, '');

const SEP_RE = /^(.*?)\s*(?::|—|–|\s-\s)\s*([\s\S]*)$/;

/**
 * Formato común de las secciones por métrica ("Métricas (No aplicables)" y "Diagnóstico"):
 * una línea por entrada, `[!]identificador[: texto]`. El prefijo `!` (solo en sección 5)
 * fuerza que la métrica aplique aunque coincida con una regla automática.
 * El identificador es la columna del CSV, su nombre corto o un patrón con `*`.
 */
export function parseEntradasMetrica(texto) {
  return String(texto || '')
    .split('\n')
    .map(l => l.replace(/^\s*(?:[-*•]\s+)/, '').trim())
    .filter(Boolean)
    .map(l => {
      const m = l.match(SEP_RE);
      const rawPatron = (m ? m[1] : l).replace(/`/g, '').trim();
      const forceApply = rawPatron.startsWith('!');
      const patron = forceApply ? rawPatron.slice(1).trim() : rawPatron;
      return { patron, motivo: (m ? m[2] : '').trim(), forceApply };
    })
    .filter(x => x.patron && !/^(ninguna?|n\/a|-)\.?$/i.test(x.patron));
}

/** Columnas del CSV a las que apunta un patrón (columna exacta, nombre corto o comodín `*`). */
function columnasDePatron(patron, cols) {
  const p = normMetrica(patron);
  if (!p) return [];
  const re = p.includes('*') ? new RegExp('^' + p.split('*').map(escapeRegExp).join('.*') + '$') : null;
  return cols.filter(c => {
    const names = [normMetrica(c), normMetrica(label(c))];
    return re ? names.some(n => re.test(n)) : names.includes(p);
  });
}

/** Map(columna → texto) de una sección (ignora overrides `!`). Una entrada exacta gana sobre un comodín. */
function resolverEntradas(texto, cols) {
  const out = new Map(), rank = new Map();
  for (const { patron, motivo, forceApply } of parseEntradasMetrica(texto)) {
    if (forceApply) continue;
    const r = patron.includes('*') ? 1 : 2;
    for (const c of columnasDePatron(patron, cols)) {
      if (!out.has(c) || r > rank.get(c) || (r === rank.get(c) && motivo)) { out.set(c, motivo); rank.set(c, r); }
    }
  }
  return out;
}

/** Resuelve la sección 5 separando exclusiones manuales y overrides positivos (`!`). */
function resolverAlcanceManual(texto, cols) {
  const ignored = new Map();
  const forced = new Set();
  const rank = new Map();

  for (const { patron, motivo, forceApply } of parseEntradasMetrica(texto)) {
    const r = patron.includes('*') ? 1 : 2;
    for (const c of columnasDePatron(patron, cols)) {
      const prevRank = rank.get(c) ?? 0;
      if (r < prevRank) continue;
      if (r === prevRank && !forceApply && ignored.has(c) && !motivo) continue;
      rank.set(c, r);
      if (forceApply) {
        ignored.delete(c);
        forced.add(c);
      } else {
        forced.delete(c);
        ignored.set(c, motivo);
      }
    }
  }
  return { ignored, forced };
}

/**
 * Detecta métricas no aplicables automáticamente a partir de CFG.AUTO_NO_APLICA.
 * Exige al menos un commit exitoso (PASSED) y que las columnas clave sean 0 en todos ellos.
 */
export function metricasAutoNoAplicablesDe(t, cols) {
  const out = new Map();
  const reglas = Array.isArray(CFG.AUTO_NO_APLICA) ? CFG.AUTO_NO_APLICA : [];
  if (!t || !reglas.length) return out;

  const passIdx = [];
  (t.states || []).forEach((s, k) => { if (s === 'pass') passIdx.push(k); });
  if (!passIdx.length) return out;

  for (const regla of reglas) {
    const checkCols = (regla?.cuando_cero || []).filter(c => cols.includes(c) && t.metrics?.[c]);
    if (!checkCols.length) continue;

    const todasCero = checkCols.every(c => {
      const vals = t.metrics[c].vals || [];
      return passIdx.every(k => Number(vals[k]) === 0);
    });
    if (!todasCero) continue;

    const motivo = String(regla.motivo || 'No aplica').trim();
    for (const pat of (regla.metricas || [])) {
      for (const c of columnasDePatron(pat, cols)) {
        if (!out.has(c)) out.set(c, motivo);
      }
    }
  }
  return out;
}

/**
 * Agrupa las columnas del informe según CFG.METRIC_SECTIONS.
 * Cualquier métrica nueva no declarada cae automáticamente en la sección por defecto.
 */
export function agruparColumnasPorSeccion(cols = []) {
  const defs = Array.isArray(CFG.METRIC_SECTIONS) && CFG.METRIC_SECTIONS.length
    ? CFG.METRIC_SECTIONS
    : [{ id: 'generales', title: 'Métricas generales', default: true, metricas: [] }];

  const assigned = new Set();
  const sections = defs.map(def => {
    const picked = [];
    for (const pat of (def.metricas || [])) {
      for (const c of columnasDePatron(pat, cols)) {
        if (!assigned.has(c)) {
          assigned.add(c);
          picked.push(c);
        }
      }
    }
    return {
      id: def.id || 'generales',
      title: def.title || 'Métricas',
      isDefault: Boolean(def.default),
      cols: picked
    };
  });

  const targetDefault = sections.find(s => s.isDefault) || sections[0];
  for (const c of cols) {
    if (!assigned.has(c)) {
      assigned.add(c);
      targetDefault.cols.push(c);
    }
  }

  return sections
    .filter(s => s.cols.length > 0)
    .map(({ id, title, cols: cList }) => ({ id, title, cols: cList }));
}

/** Métricas declaradas manualmente como no aplicables en el .md: Map(columna → motivo). */
export const metricasIgnoradasManualDe = (t, cols) =>
  resolverAlcanceManual(mdInfoDe(t)?.data?.metricas, cols).ignored;

/** Métricas forzadas manualmente a aplicar (`!`) en el .md: Set(columna). */
export const metricasForzadasDe = (t, cols) =>
  resolverAlcanceManual(mdInfoDe(t)?.data?.metricas, cols).forced;

/** Diagnóstico escrito en el .md para cada métrica del test: Map(columna → detalle). */
export const diagnosticosDe = (t, cols) => resolverEntradas(mdInfoDe(t)?.data?.diagnostico, cols);

const serializarEntradas = es => es.map(e => {
  const p = e.forceApply ? `!${e.patron}` : e.patron;
  return e.motivo ? `${p}: ${e.motivo}` : p;
}).join('\n');

/** Texto de una sección normalizado (una entrada por línea, sin "Ninguna."). */
export const normalizarEntradas = texto => serializarEntradas(parseEntradasMetrica(texto));

const AJUSTE_KEY_ALIASES = {
  obj: 'target', objetivo: 'target', target: 'target',
  max: 'max', maximo: 'max', hmax: 'max',
  min: 'min', minimo: 'min', hmin: 'min',
  ok: 'ok', ideal: 'ok',
  risk: 'risk', riesgo: 'risk'
};

const AJUSTE_SERIAL_ORDER = [
  ['target', 'obj'],
  ['max', 'max'],
  ['min', 'min'],
  ['ok', 'ok'],
  ['risk', 'risk']
];

const fmtParamMd = n => (n === 0 ? '0' : String(Number(n)));
const cleanReasonMd = s => String(s ?? '').replace(/\s*\n\s*/g, ' ').replace(/\|/g, '/').trim();

/**
 * Parsea la sección "7. Ajustes de gráficos (Parámetros manuales)".
 * Formato por línea:
 *   metrica: obj=0.25, max=0.8 | descripción opcional
 */
export function parseAjustesMetrica(texto) {
  const out = [];
  for (const rawLine of String(texto || '').split('\n')) {
    const line = rawLine.replace(/^\s*(?:[-*•]\s+)/, '').trim();
    if (!line) continue;
    const m = line.match(SEP_RE);
    if (!m) continue;
    const patron = m[1].replace(/`/g, '').trim();
    if (!patron || /^(ninguna?|n\/a|-)\.?$/i.test(patron)) continue;

    const rest = m[2].trim();
    const pipeIdx = rest.indexOf('|');
    const paramsPart = (pipeIdx >= 0 ? rest.slice(0, pipeIdx) : rest).trim();
    const reason = pipeIdx >= 0 ? rest.slice(pipeIdx + 1).trim() : '';

    const params = {};
    for (const token of paramsPart.split(/[,;]+/)) {
      const kv = token.trim().match(/^([a-zA-ZáéíóúÁÉÍÓÚ_]+)\s*=\s*([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)$/);
      if (!kv) continue;
      const key = AJUSTE_KEY_ALIASES[normMetrica(kv[1])];
      const val = Number(kv[2]);
      if (key && Number.isFinite(val)) params[key] = val;
    }

    if (Object.keys(params).length) {
      out.push({ patron, params, reason });
    }
  }
  return out;
}

function formatAjusteEntry({ patron, params, reason }) {
  const parts = [];
  for (const [k, mdKey] of AJUSTE_SERIAL_ORDER) {
    if (params?.[k] != null && Number.isFinite(params[k])) {
      parts.push(`${mdKey}=${fmtParamMd(params[k])}`);
    }
  }
  if (!parts.length) return '';
  const r = cleanReasonMd(reason);
  return r ? `${patron}: ${parts.join(', ')} | ${r}` : `${patron}: ${parts.join(', ')}`;
}

const serializarAjustes = es => es.map(formatAjusteEntry).filter(Boolean).join('\n');

/** Texto normalizado de la sección 7 (vacío si no hay ajustes). */
export const normalizarAjustes = texto => serializarAjustes(parseAjustesMetrica(texto));

/** Ajustes manuales vigentes para un test: Map(columna → { target?, max?, min?, ok?, risk?, reason }). */
export function ajustesDe(t, cols) {
  const out = new Map();
  const rank = new Map();
  const info = mdInfoDe(t);

  if (info?.data?.ajustes) {
    for (const { patron, params, reason } of parseAjustesMetrica(info.data.ajustes)) {
      const r = patron.includes('*') ? 1 : 2;
      for (const c of columnasDePatron(patron, cols)) {
        if (!out.has(c) || r >= rank.get(c)) {
          out.set(c, { ...params, reason });
          rank.set(c, r);
        }
      }
    }
  } else if (!info && t?.name) {
    for (const c of cols) {
      const sess = state.ui.sessionAjustes.get(`${t.name}::${c}`);
      if (sess) out.set(c, { ...sess });
    }
  }
  return out;
}

/** Aplica (de forma idempotente) ajustes manuales sobre una métrica a partir de `m.auto`. */
function aplicarAjusteSobreMetrica(m, col, ov) {
  if (m.abs) {
    const base = m.auto || { ok: CFG.DUP_OK, risk: CFG.DUP_RISK, score: m.score, estado: m.estado };
    const hasOk = ov?.ok != null && Number.isFinite(ov.ok);
    const hasRisk = ov?.risk != null && Number.isFinite(ov.risk);
    const okLim = hasOk ? ov.ok : base.ok;
    const riskLim = hasRisk ? ov.risk : base.risk;

    m.ok = okLim;
    m.risk = riskLim;
    m.score = m.v <= okLim ? 100 : m.v <= riskLim ? 50 : 0;
    m.estado = m.v <= okLim ? 'Ideal' : m.v <= riskLim ? 'En riesgo' : 'No aceptable';
    m.isCustom = hasOk || hasRisk;
    m.custom = m.isCustom ? { ...(hasOk ? { ok: okLim } : {}), ...(hasRisk ? { risk: riskLim } : {}) } : null;
    m.customReason = m.isCustom ? (ov?.reason || '') : '';
    return;
  }

  const base = m.auto;
  if (!base) return;

  const hasTarget = ov?.target != null && Number.isFinite(ov.target);
  const hasMax = ov?.max != null && Number.isFinite(ov.max);
  const hasMin = ov?.min != null && Number.isFinite(ov.min);

  const target = hasTarget ? ov.target : base.target;
  const hMax = hasMax ? ov.max : base.hMax;
  const hMin = hasMin ? ov.min : base.hMin;
  const targetKind = hasTarget ? 'manual' : base.targetKind;

  m.target = target;
  m.hMax = hMax;
  m.hMin = hMin;
  m.targetKind = targetKind;
  m.ref = targetKind || m.refMode;
  m.band = { min: target ?? 0, max: hMax ?? 0 };
  m.isCustom = hasTarget || hasMax || hasMin;
  m.custom = m.isCustom
    ? {
        ...(hasTarget ? { target } : {}),
        ...(hasMax ? { max: hMax } : {}),
        ...(hasMin ? { min: hMin } : {})
      }
    : null;
  m.customReason = m.isCustom ? (ov?.reason || '') : '';

  if (!m.isCustom) {
    m.score = base.score;
    m.estado = base.estado;
    m.delta = base.delta;
    return;
  }

  const fl = piso(col);
  let score;
  if (target === null || hMax === null) {
    score = 0;
  } else if (m.v <= target + fl) {
    score = 100;
  } else if (hMax - target <= fl) {
    score = 0;
  } else {
    score = Math.round(clamp(100 * (hMax - m.v) / (hMax - target), 0, 100));
  }

  m.score = score;
  m.estado = estadoDe(score);
  m.delta = target == null
    ? null
    : target !== 0
      ? ((m.v - target) / Math.abs(target)) * 100
      : (m.v > fl ? Infinity : 0);
}

/**
 * Devuelve el texto de la sección 7 tras fijar (`ajuste` = { params, reason })
 * o eliminar (`ajuste` = null) el ajuste de una métrica.
 */
export function editarAjusteMetrica(seccion, cols, col, ajuste = null) {
  const hasParams = Boolean(
    ajuste?.params && Object.values(ajuste.params).some(v => v != null && Number.isFinite(v))
  );
  const nextObj = hasParams ? { params: ajuste.params, reason: cleanReasonMd(ajuste.reason) } : null;

  const nuevas = [];
  let colocada = false;
  for (const e of parseAjustesMetrica(seccion)) {
    const cubiertas = columnasDePatron(e.patron, cols);
    if (!cubiertas.includes(col)) {
      nuevas.push(e);
      continue;
    }
    if (cubiertas.length === 1 && nextObj && !colocada) {
      nuevas.push({ patron: e.patron, ...nextObj });
      colocada = true;
      continue;
    }
    for (const c of cubiertas) {
      if (c !== col) nuevas.push({ patron: c, params: e.params, reason: e.reason });
    }
  }
  if (nextObj && !colocada) {
    nuevas.push({ patron: col, ...nextObj });
  }
  return serializarAjustes(nuevas);
}

/**
 * Devuelve el texto de la sección tras fijar (`texto` = string) o quitar (`texto` = null) la
 * entrada de una métrica. Con `{ forceApply: true }` escribe `!columna` para anular una regla
 * automática. Si la métrica estaba cubierta por un comodín, se despliega en una línea por columna.
 */
export function editarEntradaMetrica(seccion, cols, col, texto = null, { forceApply = false } = {}) {
  const nuevas = [];
  let colocada = false;
  for (const e of parseEntradasMetrica(seccion)) {
    const cubiertas = columnasDePatron(e.patron, cols);
    if (!cubiertas.includes(col)) { nuevas.push(e); continue; }
    if (cubiertas.length === 1 && texto !== null && !colocada) {
      nuevas.push({ patron: e.patron, motivo: texto, forceApply });
      colocada = true;
      continue;
    }
    for (const c of cubiertas) {
      if (c !== col) nuevas.push({ patron: c, motivo: e.motivo, forceApply: e.forceApply });
    }
  }
  if (texto !== null && !colocada) {
    nuevas.push({ patron: col, motivo: texto, forceApply });
  }
  return serializarEntradas(nuevas);
}

/**
 * (Re)calcula lo que depende de qué métricas aplican a cada test: combina reglas automáticas
 * (CFG.AUTO_NO_APLICA) con exclusiones/overrides del .md, actualiza salud, estado y duplicadas.
 */
export function aplicarAlcanceMetricas(R = state.report.data) {
  if (!R) return;
  for (const t of R.tests) {
    const { ignored: manualIgn, forced } = resolverAlcanceManual(mdInfoDe(t)?.data?.metricas, R.cols);
    const autoIgn = metricasAutoNoAplicablesDe(t, R.cols);
    const ign = new Map();
    for (const c of R.cols) {
      if (manualIgn.has(c)) ign.set(c, manualIgn.get(c));
      else if (autoIgn.has(c) && !forced.has(c)) ign.set(c, autoIgn.get(c));
    }
    const dg = diagnosticosDe(t, R.cols);
    const aj = ajustesDe(t, R.cols);
    t.ignored = ign;
    for (const c of R.cols) {
      if (!t.unexecuted) {
        aplicarAjusteSobreMetrica(t.metrics[c], c, aj.get(c) || null);
      }
      const isManual = manualIgn.has(c);
      const isAuto = !isManual && autoIgn.has(c) && !forced.has(c);
      t.metrics[c].ignored = isManual || isAuto;
      t.metrics[c].ignoredAuto = isAuto;
      t.metrics[c].autoCandidate = autoIgn.has(c);
      t.metrics[c].forcedApply = autoIgn.has(c) && forced.has(c);
      t.metrics[c].ignoredReason = isManual ? manualIgn.get(c) : (isAuto ? autoIgn.get(c) : '');
      t.metrics[c].diag = dg.get(c) || '';
    }
    if (t.unexecuted) {
      t.score = 0;
      t.estado = 'Sin ejecuciones';
      t.dup = 0;
      continue;
    }
    const sc = R.cols.filter(c => !ABSOLUTE.has(c) && !ign.has(c));
    let score = sc.length ? Math.round(sc.reduce((s, c) => s + t.metrics[c].score, 0) / sc.length) : 100;
    if (t.failing) score = Math.min(score, 39);
    t.score = score;
    t.estado = t.skipping ? 'Test omitido' : t.failing ? 'Test fallando' : estadoDe(score);
    t.dup = (!ign.has(DUP) && t.metrics[DUP]?.v) || 0;
  }
  const evaluados = R.tests.filter(t => !t.skipping && !t.unexecuted);
  R.global = evaluados.length ? Math.round(evaluados.reduce((s, t) => s + t.score, 0) / evaluados.length) : 0;
  R.estadoGlobal = evaluados.length ? estadoDe(R.global) : 'Sin ejecuciones';
  R.dupTests = R.tests.filter(t => !t.unexecuted && t.dup > (t.metrics[DUP]?.ok ?? CFG.DUP_OK)).length;
}

/**
 * Construye un informe acotado a un subconjunto de tests bajo exactamente la misma
 * lógica de agregación que el informe completo, sin mutar `R`.
 */
export function filtrarInformePorTests(R, indices = null, mode = 'all') {
  if (!R) return null;
  if (mode === 'all' || !Array.isArray(indices)) {
    return {
      ...R,
      scope: {
        mode: 'all',
        totalTests: R.tests.length,
        selectedCount: R.tests.length,
        testName: ''
      }
    };
  }

  const validIdx = [...new Set(indices)]
    .filter(i => Number.isInteger(i) && i >= 0 && i < R.tests.length)
    .sort((a, b) => a - b);

  const tests = validIdx.map(i => R.tests[i]);
  if (!tests.length) return null;

  const evaluados = tests.filter(t => !t.skipping && !t.unexecuted);
  const global = evaluados.length
    ? Math.round(evaluados.reduce((s, t) => s + t.score, 0) / evaluados.length)
    : 0;
  const estadoGlobal = evaluados.length
    ? estadoDe(global)
    : (tests.every(t => t.unexecuted) ? 'Sin ejecuciones' : 'Test omitido');
  const dupTests = tests.filter(t => !t.unexecuted && t.dup > (t.metrics[DUP]?.ok ?? CFG.DUP_OK)).length;
  const perCommit = R.commits.map((_, i) => {
    let n = 0, f = 0, s = 0;
    tests.forEach(t => {
      const k = t.xs.indexOf(i);
      if (k >= 0) {
        n++;
        if (t.states[k] === 'fail') f++;
        else if (t.states[k] === 'skip') s++;
      }
    });
    return { n, f, s };
  });

  const effMode = tests.length === 1
    ? 'single'
    : tests.length === R.tests.length
      ? 'all'
      : 'multi';

  return {
    ...R,
    tests,
    global,
    estadoGlobal,
    failing: tests.filter(t => t.failing).length,
    skipping: tests.filter(t => t.skipping && !t.unexecuted).length,
    dupTests,
    perCommit,
    scope: {
      mode: effMode,
      totalTests: R.tests.length,
      selectedCount: tests.length,
      testName: tests.length === 1 ? tests[0].name : ''
    }
  };
}

/** ¿La métrica se muestra en gris? (test sin ejecuciones, omitido o métrica no aplicable). */
export const metricaOculta = (t, m) => Boolean(m.ignored || t.unexecuted || (t.skipping && !m.abs));

/** Datos agregados que consumen los informes (PDF y Markdown). */
export function buildSummaryData(R) {
  const cnt = {};
  R.tests.forEach(t => { cnt[t.estado] = (cnt[t.estado] || 0) + 1; });
  const peores = [];
  R.tests.filter(t => !t.skipping && !t.unexecuted).forEach(t =>
    R.cols.filter(c => !ABSOLUTE.has(c) && !t.metrics[c].ignored).forEach(c => peores.push({ t, c, m: t.metrics[c] }))
  );
  peores.sort((a, b) => a.m.score - b.m.score);
  const dups = R.tests.filter(t => !t.unexecuted && t.dup > 0).sort((a, b) => b.dup - a.dup);
  const descs = R.tests
    .filter(t => descDe(t) && (t.failing || t.skipping))
    .sort((a, b) => Number(b.failing) - Number(a.failing) || a.name.localeCompare(b.name));
  return { cnt, peores, dups, descs };
}

/* ══════════════════════════════════════════════════════════════════════
 * 2 · Documentación .md: parseo, consulta y escritura de bloques
 * ══════════════════════════════════════════════════════════════════════ */

const DOC_ORDER = ['setup', 'pasos', 'oraculo', 'teardown', 'metricas', 'diagnostico', 'ajustes'];

const DOC_FIELDS = {
  setup: {
    defaultHeader: '1. **Setup (Precondiciones):**',
    matchRe: /^[ \t]*(?:\d+\.\s*|[-*]\s*)?\*\*Setup[^:\n]*:\*\*/im
  },
  pasos: {
    defaultHeader: '2. **Ejecución (Pasos a seguir):**',
    matchRe: /^[ \t]*(?:\d+\.\s*|[-*]\s*)?\*\*Ejecuci[oó]n[^:\n]*:\*\*/im
  },
  oraculo: {
    defaultHeader: '3. **Verificación (Resultado Esperado / Oráculo):**',
    matchRe: /^[ \t]*(?:\d+\.\s*|[-*]\s*)?\*\*Verificaci[oó]n[^:\n]*:\*\*/im
  },
  teardown: {
    defaultHeader: '4. **Teardown (Postcondiciones/Limpieza):**',
    matchRe: /^[ \t]*(?:\d+\.\s*|[-*]\s*)?\*\*Teardown[^:\n]*:\*\*/im
  },
  metricas: {
    defaultHeader: '5. **Métricas (No aplicables):**',
    matchRe: /^[ \t]*(?:\d+\.\s*|[-*]\s*)?\*\*M[eé]tricas[^:\n]*:\*\*/im
  },
  diagnostico: {
    defaultHeader: '6. **Diagnóstico (Detalle por métrica):**',
    matchRe: /^[ \t]*(?:\d+\.\s*|[-*]\s*)?\*\*Diagn[oó]stico[^:\n]*:\*\*/im
  },
  ajustes: {
    defaultHeader: '7. **Ajustes de gráficos (Parámetros manuales):**',
    matchRe: /^[ \t]*(?:\d+\.\s*|[-*]\s*)?\*\*(?:Ajustes(?:\s+de\s+gr[aá]ficos)?|Par[aá]metros\s+manuales)[^:\n]*:\*\*/im
  }
};

const NEXT_DOC_OR_HEADING = /^[ \t]*(?:(?:\d+\.\s*|[-*]\s*)?\*\*(?:Setup|Ejecuci[oó]n|Verificaci[oó]n|Teardown|M[eé]tricas|Diagn[oó]stico|Ajustes(?:\s+de\s+gr[aá]ficos)?|Par[aá]metros\s+manuales)[^:\n]*:\*\*|#{2,5}\s)/im;

const CASE_BLOCK_RE = id => new RegExp(
  `(^####\\s+Caso de Prueba\\s*\\[${escapeRegExp(id)}\\][^\\n]*\\n)([\\s\\S]*?)(?=\\n####\\s|\\n###\\s|\\n##\\s|\\n---+[ \\t]*(?:\\n|$)|(?![\\s\\S]))`,
  'im'
);

const AC_GROUP_RE = id => new RegExp(
  `(^###\\s+(?:\\*\\*)?${escapeRegExp(id.split('-')[0])}\\b[^\\n]*\\n[\\s\\S]*?)(?=\\n---+[ \\t]*(?:\\n|$)|\\n###\\s|\\n##\\s|(?![\\s\\S]))`,
  'im'
);

/** Ruta de implementación global declarada en la cabecera del .md. */
export function extraerRutaDocumentoMd(mdContent) {
  state.md.ruta = '';
  if (mdContent) {
    const raw = String(mdContent);
    const firstCase = raw.search(/^####\s+Caso de Prueba\b/im);
    const headerOnly = firstCase >= 0 ? raw.slice(0, firstCase) : raw;
    const m = headerOnly.match(/\*\*Ruta Implementaci[oó]n:\*\*\s*`([^`]+)`/i);
    if (m) state.md.ruta = m[1].replace(/\\/g, '/').trim();
  }
  return state.md.ruta;
}

function parseNotaBlock(caseBody) {
  const m = caseBody.match(/^#####\s+Notas\s*:?[ \t]*(?:\n|$)/im);
  if (!m) return { found: false, text: '' };
  let after = caseBody.slice(m.index + m[0].length);
  const nextH = after.search(/^#{2,5}\s/m);
  if (nextH >= 0) after = after.slice(0, nextH);
  const text = after
    .split('\n')
    .map(line => line.replace(/^\s*>[ \t]?/, ''))
    .join('\n')
    .trim();
  return { found: true, text };
}

function formatNotaBlock(nota) {
  const clean = String(nota || '').replace(/\r\n/g, '\n').trim();
  if (!clean) return '##### Notas:\n>';
  const quoted = clean
    .split('\n')
    .map(line => (line.trim() === '' ? '>' : `> ${line}`))
    .join('\n');
  return `##### Notas:\n${quoted}`;
}

/** Normaliza el texto de un campo de documentación a viñetas "• ". */
export function normalizeDocDisplay(valor) {
  return String(valor || '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean)
    .map(line => `• ${line.replace(/^(?:•\s*|[-*]\s+)/, '').trim()}`)
    .join('\n');
}

function formatDocBlock(headerLine, valor) {
  const lines = String(valor || '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean)
    .map(line => `    - ${line.replace(/^(?:•\s*|[-*]\s+)/, '').trim()}`);
  return lines.length ? `${headerLine}\n${lines.join('\n')}` : headerLine;
}

/** Inserta o actualiza un campo (setup/pasos/oraculo/teardown) del caso de prueba. */
export function upsertDocCampoEnMd(
  rawMd,
  { labelId, titulo = '', testName = '', campo, valor = '', removeIfEmpty = false }
) {
  const cfg = DOC_FIELDS[campo];
  if (!cfg) return String(rawMd || '');

  const base = String(rawMd || '').replace(/\r\n/g, '\n');
  const hasContent = Boolean(String(valor || '').trim());
  const defaultBlock = formatDocBlock(cfg.defaultHeader, valor);

  if (!base.trim()) {
    if (removeIfEmpty && !hasContent) return base;
    return (
      `# Documentación de Pruebas\n\n` +
      `## Casos de Prueba por Criterios de Aceptación\n\n` +
      `#### Caso de Prueba [${labelId}]: ${titulo || testName}\n` +
      (testName ? `> **Firma Implementación:** \`${testName}\`\n` : '') +
      `\n${defaultBlock}\n`
    );
  }

  const m = base.match(CASE_BLOCK_RE(labelId));

  if (m) {
    const start = m.index;
    const end = start + m[0].length;
    const header = m[1];
    const body = m[2];
    const fm = body.match(cfg.matchRe);
    let newBody;

    if (fm) {
      const before = body.slice(0, fm.index);
      const rest = body.slice(fm.index + fm[0].length);
      const nextM = rest.match(NEXT_DOC_OR_HEADING);
      const after = nextM ? rest.slice(nextM.index) : '';

      if (removeIfEmpty && !hasContent) {
        const beforeClean = before.trimEnd();
        if (!after) {
          newBody = beforeClean ? `${beforeClean}\n` : '';
        } else {
          const sep = !beforeClean ? '' : (/^[ \t]*#{2,5}\s/.test(after) ? '\n\n' : '\n');
          newBody = `${beforeClean}${sep}${after}`;
        }
      } else {
        const formatted = formatDocBlock(fm[0].trimEnd(), valor);
        const sep = !after ? '\n' : (/^[ \t]*#{2,5}\s/.test(after) ? '\n\n' : '\n');
        newBody = `${before}${formatted}${sep}${after}`;
      }
    } else {
      if (removeIfEmpty && !hasContent) return base;

      const fieldIdx = DOC_ORDER.indexOf(campo);
      let insertAt = -1;
      let beforeNotes = false;

      for (let i = fieldIdx + 1; i < DOC_ORDER.length; i++) {
        const sm = body.match(DOC_FIELDS[DOC_ORDER[i]].matchRe);
        if (sm) { insertAt = sm.index; break; }
      }
      if (insertAt < 0) {
        const nm = body.match(/^[ \t]*#####\s+/m);
        if (nm) { insertAt = nm.index; beforeNotes = true; }
      }

      if (insertAt >= 0) {
        const before = body.slice(0, insertAt).trimEnd();
        const after = body.slice(insertAt);
        const hasDocBefore = DOC_ORDER.some(k => DOC_FIELDS[k].matchRe.test(before));
        const preSep = !before ? '' : (hasDocBefore ? '\n' : '\n\n');
        const postSep = beforeNotes ? '\n\n' : '\n';
        newBody = `${before}${preSep}${defaultBlock}${postSep}${after}`;
      } else {
        const trimmed = body.trimEnd();
        const hasDocBefore = DOC_ORDER.some(k => DOC_FIELDS[k].matchRe.test(trimmed));
        const preSep = !trimmed ? '' : (hasDocBefore ? '\n' : '\n\n');
        newBody = `${trimmed}${preSep}${defaultBlock}\n`;
      }
    }

    return base.slice(0, start) + header + newBody + base.slice(end);
  }

  if (removeIfEmpty && !hasContent) return base;

  const newCaseBlock =
    `#### Caso de Prueba [${labelId}]: ${titulo || testName}\n` +
    (testName ? `> **Firma Implementación:** \`${testName}\`\n` : '') +
    `\n${defaultBlock}\n`;

  const acMatch = base.match(AC_GROUP_RE(labelId));
  if (acMatch) {
    const start = acMatch.index;
    const end = start + acMatch[0].length;
    return base.slice(0, start) + acMatch[1].trimEnd() + '\n\n' + newCaseBlock + base.slice(end);
  }

  return `${base.trimEnd()}\n\n${newCaseBlock}`;
}

/** Inserta o actualiza el bloque "##### Notas:" del caso de prueba. */
export function upsertNotaEnMd(rawMd, { labelId, titulo = '', testName = '', nota = '' }) {
  const notaBlock = formatNotaBlock(nota);
  const base = String(rawMd || '').replace(/\r\n/g, '\n');

  if (!base.trim()) {
    return (
      `# Documentación de Pruebas\n\n` +
      `## Casos de Prueba por Criterios de Aceptación\n\n` +
      `#### Caso de Prueba [${labelId}]: ${titulo || testName}\n` +
      (testName ? `> **Firma Implementación:** \`${testName}\`\n` : '') +
      `\n${notaBlock}\n`
    );
  }

  const m = base.match(CASE_BLOCK_RE(labelId));

  if (m) {
    const start = m.index;
    const end = start + m[0].length;
    const header = m[1];
    const body = m[2];

    const notasRe = /(^|\n)#####\s+Notas\s*:?[ \t]*(?:\n[\s\S]*?)?(?=\n#####\s|$)/i;
    const nm = body.match(notasRe);
    let newBody;
    if (nm) {
      const prefix = body.slice(0, nm.index).trimEnd();
      const suffix = body.slice(nm.index + nm[0].length);
      newBody = `${prefix ? prefix + '\n\n' : ''}${notaBlock}\n${suffix ? '\n' + suffix.trimStart() : ''}`;
    } else {
      const trimmed = body.trimEnd();
      newBody = `${trimmed ? trimmed + '\n\n' : ''}${notaBlock}\n`;
    }
    return base.slice(0, start) + header + newBody + base.slice(end);
  }

  const newCaseBlock =
    `#### Caso de Prueba [${labelId}]: ${titulo || testName}\n` +
    (testName ? `> **Firma Implementación:** \`${testName}\`\n` : '') +
    `\n${notaBlock}\n`;

  const acMatch = base.match(AC_GROUP_RE(labelId));
  if (acMatch) {
    const start = acMatch.index;
    const end = start + acMatch[0].length;
    return base.slice(0, start) + acMatch[1].trimEnd() + '\n\n' + newCaseBlock + base.slice(end);
  }

  return `${base.trimEnd()}\n\n${newCaseBlock}`;
}

/** Parsea el .md completo y publica su contenido en el estado. */
/** Parsea el .md completo y publica su contenido en el estado. */
export function parseMd(text, filename, { markClean = true } = {}) {
  state.md.raw = String(text || '').replace(/\r\n/g, '\n');
  if (filename !== undefined) {
    state.md.fileName = filename || 'documentacion.md';
  } else if (!state.md.fileName) {
    state.md.fileName = 'documentacion.md';
  }
  if (markClean) {
    state.md.savedRaw = state.md.raw;
    state.md.dirty = false;
  } else {
    state.md.dirty = state.md.raw !== state.md.savedRaw;
  }
  state.md.docs = {};
  extraerRutaDocumentoMd(state.md.raw);

  const tMatch = state.md.raw.match(/^#\s+(.*)/);
  state.md.usTitle = tMatch ? tMatch[1].trim() : '';
  const storyMatch = state.md.raw.match(/##\s+Historia de Usuario\s*\n([\s\S]*?)(?=\n---|\n##)/);
  state.md.usStory = storyMatch
    ? storyMatch[1]
        .replace(/<br\s*\/?>/gi, '')
        .replace(/^>\s*\*\*(.*?)\*\*/gm, '$1')
        .replace(/^>\s*/gm, '')
        .trim()
    : '';

  for (const rawChunk of state.md.raw.split(/^####\s+Caso de Prueba\b/im).slice(1)) {
    const cut = rawChunk.search(/\n(?:---+[ \t]*(?:\n|$)|#{2,3}\s)/);
    const p = cut >= 0 ? rawChunk.slice(0, cut) : rawChunk;

    const matchID = p.match(/\[(.*?)\]/);
    if (!matchID) continue;
    const id = matchID[1].toLowerCase().replace('-', '_');

    const extract = (r1, r2 = NEXT_DOC_OR_HEADING) => {
      const m1 = p.match(r1);
      if (!m1) return '';
      let c = p.slice(m1.index + m1[0].length);
      if (r2) {
        const m2 = c.match(r2);
        if (m2) c = c.slice(0, m2.index);
      }
      return c.replace(/^[ \t]*[-*][ \t]+/gm, '• ').trim();
    };
    const field = re => { const m = p.match(re); return m ? m[1].trim() : ''; };
    const nota = parseNotaBlock(p);

    state.md.docs[id] = {
      titulo: field(/\[[^\]]+\]:\s*([^\n]+)/),
      rutaImpl: field(/\*\*Ruta Implementaci[oó]n:\*\*\s*`?([^`\n<]+)`?/i).replace(/\\/g, '/'),
      firmaImpl: field(/\*\*Firma Implementaci[oó]n:\*\*\s*`?([^`\n<]+)`?/i),
      setup: extract(DOC_FIELDS.setup.matchRe),
      pasos: extract(DOC_FIELDS.pasos.matchRe),
      oraculo: extract(DOC_FIELDS.oraculo.matchRe),
      teardown: extract(DOC_FIELDS.teardown.matchRe),
      metricas: extract(DOC_FIELDS.metricas.matchRe),
      diagnostico: extract(DOC_FIELDS.diagnostico.matchRe),
      ajustes: extract(DOC_FIELDS.ajustes.matchRe),
      descripcion: nota.text,
      hasNotasBlock: nota.found
    };
  }

  // Fallback legacy: solo aplica si el caso aún no tiene bloque "##### Notas:"
  const descSection = state.md.raw.match(/^##\s*Descripciones de Implementaci[oó]n[^\n]*\n([\s\S]*?)(?=\n##\s|$)/im);
  if (descSection) {
    for (let block of descSection[1].split(/^####\s*\[/m).slice(1)) {
      const corte = block.search(/^###\s/m);
      if (corte >= 0) block = block.slice(0, corte);
      const idMatch = block.match(/^(AC\d+-\d+[a-z]?)\]/i);
      if (!idMatch) continue;
      const id = idMatch[1].toLowerCase().replace('-', '_');
      const nl = block.indexOf('\n');
      const descripcion = nl >= 0 ? block.slice(nl + 1).trim() : '';
      if (!descripcion) continue;
      const doc = (state.md.docs[id] ||= {});
      if (!doc.hasNotasBlock && !doc.descripcion) doc.descripcion = descripcion;
    }
  }
}

/** Metadatos del .md asociados a un test (id ACx_yyy). */
export function mdInfoDe(t) {
  const m = t?.name?.match(/(ac\d+_\d+[a-z]?)(?=_|$|\[)/i);
  if (!m) return null;
  const id = m[1].toLowerCase();
  return { id, labelId: m[1].toUpperCase().replace('_', '-'), data: state.md.docs[id] || null };
}

/** Nota de implementación del test leída del .md. */
export const descDe = t => mdInfoDe(t)?.data?.descripcion || '';

/* ══════════════════════════════════════════════════════════════════════
 * 3 · Gestión de tests: ACs, plantillas, alta/baja (.md/.csv) y resiliencia
 * ══════════════════════════════════════════════════════════════════════ */

const DEFAULT_MD_VALUES = {
  setup: 'Pendiente de definir.',
  pasos: 'Pendiente de definir.',
  oraculo: 'Pendiente de definir.',
  teardown: 'Pendiente de definir.',
  metricas: 'Ninguna.',
  diagnostico: 'Ninguna.'
};

const REQUIRED_MD_FIELDS = ['setup', 'pasos', 'oraculo', 'teardown', 'metricas', 'diagnostico'];

function parseAcSerial(rawId) {
  const m = String(rawId || '').match(/ac(\d+)[-_](\d+)([a-z]?)/i);
  if (!m) return null;
  return {
    acNum: Number(m[1]),
    serial: Number(m[2]),
    serialStr: m[2],
    letter: (m[3] || '').toLowerCase(),
    id: `ac${Number(m[1])}_${m[2]}${(m[3] || '').toLowerCase()}`,
    labelId: `AC${Number(m[1])}-${m[2]}${(m[3] || '').toLowerCase()}`
  };
}

/** Convierte un texto libre en un sufijo válido para nombre de función Python (snake_case). */
export function slugifyTestSuffix(text) {
  const clean = String(text || '')
    .replace(/\([^)]*\)/g, ' ')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .replace(/_+/g, '_');
  return clean.slice(0, 60);
}

/** Extrae los encabezados `### ACx...` presentes en el `.md`. */
export function parseAcGroupsFromMd(rawMd = state.md.raw) {
  const map = new Map();
  const re = /^###\s+(?:\*\*)?AC(\d+)(?:\*\*)?(?:\s*[:\-–—]\s*(.*))?$/gim;
  let m;
  while ((m = re.exec(String(rawMd || ''))) !== null) {
    const num = Number(m[1]);
    if (!Number.isFinite(num) || map.has(num)) continue;
    const rawTitle = (m[2] || '').replace(/^\*\*|\*\*$/g, '').trim();
    map.set(num, {
      num,
      label: `AC${num}`,
      title: rawTitle,
      heading: m[0].trim(),
      existsInMd: true
    });
  }
  return map;
}

/** Detecta el ancho de ceros usado en los números de serie actuales (mínimo 3, ej. 001). */
function detectSerialWidth(R = state.report.data, rawMd = state.md.raw) {
  const widths = [];
  const collect = s => {
    const parsed = parseAcSerial(s);
    if (parsed) widths.push(parsed.serialStr.length);
  };
  Object.keys(state.md.docs || {}).forEach(collect);
  (R?.tests || []).forEach(t => collect(t.name));
  state.registry.tests.forEach(spec => collect(spec.id || spec.labelId));
  const re = /####\s+Caso de Prueba\s*\[([^\]]+)\]/gi;
  let m;
  while ((m = re.exec(String(rawMd || ''))) !== null) collect(m[1]);
  return widths.length ? Math.max(3, ...widths) : 3;
}

/**
 * Calcula el siguiente número de serie automático para un AC dado
 * siguiendo el formato de ceros de los tests actuales.
 */
export function calcularSiguienteSerieAc(acNum, R = state.report.data, rawMd = state.md.raw) {
  const num = Math.max(1, parseInt(acNum, 10) || 1);
  const width = detectSerialWidth(R, rawMd);
  let maxSerial = 0;

  const check = s => {
    const p = parseAcSerial(s);
    if (p && p.acNum === num && p.serial > maxSerial) maxSerial = p.serial;
  };
  Object.keys(state.md.docs || {}).forEach(check);
  (R?.tests || []).forEach(t => check(t.name));
  state.registry.tests.forEach(spec => check(spec.id || spec.labelId));
  const re = /####\s+Caso de Prueba\s*\[([^\]]+)\]/gi;
  let m;
  while ((m = re.exec(String(rawMd || ''))) !== null) check(m[1]);

  const nextSerial = maxSerial + 1;
  const serialStr = String(nextSerial).padStart(width, '0');
  const id = `ac${num}_${serialStr}`;
  const labelId = `AC${num}-${serialStr}`;
  return {
    acNum: num,
    serial: nextSerial,
    serialStr,
    width,
    id,
    labelId,
    prefix: `test_${id}_`
  };
}

/** Lista ordenada de criterios de aceptación conocidos (del .md, del CSV y del registro). */
export function listarCriteriosAceptacion(R = state.report.data, rawMd = state.md.raw) {
  const mdAcs = parseAcGroupsFromMd(rawMd);
  const acMap = new Map(mdAcs);

  const ensureAc = num => {
    if (!Number.isFinite(num) || num < 1) return;
    if (!acMap.has(num)) {
      const regAc = state.registry.acs.get(num);
      acMap.set(num, {
        num,
        label: `AC${num}`,
        title: regAc?.title || '',
        heading: regAc?.heading || `### AC${num}`,
        existsInMd: false
      });
    }
  };

  state.registry.acs.forEach((meta, num) => {
    if (!acMap.has(num)) acMap.set(num, { ...meta, existsInMd: false });
  });
  Object.keys(state.md.docs || {}).forEach(k => {
    const p = parseAcSerial(k);
    if (p) ensureAc(p.acNum);
  });
  (R?.tests || []).forEach(t => {
    const p = parseAcSerial(t.name);
    if (p) ensureAc(p.acNum);
  });

  return [...acMap.values()]
    .sort((a, b) => a.num - b.num)
    .map(ac => ({ ...ac, next: calcularSiguienteSerieAc(ac.num, R, rawMd) }));
}

function registryKeyFor(spec) {
  if (spec?.id) return spec.id.toLowerCase();
  const parsed = parseAcSerial(spec?.labelId || spec?.testName);
  if (parsed) return parsed.id;
  return String(spec?.testName || '').replace(/\[.*\]$/, '').trim().toLowerCase();
}

/** Sincroniza el registro canónico protegido desde el estado recién cargado (.md + CSV). */
export function syncRegistryFromState(R = state.report.data, { usMarker = '' } = {}) {
  const reg = state.registry;
  if (state.md.usTitle) reg.usTitle = state.md.usTitle;
  if (state.md.usStory) reg.usStory = state.md.usStory;
  if (state.md.ruta) reg.ruta = normalizeRelPath(state.md.ruta);

  const mdAcs = parseAcGroupsFromMd(state.md.raw);
  mdAcs.forEach((meta, num) => reg.acs.set(num, meta));

  const inferMarkerFromTest = t =>
    String(t?.marcadores || '')
      .split(',')
      .map(s => s.trim())
      .find(s => /^us[-_]?\d+$/i.test(s)) || usMarker || '';

  // 1) Desde documentación .md
  for (const [id, doc] of Object.entries(state.md.docs || {})) {
    const p = parseAcSerial(id);
    const labelId = p ? p.labelId : id.toUpperCase().replace('_', '-');
    const matchingTest = (R?.tests || []).find(t => mdInfoDe(t)?.id === id) || null;
    const testName = String(doc.firmaImpl || matchingTest?.nodeFunc || matchingTest?.name || '')
      .replace(/\[.*\]$/, '').trim();
    if (!testName) continue;

    const prev = reg.tests.get(id) || {};
    const rutaImpl = normalizeRelPath(doc.rutaImpl || matchingTest?.filePath || prev.rutaImpl || reg.ruta);
    reg.tests.set(id, {
      ...prev,
      id,
      labelId,
      acNum: p ? p.acNum : (prev.acNum || 1),
      serial: p ? p.serial : (prev.serial || 0),
      titulo: doc.titulo || prev.titulo || testName,
      testName,
      rutaImpl,
      usMarker: inferMarkerFromTest(matchingTest) || prev.usMarker || usMarker || ''
    });
  }

  // 2) Desde tests presentes en el CSV
  for (const t of (R?.tests || [])) {
    const info = mdInfoDe(t);
    const key = info?.id || t.nodeFunc.toLowerCase();
    const p = parseAcSerial(info?.id || t.name);
    const prev = reg.tests.get(key) || {};
    const testName = String(info?.data?.firmaImpl || t.nodeFunc || t.name).replace(/\[.*\]$/, '').trim();
    const rutaImpl = normalizeRelPath(info?.data?.rutaImpl || t.filePath || prev.rutaImpl || reg.ruta);
    reg.tests.set(key, {
      ...prev,
      id: info?.id || prev.id || '',
      labelId: info?.labelId || prev.labelId || '',
      acNum: p ? p.acNum : (prev.acNum || 0),
      serial: p ? p.serial : (prev.serial || 0),
      titulo: info?.data?.titulo || prev.titulo || testName,
      testName,
      rutaImpl,
      usMarker: inferMarkerFromTest(t) || prev.usMarker || usMarker || ''
    });
  }
}

/** Registra un test recién añadido en el registro canónico protegido. */
export function registerTestInRegistry(spec) {
  if (!spec?.testName) return null;
  const reg = state.registry;
  const p = parseAcSerial(spec.id || spec.labelId || spec.testName);
  const acNum = spec.acNum || p?.acNum || 1;
  if (acNum && !reg.acs.has(acNum)) {
    const title = String(spec.acTitle || '').trim();
    reg.acs.set(acNum, {
      num: acNum,
      label: `AC${acNum}`,
      title,
      heading: title ? `### AC${acNum}: ${title}` : `### AC${acNum}`,
      existsInMd: true
    });
  }
  const cleanSpec = {
    id: spec.id || p?.id || '',
    labelId: spec.labelId || p?.labelId || '',
    acNum,
    serial: spec.serial || p?.serial || 0,
    titulo: String(spec.titulo || spec.testName).trim(),
    testName: String(spec.testName).replace(/\[.*\]$/, '').trim(),
    rutaImpl: normalizeRelPath(spec.rutaImpl || reg.ruta),
    resolvedPath: normalizeRelPath(spec.rutaImpl || reg.ruta),
    usMarker: String(spec.usMarker || '').trim().toLowerCase()
  };
  if (!reg.ruta && cleanSpec.rutaImpl) reg.ruta = cleanSpec.rutaImpl;
  const key = registryKeyFor(cleanSpec);
  reg.tests.set(key, cleanSpec);
  return cleanSpec;
}

/** Retira explícitamente un test del registro canónico (solo al usar el botón Eliminar). */
export function unregisterTestFromRegistry(t) {
  if (!t) return;
  const info = mdInfoDe(t);
  const baseName = String(t.nodeFunc || t.name || '').replace(/\[.*\]$/, '').trim().toLowerCase();
  for (const [k, spec] of [...state.registry.tests.entries()]) {
    const specName = String(spec.testName || '').replace(/\[.*\]$/, '').trim().toLowerCase();
    if (
      (info?.id && (k === info.id || spec.id === info.id)) ||
      (baseName && (k === baseName || specName === baseName))
    ) {
      state.registry.tests.delete(k);
    }
  }
}

/** Construye la plantilla mínima por defecto de un caso de prueba para el `.md`. */
export function buildDefaultMdCaseBlock(spec, { globalRuta = state.md.ruta || state.registry.ruta } = {}) {
  const labelId = spec.labelId || String(spec.id || '').toUpperCase().replace('_', '-');
  const titulo = String(spec.titulo || spec.testName).trim();
  const testName = String(spec.testName || '').trim();
  const ruta = normalizeRelPath(spec.rutaImpl);
  const gRuta = normalizeRelPath(globalRuta);

  const lines = [
    `#### Caso de Prueba [${labelId}]: ${titulo}`,
    `> **Firma Implementación:** \`${testName}\``
  ];
  if (ruta && ruta !== gRuta) {
    lines.push(`> **Ruta Implementación:** \`${ruta}\``);
  }
  lines.push(
    '',
    `${DOC_FIELDS.setup.defaultHeader}\n    - ${DEFAULT_MD_VALUES.setup}`,
    `${DOC_FIELDS.pasos.defaultHeader}\n    - ${DEFAULT_MD_VALUES.pasos}`,
    `${DOC_FIELDS.oraculo.defaultHeader}\n    - ${DEFAULT_MD_VALUES.oraculo}`,
    `${DOC_FIELDS.teardown.defaultHeader}\n    - ${DEFAULT_MD_VALUES.teardown}`,
    `${DOC_FIELDS.metricas.defaultHeader}\n    - ${DEFAULT_MD_VALUES.metricas}`,
    `${DOC_FIELDS.diagnostico.defaultHeader}\n    - ${DEFAULT_MD_VALUES.diagnostico}`,
    '',
    '##### Notas:',
    '>'
  );
  return lines.join('\n') + '\n';
}

/** Construye la plantilla mínima por defecto de una función de prueba para el `.py`. */
export function buildDefaultPyTestBlock(spec) {
  const testName = String(spec.testName || '').trim();
  const labelId = spec.labelId || '';
  const titulo = String(spec.titulo || testName).replace(/"""/g, "'''").trim();
  const marker = String(spec.usMarker || '').trim().replace(/^@pytest\.mark\./i, '');
  const doc = labelId ? `[${labelId}] ${titulo}` : titulo;

  const lines = [];
  if (marker && /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(marker)) {
    lines.push(`@pytest.mark.${marker}`);
  }
  lines.push(
    `def ${testName}():`,
    `    """${doc}."""`,
    `    pytest.skip("Pendiente de implementación")`
  );
  return lines.join('\n');
}

function buildDefaultMdDocumentHeader({ usTitle = '', usStory = '', ruta = '' } = {}) {
  const parts = [`# ${usTitle || 'Documentación de Pruebas'}`];
  if (usStory) {
    const quoted = String(usStory)
      .replace(/\r\n/g, '\n')
      .split('\n')
      .map(l => `> ${l}`)
      .join('\n');
    parts.push(`## Historia de Usuario\n${quoted}`);
  }
  if (ruta) {
    parts.push(`**Ruta Implementación:** \`${normalizeRelPath(ruta)}\``);
  }
  parts.push('---', '## Casos de Prueba por Criterios de Aceptación');
  return parts.join('\n\n') + '\n';
}

/** Inserta un nuevo caso de prueba en el `.md` dentro de su AC existente o creando el nuevo AC. */
export function addTestCaseToMd(rawMd, spec, { acTitle = '', globalRuta = '', usTitle = '', usStory = '' } = {}) {
  const gRuta = normalizeRelPath(globalRuta || state.md.ruta || state.registry.ruta || spec.rutaImpl);
  let base = String(rawMd || '').replace(/\r\n/g, '\n');

  if (!base.trim()) {
    base = buildDefaultMdDocumentHeader({
      usTitle: usTitle || state.md.usTitle || state.registry.usTitle || state.pairs.activeKey || 'Documentación de Pruebas',
      usStory: usStory || state.md.usStory || state.registry.usStory,
      ruta: gRuta
    });
  }

  const caseBlock = buildDefaultMdCaseBlock(spec, { globalRuta: gRuta }).trimEnd();
  const labelId = spec.labelId || String(spec.id || '').toUpperCase().replace('_', '-');

  // Si ya existe el bloque, no duplicar
  if (CASE_BLOCK_RE(labelId).test(base)) {
    return base.endsWith('\n') ? base : base + '\n';
  }

  const acLabel = `AC${spec.acNum || labelId.split('-')[0].replace(/^AC/i, '')}`;
  const acMatch = base.match(AC_GROUP_RE(acLabel));
  if (acMatch) {
    const start = acMatch.index;
    const end = start + acMatch[0].length;
    const before = base.slice(0, start);
    const groupBody = acMatch[1].trimEnd();
    const after = base.slice(end);
    const out = `${before}${groupBody}\n\n${caseBlock}${after ? (after.startsWith('\n') ? after : '\n' + after) : '\n'}`;
    return out.replace(/\n{3,}/g, '\n\n').trimEnd() + '\n';
  }

  // Crear nuevo criterio de aceptación
  const cleanAcTitle = String(acTitle || '').trim();
  const acHeading = cleanAcTitle ? `### ${acLabel}: ${cleanAcTitle}` : `### ${acLabel}`;

  // Insertar antes de la sección legacy "Descripciones de Implementación" si existe
  const legacyIdx = base.search(/^##\s*Descripciones de Implementaci[oó]n\b/im);
  if (legacyIdx >= 0) {
    const before = base.slice(0, legacyIdx).trimEnd();
    const after = base.slice(legacyIdx).trimStart();
    return `${before}\n\n---\n\n${acHeading}\n\n${caseBlock}\n\n---\n\n${after}`.replace(/\n{3,}/g, '\n\n').trimEnd() + '\n';
  }

  const sep = /###\s+(?:\*\*)?AC\d+/i.test(base) ? '\n\n---\n\n' : '\n\n';
  return `${base.trimEnd()}${sep}${acHeading}\n\n${caseBlock}\n`.replace(/\n{3,}/g, '\n\n');
}

/** Elimina toda referencia a un caso de prueba dentro del `.md`. */
export function removeTestCaseFromMd(rawMd, { labelId = '', testName = '' } = {}) {
  let out = String(rawMd || '').replace(/\r\n/g, '\n');
  let removed = false;

  if (labelId) {
    const reCase = CASE_BLOCK_RE(labelId);
    if (reCase.test(out)) {
      out = out.replace(reCase, '');
      removed = true;
    }
    const reLegacy = new RegExp(
      `(^####\\s*\\[${escapeRegExp(labelId)}\\][^\\n]*\\n[\\s\\S]*?)(?=\\n####\\s|\\n###\\s|\\n##\\s|(?![\\s\\S]))`,
      'im'
    );
    if (reLegacy.test(out)) {
      out = out.replace(reLegacy, '');
      removed = true;
    }
  }

  if (!removed && testName) {
    const cleanName = String(testName).replace(/\[.*\]$/, '').trim();
    const reAnyCase = /(^####\s+Caso de Prueba[^\n]*\n)([\s\S]*?)(?=\n####\s|\n###\s|\n##\s|\n---+[ \t]*(?:\n|$)|(?![\s\S]))/gim;
    const firmaRe = new RegExp(`\\*\\*Firma Implementaci[oó]n:\\*\\*\\s*\`?${escapeRegExp(cleanName)}\`?(?:\\s|$|<)`, 'i');
    out = out.replace(reAnyCase, (full, _hdr, body) => {
      if (firmaRe.test(body)) {
        removed = true;
        return '';
      }
      return full;
    });
  }

  if (removed) {
    out = out.replace(/\n{3,}/g, '\n\n').trimEnd() + (out.trim() ? '\n' : '');
  }
  return { content: out, removed };
}

/**
 * Divide un CSV respetando comillas RFC-4180 (incluyendo saltos de línea dentro de campos)
 * devolviendo los registros originales exactos junto a sus celdas parseadas.
 */
function splitCsvRecordsPreservingRaw(csvText, delim) {
  const text = String(csvText || '');
  const records = [];
  let inQuotes = false;
  let recStart = 0;
  let field = '';
  let fields = [];

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === delim) {
      fields.push(field);
      field = '';
    } else if (ch === '\r' || ch === '\n') {
      fields.push(field);
      let nlEnd = i + 1;
      if (ch === '\r' && text[i + 1] === '\n') {
        nlEnd = i + 2;
        i++;
      }
      const raw = text.slice(recStart, nlEnd);
      if (fields.some(f => f.trim() !== '')) {
        records.push({ raw, fields });
      }
      fields = [];
      field = '';
      recStart = nlEnd;
    } else {
      field += ch;
    }
  }

  if (recStart < text.length) {
    fields.push(field);
    if (fields.some(f => f.trim() !== '')) {
      records.push({ raw: text.slice(recStart), fields });
    }
  }

  return records;
}

/** Elimina todas las filas de un test en el CSV preservando intacto el formato de las demás filas. */
export function removeTestFromCsvText(csvText, testName) {
  const rawText = String(csvText || '');
  const cleanName = String(testName || '').replace(/\[.*\]$/, '').trim().toLowerCase();
  if (!rawText.trim() || !cleanName) return { content: rawText, removedCount: 0 };

  const hasBom = rawText.startsWith('\uFEFF');
  const body = hasBom ? rawText.slice(1) : rawText;
  const firstLine = body.split(/\r?\n/, 1)[0] || '';
  const delim = (firstLine.split(';').length > firstLine.split(',').length) ? ';' : ',';

  const records = splitCsvRecordsPreservingRaw(body, delim);
  if (!records.length) return { content: rawText, removedCount: 0 };

  const headerLow = records[0].fields.map(h => h.trim().toLowerCase());
  const nameCol = headerLow.indexOf('nombre_caso_prueba');
  const pathCol = headerLow.indexOf('ruta_completa');

  const matchesTest = rec => {
    if (nameCol >= 0 && nameCol < rec.fields.length) {
      const val = rec.fields[nameCol].trim().toLowerCase();
      if (val === cleanName || val.startsWith(cleanName + '[')) return true;
    }
    if (pathCol >= 0 && pathCol < rec.fields.length) {
      const ruta = rec.fields[pathCol].trim().toLowerCase();
      const tail = ruta.includes('::') ? ruta.split('::').at(-1) : ruta;
      if (tail === cleanName || tail.startsWith(cleanName + '[')) return true;
    }
    return false;
  };

  let removedCount = 0;
  const kept = [records[0].raw];
  for (let i = 1; i < records.length; i++) {
    if (matchesTest(records[i])) removedCount++;
    else kept.push(records[i].raw);
  }

  if (!removedCount) return { content: rawText, removedCount: 0 };
  const joined = (hasBom ? '\uFEFF' : '') + kept.join('');
  return { content: joined, removedCount };
}

function sectionHasNonEmptyContent(body, fieldKey) {
  const cfg = DOC_FIELDS[fieldKey];
  if (!cfg) return true;
  const m = body.match(cfg.matchRe);
  if (!m) return false;
  let rest = body.slice(m.index + m[0].length);
  const nextM = rest.match(NEXT_DOC_OR_HEADING);
  if (nextM) rest = rest.slice(0, nextM.index);
  const cleaned = rest
    .split('\n')
    .map(l => l.replace(/^\s*(?:[-*•]\s*)/, '').trim())
    .filter(Boolean);
  return cleaned.length > 0;
}

/**
 * Guardián de integridad del `.md`: garantiza que, aunque el usuario borre el archivo
 * completo o elimine metadatos protegidos / secciones mínimas, al guardar se restauren
 * el encabezado, cada caso registrado en `registry` y su plantilla por defecto.
 */
export function asegurarIntegridadMd(rawMd, registry = state.registry) {
  const specs = [...(registry?.tests?.values() || [])].filter(s => s.labelId && s.testName);
  let out = String(rawMd || '').replace(/\r\n/g, '\n');
  const reasons = [];
  let restored = false;

  if (!specs.length) {
    return { content: out, restored: false, reasons };
  }

  // 1) Cabecera mínima si el archivo quedó vacío o sin título principal
  if (!out.trim()) {
    out = buildDefaultMdDocumentHeader({
      usTitle: registry.usTitle || state.pairs.activeKey || 'Documentación de Pruebas',
      usStory: registry.usStory || '',
      ruta: registry.ruta || ''
    });
    restored = true;
    reasons.push('cabecera del documento');
  } else {
    if (!/^#\s+\S/m.test(out)) {
      const hdr = `# ${registry.usTitle || state.pairs.activeKey || 'Documentación de Pruebas'}\n\n`;
      out = hdr + out.trimStart();
      restored = true;
      reasons.push('título del documento');
    }
    if (registry.ruta && !/\*\*Ruta Implementaci[oó]n:\*\*/i.test(out)) {
      out = out.replace(/^(#\s+[^\n]+\n)/m, `$1\n**Ruta Implementación:** \`${registry.ruta}\`\n`);
      restored = true;
      reasons.push('ruta global de implementación');
    }
  }

  // 2) Orden estable por AC y número de serie
  const orderedSpecs = [...specs].sort((a, b) =>
    (a.acNum - b.acNum) || (a.serial - b.serial) || a.id.localeCompare(b.id)
  );

  for (const spec of orderedSpecs) {
    const acMeta = registry.acs.get(spec.acNum);
    let m = out.match(CASE_BLOCK_RE(spec.labelId));

    // Caso borrado por completo -> reconstruir desde plantilla por defecto
    if (!m) {
      out = addTestCaseToMd(out, spec, {
        acTitle: acMeta?.title || '',
        globalRuta: registry.ruta || ''
      });
      restored = true;
      reasons.push(`caso [${spec.labelId}]`);
      continue;
    }

    // Verificar encabezado protegido (ID + título) y metadatos (Firma / Ruta)
    const start = m.index;
    const end = start + m[0].length;
    let header = m[1];
    let body = m[2];
    let caseChanged = false;

    const expectedHeader = `#### Caso de Prueba [${spec.labelId}]: ${spec.titulo}\n`;
    if (spec.titulo && header.trim() !== expectedHeader.trim()) {
      header = expectedHeader;
      caseChanged = true;
    }

    const firmaLine = `> **Firma Implementación:** \`${spec.testName}\``;
    const firmaRe = /^[ \t]*>?[ \t]*\*\*Firma Implementaci[oó]n:\*\*[^\n]*$/im;
    const fm = body.match(firmaRe);
    if (!fm) {
      body = `${firmaLine}\n${body.startsWith('\n') ? body : '\n' + body}`;
      caseChanged = true;
    } else if (!new RegExp(`\`${escapeRegExp(spec.testName)}\``).test(fm[0])) {
      body = body.replace(firmaRe, firmaLine);
      caseChanged = true;
    }

    const gRuta = normalizeRelPath(registry.ruta);
    const sRuta = normalizeRelPath(spec.rutaImpl);
    if (sRuta && sRuta !== gRuta) {
      const rutaLine = `> **Ruta Implementación:** \`${sRuta}\``;
      const rutaRe = /^[ \t]*>?[ \t]*\*\*Ruta Implementaci[oó]n:\*\*[^\n]*$/im;
      const rm = body.match(rutaRe);
      if (!rm) {
        body = body.replace(firmaRe, match => `${match}\n${rutaLine}`);
        caseChanged = true;
      } else if (!new RegExp(`\`${escapeRegExp(sRuta)}\``).test(rm[0])) {
        body = body.replace(rutaRe, rutaLine);
        caseChanged = true;
      }
    }

    if (caseChanged) {
      out = out.slice(0, start) + header + body + out.slice(end);
      restored = true;
      reasons.push(`metadatos [${spec.labelId}]`);
    }

    // Verificar secciones mínimas de la plantilla (1..6)
    for (const fieldKey of REQUIRED_MD_FIELDS) {
      m = out.match(CASE_BLOCK_RE(spec.labelId));
      if (!m) break;
      if (!sectionHasNonEmptyContent(m[2], fieldKey)) {
        out = upsertDocCampoEnMd(out, {
          labelId: spec.labelId,
          titulo: spec.titulo,
          testName: spec.testName,
          campo: fieldKey,
          valor: DEFAULT_MD_VALUES[fieldKey]
        });
        restored = true;
      }
    }

    // Verificar bloque ##### Notas:
    m = out.match(CASE_BLOCK_RE(spec.labelId));
    if (m && !/^#####\s+Notas\s*:?/im.test(m[2])) {
      out = upsertNotaEnMd(out, {
        labelId: spec.labelId,
        titulo: spec.titulo,
        testName: spec.testName,
        nota: ''
      });
      restored = true;
    }
  }

  return { content: out, restored, reasons };
}

/* ══════════════════════════════════════════════════════════════════════
 * 4 · Consultas y helpers de dominio reutilizables
 * ══════════════════════════════════════════════════════════════════════ */

/** Pares con CSV, ordenados de forma natural por historia. */
export function paresValidos(map) {
  return [...map.values()]
    .filter(p => p.csvHandle)
    .sort((a, b) => a.key.localeCompare(b.key, undefined, { numeric: true }));
}

/** Icono de estado unificado para un test en selectores, listas y runner. */
export function testStatusIcon(t) {
  return t.unexecuted ? '🆕'
    : t.failing ? '🔴'
    : t.skipping ? '⏸️'
    : t.score < 60 ? '🟠'
    : t.score < 80 ? '🟡'
    : '🟢';
}

/** Deduce el marker de historia (--us) desde los marcadores del test o del par activo. */
export function inferUsMarker(preferredTest = null) {
  const fromMarkers = t =>
    String(t?.marcadores || '')
      .split(',')
      .map(s => s.trim())
      .find(s => /^us[-_]?\d+$/i.test(s));

  const pref = fromMarkers(preferredTest);
  if (pref) return pref.toLowerCase();

  const R = state.report.data;
  if (R?.tests?.length) {
    for (const t of R.tests) {
      const m = fromMarkers(t);
      if (m) return m.toLowerCase();
    }
  }
  const pair = state.pairs.map.get(state.pairs.activeKey);
  const lbl = pair?.label || state.pairs.activeKey || '';
  const m = lbl.match(/us[-_]?(\d+)/i);
  return m ? `us${m[1]}` : '';
}

/** Separa las leyendas entre paréntesis del título de un caso (ej. "(Happy Path)"). */
export function splitTitleParentheses(titulo) {
  const raw = String(titulo || '').trim();
  if (!raw) return { main: '', tertiary: '' };
  const parens = raw.match(/\([^)]*\)/g) || [];
  const main = raw
    .replace(/\s*\([^)]*\)\s*/g, ' ')
    .replace(/\s+([,.;:!?])/g, '$1')
    .replace(/\s{2,}/g, ' ')
    .trim();
  return { main, tertiary: parens.join(' ') };
}

/** Rutas candidatas para el archivo que implementa un test, por orden de prioridad. */
export function getCandidatePaths(t) {
  const mdPath = mdInfoDe(t)?.data?.rutaImpl || '';
  const mdGlobal = state.md.ruta || '';
  const csvPath = t.filePath || '';
  const modArch = t.moduloArchivo || '';

  const norm = p => String(p || '').replace(/\\/g, '/').replace(/^\.\//, '').trim();
  return [...new Set([mdPath, mdGlobal, csvPath, modArch].map(norm).filter(Boolean))];
}

/** Nombres de función candidatos para localizar el test dentro del archivo. */
export function getCandidateFuncNames(t) {
  const firma = mdInfoDe(t)?.data?.firmaImpl || '';
  return [...new Set(
    [t.nodeFunc, t.name, firma]
      .map(s => String(s || '').replace(/\[.*\]$/, '').trim())
      .filter(Boolean)
  )];
}

/** Ruta .py sugerida por defecto para nuevos tests del par activo. */
export function defaultPyPathForPair() {
  if (state.md.ruta) return state.md.ruta;
  if (state.registry.ruta) return state.registry.ruta;
  const counts = new Map();
  for (const t of (state.report.data?.tests || [])) {
    if (!t.filePath) continue;
    counts.set(t.filePath, (counts.get(t.filePath) || 0) + 1);
  }
  const best = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
  if (best) return best[0];
  const pair = state.pairs.map.get(state.pairs.activeKey);
  const slug = (pair?.label || 'tests').replace(/[^a-z0-9]+/gi, '_').toLowerCase();
  return `tests/test_${slug}.py`;
}

/** Recolecta todas las rutas .py conocidas en la historia actual. */
export function collectKnownPyPaths() {
  const set = new Set();
  if (state.md.ruta) set.add(state.md.ruta);
  if (state.registry.ruta) set.add(state.registry.ruta);
  for (const t of (state.report.data?.tests || [])) {
    if (t.filePath) set.add(t.filePath);
  }
  state.registry.tests.forEach(s => { if (s.rutaImpl) set.add(s.rutaImpl); });
  return [...set].sort();
}

/** Reinicia el estado de documentación .md del par activo. */
export function resetMd(pair = null) {
  state.md.docs = {};
  state.md.usTitle = '';
  state.md.usStory = '';
  state.md.raw = '';
  state.md.savedRaw = '';
  state.md.fileName = pair?.label ? `${pair.label}.md` : '';
  state.md.dirty = false;
  extraerRutaDocumentoMd('');
}

/** Limpia el registro canónico protegido al cambiar de par o desconectar el proyecto. */
export function resetRegistry() {
  state.registry.usTitle = '';
  state.registry.usStory = '';
  state.registry.ruta = '';
  state.registry.acs.clear();
  state.registry.tests.clear();
}

/** Asocia la ruta real resuelta en disco al registro protegido de un test. */
export function setTestResolvedPath(t, resolvedPath) {
  if (!t || !resolvedPath) return;
  const mdInfo = mdInfoDe(t);
  const regEntry = (mdInfo?.id && state.registry.tests.get(mdInfo.id))
    || [...state.registry.tests.values()].find(s => s.testName === t.nodeFunc || s.testName === t.name);
  if (regEntry) {
    regEntry.resolvedPath = normalizeRelPath(resolvedPath);
  }
}

/** Etiqueta de puntaje unificada para selectores, modales y runner. */
export function testScoreLabel(t, { withDenominator = false } = {}) {
  if (t.unexecuted) return 'NUEVO';
  if (t.skipping) return 'OMIT';
  return withDenominator ? `${t.score}/100` : String(t.score);
}

/** Determina si un test requiere atención (fallo, salud < 80 o duplicadas sobre el límite). */
export function testNeedsAttention(t) {
  const dupLim = t.metrics[DUP]?.ok ?? CFG.DUP_OK;
  return Boolean(t.failing || (!t.skipping && !t.unexecuted && t.score < 80) || t.dup > dupLim);
}

/**
 * Calcula el siguiente contenido de las secciones 5 (Métricas) y 6 (Diagnóstico)
 * para un test tras cambiar aplicabilidad o texto de diagnóstico.
 */
export function planificarEstadoDiagnostico(t, cols, col, aplica, texto = '') {
  const info = t && mdInfoDe(t);
  if (!info) return null;

  const doc = (state.md.docs[info.id] ||= {});
  const limpio = String(texto ?? '').replace(/\s*\n\s*/g, ' ').trim();

  const autoMap = metricasAutoNoAplicablesDe(t, cols);
  const esAutoCandidato = autoMap.has(col);
  const autoMotivo = autoMap.get(col) || '';
  const manualIgn = metricasIgnoradasManualDe(t, cols);
  const forced = metricasForzadasDe(t, cols);

  let nextMetricas;
  if (aplica) {
    if (esAutoCandidato) {
      nextMetricas = (forced.has(col) && !manualIgn.has(col))
        ? normalizarEntradas(doc.metricas)
        : editarEntradaMetrica(doc.metricas, cols, col, '', { forceApply: true });
    } else {
      nextMetricas = (!manualIgn.has(col) && !forced.has(col))
        ? normalizarEntradas(doc.metricas)
        : editarEntradaMetrica(doc.metricas, cols, col, null);
    }
  } else {
    if (esAutoCandidato && (!limpio || limpio === autoMotivo)) {
      nextMetricas = (!manualIgn.has(col) && !forced.has(col))
        ? normalizarEntradas(doc.metricas)
        : editarEntradaMetrica(doc.metricas, cols, col, null);
    } else {
      nextMetricas = (manualIgn.has(col) && manualIgn.get(col) === limpio && !forced.has(col))
        ? normalizarEntradas(doc.metricas)
        : editarEntradaMetrica(doc.metricas, cols, col, limpio, { forceApply: false });
    }
  }

  const quiereDg = (aplica && limpio) ? limpio : null;
  const diagMap = diagnosticosDe(t, cols);
  const dgYaVigente = quiereDg === null
    ? !diagMap.has(col)
    : (diagMap.has(col) && diagMap.get(col) === quiereDg);

  return {
    info,
    doc,
    plan: {
      metricas: nextMetricas,
      diagnostico: dgYaVigente
        ? normalizarEntradas(doc.diagnostico)
        : editarEntradaMetrica(doc.diagnostico, cols, col, quiereDg)
    }
  };
}

/**
 * Valida y filtra parámetros manuales de una métrica respecto a sus valores automáticos.
 * @returns {{ ok: true, params: object|null, reason: string } | { ok: false, error: string }}
 */
export function validarAjusteMetrica(m, payload = null) {
  if (!payload?.values) return { ok: true, params: null, reason: '' };

  const raw = payload.values;
  const keepManual = new Set(payload.keepManualKeys || []);
  const params = {};

  if (m.abs) {
    const autoOk = m.auto?.ok ?? CFG.DUP_OK;
    const autoRisk = m.auto?.risk ?? CFG.DUP_RISK;
    const effOk = raw.ok != null ? raw.ok : autoOk;
    const effRisk = raw.risk != null ? raw.risk : autoRisk;
    if (effRisk < effOk) {
      return {
        ok: false,
        error: `El umbral "En riesgo" (${fmt(effRisk)}) no puede ser menor que "Ideal" (${fmt(effOk)}).`
      };
    }
    if (raw.ok != null && (keepManual.has('ok') || m.custom?.ok != null || !approxEq(raw.ok, autoOk))) params.ok = raw.ok;
    if (raw.risk != null && (keepManual.has('risk') || m.custom?.risk != null || !approxEq(raw.risk, autoRisk))) params.risk = raw.risk;
  } else {
    const auto = m.auto || {};
    const effTarget = raw.target != null ? raw.target : auto.target;
    const effMax = raw.max != null ? raw.max : auto.hMax;
    const effMin = raw.min != null ? raw.min : auto.hMin;
    if (effTarget != null && effMax != null && effMax < effTarget) {
      return {
        ok: false,
        error: `El máximo (${fmt(effMax)}) no puede ser menor que el objetivo (${fmt(effTarget)}).`
      };
    }
    if (effMin != null && effMax != null && effMin > effMax) {
      return {
        ok: false,
        error: `El mínimo (${fmt(effMin)}) no puede ser mayor que el máximo (${fmt(effMax)}).`
      };
    }
    if (raw.target != null && (keepManual.has('target') || m.custom?.target != null || !approxEq(raw.target, auto.target))) params.target = raw.target;
    if (raw.max != null && (keepManual.has('max') || m.custom?.max != null || !approxEq(raw.max, auto.hMax))) params.max = raw.max;
    if (raw.min != null && (keepManual.has('min') || m.custom?.min != null || !approxEq(raw.min, auto.hMin))) params.min = raw.min;
  }

  if (!Object.keys(params).length) return { ok: true, params: null, reason: '' };
  const reason = String(payload.reason ?? '').replace(/\s*\n\s*/g, ' ').trim();
  return { ok: true, params, reason };
}
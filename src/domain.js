// src/domain.js — base de src/: estado compartido, motor de salud de métricas
// y modelo de documentación .md (sin DOM).
//
// CAPA: aplicación (src/). No toca el DOM ni conoce los componentes visuales.
// Es la base del grafo interno de src/:
//
//   src/domain.js    ──► components/index.js (utilidades puras), features/index.js (config/constantes QA)
//   src/workspace.js ──► src/domain.js
//   src/views.js     ──► src/{domain,workspace}.js
//   src/app.js       ──► src/{domain,workspace,views}.js

import {
  median, mean, clamp, approxEq, escapeRegExp, fmt
} from '../components/index.js';
import {
  CFG, label, unidad, mide, piso, DUP, ABSOLUTE, isFail, isPass, esEtiquetaOmitida, normalizeRelPath,
  MD_FORMAT, PY_FORMAT,
  getProjectRouteActiveStory, getProjectRouteActivePy, getProjectRoutePyFiles,
  getProjectRouteCommits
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
    acs: [],
    usTitle: '',
    usStory: '',
    storyFields: { como: '', quiero: '', para: '', structured: false },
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
    storyFields: { como: '', quiero: '', para: '', structured: false },
    ruta: '',
    acs: new Map(),
    tests: new Map()
  },
  // Estado global de navegación/análisis de la aplicación.
  ui: {
    tab: 'resumen',
    refMode: 'mediana',
    testIdx: 0
  }
};

/* ══════════════════════════════════════════════════════════════════════
 * 1 · Motor de salud de métricas
 * ══════════════════════════════════════════════════════════════════════ */

const minVal = a => (a?.length ? Math.min(...a) : 0);
const isTimeMetric = c => /^(?:duracion|tiempo)_|_s$/i.test(String(c || ''));
const normRefMode = m => (m === 'promedio' ? 'promedio' : 'mediana');

const NOISE_K = 2;

/** ¿Es la fila que el runner copia del commit anterior cuando el código del test no cambió? */
const esFilaCopiada = r => /^muestra copiada de /i.test(String(r?.mensaje_error || '').trim());

/** Tolerancia mínima de una métrica (TOLERANCIA_MIN de config.json; 0 si no tiene). */
const toleranciaMinima = c => Math.max(0, Number(CFG.TOLERANCIA_MIN?.[c]) || 0);

/**
 * Tolerancia de ruido estimada desde la propia serie: k·σ, con σ obtenida de la mediana de los
 * saltos absolutos entre commits exitosos consecutivos (robusta frente a escalones sostenidos,
 * que son pocos saltos grandes). Queda entre TOLERANCIA_MIN (piso) y PISO (tope): como la mayoría
 * de los commits no toca el código de un test, la mediana de sus saltos tiende a 0 y sin piso la
 * tolerancia quedaría por debajo del ruido real de la medición.
 * Las métricas sin PISO (conteos) usan solo su TOLERANCIA_MIN, que por defecto es 0: son deterministas.
 */
function toleranciaRuido(passVals, col) {
  const cap = piso(col);
  const floor = toleranciaMinima(col);
  if (!(cap > 0)) return floor;
  if (isTimeMetric(col) || passVals.length < 3) return Math.max(cap, floor);
  const diffs = passVals.slice(1).map((y, k) => Math.abs(y - passVals[k]));
  const sigma = median(diffs) / (0.6745 * Math.SQRT2);
  return Math.min(cap, Math.max(floor, NOISE_K * sigma));
}

/** Fracción del objetivo que lleva una métrica de 100 a 0 puntos (ESCALA_RELATIVA); null = escala histórica. */
function escalaRelativaDe(col) {
  if (CFG.ESCALA_SALUD === 'historica') return null;
  const e = CFG.ESCALA_RELATIVA || {};
  const r = Number(e[col] ?? e.default);
  return Number.isFinite(r) && r > 0 ? r : null;
}

/**
 * Límite de 0 puntos de una métrica evolutiva.
 *  - Escala relativa (por defecto): objetivo + tolerancia + r·máx(|objetivo|, unidad), con r de
 *    ESCALA_RELATIVA y unidad = PISO de la métrica (1 en los conteos). El puntaje dice cuánto empeoró
 *    respecto del objetivo, no si el valor es el máximo de la historia.
 *  - Escala histórica (ESCALA_SALUD = "historica"): el máximo histórico exitoso, como antes.
 */
function limiteCeroDe(target, hMax, col, fl) {
  if (target == null) return null;
  const r = escalaRelativaDe(col);
  if (r == null) return hMax;
  const unidad = piso(col) > 0 ? piso(col) : 1;
  return target + fl + r * Math.max(Math.abs(target), unidad);
}

/** Puntaje lineal de una métrica evolutiva: 100 hasta objetivo + tolerancia, 0 en el límite de 0 puntos. */
function puntajeEvolutivo(v, target, lim0, fl, col) {
  if (v == null || target == null || lim0 == null) return 0;
  if (v <= target + fl) return 100;
  const relativa = escalaRelativaDe(col) != null;
  const desde = relativa ? target + fl : target;
  if (lim0 - desde <= (relativa ? 0 : fl)) return 0;
  return Math.round(clamp(100 * (lim0 - v) / (lim0 - desde), 0, 100));
}

/** Commits exitosos seguidos que exige una bajada (mínimo especial) o una subida (escalón) para contar. */
const persistenciaMinima = () => Math.max(1, Math.round(Number(CFG.MIN_ESPECIAL_PERSISTENCIA) || 1));

/**
 * ¿Dejó de ser el nivel de la métrica? Un nivel caduca cuando la serie lo abandonó (quedó sobre él más
 * la tolerancia) y lleva fuera, sin volver, al menos tantos commits exitosos como los que estuvo en él
 * (y nunca menos que la persistencia). Así una regresión sobre una mejora asentada sigue restando el
 * mismo tiempo que duró la mejora, y una bajada antigua que otro commit revirtió deja de penalizar.
 */
function nivelCaducado(passVals, nivel, fl, persist) {
  const dentro = y => y <= nivel + fl;
  const fuera = passVals.length - 1 - passVals.findLastIndex(dentro);
  return fuera >= Math.max(persist, passVals.filter(dentro).length);
}

/**
 * Mínimo especial: tras alcanzar la referencia, una bajada que supera la tolerancia y se mantiene
 * MIN_ESPECIAL_PERSISTENCIA commits exitosos seguidos fija el nivel alcanzado (el mayor valor de esa
 * racha) como objetivo. Una bajada de un solo commit (ruido, o un commit ajeno que se revirtió) no
 * cuenta, y un nivel caducado (`nivelCaducado`) tampoco.
 */
function minimoEspecialDe(passVals, refVal, fl) {
  const persist = persistenciaMinima();
  let reached = false;
  let out = null;
  for (let k = 0; k < passVals.length; k++) {
    const y = passVals[k];
    if (y >= refVal) { reached = true; continue; }
    if (!reached) continue;
    const racha = passVals.slice(k, k + persist);
    if (racha.length < persist) break;
    if (racha.every(z => refVal - z > fl)) {
      const nivel = Math.max(...racha);
      if ((out === null || nivel < out) && !nivelCaducado(passVals, nivel, fl, persist)) out = nivel;
    }
  }
  return out;
}

/**
 * Escalón persistente: la subida que más se conserva hasta hoy. Su tamaño es lo que persiste, no el salto
 * del commit: el mínimo de los valores posteriores menos el nivel de antes, que es el mayor de los
 * MIN_ESPECIAL_PERSISTENCIA commits exitosos anteriores (así ni un pico que se revirtió ni una bajada de
 * un solo commit cuentan como escalón). Exige superar la tolerancia y al menos esa misma cantidad de
 * commits desde la subida. Si más de la mitad del salto se revirtió, ese commit fue sobre todo un pico y
 * se informa el primero en que la serie ya bajó de él. Se informa aunque el puntaje sea 100, porque la
 * mediana puede absorberlo.
 * Devuelve { i (índice en `vals`), desde, hasta, delta } o null.
 */
function escalonPersistenteDe(vals, ok, fl) {
  const persist = persistenciaMinima();
  const idx = vals.flatMap((_, k) => (!ok || ok[k] ? [k] : []));
  let best = null;
  for (let p = 1; p + persist <= idx.length; p++) {
    const desde = Math.max(...idx.slice(Math.max(0, p - persist), p).map(k => vals[k]));
    const hasta = Math.min(...idx.slice(p).map(k => vals[k]));
    const delta = hasta - desde;
    if (!(delta > fl) || (best && delta <= best.delta)) continue;
    best = { i: idx.slice(p).find(k => vals[k] - desde <= 2 * delta), desde, hasta, delta };
  }
  return best;
}

/** Puntaje lineal de una métrica absoluta: 100 con `okLim` o menos, 0 con `riskLim` o más. */
const absScore = (v, okLim, riskLim) => {
  if (v == null || !Number.isFinite(v)) return 0;
  if (v <= okLim) return 100;
  if (v >= riskLim) return 0;
  return Math.round(clamp(100 * (riskLim - v) / (riskLim - okLim), 0, 100));
};

/**
 * Métrica absoluta (no evoluciona): sólo cuenta y umbrales fijos.
 * Se usa para las consultas duplicadas, que no entran en la salud del test.
 */
function absMetric(vals, col, ok, refMode = state.ui.refMode) {
  const n = vals.length, v = vals[n - 1];
  const passVals = ok ? vals.filter((_, k) => ok[k]) : vals;
  const okLim = CFG.DUP_OK;
  const riskLim = CFG.DUP_RISK;
  const score = absScore(v, okLim, riskLim);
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
    delta: null,
    score,
    ref: 'absoluta',
    vals,
    band: { min: 0, max: 0 },
    abs: true,
    custom: null,
    isCustom: false,
    customReason: '',
    auto: { ok: okLim, risk: riskLim, score }
  };
}

/**
 * Métrica evolutiva basada en 3 puntos sobre commits exitosos:
 *  - Mínimo y máximo histórico (hMin, hMax) en commits donde el test pasó.
 *  - Referencia elegida (mediana por defecto, o promedio) sobre esos commits.
 *  - Mínimo especial: si tras haber alcanzado/superado la referencia la métrica
 *    logró bajar por debajo de ella sin fallar, ese mínimo se vuelve el objetivo
 *    de 100 puntos mientras no caduque; en caso contrario el objetivo es la referencia.
 * Si el último commit no pasó, `aplicarAlcanceMetricas` deja la salud en 0: sus valores son
 * los de una corrida fallida y no se comparan con el objetivo.
 */
function scoreMetric(vals, col, ok, refMode = state.ui.refMode) {
  const mode = normRefMode(refMode);
  const v = vals.at(-1);
  const passVals = ok ? vals.filter((_, k) => ok[k]) : vals;
  const fl = toleranciaRuido(passVals, col);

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
      limite0: null,
      escalon: null,
      delta: null,
      score: 0,
      ref: mode,
      vals,
      band: { min: 0, max: 0 },
      noise: null,
      abs: false,
      custom: null,
      isCustom: false,
      customReason: '',
      auto: {
        hMin: null, hMax: null, target: null, targetKind: null, limite0: null,
        score: 0, delta: null, band: { min: 0, max: 0 }
      }
    };
  }

  const hMin = Math.min(...passVals);
  const hMax = Math.max(...passVals);
  const passMed = median(passVals);
  const passAvg = mean(passVals);
  const refVal = mode === 'promedio' ? passAvg : passMed;

  // Las métricas de tiempo son volátiles: su objetivo es siempre la referencia, sin mínimo especial
  const minEspecial = isTimeMetric(col) ? null : minimoEspecialDe(passVals, refVal, fl);

  const target = minEspecial !== null ? minEspecial : refVal;
  const targetKind = minEspecial !== null ? 'min_especial' : mode;
  const limite0 = limiteCeroDe(target, hMax, col, fl);
  const score = puntajeEvolutivo(v, target, limite0, fl, col);
  const escalon = escalonPersistenteDe(vals, ok, fl);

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
    limite0,
    escalon,
    delta,
    score,
    ref: targetKind,
    vals,
    band: { min: target, max: limite0 },
    noise: fl,
    abs: false,
    custom: null,
    isCustom: false,
    customReason: '',
    auto: {
      hMin, hMax, target, targetKind, limite0,
      score, delta, band: { min: target, max: limite0 }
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
    limite0: null,
    escalon: null,
    ok: okLim,
    risk: riskLim,
    delta: null,
    score: 0,
    ref: abs ? 'absoluta' : mode,
    vals: [],
    band: { min: 0, max: 0 },
    abs,
    custom: null,
    isCustom: false,
    customReason: '',
    auto: abs
      ? { ok: okLim, risk: riskLim, score: 0 }
      : {
          hMin: null, hMax: null, target: null, targetKind: null, limite0: null,
          score: 0, delta: null, band: { min: 0, max: 0 }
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
    const okMask = t.ok;
    for (const c of R.cols) {
      if (ABSOLUTE.has(c)) {
        t.metrics[c].refMode = mode;
        continue;
      }
      const prev = t.metrics[c];
      const next = scoreMetric(prev.vals, c, okMask, mode);
      t.metrics[c] = next;
    }
  }
  contarEscalonesComunes(R);
  aplicarAlcanceMetricas(R);
}

/**
 * Analiza las filas del CSV y devuelve el informe completo.
 * También incorpora tests documentados en `state.md.docs` que aún no tienen
 * registros en el CSV (marcados con `unexecuted: true`).
 * @param {object[]} rows filas ya parseadas con `dynamicTyping`.
 */
function findBranchCommitIndex(rawHash, branchCommits) {
  const h = String(rawHash || '').trim().toLowerCase();
  if (!h || !branchCommits?.length) return -1;
  const exact = branchCommits.findIndex(c => String(c.hash || '').toLowerCase() === h);
  if (exact >= 0) return exact;
  return branchCommits.findIndex(c => {
    const ch = String(c.hash || '').toLowerCase();
    return ch && (ch.startsWith(h) || h.startsWith(ch));
  });
}

export function analyze(rows, refMode = state.ui.refMode) {
  const mode = normRefMode(refMode);
  const branchCommits = getProjectRouteCommits();
  const filterByBranch = branchCommits.length > 0;
  let validRows = (rows || []).filter(r => r.git_version != null && String(r.git_version).trim() !== '');
  let excludedNonMainCommits = 0;

  if (filterByBranch && validRows.length) {
    const ignoredHashes = new Set();
    validRows = validRows.filter(r => {
      if (findBranchCommitIndex(r.git_version, branchCommits) >= 0) return true;
      ignoredHashes.add(String(r.git_version).trim().toLowerCase());
      return false;
    });
    excludedNonMainCommits = ignoredHashes.size;
  }

  const sampleRow = validRows[0] || {};
  let cols = Object.keys(sampleRow).filter(
    k => k !== 'git_version'
      && !/(^|_)id$/i.test(k)
      && validRows.some(r => typeof r[k] === 'number' && Number.isFinite(r[k]))
  );
  if (!cols.length) {
    cols = [...new Set((CFG.METRIC_SECTIONS || []).flatMap(s => s.metricas || []))];
  }

  // Fecha de un commit: la del commit en git (lista de la rama), no la de la ejecución de sus tests.
  // La fecha de ejecución (la más temprana de sus filas) queda aparte, y es la única cuando no hay rama.
  const cm = new Map();
  validRows.forEach(r => {
    const hash = String(r.git_version).trim();
    const f = String(r.fecha_ejecucion), c = cm.get(hash);
    if (!c || f < c.fechaEjecucion) cm.set(hash, { hash, fecha: f, fechaEjecucion: f });
  });
  const commits = [...cm.values()];
  if (filterByBranch) {
    for (const c of commits) {
      const fechaCommit = branchCommits[findBranchCommitIndex(c.hash, branchCommits)]?.fecha;
      if (fechaCommit) c.fecha = String(fechaCommit);
    }
    commits.sort((a, b) => findBranchCommitIndex(a.hash, branchCommits) - findBranchCommitIndex(b.hash, branchCommits));
  }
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
      const passReps = e.reps.filter(isPass);
      const ok = passReps.length > 0;
      const sampleReps = ok ? passReps : e.reps;
      const vals = Object.fromEntries(cols.map(c => {
        // Una celda vacía significa "no medido en esta repetición", no cero
        const conValor = rs => rs.filter(r => String(r[c] ?? '').trim() !== '');
        let medidas = conValor(sampleReps);
        // La fila copiada del commit anterior (runner con REDUCIR_SIN_CAMBIOS / REDUCIR_POR_TEST) solo
        // completa el tiempo. En las demás métricas, si el commit tiene medición propia, se usa solo esa:
        // si no, la mediana promediaría el valor propio con el copiado y suavizaría la serie.
        if (!isTimeMetric(c)) {
          const propias = medidas.filter(r => !esFilaCopiada(r));
          if (propias.length) medidas = propias;
        }
        const nums = (medidas.length ? medidas : conValor(e.reps)).map(r => +r[c] || 0);
        return [c, isTimeMetric(c) ? minVal(nums) : median(nums)];
      }));
      const em = {};
      e.reps.filter(isFail).forEach(r => { const m = String(r.mensaje_error || '').trim(); if (m) em[m] = (em[m] || 0) + 1; });
      const ems = Object.entries(em).sort((a, b) => b[1] - a[1]);
      const sample = e.reps.at(-1) || {};
      return {
        i: e.i,
        ok,
        vals, np: passReps.length, nr: e.reps.length,
        err: ems[0]?.[0] || '',
        rutaCompleta: String(sample.ruta_completa || '').trim(),
        moduloArchivo: String(sample.modulo_archivo || '').trim(),
        marcadores: String(sample.marcadores || '').trim()
      };
    });

    const lastE = ent.at(-1);
    const okMask = ent.map(e => e.ok);
    const metrics = Object.fromEntries(cols.map(c => [
      c,
      (ABSOLUTE.has(c) ? absMetric : scoreMetric)(
        ent.map(e => e.vals[c]),
        c,
        okMask,
        mode
      )
    ]));
    const rutaParts = lastE.rutaCompleta ? lastE.rutaCompleta.split('::') : [];
    const filePath = (rutaParts[0] || lastE.moduloArchivo || '').replace(/\\/g, '/').trim();
    const nodeFunc = String((rutaParts.length > 1 ? rutaParts.at(-1) : name) || name).replace(/\[.*\]$/, '').trim();

    tests.push({
      name, skipping: false, unexecuted: false,
      errMsg: lastE.ok ? '' : lastE.err,
      absent: last >= 0 ? lastE.i !== last : false, score: 100,
      nCommits: ent.length, metrics,
      dup: 0, xs: ent.map(e => e.i),
      ok: okMask,
      passRatios: ent.map(e => `${e.np}/${e.nr}`),
      rutaCompleta: lastE.rutaCompleta, filePath, nodeFunc,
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
      skipping: false,
      unexecuted: true,
      errMsg: '',
      absent: commits.length > 0,
      score: 0,
      nCommits: 0,
      metrics,
      dup: 0,
      xs: [],
      ok: [],
      passRatios: [],
      rutaCompleta: filePath ? `${filePath}::${firma}` : firma,
      filePath,
      nodeFunc: firma,
      moduloArchivo,
      marcadores: ''
    });
  }

  tests.sort((a, b) => a.name.localeCompare(b.name));

  const R = {
    cols, commits, last: last >= 0 ? commits[last] : null, tests, global: 0, globalEvaluable: false,
    refMode: mode,
    excludedNonMainCommits,
    dupTests: 0,
    perCommit: commits.map((_, i) => ({ n: tests.filter(t => t.xs.includes(i)).length }))
  };
  contarEscalonesComunes(R);
  aplicarAlcanceMetricas(R);
  return R;
}

/**
 * Avisos de la medición de un test: lo que el puntaje no dice y conviene comprobar. No cambian la salud,
 * salvo `no_pasa`, que explica por qué es 0. Cada uno es { id, corto, texto }.
 *  - no_pasa: pasó en algún commit, pero no en el último.
 *  - sin_asentar: con menos de OBJETIVO_MIN_COMMITS commits exitosos el objetivo sale de esos mismos
 *    valores, así que un 100 no dice nada todavía. Si el test no pasa, basta con `no_pasa`.
 *  - salto_consultas: las consultas se multiplicaron o dividieron por AVISO_SALTO_CONSULTAS o más entre dos
 *    commits exitosos seguidos; el test puede haber pasado sin llegar al código que prueba.
 */
function avisosDe(t, R) {
  if (t.unexecuted || t.skipping || t.excluded) return [];
  const hash = k => String(R.commits[t.xs[k]]?.hash || '').slice(0, 7);
  const idx = t.ok.flatMap((ok, k) => (ok ? [k] : []));
  if (!idx.length) return [];
  const out = [];

  if (t.failing) {
    const ult = idx.at(-1);
    out.push({
      id: 'no_pasa',
      corto: 'No pasa',
      texto: `No pasa en el último commit: falla desde ${hash(ult + 1)} (la última vez que pasó fue en ${hash(ult)}). Su salud es 0 y las medidas mostradas son de una corrida fallida.`
    });
  }

  const minCommits = Math.round(Number(CFG.OBJETIVO_MIN_COMMITS) || 0);
  if (!t.failing && idx.length < minCommits) {
    out.push({
      id: 'sin_asentar',
      corto: 'Sin asentar',
      texto: `Objetivo sin asentar: pasa en ${idx.length} ${idx.length === 1 ? 'commit' : 'commits'} (se piden ${minCommits}). El objetivo sale de esos mismos valores, así que la salud todavía no dice si el costo es alto.`
    });
  }

  const factor = Number(CFG.AVISO_SALTO_CONSULTAS) || 0;
  const consultas = t.metrics.consultas_db;
  if (factor > 1 && consultas && !consultas.ignored) {
    let salto = null;
    for (let p = 1; p < idx.length; p++) {
      const a = consultas.vals[idx[p - 1]];
      const b = consultas.vals[idx[p]];
      const veces = Math.max(a, b) / Math.max(1, Math.min(a, b));
      if (veces >= factor && (!salto || veces > salto.veces)) salto = { a, b, veces, k: idx[p] };
    }
    if (salto) {
      out.push({
        id: 'salto_consultas',
        corto: 'Salto de consultas',
        texto: `Las consultas pasan de ${fmt(salto.a)} a ${fmt(salto.b)} en ${hash(salto.k)} sin que cambie el resultado: comprobar que el test llega al código que prueba en los dos tramos (por ejemplo, que no lo redirigen al ingreso).`
      });
    }
  }
  return out;
}

/**
 * Completa cada escalón con cuántos tests de la historia suben en esa métrica en el mismo commit
 * (`suben` de `medidos`, los que pasan en ese commit y en su commit exitoso anterior). Si suben casi
 * todos, la causa es común (una dependencia, el middleware, una vista compartida) y no propia del test.
 */
function contarEscalonesComunes(R) {
  for (const c of R.cols) {
    if (ABSOLUTE.has(c)) continue;
    const porCommit = new Map();
    for (const t of R.tests) {
      const m = t.metrics[c];
      if (t.unexecuted || m.noise == null) continue;
      let prev = null;
      t.ok.forEach((ok, k) => {
        if (!ok) return;
        if (prev !== null) {
          const n = porCommit.get(t.xs[k]) || { suben: 0, medidos: 0 };
          n.medidos++;
          if (m.vals[k] - m.vals[prev] > m.noise) n.suben++;
          porCommit.set(t.xs[k], n);
        }
        prev = k;
      });
    }
    for (const t of R.tests) {
      const e = t.metrics[c].escalon;
      if (e) Object.assign(e, porCommit.get(t.xs[e.i]));
    }
  }
}

/* ══════════════════════════════════════════════════════════════════════
 * 1b · Alcance de métricas por test (etiquetas del sistema del .md)
 * ══════════════════════════════════════════════════════════════════════ */

/** Normaliza un nombre de métrica para comparar: minúsculas, sin tildes ni separadores. */
const normMetrica = s => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9*]+/g, '');

const SEP_RE = /^(.*?)\s*(?::|—|–|\s-\s)\s*([\s\S]*)$/;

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

/* ── Etiquetas del sistema (sección 8 del caso en el .md) ──
 * Cada etiqueta puede estar ausente, afirmada (`sin_db`) o negada (`!sin_db`).
 * Verificación y aplicación son procesos independientes y válidos para cualquier etiqueta:
 *   · verificarEtiquetas: evalúa SOLO las etiquetas que no están escritas y escribe las que correspondan.
 *   · metricasIgnoradasPorEtiquetasDe: solo lee las etiquetas escritas; una etiqueta negada no se aplica.
 * Las definiciones (qué se verifica y qué se aplica) viven en CFG.ETIQUETAS.
 */

const etiquetasDefinidas = () =>
  (Array.isArray(CFG.ETIQUETAS) ? CFG.ETIQUETAS : []).filter(d => d?.id);

/** Etiquetas fijas (un id, un switch). Las dinámicas, como el ajuste de salud, se escriben con otro formato. */
const etiquetasFijas = () => etiquetasDefinidas().filter(d => !d.dinamica);

/* ── Ajuste de salud por métrica (etiqueta dinámica `ajuste_salud`) ──
 * Formato en la sección 8: `<metrica>:sum_<N>` o `<metrica>:res_<N>`, con N entre 0 y 100, y `!` delante
 * para dejarla escrita sin aplicarla. La métrica es una columna del CSV, su nombre corto o un patrón con `*`.
 *   sum_N: la salud de la métrica sube un N % de lo que le falta para 100 (sum_100 la deja en 100).
 *   res_N: la salud de la métrica baja un N % de lo que tiene (res_100 la deja en 0).
 * N = 0 no cambia nada. El resultado siempre queda entre 0 y 100.
 */
const AJUSTE_SALUD_RE = /^(.+?):(sum|res)_(\d{1,3})$/;

/** Definición de la etiqueta dinámica de ajuste de salud en CFG.ETIQUETAS (null si no está). */
export const definicionAjusteSalud = () => etiquetasDefinidas().find(d => d.dinamica === 'ajuste_salud') || null;

/** `{ metrica, modo: 'sum' | 'res', pct }` de un id de etiqueta, o null si no es un ajuste de salud. */
export function parseAjusteSalud(id) {
  const m = String(id || '').trim().toLowerCase().replace(/^!/, '').match(AJUSTE_SALUD_RE);
  if (!m) return null;
  const metrica = m[1].trim();
  const pct = Number(m[3]);
  if (!metrica || pct > 100) return null;
  return { metrica, modo: m[2], pct };
}

/** Id de etiqueta de un ajuste de salud. */
export function formatAjusteSalud({ metrica = '', modo = 'sum', pct = 0 } = {}) {
  const n = Math.max(0, Math.min(100, Math.round(Number(pct) || 0)));
  return `${String(metrica).trim().toLowerCase()}:${modo === 'res' ? 'res' : 'sum'}_${n}`;
}

/** Salud de una métrica tras un ajuste: sum sube hacia 100 y res baja hacia 0, en un `pct` % del tramo. */
export function aplicarAjusteSaludAPuntaje(score, modo, pct) {
  const s = clamp(Number(score) || 0, 0, 100);
  const f = clamp(Number(pct) || 0, 0, 100) / 100;
  return Math.round(clamp(modo === 'res' ? s - s * f : s + (100 - s) * f, 0, 100));
}

/**
 * Ajustes de salud escritos en un test, en el orden del .md:
 * [{ id, estado: 'on' | 'off', metrica, modo, pct, cols }]. `cols` son las columnas a las que apunta.
 */
export function ajustesSaludDe(t, cols = state.report.data?.cols || []) {
  if (!definicionAjusteSalud()) return [];
  const out = [];
  for (const [id, estado] of etiquetasDe(t)) {
    const a = parseAjusteSalud(id);
    if (a) out.push({ id, estado, ...a, cols: columnasDePatron(a.metrica, cols) });
  }
  return out;
}

/** Etiquetas escritas en un texto: Map(id → 'on' | 'off'), donde 'off' es la negada con `!`. */
export function parseEtiquetas(texto) {
  const out = new Map();
  for (const raw of String(texto || '').split(/[\n,;]+/)) {
    const tok = raw.replace(/^\s*(?:[-*•]\s+)/, '').replace(/`/g, '').trim().toLowerCase();
    if (!tok || /^(ninguna?|n\/a|-)\.?$/.test(tok)) continue;
    const off = tok.startsWith('!');
    const id = (off ? tok.slice(1) : tok).trim();
    if (id) out.set(id, off ? 'off' : 'on');
  }
  return out;
}

/** Etiquetas del sistema escritas en la documentación de un test. */
export const etiquetasDe = t => parseEtiquetas(mdInfoDe(t)?.data?.etiquetas);

const serializarEtiquetas = m => [...m].map(([id, st]) => (st === 'off' ? `!${id}` : id)).join('\n');

/** Verificación de una etiqueta: ¿corresponde al test? Solo evalúa; no escribe nada. */
function verificarEtiqueta(def, t, cols) {
  const passIdx = (t.ok || []).flatMap((flag, k) => (flag ? [k] : []));
  const claves = (def.cuando_cero || []).filter(c => cols.includes(c) && t.metrics?.[c]);
  if (!claves.length || !passIdx.length) return false;
  return claves.every(c => passIdx.every(k => Number(t.metrics[c].vals[k]) === 0));
}

/**
 * Verificación de etiquetas: para cada test con caso en el .md evalúa solo las etiquetas que no están
 * escritas (ni afirmadas ni negadas) y escribe en el .md las que correspondan.
 * Devuelve la cantidad de tests cuyo caso recibió etiquetas nuevas.
 */
export function verificarEtiquetas(R = state.report.data) {
  if (!R || !state.md.raw) return 0;
  let tocados = 0;
  for (const t of R.tests) {
    const info = mdInfoDe(t);
    if (!info?.data) continue;
    const doc = info.data;
    const tags = parseEtiquetas(doc.etiquetas);
    let cambio = false;
    // Migración: "Omitido" dejó de ser una prioridad del campo Etiqueta QA y pasó a ser una etiqueta del sistema
    if (esEtiquetaOmitida(doc.etiqueta)) {
      const def = etiquetasDefinidas().find(d => d.omite_test);
      if (def) {
        state.md.raw = upsertDocCampoEnMd(state.md.raw, {
          labelId: info.labelId, titulo: doc.titulo || t.name, testName: t.name,
          campo: 'etiqueta', valor: '', removeIfEmpty: true
        });
        doc.etiqueta = '';
        if (!tags.has(String(def.id).toLowerCase())) tags.set(String(def.id).toLowerCase(), 'on');
        cambio = true;
      }
    }
    const pendientes = t.unexecuted ? [] : etiquetasFijas().filter(d => !tags.has(String(d.id).toLowerCase()));
    for (const def of pendientes) {
      if (verificarEtiqueta(def, t, R.cols)) {
        tags.set(String(def.id).toLowerCase(), 'on');
        cambio = true;
      }
    }
    if (!cambio) continue;
    const valor = serializarEtiquetas(tags);
    state.md.raw = upsertDocCampoEnMd(state.md.raw, {
      labelId: info.labelId, titulo: doc.titulo || t.name, testName: t.name, campo: 'etiquetas', valor
    });
    doc.etiquetas = normalizeDocDisplay(valor);
    tocados++;
  }
  return tocados;
}

/** Aplicación de etiquetas: solo lee las del test. Map(columna → { tag, motivo }) de las métricas sin uso. */
export function metricasIgnoradasPorEtiquetasDe(t, cols) {
  const out = new Map();
  if (!t) return out;
  const tags = etiquetasDe(t);
  for (const def of etiquetasDefinidas()) {
    if (tags.get(String(def.id).toLowerCase()) !== 'on') continue;
    const motivo = String(def.motivo || 'No aplica').trim();
    for (const pat of (def.metricas || [])) {
      for (const c of columnasDePatron(pat, cols)) {
        if (!out.has(c)) out.set(c, { tag: def.id, motivo });
      }
    }
  }
  return out;
}

/** Etiqueta escrita y afirmada que excluye el test completo de la salud (null si no hay). */
function exclusionPorEtiquetasDe(t) {
  const tags = etiquetasDe(t);
  return etiquetasDefinidas().find(
    d => d.excluye_test && tags.get(String(d.id).toLowerCase()) === 'on'
  ) || null;
}

/**
 * ¿El test está omitido? Por una etiqueta afirmada con `omite_test`, o por un "Omitido"
 * heredado en el campo Etiqueta QA que aún no se migró (y cuya etiqueta no está negada).
 */
function omisionPorEtiquetasDe(t) {
  const tags = etiquetasDe(t);
  const defs = etiquetasDefinidas().filter(d => d.omite_test);
  if (defs.some(d => tags.get(String(d.id).toLowerCase()) === 'on')) return true;
  return esEtiquetaOmitida(mdInfoDe(t)?.data?.etiqueta)
    && defs.every(d => tags.get(String(d.id).toLowerCase()) !== 'off');
}

/** ¿Alguna etiqueta escrita y afirmada pide la marca @pytest.mark.skip en el código del test? */
export function marcaSkipPorEtiquetasDe(t) {
  const tags = etiquetasDe(t);
  return etiquetasDefinidas().some(d => d.marca_skip && tags.get(String(d.id).toLowerCase()) === 'on');
}

/**
 * Color con que una etiqueta pide resaltar la fila del test: 'amarillo', 'gris' o '' (no resalta).
 * `resalta_fila: true` (configuraciones anteriores) equivale a 'amarillo'.
 */
export function colorResaltadoDe(def) {
  const v = def?.resalta_fila;
  if (v === true) return 'amarillo';
  const s = String(v || '').trim().toLowerCase();
  return s === 'amarillo' || s === 'gris' ? s : '';
}

/** Color de resaltado de la fila del test: el de la primera etiqueta afirmada que lo pide, en el orden de CFG.ETIQUETAS. */
function resaltadoPorEtiquetasDe(t) {
  const tags = etiquetasDe(t);
  const def = etiquetasDefinidas().find(d => colorResaltadoDe(d) && tags.get(String(d.id).toLowerCase()) === 'on');
  return def ? colorResaltadoDe(def) : '';
}

/**
 * Etiquetas del sistema de un test para la interfaz: primero las definidas en CFG.ETIQUETAS
 * y después las escritas en el .md que no están definidas (no tienen efecto).
 * Cada una: { id, estado: 'on' | 'off' | '', motivo, definida }.
 */
export function etiquetasSistemaDe(t) {
  const tags = etiquetasDe(t);
  const defs = etiquetasFijas();
  const conAjuste = Boolean(definicionAjusteSalud());
  const out = defs.map(d => {
    const id = String(d.id).toLowerCase();
    return { id, estado: tags.get(id) || '', motivo: String(d.motivo || '').trim(), definida: true, resalta: colorResaltadoDe(d) };
  });
  const conocidas = new Set(out.map(e => e.id));
  for (const [id, estado] of tags) {
    if (conocidas.has(id) || (conAjuste && parseAjusteSalud(id))) continue;
    out.push({ id, estado, motivo: 'No definida en config.json; no tiene efecto', definida: false });
  }
  return out;
}

/**
 * Escribe en el .md el estado de una etiqueta del sistema de un test:
 * 'on' la afirma, 'off' la niega (`!id`) y '' la quita. Devuelve true si el .md cambió.
 * Si el campo queda sin etiquetas, se elimina del caso.
 */
export function setEtiquetaSistema(t, id, estado) {
  const info = mdInfoDe(t);
  if (!info?.data || !state.md.raw) return false;
  const key = String(id || '').trim().toLowerCase().replace(/^!/, '');
  if (!key) return false;
  const doc = info.data;
  const tags = parseEtiquetas(doc.etiquetas);
  const prev = tags.get(key) || '';
  const next = estado === 'on' || estado === 'off' ? estado : '';
  if (prev === next) return false;
  if (next) tags.set(key, next);
  else tags.delete(key);
  const valor = serializarEtiquetas(tags);
  state.md.raw = upsertDocCampoEnMd(state.md.raw, {
    labelId: info.labelId, titulo: doc.titulo || t.name, testName: t.name,
    campo: 'etiquetas', valor, removeIfEmpty: !valor
  });
  doc.etiquetas = valor ? normalizeDocDisplay(valor) : '';
  return true;
}

/**
 * Reemplaza en el .md la etiqueta `prevId` por `nextId` con el estado dado, en el mismo lugar de la lista
 * (sirve para editar un ajuste de salud). Sin `prevId` la agrega al final; sin `nextId` o con estado ''
 * la quita. Devuelve true si el .md cambió.
 */
export function reemplazarEtiquetaSistema(t, prevId, nextId, estado) {
  const info = mdInfoDe(t);
  if (!info?.data || !state.md.raw) return false;
  const norm = id => String(id || '').trim().toLowerCase().replace(/^!/, '');
  const prev = norm(prevId);
  const next = norm(nextId);
  const st = estado === 'on' || estado === 'off' ? estado : '';
  const doc = info.data;
  const tags = parseEtiquetas(doc.etiquetas);
  const nuevas = new Map();
  let puesta = false;
  for (const [id, e] of tags) {
    if (id === prev) {
      if (next && st && !puesta) { nuevas.set(next, st); puesta = true; }
      continue;
    }
    if (id === next) {
      if (next && st && !puesta) { nuevas.set(next, st); puesta = true; }
      continue;
    }
    nuevas.set(id, e);
  }
  if (next && st && !puesta) nuevas.set(next, st);
  const antes = serializarEtiquetas(tags);
  const valor = serializarEtiquetas(nuevas);
  if (antes === valor) return false;
  state.md.raw = upsertDocCampoEnMd(state.md.raw, {
    labelId: info.labelId, titulo: doc.titulo || t.name, testName: t.name,
    campo: 'etiquetas', valor, removeIfEmpty: !valor
  });
  doc.etiquetas = valor ? normalizeDocDisplay(valor) : '';
  return true;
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

const AJUSTE_KEYS = {
  obj: 'target',
  max: 'max',
  min: 'min',
  ok: 'ok',
  risk: 'risk'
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
 * Parsea la sección "5. Ajustes de gráficos (Parámetros manuales)".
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
      const kv = token.trim().match(/^([a-zA-Z]+)\s*=\s*([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)$/);
      if (!kv) continue;
      const key = AJUSTE_KEYS[kv[1].toLowerCase()];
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

/** Texto normalizado de la sección 5 (vacío si no hay ajustes). */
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
  }
  return out;
}

/** Aplica (de forma idempotente) ajustes manuales sobre una métrica a partir de `m.auto`. */
function aplicarAjusteSobreMetrica(m, col, ov) {
  if (m.abs) {
    const base = m.auto || { ok: CFG.DUP_OK, risk: CFG.DUP_RISK, score: m.score };
    const hasOk = ov?.ok != null && Number.isFinite(ov.ok);
    const hasRisk = ov?.risk != null && Number.isFinite(ov.risk);
    const okLim = hasOk ? ov.ok : base.ok;
    const riskLim = hasRisk ? ov.risk : base.risk;

    m.ok = okLim;
    m.risk = riskLim;
    m.score = absScore(m.v, okLim, riskLim);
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
  const fl = m.noise ?? piso(col);

  const target = hasTarget ? ov.target : base.target;
  const hMin = hasMin ? ov.min : base.hMin;
  const targetKind = hasTarget ? 'manual' : base.targetKind;
  // `max` del .md es la línea de 0 puntos. Sin él, el límite se recalcula desde el objetivo vigente.
  const limite0 = hasMax ? ov.max : (hasTarget ? limiteCeroDe(target, base.hMax, col, fl) : base.limite0);

  m.target = target;
  m.hMax = base.hMax;
  m.hMin = hMin;
  m.limite0 = limite0;
  m.targetKind = targetKind;
  m.ref = targetKind || m.refMode;
  m.band = { min: target ?? 0, max: limite0 ?? 0 };
  m.isCustom = hasTarget || hasMax || hasMin;
  m.custom = m.isCustom
    ? {
        ...(hasTarget ? { target } : {}),
        ...(hasMax ? { max: limite0 } : {}),
        ...(hasMin ? { min: hMin } : {})
      }
    : null;
  m.customReason = m.isCustom ? (ov?.reason || '') : '';

  if (!m.isCustom) {
    m.score = base.score;
    m.delta = base.delta;
    return;
  }

  m.score = target === null ? 0 : puntajeEvolutivo(m.v, target, limite0, fl, col);
  m.delta = target == null
    ? null
    : target !== 0
      ? ((m.v - target) / Math.abs(target)) * 100
      : (m.v > fl ? Infinity : 0);
}

/**
 * Devuelve el texto de la sección 5 tras fijar (`ajuste` = { params, reason })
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
 * (Re)calcula lo que depende de qué métricas aplican a cada test según sus etiquetas
 * del sistema y sus ajustes manuales: actualiza salud, estado y duplicadas.
 */
export function aplicarAlcanceMetricas(R = state.report.data) {
  if (!R) return;
  for (const t of R.tests) {
    t.skipping = omisionPorEtiquetasDe(t);
    const excl = exclusionPorEtiquetasDe(t);
    t.excluded = excl ? String(excl.motivo || 'Excluido').trim() : '';
    t.excludedTag = excl ? String(excl.id) : '';
    t.excludedShort = excl ? String(excl.corto || 'EXCL').trim() : '';
    t.excludedBadge = excl ? String(excl.badge || 'Excluido').trim() : '';
    t.resaltada = resaltadoPorEtiquetasDe(t);
    // Un test que no pasa en su último commit vale 0, sin ajustes: sus medidas son de una corrida fallida
    t.failing = !t.unexecuted && !t.ok.at(-1);
    const ign = metricasIgnoradasPorEtiquetasDe(t, R.cols);
    const aj = ajustesDe(t, R.cols);
    const ajSalud = ajustesSaludDe(t, R.cols).filter(a => a.estado === 'on');
    for (const c of R.cols) {
      const m = t.metrics[c];
      m.scoreSinAjuste = null;
      m.ajustesSalud = [];
      if (!t.unexecuted) {
        aplicarAjusteSobreMetrica(m, c, aj.get(c) || null);
        // Ajuste de salud (etiqueta dinámica): se aplica sobre el puntaje ya calculado, en el orden del .md
        const propios = ajSalud.filter(a => a.cols.includes(c));
        if (propios.length) {
          m.scoreSinAjuste = m.score;
          for (const a of propios) m.score = aplicarAjusteSaludAPuntaje(m.score, a.modo, a.pct);
          m.ajustesSalud = propios.map(a => ({ id: a.id, modo: a.modo, pct: a.pct }));
        }
        if (t.failing && !m.abs) m.score = 0;
      }
      m.ignored = ign.has(c);
      m.ignoredReason = ign.get(c)?.motivo || '';
    }
    t.avisos = avisosDe(t, R);
    if (t.unexecuted || t.excluded) {
      t.score = 0;
      t.dup = 0;
      continue;
    }
    const sc = R.cols.filter(c => !ABSOLUTE.has(c) && !ign.has(c));
    let score = t.failing ? 0 : sc.length ? Math.round(sc.reduce((s, c) => s + t.metrics[c].score, 0) / sc.length) : 100;
    t.score = score;
    t.dup = (!ign.has(DUP) && t.metrics[DUP]?.v) || 0;
  }
  const evaluados = R.tests.filter(t => !t.skipping && !t.unexecuted && !t.excluded);
  R.global = evaluados.length ? Math.round(evaluados.reduce((s, t) => s + t.score, 0) / evaluados.length) : 0;
  R.globalEvaluable = evaluados.length > 0;
  R.dupTests = R.tests.filter(t => !t.unexecuted && !t.excluded && t.dup > (t.metrics[DUP]?.ok ?? CFG.DUP_OK)).length;
}

/* ══════════════════════════════════════════════════════════════════════
 * 2 · Documentación .md: parseo, consulta y escritura de bloques
 * ══════════════════════════════════════════════════════════════════════ */

const DOC_ORDER = ['setup', 'pasos', 'oraculo', 'teardown', 'ajustes', 'etiqueta', 'observacion', 'etiquetas'];

const DOC_FIELDS = {
  setup: {
    defaultHeader: MD_FORMAT.fieldHeaders.setup,
    matchRe: /^[ \t]*(?:\d+\.\s*|[-*]\s*)?\*\*Setup[^:\n]*:\*\*/im
  },
  pasos: {
    defaultHeader: MD_FORMAT.fieldHeaders.pasos,
    matchRe: /^[ \t]*(?:\d+\.\s*|[-*]\s*)?\*\*Ejecuci[oó]n[^:\n]*:\*\*/im
  },
  oraculo: {
    defaultHeader: MD_FORMAT.fieldHeaders.oraculo,
    matchRe: /^[ \t]*(?:\d+\.\s*|[-*]\s*)?\*\*Verificaci[oó]n[^:\n]*:\*\*/im
  },
  teardown: {
    defaultHeader: MD_FORMAT.fieldHeaders.teardown,
    matchRe: /^[ \t]*(?:\d+\.\s*|[-*]\s*)?\*\*Teardown[^:\n]*:\*\*/im
  },
  ajustes: {
    defaultHeader: MD_FORMAT.fieldHeaders.ajustes,
    matchRe: /^[ \t]*(?:\d+\.\s*|[-*]\s*)?\*\*(?:Ajustes(?:\s+de\s+gr[aá]ficos)?|Par[aá]metros\s+manuales)[^:\n]*:\*\*/im
  },
  etiqueta: {
    defaultHeader: MD_FORMAT.fieldHeaders.etiqueta,
    matchRe: /^[ \t]*(?:\d+\.\s*|[-*]\s*)?\*\*Etiqueta(?!s)[^:\n]*:\*\*/im
  },
  observacion: {
    defaultHeader: MD_FORMAT.fieldHeaders.observacion,
    matchRe: /^[ \t]*(?:\d+\.\s*|[-*]\s*)?\*\*Observaci[oó]n[^:\n]*:\*\*/im
  },
  etiquetas: {
    defaultHeader: MD_FORMAT.fieldHeaders.etiquetas,
    matchRe: /^[ \t]*(?:\d+\.\s*|[-*]\s*)?\*\*Etiquetas[^:\n]*:\*\*/im
  }
};

// Cualquier campo numerado en negrita cierra al anterior, aunque no sea parte del formato vigente.
const NEXT_DOC_OR_HEADING = /^[ \t]*(?:\d+\.\s*\*\*[^\n]*?:\*\*|(?:[-*]\s*)?\*\*(?:Setup|Ejecuci[oó]n|Verificaci[oó]n|Teardown|Ajustes(?:\s+de\s+gr[aá]ficos)?|Par[aá]metros\s+manuales|Etiqueta|Observaci[oó]n)[^:\n]*:\*\*|#{2,4}\s)/im;

const CASE_BLOCK_RE = id => new RegExp(
  `(^###\\s+\\[${escapeRegExp(id)}\\][^\\n]*\\n)([\\s\\S]*?)(?=\\n#{2,3}\\s|\\n---+[ \\t]*(?:\\n|$)|(?![\\s\\S]))`,
  'im'
);

const AC_SECTION_RE = /(^##\s+Criterios de Aceptaci[oó]n[^\n]*\n)([\s\S]*?)(?=\n---+[ \t]*(?:\n|$)|\n##\s|(?![\s\S]))/im;
const CASES_SECTION_RE = /^##\s+Casos de Prueba[^\n]*/im;

/** Ruta de implementación global declarada en la cabecera del .md. */
export function extraerRutaDocumentoMd(mdContent) {
  state.md.ruta = '';
  if (mdContent) {
    const raw = String(mdContent);
    const firstCase = raw.search(/^###\s+\[AC\d+[-_]\d+[a-z]?\]/im);
    const headerOnly = firstCase >= 0 ? raw.slice(0, firstCase) : raw;
    const m = headerOnly.match(/\*\*Ruta Implementaci[oó]n:\*\*\s*`([^`]+)`/i);
    if (m) state.md.ruta = m[1].replace(/\\/g, '/').trim();
  }
  return state.md.ruta;
}

function parseNotaBlock(caseBody) {
  const m = caseBody.match(/^####\s+Notas\s*:?[ \t]*(?:\n|$)/im);
  if (!m) return { found: false, text: '' };
  let after = caseBody.slice(m.index + m[0].length);
  const nextH = after.search(/^#{2,4}\s/m);
  if (nextH >= 0) after = after.slice(0, nextH);
  const text = after
    .split('\n')
    .map(line => line.replace(/^\s*>[ \t]?/, ''))
    .join('\n')
    .trim();
  return { found: true, text };
}

function formatNotaBlock(nota, heading = '#### Notas:') {
  const clean = String(nota || '').replace(/\r\n/g, '\n').trim();
  if (!clean) return `${heading}\n>`;
  const quoted = clean
    .split('\n')
    .map(line => (line.trim() === '' ? '>' : `> ${line}`))
    .join('\n');
  return `${heading}\n${quoted}`;
}

/** Inserta un bloque autocontenido de caso al final de `## Casos de Prueba` (sin forzar orden). */
function appendCaseToCasesSection(rawMd, caseBlock) {
  const base = String(rawMd || '').replace(/\r\n/g, '\n');
  const block = String(caseBlock || '').trimEnd();
  if (!block) return base;

  const casesMatch = base.match(CASES_SECTION_RE);
  if (casesMatch) {
    const afterHeadIdx = casesMatch.index + casesMatch[0].length;
    const tail = base.slice(afterHeadIdx);
    const nextH2 = tail.search(/\n##\s/);
    if (nextH2 >= 0) {
      const insertAt = afterHeadIdx + nextH2;
      const before = base.slice(0, insertAt).trimEnd();
      const after = base.slice(insertAt).replace(/^\n+/, '');
      return `${before}\n\n${block}\n\n${after}`.replace(/\n{3,}/g, '\n\n').trimEnd() + '\n';
    }
    return `${base.trimEnd()}\n\n${block}\n`.replace(/\n{3,}/g, '\n\n');
  }

  const sep = base.trim() ? '\n\n---\n\n' : '';
  return `${base.trimEnd()}${sep}${MD_FORMAT.casesSectionHeader}\n\n${block}\n`.replace(/\n{3,}/g, '\n\n');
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
    .map(line => line.trim().replace(/^(?:•\s*|[-*]\s+)/, '').trim())
    .filter(Boolean)
    .map(line => `    - ${line}`);
  return lines.length ? `${headerLine}\n${lines.join('\n')}` : headerLine;
}

/** Inserta o actualiza un campo (setup/pasos/oraculo/teardown) del caso de prueba. */
export function upsertDocCampoEnMd(
  rawMd,
  { labelId, titulo = '', testName = '', campo, valor = '', removeIfEmpty = false }
) {
  const cfg = DOC_FIELDS[campo];
  if (!cfg) return String(rawMd || '');

  let base = String(rawMd || '').replace(/\r\n/g, '\n');
  const hasContent = Boolean(String(valor || '').trim());
  const defaultBlock = formatDocBlock(cfg.defaultHeader, valor);
  const acNum = parseAcSerial(labelId)?.acNum || null;

  if (!base.trim()) {
    if (removeIfEmpty && !hasContent) return base;
    const testEntry = buildAcTestEntry({ labelId, acNum, titulo: titulo || testName });
    const hdr = MD_FORMAT.buildDefaultHeader({
      usTitle: state.md.usTitle || state.registry.usTitle || 'Documentación de Pruebas',
      storyFields: state.md.storyFields || state.registry.storyFields,
      ruta: state.md.ruta || state.registry.ruta,
      acs: acNum ? [{ num: acNum, name: '', description: '', tests: testEntry ? [testEntry] : [] }] : []
    });
    const caseBlock =
      `### [${labelId}]\n` +
      (testName ? `> **Firma Implementación:** \`${testName}\`\n` : '') +
      `\n${defaultBlock}\n`;
    return `${hdr.trimEnd()}\n\n${caseBlock}`;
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
          const sep = !beforeClean ? '' : (/^[ \t]*#{2,4}\s/.test(after) ? '\n\n' : '\n');
          newBody = `${beforeClean}${sep}${after}`;
        }
      } else {
        const formatted = formatDocBlock(fm[0].trimEnd(), valor);
        const sep = !after ? '\n' : (/^[ \t]*#{2,4}\s/.test(after) ? '\n\n' : '\n');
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
        const nm = body.match(/^[ \t]*####\s+Notas\b/im);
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

  if (acNum) {
    base = upsertAcTestIndexInMd(base, { labelId, acNum, titulo: titulo || testName, overwrite: false });
  }
  const newCaseBlock =
    `### [${labelId}]\n` +
    (testName ? `> **Firma Implementación:** \`${testName}\`\n` : '') +
    `\n${defaultBlock}\n`;

  return appendCaseToCasesSection(base, newCaseBlock);
}

/** Inserta o actualiza el bloque "#### Notas:" del caso de prueba. */
export function upsertNotaEnMd(rawMd, { labelId, titulo = '', testName = '', nota = '' }) {
  let base = String(rawMd || '').replace(/\r\n/g, '\n');
  const acNum = parseAcSerial(labelId)?.acNum || null;

  if (!base.trim()) {
    const testEntry = buildAcTestEntry({ labelId, acNum, titulo: titulo || testName });
    const hdr = MD_FORMAT.buildDefaultHeader({
      usTitle: state.md.usTitle || state.registry.usTitle || 'Documentación de Pruebas',
      storyFields: state.md.storyFields || state.registry.storyFields,
      ruta: state.md.ruta || state.registry.ruta,
      acs: acNum ? [{ num: acNum, name: '', description: '', tests: testEntry ? [testEntry] : [] }] : []
    });
    const notaBlock = formatNotaBlock(nota, '#### Notas:');
    const caseBlock =
      `### [${labelId}]\n` +
      (testName ? `> **Firma Implementación:** \`${testName}\`\n` : '') +
      `\n${notaBlock}\n`;
    return `${hdr.trimEnd()}\n\n${caseBlock}`;
  }

  const m = base.match(CASE_BLOCK_RE(labelId));

  if (m) {
    const start = m.index;
    const end = start + m[0].length;
    const header = m[1];
    const body = m[2];
    const notaBlock = formatNotaBlock(nota, '#### Notas:');

    const notasRe = /(^|\n)####\s+Notas\s*:?[ \t]*(?:\n[\s\S]*?)?(?=\n####\s|$)/i;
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

  if (acNum) {
    base = upsertAcTestIndexInMd(base, { labelId, acNum, titulo: titulo || testName, overwrite: false });
  }
  const notaBlock = formatNotaBlock(nota, '#### Notas:');
  const newCaseBlock =
    `### [${labelId}]\n` +
    (testName ? `> **Firma Implementación:** \`${testName}\`\n` : '') +
    `\n${notaBlock}\n`;

  return appendCaseToCasesSection(base, newCaseBlock);
}

/** Parsea el .md completo y publica su contenido en el estado. */
const STORY_SECTION_RE = /(^##\s+Historia de Usuario[^\n]*\n)([\s\S]*?)(?=\n[ \t]*>?\s*\*\*Ruta Implementaci[oó]n:\*\*|\n---+[ \t]*(?:\n|$)|\n##\s|(?![\s\S]))/im;

/** Extrae las cláusulas Como / Quiero / Para desde el cuerpo de `## Historia de Usuario`. */
export function parseHistoriaUsuario(rawSection) {
  const cleaned = String(rawSection || '')
    .replace(/\r\n/g, '\n')
    .replace(/^[ \t]*>?\s*\*\*Ruta Implementaci[oó]n:\*\*[^\n]*$/gim, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/^[ \t]*>[ \t]?/gm, '')
    .trim();

  const out = { como: '', quiero: '', para: '', structured: false };
  if (!cleaned) return out;

  const clauseRe = /(?:^|\n)[ \t]*(?:\*\*)?(Como|Quiero|Para)(?:\*\*)?[ \t]*:?[ \t]*/gi;
  const matches = [];
  let m;
  while ((m = clauseRe.exec(cleaned)) !== null) {
    matches.push({
      key: m[1].toLowerCase(),
      start: m.index,
      bodyStart: m.index + m[0].length
    });
  }

  if (matches.length) {
    out.structured = true;
    const leading = cleaned.slice(0, matches[0].start).trim();
    if (leading && matches[0].key !== 'como' && !matches.some(x => x.key === 'como')) {
      out.como = leading;
    }
    for (let i = 0; i < matches.length; i++) {
      const cur = matches[i];
      const end = i + 1 < matches.length ? matches[i + 1].start : cleaned.length;
      const body = cleaned.slice(cur.bodyStart, end).trim();
      if (!out[cur.key]) out[cur.key] = body;
      else if (body) out[cur.key] += '\n' + body;
    }
  }
  return out;
}

/** Inserta o actualiza la sección `## Historia de Usuario` en formato Como / Quiero / Para. */
export function upsertHistoriaUsuarioEnMd(
  rawMd,
  { como = '', quiero = '', para = '', usTitle = '', ruta = '' } = {}
) {
  const base = String(rawMd || '').replace(/\r\n/g, '\n');
  const storyFields = { como, quiero, para, structured: true };

  if (!base.trim()) {
    return MD_FORMAT.buildDefaultHeader({ usTitle, storyFields, ruta });
  }

  const block = MD_FORMAT.buildStorySection(storyFields);
  const m = base.match(STORY_SECTION_RE);
  if (m) {
    const before = base.slice(0, m.index).trimEnd();
    const after = base.slice(m.index + m[0].length).replace(/^\n+/, '');
    const head = before ? `${before}\n\n${block}` : block;
    return after ? `${head}\n\n${after}` : `${head}\n`;
  }

  if (/^#\s+[^\n]+/m.test(base)) {
    return base.replace(/^(#\s+[^\n]+\n?)/m, `$1\n${block}\n\n`);
  }
  return `${block}\n\n${base.trimStart()}`;
}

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
  state.md.acs = [...parseAcGroupsFromMd(state.md.raw).values()].sort((a, b) => a.num - b.num);
  extraerRutaDocumentoMd(state.md.raw);

  const tMatch = state.md.raw.match(/^#\s+(.*)/);
  state.md.usTitle = tMatch ? tMatch[1].trim() : '';
  const storyMatch = state.md.raw.match(STORY_SECTION_RE);
  const rawStoryBody = storyMatch ? storyMatch[2] : '';
  state.md.storyFields = parseHistoriaUsuario(rawStoryBody);
  state.md.usStory = rawStoryBody
    ? rawStoryBody
        .replace(/\r\n/g, '\n')
        .replace(/^[ \t]*<br\s*\/?>[ \t]*\n?/gim, '')
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/^[ \t]*>?\s*\*\*Ruta Implementaci[oó]n:\*\*[^\n]*$/gim, '')
        .replace(/^>\s*\*\*(.*?)\*\*/gm, '$1')
        .replace(/^>\s*/gm, '')
        .trim()
    : '';

  const indexTitleById = new Map();
  for (const ac of state.md.acs) {
    for (const item of (ac.tests || [])) {
      if (item?.id && item.titulo) indexTitleById.set(item.id, item.titulo);
    }
  }

  const caseMatches = [...state.md.raw.matchAll(/^###\s+\[([^\]]+)\][^\n]*/gim)];

  for (let i = 0; i < caseMatches.length; i++) {
    const cm = caseMatches[i];
    const rawId = (cm[1] || '').trim();
    if (!rawId) continue;
    const id = rawId.toLowerCase().replace('-', '_');
    const bodyStart = cm.index + cm[0].length;
    const nextStart = i + 1 < caseMatches.length ? caseMatches[i + 1].index : state.md.raw.length;
    const rawBody = state.md.raw.slice(bodyStart, nextStart);
    const cut = rawBody.search(/\n(?:---+[ \t]*(?:\n|$)|#{2,3}\s)/);
    const p = cut >= 0 ? rawBody.slice(0, cut) : rawBody;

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
    const plain = s => String(s || '').split('\n').map(l => l.replace(/^•\s*/, '').trim()).filter(Boolean).join(' ');
    const lines = s => String(s || '').split('\n').map(l => l.replace(/^•\s*/, '').trim()).filter(Boolean).join('\n');
    const nota = parseNotaBlock(p);

    state.md.docs[id] = {
      titulo: indexTitleById.get(id) || '',
      rutaImpl: field(/\*\*Ruta Implementaci[oó]n:\*\*\s*`?([^`\n<]+)`?/i).replace(/\\/g, '/'),
      firmaImpl: field(/\*\*Firma Implementaci[oó]n:\*\*\s*`?([^`\n<]+)`?/i),
      setup: extract(DOC_FIELDS.setup.matchRe),
      pasos: extract(DOC_FIELDS.pasos.matchRe),
      oraculo: extract(DOC_FIELDS.oraculo.matchRe),
      teardown: extract(DOC_FIELDS.teardown.matchRe),
      ajustes: extract(DOC_FIELDS.ajustes.matchRe),
      etiqueta: plain(extract(DOC_FIELDS.etiqueta.matchRe)),
      observacion: lines(extract(DOC_FIELDS.observacion.matchRe)),
      etiquetas: extract(DOC_FIELDS.etiquetas.matchRe),
      descripcion: nota.text
    };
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

/** Etiqueta y observación QA del test leídas del .md: `[{ priority, comment }]` (vacío si no hay ninguna). */
export const observacionesQaDe = t => {
  const d = mdInfoDe(t)?.data;
  const priority = String(d?.etiqueta || '').trim();
  const comment = String(d?.observacion || '').trim();
  return priority || comment ? [{ priority, comment }] : [];
};

/* ══════════════════════════════════════════════════════════════════════
 * 3 · Gestión de tests: ACs, plantillas, alta/baja (.md/.csv) y resiliencia
 * ══════════════════════════════════════════════════════════════════════ */

const DEFAULT_MD_VALUES = MD_FORMAT.defaultValues;
const REQUIRED_MD_FIELDS = MD_FORMAT.requiredFields;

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

function cleanAcName(raw) {
  const cleaned = String(raw ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/\s*\n\s*/g, ' ')
    .replace(/\*+/g, '')
    .replace(/^`|`$/g, '')
    .replace(/:\s*$/, '')
    .trim();
  return /^pendiente de definir\.?$/i.test(cleaned) ? '' : cleaned;
}

function cleanAcDesc(raw) {
  const cleaned = String(raw ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/\s*\n\s*/g, ' ')
    .replace(/^\*+\s*/, '')
    .trim();
  return /^pendiente de definir\.?$/i.test(cleaned) ? '' : cleaned;
}

function cleanCaseIndexTitle(raw) {
  let s = String(raw ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/\s*\n\s*/g, ' ')
    .trim();
  if (/^\*+/.test(s)) s = s.replace(/^\*+\s*/, '');
  if (/\*+$/.test(s) && !s.slice(0, -2).includes('**')) s = s.replace(/\s*\*+$/, '');
  return s.trim();
}

function buildAcTestEntry({ acNum, id = '', labelId = '', token = '', serial = 0, serialStr = '', letter = '', titulo = '' } = {}) {
  const parsed = parseAcSerial(labelId || id);
  const num = Number(acNum || parsed?.acNum || 0);
  let sStr = serialStr || parsed?.serialStr || '';
  let ltr = (letter || parsed?.letter || '').toLowerCase();
  if (!sStr && token) {
    const tm = String(token).replace(/^\[|\]$/g, '').trim().match(/^(\d+)([a-z]?)$/i);
    if (tm) {
      sStr = tm[1];
      ltr = (tm[2] || '').toLowerCase();
    }
  }
  const ser = Number(serial || parsed?.serial || (sStr ? parseInt(sStr, 10) : 0));
  if (!sStr && ser > 0) sStr = String(ser).padStart(3, '0');
  if (!Number.isInteger(num) || num < 1 || !sStr) return null;
  const fullToken = `${sStr}${ltr}`;
  return {
    id: `ac${num}_${fullToken}`,
    labelId: `AC${num}-${fullToken}`,
    acNum: num,
    serial: ser,
    serialStr: sStr,
    letter: ltr,
    token: fullToken,
    titulo: cleanCaseIndexTitle(titulo)
  };
}

function upsertTestInAcEntry(acEntry, testEntry, { overwrite = true } = {}) {
  if (!acEntry || !testEntry) return;
  acEntry.tests ||= [];
  const idx = acEntry.tests.findIndex(t => t.id === testEntry.id);
  if (idx >= 0) {
    const prev = acEntry.tests[idx];
    acEntry.tests[idx] = {
      ...prev,
      ...testEntry,
      titulo: overwrite ? testEntry.titulo : (prev.titulo || testEntry.titulo)
    };
  } else {
    acEntry.tests.push(testEntry);
  }
}

/**
 * Extrae los criterios de aceptación del `.md` separando `name` (nombre), `description`
 * y su índice anidado de tests (`  - **[001]:** Título`), tolerando errores menores de formato
 * sobre la sintaxis vigente (`- **ACx: Nombre:** Descripción` / `- **ACx:** Descripción`).
 */
function parseAcLines(text, map = new Map()) {
  const testSubItemRe = /^[ \t]*[-*+]\s+(?:(?:\*\*|`)?\[(\d+[a-z]?)\]\s*:?\s*(?:\*\*|`)?(?:\s*[:\-–—]\s*|\s*)|(?:\*\*|`)(\d+[a-z]?)(?:\s*:\s*(?:\*\*|`)?\s*|\s*(?:\*\*|`)\s*[:\-–—]?\s*)|(\d+[a-z]?)\s*[:\-–—]\s*)(.*)$/i;
  const namedRe = /^[ \t]*(?:[-*+]\s+)?\*\*AC(\d+)\s*:\s*([^*\n]+?):?\*\*\s*:?\s*(.*)$/i;
  const itemRe = /^[ \t]*(?:[-*+]\s+)?(?:\*\*|`)?AC(\d+)\s*:?\s*(?:\*\*|`)?(?:\s*[:\-–—]\s*|\s+)(.*)$/i;
  const bareRe = /^[ \t]*(?:[-*+]\s+)?(?:\*\*|`)?AC(\d+)\s*:?\s*(?:\*\*|`)?[ \t]*:?[ \t]*$/i;

  let currentAc = null;

  for (const line of String(text || '').split('\n')) {
    const mt = line.match(testSubItemRe);
    if (mt) {
      const token = (mt[1] || mt[2] || mt[3] || '').trim();
      const targetAcNum = currentAc?.num || 0;
      if (targetAcNum >= 1 && token) {
        const entry = buildAcTestEntry({ acNum: targetAcNum, token, titulo: mt[4] || '' });
        if (entry) upsertTestInAcEntry(currentAc, entry, { overwrite: false });
      }
      continue;
    }

    let num = null;
    let name = '';
    let description = '';

    const mn = line.match(namedRe);
    if (mn) {
      num = Number(mn[1]);
      name = cleanAcName(mn[2]);
      description = cleanAcDesc(mn[3]);
    } else {
      const mi = line.match(itemRe);
      if (mi) {
        num = Number(mi[1]);
        description = cleanAcDesc(mi[2] || '');
      } else {
        const mb = line.match(bareRe);
        if (!mb) continue;
        num = Number(mb[1]);
      }
    }

    if (!Number.isFinite(num) || num < 1) continue;
    if (map.has(num)) {
      currentAc = map.get(num);
      continue;
    }
    const acEntry = {
      num,
      label: `AC${num}`,
      name,
      description,
      title: name || description,
      heading: MD_FORMAT.formatAcItem(num, { name, description }),
      tests: [],
      existsInMd: true
    };
    map.set(num, acEntry);
    currentAc = acEntry;
  }
  return map;
}

export function parseAcGroupsFromMd(rawMd = state.md.raw) {
  const map = new Map();
  const src = String(rawMd || '').replace(/\r\n/g, '\n');

  const secMatch = src.match(AC_SECTION_RE);
  if (secMatch) {
    return parseAcLines(secMatch[2], map);
  }
  return map;
}

/** Reemplaza o crea la sección `## Criterios de Aceptación` con la lista ordenada indicada. */
export function replaceAcsInMd(
  rawMd,
  acs = [],
  { usTitle = '', storyFields = null, ruta = '' } = {}
) {
  let base = String(rawMd || '').replace(/\r\n/g, '\n');
  const dedup = new Map();
  for (const item of (acs || [])) {
    const num = parseInt(item?.num, 10);
    if (!Number.isInteger(num) || num < 1) continue;
    const testsMap = new Map();
    for (const rawT of (item?.tests || [])) {
      const entry = buildAcTestEntry({ ...rawT, acNum: num });
      if (entry) testsMap.set(entry.id, entry);
    }
    dedup.set(num, {
      num,
      name: cleanAcName(item?.name || ''),
      description: cleanAcDesc(
        item && 'description' in item ? item.description : (item?.title || '')
      ),
      tests: [...testsMap.values()]
    });
  }
  const ordered = [...dedup.values()].sort((a, b) => a.num - b.num);

  if (!base.trim()) {
    return MD_FORMAT.buildDefaultHeader({
      usTitle: usTitle || state.md.usTitle || state.registry.usTitle || 'Documentación de Pruebas',
      storyFields: storyFields || state.md.storyFields || state.registry.storyFields,
      ruta: ruta || state.md.ruta || state.registry.ruta,
      acs: ordered
    });
  }

  const block = MD_FORMAT.buildAcSection(ordered);
  const secMatch = base.match(AC_SECTION_RE);
  if (secMatch) {
    const before = base.slice(0, secMatch.index).trimEnd();
    const after = base.slice(secMatch.index + secMatch[0].length).replace(/^\n+/, '');
    const head = before ? `${before}\n\n${block}` : block;
    return after ? `${head}\n\n${after}` : `${head}\n`;
  }

  const casesMatch = base.match(CASES_SECTION_RE);
  if (casesMatch) {
    const before = base.slice(0, casesMatch.index).trimEnd();
    const cleanAfter = base.slice(casesMatch.index + casesMatch[0].length).replace(/^\n+/, '');
    const casesBlock = cleanAfter
      ? `${MD_FORMAT.casesSectionHeader}\n\n${cleanAfter}`
      : `${MD_FORMAT.casesSectionHeader}\n`;
    const head = before ? `${before}\n\n${block}\n\n---\n\n` : `${block}\n\n---\n\n`;
    return `${head}${casesBlock}`.replace(/\n{3,}/g, '\n\n').trimEnd() + '\n';
  }

  return `${base.trimEnd()}\n\n${block}\n`.replace(/\n{3,}/g, '\n\n');
}

/** Inserta o actualiza un criterio `ACx` de forma ordenada dentro de `## Criterios de Aceptación`. */
export function upsertAcInMd(
  rawMd,
  { num, name, description, title, tests, overwrite = true, usTitle = '', storyFields = null, ruta = '' } = {}
) {
  const acNum = parseInt(num, 10);
  if (!Number.isInteger(acNum) || acNum < 1) return String(rawMd || '');

  const current = parseAcGroupsFromMd(rawMd);
  const prev = current.get(acNum);
  const hasName = name !== undefined;
  const hasDesc = description !== undefined || title !== undefined;
  const nextName = hasName ? cleanAcName(name) : (prev?.name || '');
  const nextDesc = hasDesc
    ? cleanAcDesc(description !== undefined ? description : title)
    : (prev?.description || '');

  current.set(acNum, {
    num: acNum,
    name: (!prev || overwrite) ? nextName : (prev.name || nextName),
    description: (!prev || overwrite) ? nextDesc : (prev.description || nextDesc),
    tests: tests !== undefined ? tests : (prev?.tests || [])
  });

  return replaceAcsInMd(rawMd, [...current.values()], { usTitle, storyFields, ruta });
}

/** Inserta o actualiza la entrada `[001]` de un test bajo su criterio en `## Criterios de Aceptación`. */
export function upsertAcTestIndexInMd(
  rawMd,
  { labelId = '', id = '', acNum, serial, serialStr, letter, token, titulo = '', overwrite = true, usTitle = '', storyFields = null, ruta = '' } = {}
) {
  const testEntry = buildAcTestEntry({ acNum, id, labelId, token, serial, serialStr, letter, titulo });
  if (!testEntry) return String(rawMd || '');

  const current = parseAcGroupsFromMd(rawMd);
  let acEntry = current.get(testEntry.acNum);
  if (!acEntry) {
    acEntry = {
      num: testEntry.acNum,
      name: '',
      description: '',
      tests: []
    };
    current.set(testEntry.acNum, acEntry);
  }
  upsertTestInAcEntry(acEntry, testEntry, { overwrite });
  return replaceAcsInMd(rawMd, [...current.values()], { usTitle, storyFields, ruta });
}

/** Elimina la entrada `[001]` de un test del índice bajo su criterio en `## Criterios de Aceptación`. */
export function removeAcTestIndexFromMd(rawMd, { labelId = '', id = '' } = {}) {
  const parsed = parseAcSerial(labelId || id);
  if (!parsed) return { content: String(rawMd || ''), removed: false };

  const current = parseAcGroupsFromMd(rawMd);
  const acEntry = current.get(parsed.acNum);
  if (!acEntry?.tests?.length) return { content: String(rawMd || ''), removed: false };

  const beforeLen = acEntry.tests.length;
  acEntry.tests = acEntry.tests.filter(t => t.id !== parsed.id);
  if (acEntry.tests.length === beforeLen) return { content: String(rawMd || ''), removed: false };

  return { content: replaceAcsInMd(rawMd, [...current.values()]), removed: true };
}

/** Elimina un criterio `ACx` de `## Criterios de Aceptación`. */
export function removeAcFromMd(rawMd, acNum) {
  const num = parseInt(acNum, 10);
  if (!Number.isInteger(num) || num < 1) return String(rawMd || '');

  const current = parseAcGroupsFromMd(rawMd);
  if (!current.has(num)) return String(rawMd || '');
  current.delete(num);
  return replaceAcsInMd(rawMd, [...current.values()]);
}

/** Devuelve el número de AC asociado a un test (desde su ID o nombre). */
export function acNumDeTest(t) {
  if (!t) return null;
  const info = mdInfoDe(t);
  return parseAcSerial(info?.id || t.name)?.acNum || null;
}

/** Devuelve el número de AC asociado a un bloque de caso en `state.md.docs`. */
export function acNumDeDoc(id) {
  return parseAcSerial(id)?.acNum || null;
}

/** Devuelve Map(acNum -> string[]) con los tests vinculados a cada criterio de aceptación. */
export function testsPorCriterioAceptacion(R = state.report.data) {
  const map = new Map();
  const add = (acNum, name) => {
    if (!Number.isInteger(acNum) || acNum < 1 || !name) return;
    const list = map.get(acNum) || [];
    if (!list.includes(name)) list.push(name);
    map.set(acNum, list);
  };
  for (const t of (R?.tests || [])) {
    const num = acNumDeTest(t);
    if (num) add(num, t.name);
  }
  for (const [id, doc] of Object.entries(state.md.docs || {})) {
    const num = acNumDeDoc(id);
    if (num) add(num, doc.firmaImpl || id);
  }
  return map;
}

/** Devuelve el primer número de criterio disponible (>= 1), reutilizando huecos eliminados. */
export function calcularSiguienteAcDisponible(R = state.report.data, rawMd = state.md.raw) {
  const acs = listarCriteriosAceptacion(R, rawMd);
  const used = new Set(acs.map(a => a.num).filter(n => Number.isInteger(n) && n >= 1));
  let next = 1;
  while (used.has(next)) next++;
  return next;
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
  for (const ac of parseAcGroupsFromMd(rawMd).values()) {
    for (const item of (ac.tests || [])) collect(item.id || item.labelId);
  }
  const re = /^###\s+\[(AC\d+[-_]\d+[a-z]?)\]/gim;
  let m;
  while ((m = re.exec(String(rawMd || ''))) !== null) collect(m[1]);
  return widths.length ? Math.max(3, ...widths) : 3;
}

/**
 * Calcula el primer número de serie disponible (>= 1) para un AC dado,
 * reutilizando huecos eliminados y conservando el formato de ceros.
 */
export function calcularSiguienteSerieAc(acNum, R = state.report.data, rawMd = state.md.raw) {
  const num = Math.max(1, parseInt(acNum, 10) || 1);
  const width = detectSerialWidth(R, rawMd);
  const usedSerials = new Set();

  const check = s => {
    const p = parseAcSerial(s);
    if (p && p.acNum === num && p.serial >= 1) usedSerials.add(p.serial);
  };
  Object.keys(state.md.docs || {}).forEach(check);
  (R?.tests || []).forEach(t => check(t.name));
  state.registry.tests.forEach(spec => check(spec.id || spec.labelId));
  const mdAc = parseAcGroupsFromMd(rawMd).get(num);
  for (const item of (mdAc?.tests || [])) check(item.id || item.labelId);
  const re = /^###\s+\[(AC\d+[-_]\d+[a-z]?)\]/gim;
  let m;
  while ((m = re.exec(String(rawMd || ''))) !== null) check(m[1]);

  let nextSerial = 1;
  while (usedSerials.has(nextSerial)) nextSerial++;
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

/** Devuelve los subcampos `[xxx]` existentes en un criterio que aún no tienen test/caso creado. */
export function listarItemsDisponiblesAc(acNum, R = state.report.data, rawMd = state.md.raw) {
  const num = parseInt(acNum, 10);
  if (!Number.isInteger(num) || num < 1) return [];

  const mdAc = parseAcGroupsFromMd(rawMd).get(num) || state.registry.acs.get(num);
  if (!mdAc?.tests?.length) return [];

  const implementedIds = new Set();
  for (const id of Object.keys(state.md.docs || {})) {
    if (id) implementedIds.add(id.toLowerCase());
  }
  for (const t of (R?.tests || [])) {
    const id = mdInfoDe(t)?.id;
    if (id) implementedIds.add(id.toLowerCase());
  }
  for (const [k, spec] of state.registry.tests.entries()) {
    const id = (spec?.id || k || '').toLowerCase();
    if (id) implementedIds.add(id);
  }

  return [...mdAc.tests]
    .filter(item => item?.id && !implementedIds.has(item.id.toLowerCase()))
    .sort((x, y) => (x.serial - y.serial) || String(x.letter || '').localeCompare(String(y.letter || '')));
}

/** Lista ordenada de criterios de aceptación conocidos (del .md, del CSV y del registro). */
export function listarCriteriosAceptacion(R = state.report.data, rawMd = state.md.raw) {
  const mdAcs = parseAcGroupsFromMd(rawMd);
  const acMap = new Map(mdAcs);

  const ensureAc = num => {
    if (!Number.isFinite(num) || num < 1) return;
    if (!acMap.has(num)) {
      const regAc = state.registry.acs.get(num);
      const name = regAc?.name || '';
      const description = regAc?.description || '';
      acMap.set(num, {
        num,
        label: `AC${num}`,
        name,
        description,
        title: name || description,
        heading: MD_FORMAT.formatAcItem(num, { name, description }),
        tests: regAc?.tests ? [...regAc.tests] : [],
        existsInMd: false
      });
    }
  };

  state.registry.acs.forEach((meta, num) => {
    if (!acMap.has(num)) acMap.set(num, { ...meta, tests: [...(meta.tests || [])], existsInMd: false });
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
    .map(ac => ({
      ...ac,
      tests: [...(ac.tests || [])].sort((x, y) =>
        (x.serial - y.serial) || String(x.letter || '').localeCompare(String(y.letter || ''))
      ),
      availableItems: listarItemsDisponiblesAc(ac.num, R, rawMd),
      next: calcularSiguienteSerieAc(ac.num, R, rawMd)
    }));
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
  const pair = getProjectRouteActiveStory() || state.pairs.map.get(state.pairs.activeKey);
  const activePy = getActivePyRoute();
  const storyPyPath = activePy.status === 'ok' ? activePy.path : '';
  if (state.md.usTitle) reg.usTitle = state.md.usTitle;
  else if (!reg.usTitle && pair?.label) reg.usTitle = `Documentación de Pruebas: ${pair.label}`;
  if (state.md.usStory) reg.usStory = state.md.usStory;
  if (state.md.storyFields?.structured) reg.storyFields = { ...state.md.storyFields };
  reg.ruta = storyPyPath || normalizeRelPath(state.md.ruta);

  const mdAcs = parseAcGroupsFromMd(state.md.raw);
  reg.acs.clear();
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
    const acNum = p ? p.acNum : (prev.acNum || 1);
    const rutaImpl = normalizeRelPath(
      (pair?.pyManual ? prev.rutaImpl : storyPyPath) || prev.rutaImpl || (!pair?.pyManual ? reg.ruta : '')
    );
    reg.tests.set(id, {
      ...prev,
      id,
      labelId,
      acNum,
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
    const rutaImpl = normalizeRelPath(
      (pair?.pyManual ? prev.rutaImpl : storyPyPath) || prev.rutaImpl || (!pair?.pyManual ? reg.ruta : '')
    );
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
    const name = cleanAcName(spec.acName || '');
    const description = cleanAcDesc(spec.acDescription || spec.acTitle || '');
    reg.acs.set(acNum, {
      num: acNum,
      label: `AC${acNum}`,
      name,
      description,
      title: name || description,
      heading: MD_FORMAT.formatAcItem(acNum, { name, description }),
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

/** Retira explícitamente un criterio de aceptación y todos sus tests del registro canónico. */
export function unregisterAcFromRegistry(acNum) {
  const num = parseInt(acNum, 10);
  if (!Number.isInteger(num) || num < 1) return;
  state.registry.acs.delete(num);
  for (const [k, spec] of [...state.registry.tests.entries()]) {
    const p = parseAcSerial(spec?.id || spec?.labelId || spec?.testName || k);
    if (spec?.acNum === num || p?.acNum === num) {
      state.registry.tests.delete(k);
    }
  }
}

/** Construye la plantilla mínima por defecto de un caso de prueba para el `.md`. */
export function buildDefaultMdCaseBlock(spec, { globalRuta = state.md.ruta || state.registry.ruta } = {}) {
  return MD_FORMAT.buildDefaultCaseBlock(spec, { globalRuta });
}

/** Construye la plantilla mínima por defecto de una función de prueba para el `.py`. */
export function buildDefaultPyTestBlock(spec) {
  return PY_FORMAT.buildDefaultTestBlock(spec);
}

function buildDefaultMdDocumentHeader({ usTitle = '', storyFields = null, ruta = '', acs = [] } = {}) {
  return MD_FORMAT.buildDefaultHeader({ usTitle, storyFields, ruta, acs });
}

/**
 * Inserta un nuevo caso de prueba autocontenido en `## Casos de Prueba`
 * y asegura que su criterio exista de forma ordenada en `## Criterios de Aceptación`.
 */
export function addTestCaseToMd(rawMd, spec, { acName = '', acDescription = '', globalRuta = '', usTitle = '', storyFields = null, overwriteTitle = false } = {}) {
  const gRuta = normalizeRelPath(globalRuta || state.md.ruta || state.registry.ruta || spec.rutaImpl);
  let base = String(rawMd || '').replace(/\r\n/g, '\n');

  const labelId = spec.labelId || String(spec.id || '').toUpperCase().replace('_', '-');
  const acNum = spec.acNum || parseAcSerial(labelId)?.acNum || 1;
  const cleanName = cleanAcName(acName);
  const cleanDesc = cleanAcDesc(acDescription);
  const indexTitle = spec.fromExistingItem
    ? String(spec.titulo ?? '').trim()
    : (String(spec.titulo ?? '').trim() || spec.testName);
  const testIndexEntry = buildAcTestEntry({
    acNum,
    id: spec.id,
    labelId,
    serial: spec.serial,
    serialStr: spec.serialStr || '',
    letter: spec.letter || '',
    token: spec.token || '',
    titulo: indexTitle
  });

  if (!base.trim()) {
    base = buildDefaultMdDocumentHeader({
      usTitle: usTitle || state.md.usTitle || state.registry.usTitle || state.pairs.activeKey || 'Documentación de Pruebas',
      storyFields: storyFields || state.md.storyFields || state.registry.storyFields,
      ruta: gRuta,
      acs: [{ num: acNum, name: cleanName, description: cleanDesc, tests: testIndexEntry ? [testIndexEntry] : [] }]
    });
  } else {
    const existingAcs = parseAcGroupsFromMd(base);
    const needsAcSection = !AC_SECTION_RE.test(base);
    const existing = existingAcs.get(acNum);
    if (
      needsAcSection ||
      !existing ||
      (cleanName && !existing.name) ||
      (cleanDesc && !existing.description)
    ) {
      base = upsertAcInMd(base, {
        num: acNum,
        name: cleanName || undefined,
        description: cleanDesc || undefined,
        overwrite: false,
        usTitle,
        storyFields,
        ruta: gRuta
      });
    }
    if (testIndexEntry) {
      base = upsertAcTestIndexInMd(base, {
        ...testIndexEntry,
        overwrite: Boolean(overwriteTitle && indexTitle),
        usTitle,
        storyFields,
        ruta: gRuta
      });
    }
  }

  // Si ya existe el bloque, no duplicar
  if (CASE_BLOCK_RE(labelId).test(base)) {
    return base.endsWith('\n') ? base : base + '\n';
  }

  const caseBlock = buildDefaultMdCaseBlock({ ...spec, acNum }, { globalRuta: gRuta }).trimEnd();
  return appendCaseToCasesSection(base, caseBlock);
}

/** Elimina toda referencia a un caso de prueba dentro del `.md`. */
export function removeTestCaseFromMd(rawMd, { labelId = '', testName = '' } = {}) {
  let out = String(rawMd || '').replace(/\r\n/g, '\n');
  let removed = false;
  let resolvedLabelId = labelId || '';

  if (resolvedLabelId) {
    const reCase = CASE_BLOCK_RE(resolvedLabelId);
    if (reCase.test(out)) {
      out = out.replace(reCase, '');
      removed = true;
    }
  }

  if (!removed && testName) {
    const cleanName = String(testName).replace(/\[.*\]$/, '').trim();
    const reAnyCase = /(^###\s+\[[^\]]+\][^\n]*\n)([\s\S]*?)(?=\n#{2,3}\s|\n---+[ \t]*(?:\n|$)|(?![\s\S]))/gim;
    const firmaRe = new RegExp(`\\*\\*Firma Implementaci[oó]n:\\*\\*\\s*\`?${escapeRegExp(cleanName)}\`?(?:\\s|$|<)`, 'i');
    out = out.replace(reAnyCase, (full, hdr, body) => {
      if (firmaRe.test(body)) {
        removed = true;
        if (!resolvedLabelId) {
          const hm = hdr.match(/\[([^\]]+)\]/);
          if (hm) resolvedLabelId = hm[1].trim();
        }
        return '';
      }
      return full;
    });
  }

  if (resolvedLabelId) {
    const idxRes = removeAcTestIndexFromMd(out, { labelId: resolvedLabelId });
    if (idxRes.removed) {
      out = idxRes.content;
      removed = true;
    }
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

/** Predicado que reconoce las filas de un test por `nombre_caso_prueba` o por el final de `ruta_completa`. */
function buildCsvTestMatcher(headerFields, cleanName, { exact = false } = {}) {
  const headerLow = headerFields.map(h => h.trim().toLowerCase());
  const nameCol = headerLow.indexOf('nombre_caso_prueba');
  const pathCol = headerLow.indexOf('ruta_completa');

  return rec => {
    if (nameCol >= 0 && nameCol < rec.fields.length) {
      const val = rec.fields[nameCol].trim().toLowerCase();
      if (val === cleanName || (!exact && val.startsWith(cleanName + '['))) return true;
    }
    if (pathCol >= 0 && pathCol < rec.fields.length) {
      const ruta = rec.fields[pathCol].trim().toLowerCase();
      const tail = ruta.includes('::') ? ruta.split('::').at(-1) : ruta;
      if (tail === cleanName || (!exact && tail.startsWith(cleanName + '['))) return true;
    }
    return false;
  };
}


/** Elimina todas las filas de un test en el CSV preservando intacto el formato de las demás filas. */
export function removeTestFromCsvText(csvText, testName) {
  const rawText = String(csvText || '');
  const cleanName = String(testName || '').replace(/\[.*\]$/, '').trim().toLowerCase();
  if (!rawText.trim() || !cleanName) return { content: rawText, removedCount: 0 };

  const hasBom = rawText.startsWith('\uFEFF');
  const body = hasBom ? rawText.slice(1) : rawText;

  const records = splitCsvRecordsPreservingRaw(body, ',');
  if (!records.length) return { content: rawText, removedCount: 0 };

  const matchesTest = buildCsvTestMatcher(records[0].fields, cleanName);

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

const LOOSE_DOC_FIELD_RES = {
  setup: /^[ \t]*(?:(?:\d+\.\s*|[-*]\s*)?\*\*Setup[^:\n]*:\*\*|\d+\.\s+Setup[^:\n]*:)/im,
  pasos: /^[ \t]*(?:(?:\d+\.\s*|[-*]\s*)?\*\*Ejecuci[oó]n[^:\n]*:\*\*|\d+\.\s+Ejecuci[oó]n[^:\n]*:)/im,
  oraculo: /^[ \t]*(?:(?:\d+\.\s*|[-*]\s*)?\*\*Verificaci[oó]n[^:\n]*:\*\*|\d+\.\s+Verificaci[oó]n[^:\n]*:)/im,
  teardown: /^[ \t]*(?:(?:\d+\.\s*|[-*]\s*)?\*\*Teardown[^:\n]*:\*\*|\d+\.\s+Teardown[^:\n]*:)/im,
  ajustes: /^[ \t]*(?:(?:\d+\.\s*|[-*]\s*)?\*\*(?:Ajustes(?:\s+de\s+gr[aá]ficos)?|Par[aá]metros\s+manuales)[^:\n]*:\*\*|\d+\.\s+(?:Ajustes(?:\s+de\s+gr[aá]ficos)?|Par[aá]metros\s+manuales)[^:\n]*:)/im,
  etiqueta: /^[ \t]*(?:(?:\d+\.\s*|[-*]\s*)?\*\*Etiqueta(?!s)[^:\n]*:\*\*|\d+\.\s+Etiqueta(?!s)[^:\n]*:)/im,
  observacion: /^[ \t]*(?:(?:\d+\.\s*|[-*]\s*)?\*\*Observaci[oó]n[^:\n]*:\*\*|\d+\.\s+Observaci[oó]n[^:\n]*:)/im,
  etiquetas: /^[ \t]*(?:(?:\d+\.\s*|[-*]\s*)?\*\*Etiquetas[^:\n]*:\*\*|\d+\.\s+Etiquetas[^:\n]*:)/im
};

const LOOSE_NEXT_DOC_OR_HEADING = /^[ \t]*(?:\d+\.\s*\*\*[^\n]*?:\*\*|(?:(?:\d+\.\s*|[-*]\s*)?\*\*|\d+\.\s+)(?:Setup|Ejecuci[oó]n|Verificaci[oó]n|Teardown|Ajustes(?:\s+de\s+gr[aá]ficos)?|Par[aá]metros\s+manuales|Etiqueta|Observaci[oó]n)[^:\n]*:(?:\*\*)?|#{2,4}\s)/im;

function extractLooseFieldText(chunk, fieldKey) {
  const re = LOOSE_DOC_FIELD_RES[fieldKey];
  if (!re) return '';
  const m = chunk.match(re);
  if (!m) return '';
  let rest = chunk.slice(m.index + m[0].length);
  const nextM = rest.match(LOOSE_NEXT_DOC_OR_HEADING);
  if (nextM) rest = rest.slice(0, nextM.index);
  return rest
    .split('\n')
    .map(l => l.trim().replace(/^(?:•\s*|[-*]\s+)/, '').trim())
    .filter(Boolean)
    .join('\n');
}

function buildCanonicalCaseBlock({
  labelId,
  testName,
  rutaImpl = '',
  globalRuta = '',
  fields = {},
  nota = ''
}) {
  const cleanLabel = String(labelId || '').toUpperCase().replace('_', '-');
  const cleanTest = String(testName || '').trim();
  const ruta = normalizeRelPath(rutaImpl);
  const gRuta = normalizeRelPath(globalRuta);

  const lines = [`### [${cleanLabel}]`];
  if (cleanTest) {
    lines.push(`> **Firma Implementación:** \`${cleanTest}\``);
  }
  if (ruta && ruta !== gRuta) {
    lines.push(`> **Ruta Implementación:** \`${ruta}\``);
  }
  lines.push('');

  for (const fieldKey of REQUIRED_MD_FIELDS) {
    const val = String(fields[fieldKey] || '').trim() || DEFAULT_MD_VALUES[fieldKey];
    lines.push(formatDocBlock(MD_FORMAT.fieldHeaders[fieldKey], val));
  }

  const rawAjustes = String(fields.ajustes || '').trim();
  if (rawAjustes && !/^(?:ninguna?|n\/a|-)\.?$/i.test(rawAjustes)) {
    lines.push(formatDocBlock(MD_FORMAT.fieldHeaders.ajustes, rawAjustes));
  }

  for (const qaKey of ['etiqueta', 'observacion', 'etiquetas']) {
    const qaVal = String(fields[qaKey] || '').trim();
    if (qaVal) lines.push(formatDocBlock(MD_FORMAT.fieldHeaders[qaKey], qaVal));
  }

  lines.push('', formatNotaBlock(nota, '#### Notas:'));
  return lines.join('\n');
}

function extractAcsFromMdTolerant(rawMd) {
  const out = String(rawMd || '').replace(/\r\n/g, '\n');
  const acMap = parseAcGroupsFromMd(out);
  if (AC_SECTION_RE.test(out) || acMap.size > 0) return acMap;

  const firstCaseIdx = out.search(/^#{1,6}\s+\[AC\d+[-_]\d+[a-z]?\]/im);
  const headerSlice = firstCaseIdx >= 0 ? out.slice(0, firstCaseIdx) : out;
  if (!headerSlice.trim()) return acMap;

  const casesIdx = headerSlice.search(CASES_SECTION_RE);
  let acRegion = casesIdx >= 0 ? headerSlice.slice(0, casesIdx) : headerSlice;
  const storyM = out.match(STORY_SECTION_RE);
  if (storyM) {
    acRegion = acRegion.replace(STORY_SECTION_RE, '');
  } else {
    const preStop = headerSlice.search(
      /^[ \t]*(?:>?\s*\*\*Ruta Implementaci[oó]n:\*\*|##\s+Criterios de Aceptaci[oó]n\b|##\s+Casos de Prueba\b|(?:[-*+]\s+)?(?:\*\*|`)?AC\d+\s*:?(?:\*\*|`)?(?:\s*[:\-–—]|\s|$))/im
    );
    const introRegion = (preStop >= 0 ? headerSlice.slice(0, preStop) : headerSlice)
      .replace(/^#\s+[^\n]*\n?/m, '')
      .replace(/^[ \t]*#{1,6}\s*Historia de Usuario[^\n]*\n?/im, '')
      .replace(/^[ \t]*---+[ \t]*$/gm, '')
      .trim();
    if (parseHistoriaUsuario(introRegion).structured && preStop >= 0) {
      acRegion = acRegion.slice(preStop);
    }
  }
  acRegion = acRegion
    .replace(/^#\s+[^\n]*\n?/m, '')
    .replace(/^[ \t]*>?\s*\*\*Ruta Implementaci[oó]n:\*\*[^\n]*$/gim, '');
  parseAcLines(acRegion, acMap);
  return acMap;
}

function extractCaseBlocksInfo(rawMd) {
  const out = String(rawMd || '').replace(/\r\n/g, '\n');
  const firstCaseIdx = out.search(/^#{1,6}\s+\[AC\d+[-_]\d+[a-z]?\]/im);
  if (firstCaseIdx < 0) return new Map();

  const casesArea = out.slice(firstCaseIdx);
  const caseMatches = [...casesArea.matchAll(/^#{1,6}\s+\[(AC\d+[-_]\d+[a-z]?)\][^\n]*/gim)];
  const map = new Map();

  for (let i = 0; i < caseMatches.length; i++) {
    const cm = caseMatches[i];
    const rawId = (cm[1] || '').trim();
    const id = rawId.toLowerCase().replace('-', '_');
    if (!id || map.has(id)) continue;
    const bodyStart = cm.index + cm[0].length;
    const nextStart = i + 1 < caseMatches.length ? caseMatches[i + 1].index : casesArea.length;
    const rawBody = casesArea.slice(bodyStart, nextStart);
    const cut = rawBody.search(/\n(?:---+[ \t]*(?:\n|$)|#{2,3}\s)/);
    const p = cut >= 0 ? rawBody.slice(0, cut) : rawBody;
    const firma = (p.match(/\*\*Firma Implementaci[oó]n:\*\*\s*`?([^`\n<]+)`?/i)?.[1] || '').trim();
    const parsed = parseAcSerial(rawId);
    map.set(id, {
      id,
      labelId: parsed?.labelId || rawId.toUpperCase().replace('_', '-'),
      acNum: parsed?.acNum || null,
      token: parsed ? `${parsed.serialStr}${parsed.letter}` : '',
      firma
    });
  }
  return map;
}

/**
 * Detecta elementos eliminables (criterios AC, subcampos [xxx] y bloques de caso)
 * que existían en `savedRaw` y cuya parte de formato fue eliminada en `nextRaw`.
 */
export function detectarEliminacionesEnMd(savedRaw, nextRaw, { canDeleteTests = false, mode = 'full' } = {}) {
  const prev = String(savedRaw || '').replace(/\r\n/g, '\n');
  const next = String(nextRaw || '').replace(/\r\n/g, '\n');
  if (!prev.trim() || prev === next) return [];
  if (mode === 'full' && !next.trim()) return [];

  const savedAcs = extractAcsFromMdTolerant(prev);
  const nextAcs = extractAcsFromMdTolerant(next);
  const savedCases = extractCaseBlocksInfo(prev);
  const nextCases = extractCaseBlocksInfo(next);

  const nextFirmas = new Set();
  const firmaRe = /\*\*Firma Implementaci[oó]n:\*\*\s*`?([^`\n<]+)`?/gi;
  let fm;
  while ((fm = firmaRe.exec(next)) !== null) {
    const clean = String(fm[1] || '').replace(/\[.*\]$/, '').trim().toLowerCase();
    if (clean) nextFirmas.add(clean);
  }

  const deletions = [];
  const deletedAcNums = new Set();
  const coveredTestIds = new Set();

  for (const [acNum, savedAc] of savedAcs.entries()) {
    if (!nextAcs.has(acNum)) {
      deletedAcNums.add(acNum);
      for (const sub of (savedAc.tests || [])) coveredTestIds.add(sub.id);
      deletions.push({
        kind: 'ac',
        acNum,
        fieldId: `ac:${acNum}`,
        savedAc
      });
    }
  }

  for (const [acNum, savedAc] of savedAcs.entries()) {
    if (deletedAcNums.has(acNum)) continue;
    const nextAc = nextAcs.get(acNum);
    const nextSubIds = new Set((nextAc?.tests || []).map(t => t.id));
    for (const sub of (savedAc.tests || [])) {
      if (!nextSubIds.has(sub.id)) {
        coveredTestIds.add(sub.id);
        deletions.push({
          kind: 'ac-item',
          acNum,
          token: sub.token,
          id: sub.id,
          labelId: sub.labelId,
          fieldId: `ac-item:${acNum}:${sub.token}`,
          savedItem: sub
        });
      }
    }
  }

  if (canDeleteTests) {
    const reportTests = state.report.data?.tests || [];
    for (const [id, savedCase] of savedCases.entries()) {
      if (savedCase.acNum && deletedAcNums.has(savedCase.acNum)) continue;
      if (coveredTestIds.has(id)) continue;
      if (nextCases.has(id)) continue;
      const cleanFirma = String(savedCase.firma || '').replace(/\[.*\]$/, '').trim().toLowerCase();
      if (cleanFirma && nextFirmas.has(cleanFirma)) continue;

      const matchedTest = reportTests.find(t =>
        mdInfoDe(t)?.id === id ||
        (cleanFirma && String(t.nodeFunc || t.name || '').replace(/\[.*\]$/, '').trim().toLowerCase() === cleanFirma)
      );
      if (!matchedTest) continue;

      deletions.push({
        kind: 'test',
        id,
        labelId: savedCase.labelId,
        testName: matchedTest.name,
        test: matchedTest
      });
    }
  }

  return deletions;
}

function restoreCancelledCasesInMd(savedRaw, nextRaw, cancelledIds) {
  if (!cancelledIds?.size) return nextRaw;
  const savedNorm = String(savedRaw || '').replace(/\r\n/g, '\n');
  const savedCases = extractCaseBlocksInfo(savedNorm);
  const savedOrder = [...savedCases.keys()];
  let out = String(nextRaw || '').replace(/\r\n/g, '\n');

  for (const id of savedOrder) {
    if (!cancelledIds.has(id)) continue;
    const savedCase = savedCases.get(id);
    if (!savedCase) continue;
    if (CASE_BLOCK_RE(savedCase.labelId).test(out)) continue;

    const rawMatch = savedNorm.match(CASE_BLOCK_RE(savedCase.labelId));
    const rawBlock = rawMatch ? rawMatch[0].trimEnd() : '';
    if (!rawBlock) continue;

    const myIdx = savedOrder.indexOf(id);
    let inserted = false;
    for (let j = myIdx + 1; j < savedOrder.length; j++) {
      const sib = savedCases.get(savedOrder[j]);
      if (!sib) continue;
      const sibMatch = out.match(CASE_BLOCK_RE(sib.labelId));
      if (sibMatch) {
        const before = out.slice(0, sibMatch.index).trimEnd();
        const after = out.slice(sibMatch.index);
        out = `${before}\n\n${rawBlock}\n\n${after}`;
        inserted = true;
        break;
      }
    }
    if (!inserted) {
      out = appendCaseToCasesSection(out, rawBlock);
    }
  }
  return out;
}

/** Restaura en `nextRaw` los elementos cuya eliminación desde el editor fue cancelada. */
export function restaurarEliminacionesCanceladasEnMd(savedRaw, nextRaw, cancelledItems = []) {
  if (!cancelledItems?.length) return String(nextRaw || '');
  const savedAcs = extractAcsFromMdTolerant(savedRaw);
  const nextAcs = extractAcsFromMdTolerant(nextRaw);
  const cancelledCaseIds = new Set();
  let acChanged = false;

  for (const item of cancelledItems) {
    if (item.kind === 'ac') {
      const savedAc = savedAcs.get(item.acNum);
      if (!savedAc) continue;
      const savedTokens = new Set((savedAc.tests || []).map(t => t.token));
      for (const [otherNum, otherAc] of nextAcs.entries()) {
        if (otherNum === item.acNum) continue;
        const prevOtherIds = new Set((savedAcs.get(otherNum)?.tests || []).map(t => t.id));
        otherAc.tests = (otherAc.tests || []).filter(t => prevOtherIds.has(t.id) || !savedTokens.has(t.token));
      }
      nextAcs.set(item.acNum, { ...savedAc, tests: [...(savedAc.tests || [])] });
      for (const sub of (savedAc.tests || [])) cancelledCaseIds.add(sub.id);
      acChanged = true;
    } else if (item.kind === 'ac-item') {
      const savedAc = savedAcs.get(item.acNum);
      const savedSub = savedAc?.tests?.find(t => t.id === item.id) || item.savedItem;
      if (!savedSub) continue;
      let targetAc = nextAcs.get(item.acNum);
      if (!targetAc) {
        targetAc = savedAc
          ? { ...savedAc, tests: [] }
          : { num: item.acNum, name: '', description: '', tests: [] };
        nextAcs.set(item.acNum, targetAc);
      }
      upsertTestInAcEntry(targetAc, { ...savedSub }, { overwrite: true });
      cancelledCaseIds.add(savedSub.id);
      acChanged = true;
    } else if (item.kind === 'test') {
      cancelledCaseIds.add(item.id);
      const parsed = parseAcSerial(item.labelId || item.id);
      const savedAc = parsed ? savedAcs.get(parsed.acNum) : null;
      const savedSub = savedAc?.tests?.find(t => t.id === item.id);
      if (savedSub && nextAcs.has(parsed.acNum)) {
        upsertTestInAcEntry(nextAcs.get(parsed.acNum), { ...savedSub }, { overwrite: false });
        acChanged = true;
      }
    }
  }

  let out = String(nextRaw || '').replace(/\r\n/g, '\n');
  if (acChanged) {
    out = replaceAcsInMd(out, [...nextAcs.values()]);
  }
  return restoreCancelledCasesInMd(savedRaw, out, cancelledCaseIds);
}

/** Retira subitems huérfanos absorbidos por otro AC cuando se borró solo la cabecera de un AC. */
export function limpiarSubitemsHuerfanosEnMd(savedRaw, nextRaw, deletedAcNums = []) {
  if (!deletedAcNums?.length) return String(nextRaw || '');
  const savedAcs = extractAcsFromMdTolerant(savedRaw);
  const nextAcs = extractAcsFromMdTolerant(nextRaw);
  const removedTokens = new Set();

  for (const acNum of deletedAcNums) {
    for (const sub of (savedAcs.get(acNum)?.tests || [])) {
      removedTokens.add(sub.token);
    }
  }
  if (!removedTokens.size) return String(nextRaw || '');

  let changed = false;
  for (const [acNum, ac] of nextAcs.entries()) {
    const prevIds = new Set((savedAcs.get(acNum)?.tests || []).map(t => t.id));
    const filtered = (ac.tests || []).filter(t => prevIds.has(t.id) || !removedTokens.has(t.token));
    if (filtered.length !== (ac.tests || []).length) {
      ac.tests = filtered;
      changed = true;
    }
  }
  return changed ? replaceAcsInMd(nextRaw, [...nextAcs.values()]) : String(nextRaw || '');
}

/**
 * Guardián de integridad canónico del `.md`: preserva las secciones editables
 * (Historia de Usuario, Criterios de Aceptación, campos del caso y Notas) y restaura
 * estrictamente cualquier parte del formato estándar vigente o metadatos protegidos
 * que el usuario haya alterado o borrado al guardar.
 */
export function asegurarIntegridadMd(rawMd, registry = state.registry) {
  const out = String(rawMd || '').replace(/\r\n/g, '\n');
  const specs = [...(registry?.tests?.values() || [])].filter(s => s.labelId && s.testName);
  const pair = state.pairs.map.get(state.pairs.activeKey);
  const parsedTitle = out.match(/^#\s+([^\n]+)/m)?.[1]?.trim() || '';
  const fallbackTitle = registry?.usTitle || pair?.title || (pair?.label ? `Documentación de Pruebas: ${pair.label}` : '');
  const firstCaseIdx = out.search(/^#{1,6}\s+\[AC\d+[-_]\d+[a-z]?\]/im);
  const headerSlice = firstCaseIdx >= 0 ? out.slice(0, firstCaseIdx) : out;
  const parsedHeaderRuta = headerSlice.match(/\*\*Ruta Implementaci[oó]n:\*\*\s*`?([^`\n<]+)`?/i)?.[1] || '';
  const fallbackRuta = normalizeRelPath(
    registry?.ruta || (pair?.pyStatus === 'ok' ? pair.pyPath : '') || parsedHeaderRuta
  );

  if (!out.trim() && !specs.length && !fallbackTitle && !fallbackRuta) {
    return { content: out, restored: false, reasons: [] };
  }

  const canonicalTitle = fallbackTitle || parsedTitle || state.pairs.activeKey || 'Documentación de Pruebas';

  // 1) Historia de Usuario: extraer cláusulas Como/Quiero/Para (incluso si falta encabezado o <br>)
  let rawStoryBody = '';
  let storyRegionEnd = 0;
  const storyM = out.match(STORY_SECTION_RE);
  if (storyM) {
    rawStoryBody = storyM[2];
  } else if (out.trim()) {
    const preStop = headerSlice.search(
      /^[ \t]*(?:>?\s*\*\*Ruta Implementaci[oó]n:\*\*|##\s+Criterios de Aceptaci[oó]n\b|##\s+Casos de Prueba\b|(?:[-*+]\s+)?(?:\*\*|`)?AC\d+\s*:?(?:\*\*|`)?(?:\s*[:\-–—]|\s|$))/im
    );
    const introRegion = (preStop >= 0 ? headerSlice.slice(0, preStop) : headerSlice)
      .replace(/^#\s+[^\n]*\n?/m, '')
      .replace(/^[ \t]*#{1,6}\s*Historia de Usuario[^\n]*\n?/im, '')
      .replace(/^[ \t]*---+[ \t]*$/gm, '')
      .trim();
    const probe = parseHistoriaUsuario(introRegion);
    if (probe.structured) {
      rawStoryBody = introRegion;
      storyRegionEnd = preStop >= 0 ? preStop : headerSlice.length;
    }
  }

  const parsedStoryFields = parseHistoriaUsuario(rawStoryBody);
  const canonicalStoryFields = parsedStoryFields.structured
    ? parsedStoryFields
    : { como: '', quiero: '', para: '', structured: true };

  // 2) Criterios de Aceptación: parsear existentes (con su índice anidado) y asegurar los de specs
  const acMap = extractAcsFromMdTolerant(out);
  const indexTitleById = new Map();
  for (const ac of acMap.values()) {
    ac.tests ||= [];
    for (const item of ac.tests) {
      if (item?.id && item.titulo) indexTitleById.set(item.id, item.titulo);
    }
  }
  const ensureAcInMap = acNum => {
    if (!Number.isInteger(acNum) || acNum < 1) return null;
    if (!acMap.has(acNum)) {
      const regAc = registry?.acs?.get(acNum);
      acMap.set(acNum, {
        num: acNum,
        name: regAc?.name || '',
        description: regAc?.description || '',
        tests: []
      });
    }
    return acMap.get(acNum);
  };
  for (const spec of specs) {
    ensureAcInMap(spec.acNum);
  }

  // 3) Casos de Prueba: normalizar cada bloque preservando su orden, sincronizar índice y restaurar borrados
  const specById = new Map(specs.map(s => [s.id.toLowerCase(), s]));
  const specByName = new Map(specs.map(s => [s.testName.toLowerCase(), s]));
  const usedSpecIds = new Set();
  const seenCaseIds = new Set();
  const canonicalCases = [];

  const casesArea = firstCaseIdx >= 0 ? out.slice(firstCaseIdx) : '';
  const caseMatches = casesArea
    ? [...casesArea.matchAll(/^#{1,6}\s+\[(AC\d+[-_]\d+[a-z]?)\][^\n]*/gim)]
    : [];

  for (let i = 0; i < caseMatches.length; i++) {
    const cm = caseMatches[i];
    const rawId = (cm[1] || '').trim();
    const bodyStart = cm.index + cm[0].length;
    const nextStart = i + 1 < caseMatches.length ? caseMatches[i + 1].index : casesArea.length;
    const rawBody = casesArea.slice(bodyStart, nextStart);
    const cut = rawBody.search(/\n(?:---+[ \t]*(?:\n|$)|#{2,3}\s)/);
    const p = cut >= 0 ? rawBody.slice(0, cut) : rawBody;

    const parsedFirma = (p.match(/\*\*Firma Implementaci[oó]n:\*\*\s*`?([^`\n<]+)`?/i)?.[1] || '').trim();
    const parsedRuta = normalizeRelPath(p.match(/\*\*Ruta Implementaci[oó]n:\*\*\s*`?([^`\n<]+)`?/i)?.[1] || '');

    let id = rawId ? rawId.toLowerCase().replace('-', '_') : '';
    const spec = (id && specById.get(id)) || (parsedFirma && specByName.get(parsedFirma.toLowerCase())) || null;
    if (spec) id = spec.id.toLowerCase();
    if (!id) continue;
    if (seenCaseIds.has(id)) continue;
    seenCaseIds.add(id);
    if (spec) usedSpecIds.add(spec.id.toLowerCase());

    const labelId = spec?.labelId || (rawId ? rawId.toUpperCase().replace('_', '-') : id.toUpperCase().replace('_', '-'));
    const resolvedTitle = indexTitleById.get(id) || spec?.titulo || spec?.testName || parsedFirma;
    const testEntry = buildAcTestEntry({ labelId, id, acNum: spec?.acNum, serial: spec?.serial, titulo: resolvedTitle });
    if (testEntry) {
      const targetAc = ensureAcInMap(testEntry.acNum);
      if (targetAc) upsertTestInAcEntry(targetAc, testEntry, { overwrite: true });
    }

    const fields = {};
    for (const fieldKey of DOC_ORDER) {
      fields[fieldKey] = extractLooseFieldText(p, fieldKey);
    }
    const nota = parseNotaBlock(p);

    canonicalCases.push(buildCanonicalCaseBlock({
      labelId,
      testName: spec?.testName || parsedFirma,
      rutaImpl: spec?.rutaImpl || parsedRuta,
      globalRuta: fallbackRuta,
      fields,
      nota: nota.text
    }));
  }

  const orderedSpecs = [...specs].sort((a, b) =>
    (a.acNum - b.acNum) || (a.serial - b.serial) || a.id.localeCompare(b.id)
  );
  for (const spec of orderedSpecs) {
    if (usedSpecIds.has(spec.id.toLowerCase())) continue;
    const resolvedTitle = indexTitleById.get(spec.id.toLowerCase()) || spec.titulo || spec.testName;
    const testEntry = buildAcTestEntry({
      labelId: spec.labelId,
      id: spec.id,
      acNum: spec.acNum,
      serial: spec.serial,
      titulo: resolvedTitle
    });
    if (testEntry) {
      const targetAc = ensureAcInMap(testEntry.acNum);
      if (targetAc) upsertTestInAcEntry(targetAc, testEntry, { overwrite: true });
    }
    canonicalCases.push(buildDefaultMdCaseBlock(spec, { globalRuta: fallbackRuta }).trimEnd());
  }

  const orderedAcs = [...acMap.values()].sort((a, b) => a.num - b.num);
  const canonicalHeader = buildDefaultMdDocumentHeader({
    usTitle: canonicalTitle,
    storyFields: canonicalStoryFields,
    ruta: fallbackRuta,
    acs: orderedAcs
  });

  const canonical = canonicalCases.length
    ? `${canonicalHeader.trimEnd()}\n\n${canonicalCases.join('\n\n')}\n`
    : canonicalHeader;

  const restored = canonical !== out;
  return {
    content: canonical,
    restored,
    reasons: restored ? ['formato estándar del documento'] : []
  };
}

/* ══════════════════════════════════════════════════════════════════════
 * 4 · Consultas y helpers de dominio reutilizables
 * ══════════════════════════════════════════════════════════════════════ */

/** Historias con al menos un archivo .csv o .md válido, ordenadas de forma natural. */
export function paresValidos(map) {
  return [...map.values()]
    .filter(p => p.csvHandle || p.mdHandle)
    .sort((a, b) => a.key.localeCompare(b.key, undefined, { numeric: true }));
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
  const sources = [
    pair?.storyId,
    state.md.usTitle,
    pair?.label,
    pair?.mdName,
    state.pairs.activeKey
  ];
  for (const src of sources) {
    const m = String(src || '').match(/us[-_ ]?(\d+)/i);
    if (m) return `us${m[1].padStart(2, '0')}`;
  }
  return '';
}

/**
 * Interpreta en `state.md` el .md de una historia que no es la activa el tiempo justo de ejecutar
 * `fn` y deja la documentación activa como estaba. `fn` debe ser síncrona, así que nada puede leer
 * el estado prestado mientras dura.
 */
function conMdPrestado(mdText, mdName, fn) {
  const guardado = { ...state.md };
  try {
    resetMd();
    if (mdText) parseMd(mdText, mdName || 'documentacion.md');
    return fn();
  } finally {
    Object.assign(state.md, guardado);
  }
}

/** Etiquetas y ajustes escritos en el .md de un test, tal cual (sin aplicar), para el libro de Excel. */
function qaDeTest(t, cols) {
  const etiquetas = etiquetasDe(t);
  // Un "Omitido" heredado del campo Etiqueta QA equivale a la etiqueta del sistema
  const omite = etiquetasDefinidas().filter(d => d.omite_test).map(d => String(d.id).toLowerCase());
  if (omite.length && omisionPorEtiquetasDe(t) && !omite.some(id => etiquetas.get(id) === 'on')) etiquetas.set(omite[0], 'on');
  return { etiquetas, salud: ajustesSaludDe(t, cols), manuales: ajustesDe(t, cols) };
}

/** Reglas de cálculo que no salen de config.json tal cual, para que el libro de Excel las replique. */
export function describirMetodologia(cols = []) {
  return {
    refMode: normRefMode(state.ui.refMode),
    ruidoK: NOISE_K,
    secciones: agruparColumnasPorSeccion(cols).map(({ title, cols: cs }) => ({ title, cols: cs })),
    metricas: cols.map(c => ({ id: c, corto: label(c), unidad: unidad(c), mide: mide(c), tiempo: isTimeMetric(c), absoluta: ABSOLUTE.has(c) })),
    etiquetas: etiquetasDefinidas().map(d => ({
      ...d,
      resalta_fila: colorResaltadoDe(d),
      ...(d.metricas ? { metricas: [...new Set(d.metricas.flatMap(p => columnasDePatron(p, cols)))] } : {})
    }))
  };
}

/** Historia de usuario, observaciones QA y etiquetas y ajustes (por nombre de test) del .md en memoria, para los informes. */
export function documentacionDeInforme(R) {
  return {
    story: {
      title: state.md.usTitle,
      text: state.md.usStory,
      fields: state.md.storyFields,
      acs: state.md.acs
    },
    observations: new Map((R?.tests || [])
      .map(t => [t.name, observacionesQaDe(t)])
      .filter(([, list]) => list.length)),
    qa: new Map((R?.tests || []).map(t => [t.name, qaDeTest(t, R.cols)]))
  };
}

/**
 * Informe completo de una historia que no es la activa, con el mismo motor que la activa:
 * `{ report, story, observations, qa }`. Lanza si no se puede analizar.
 */
export function informeHistoriaSinActivar(rows, mdText, mdName = '') {
  return conMdPrestado(mdText, mdName, () => {
    const report = analyze(rows || []);
    return { report, ...documentacionDeInforme(report) };
  });
}

/**
 * Salud global (0-100, sin tests omitidos; null si no hay tests evaluables) de una historia que no es la
 * activa y hasta dónde está medida (`medicionDe`), con un solo análisis. Las dos son null si no se puede analizar.
 */
export function estadoHistoriaSinActivar(rows, mdText, mdName = '') {
  try {
    const { report } = informeHistoriaSinActivar(rows, mdText, mdName);
    return { health: rows?.length && report.globalEvaluable ? report.global : null, medicion: medicionDe(report) };
  } catch (_) {
    return { health: null, medicion: null };
  }
}

/* ── Hasta qué commit está medido cada test ── */

/** Último commit con mediciones de cada test: `[{ name, hash, fecha }]`, sin `hash` si nunca se midió. */
export function medicionDe(R) {
  return (R?.tests || []).map(t => {
    const c = t.xs.length ? R.commits[t.xs.at(-1)] : null;
    return { name: t.name, hash: c?.hash || '', fecha: c?.fecha || '' };
  });
}

/** Instante de una fecha `AAAA-MM-DD HH:MM:SS`, o NaN. */
const instante = fecha => Date.parse(String(fecha || '').trim().replace(' ', 'T'));

/**
 * Commits de la rama con su instante `t`. Sin repositorio git, los `medidos` (`{ hash, fecha }`), por fecha.
 */
export function commitsDeMedicion(medidos = []) {
  const rama = getProjectRouteCommits();
  const lista = rama.length ? rama : [...new Map(medidos.filter(m => m.hash).map(m => [m.hash, m])).values()]
    .sort((a, b) => instante(a.fecha) - instante(b.fecha));
  return lista.map(({ hash, fecha, autor = '', asunto = '' }) => ({ hash, fecha, autor, asunto, t: instante(fecha) }))
    .filter(c => Number.isFinite(c.t));
}

/**
 * Resume hasta dónde está medido un grupo de tests: `{ total, sinMedir, indices, marcas }`. `indices` es el
 * último commit medido de cada test, de menor a mayor. `marcas` son la medición más vieja, la media, la
 * mediana y la más nueva, o una sola (`single`) si todos los tests llegan al mismo commit. Cada marca es
 * `{ kind, t, index, detras }`: `index` es null si la fecha cae entre dos commits (la media, o la mediana de
 * un número par de tests) y `detras` cuenta los commits posteriores.
 */
export function resumirMedicion(medicion = [], commits = []) {
  const donde = new Map(commits.map((c, i) => [c.hash, i]));
  const indices = medicion
    .map(m => (m.hash ? donde.get(m.hash) ?? findBranchCommitIndex(m.hash, commits) : -1))
    .filter(i => i >= 0)
    .sort((a, b) => a - b);
  const n = indices.length;
  const base = { total: medicion.length, sinMedir: medicion.length - n, indices, marcas: [] };
  if (!n) return base;

  const enCommit = (kind, i) => ({ kind, t: commits[i].t, index: i, detras: commits.length - 1 - i });
  const enFecha = (kind, t) => {
    const i = commits.findIndex(c => c.t === t);
    return i >= 0 ? enCommit(kind, i) : { kind, t, index: null, detras: commits.filter(c => c.t > t).length };
  };
  const [min, max] = [indices[0], indices[n - 1]];
  if (min === max) return { ...base, marcas: [enCommit('single', min)] };

  const [a, b] = [indices[(n - 1) >> 1], indices[n >> 1]];
  base.marcas = [
    enCommit('min', min),
    enFecha('mean', mean(indices.map(i => commits[i].t))),
    a === b ? enCommit('median', a) : enFecha('median', (commits[a].t + commits[b].t) / 2),
    enCommit('max', max)
  ];
  return base;
}

/**
 * Tests y marcador de una historia que no es la activa, sin tocar el estado de la aplicación:
 * los del CSV (filtrados por la rama, como `analyze`) más los casos del .md con firma que aún
 * no tienen ejecuciones. Lo usa la consola pytest para mostrar y ejecutar lotes de historias.
 */
export function resumirHistoriaSinActivar(rows, mdText, pair) {
  const branchCommits = getProjectRouteCommits();
  const usDe = s => String(s || '').split(',').map(x => x.trim()).find(x => /^us[-_]?\d+$/i.test(x)) || '';
  const names = new Set();
  let marker = '';
  for (const r of (rows || [])) {
    if (r.git_version == null || !String(r.git_version).trim() || !r.nombre_caso_prueba) continue;
    if (branchCommits.length && findBranchCommitIndex(r.git_version, branchCommits) < 0) continue;
    names.add(String(r.nombre_caso_prueba));
    if (!marker) marker = usDe(r.marcadores);
  }

  const present = new Set([...names].map(n => n.replace(/\[.*\]$/, '').toLowerCase()));
  for (const m of String(mdText || '').matchAll(/\*\*Firma Implementaci[oó]n:\*\*\s*`?([^`\n<]+)`?/gi)) {
    const firma = m[1].replace(/\[.*\]$/, '').trim();
    if (!firma || present.has(firma.toLowerCase())) continue;
    present.add(firma.toLowerCase());
    names.add(firma);
  }

  if (!marker) {
    const title = (String(mdText || '').match(/^#\s+(.*)/m) || [])[1];
    for (const src of [pair?.storyId, title, pair?.label, pair?.mdName, pair?.key]) {
      const m = String(src || '').match(/us[-_ ]?(\d+)/i);
      if (m) { marker = `us${m[1].padStart(2, '0')}`; break; }
    }
  }
  return { tests: [...names].sort((a, b) => a.localeCompare(b)), usHint: marker.toLowerCase() };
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

/** Ruta `.py` activa de la historia, obtenida exclusivamente desde la feature `project-route`. */
export function getActivePyRoute() {
  return getProjectRouteActivePy() || {
    storyKey: '',
    path: '',
    rawPath: '',
    name: '',
    handle: null,
    status: 'missing',
    reason: 'No hay una historia seleccionada.'
  };
}

/** Rutas candidatas `.py` resueltas exclusivamente desde la feature `project-route`. */
export function getCandidatePaths() {
  const route = getActivePyRoute();
  return route.status === 'ok' && route.path ? [route.path] : [];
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

/** Ruta .py activa para nuevos tests, tomada exclusivamente desde `project-route`. */
export function defaultPyPathForPair() {
  const route = getActivePyRoute();
  return route.status === 'ok' && route.path ? route.path : '';
}

/** Recolecta las rutas .py conocidas desde la feature `project-route`. */
export function collectKnownPyPaths() {
  const set = new Set();
  const active = getActivePyRoute();
  if (active.status === 'ok' && active.path) set.add(active.path);
  for (const f of getProjectRoutePyFiles()) {
    const p = normalizeRelPath(f?.path);
    if (p) set.add(p);
  }
  return [...set].sort();
}

/** Reinicia el estado de documentación .md de la historia activa. */
export function resetMd(pair = null) {
  state.md.docs = {};
  state.md.acs = [];
  state.md.usTitle = '';
  state.md.usStory = '';
  state.md.storyFields = { como: '', quiero: '', para: '', structured: false };
  state.md.raw = '';
  state.md.savedRaw = '';
  state.md.fileName = pair?.mdName || (pair?.csv?.stem ? `${pair.csv.stem}.md` : (pair?.storyId ? `${pair.storyId}.md` : (pair?.key ? `${pair.key}.md` : '')));
  state.md.dirty = false;
  extraerRutaDocumentoMd('');
}

/** Limpia el registro canónico protegido al cambiar de par o desconectar el proyecto. */
export function resetRegistry() {
  state.registry.usTitle = '';
  state.registry.usStory = '';
  state.registry.storyFields = { como: '', quiero: '', para: '', structured: false };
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
  if (t.excluded) return t.excludedShort || 'EXCL';
  if (t.unexecuted) return 'NUEVO';
  if (t.skipping) return 'OMIT';
  return withDenominator ? `${t.score}/100` : String(t.score);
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
        error: `El límite de 0 puntos (${fmt(effRisk)}) no puede ser menor que el de 100 puntos (${fmt(effOk)}).`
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

/* ══════════════════════════════════════════════════════════════════════
 * 5 · Creación y saneamiento estricto de nuevas Historias de Usuario
 * ══════════════════════════════════════════════════════════════════════ */

/** Limpia el nombre de una historia eliminando caracteres problemáticos y prefijos US duplicados. */
export function sanitizeStoryName(rawName) {
  let clean = String(rawName ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[`#]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  clean = clean.replace(
    /^(?:(?:historia(?:\s+de\s+usuario)?|user\s+story|us)\s*[-_#°º.]*\s*\d+\s*[:\-–—.]?\s*)+/i,
    ''
  ).trim();
  return clean.slice(0, 100);
}

/** Genera un slug seguro para nombres de archivo .md (kebab-case) o .py (snake_case). */
export function slugifyStoryName(name, sep = '-') {
  const escSep = escapeRegExp(sep);
  return String(name || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, sep)
    .replace(new RegExp(`^${escSep}+|${escSep}+$`, 'g'), '')
    .replace(new RegExp(`${escSep}+`, 'g'), sep)
    .slice(0, 48)
    .replace(new RegExp(`${escSep}+$`, 'g'), '');
}

/** Valida y normaliza una carpeta relativa estrictamente dentro del proyecto. */
export function sanitizeRelDir(rawDir, projectRootPath = '') {
  let s = String(rawDir ?? '').trim();
  if (s.length >= 2 && s[0] === s[s.length - 1] && (s[0] === '"' || s[0] === "'")) {
    s = s.slice(1, -1).trim();
  }
  s = s.replace(/\\/g, '/');

  const rootNorm = String(projectRootPath || '').replace(/\\/g, '/').replace(/\/+$/, '');
  if (rootNorm && s.toLowerCase() === rootNorm.toLowerCase()) {
    return { ok: true, dir: '' };
  }
  if (rootNorm && s.toLowerCase().startsWith((rootNorm + '/').toLowerCase())) {
    s = s.slice(rootNorm.length + 1);
  }

  if (!s || s === '.' || s === './') return { ok: true, dir: '' };
  if (/^(?:\/|~|[a-zA-Z]:)/.test(s)) {
    return { ok: false, dir: '', error: 'La ruta debe ser relativa dentro de la carpeta del proyecto.' };
  }

  const trimmed = s.replace(/^\.\//, '').replace(/\/+$/, '');
  if (!trimmed) return { ok: true, dir: '' };

  const segments = trimmed.split('/').filter(Boolean);
  for (const seg of segments) {
    if (seg === '.' || seg === '..') {
      return { ok: false, dir: '', error: 'La ruta no puede salir de la carpeta del proyecto ("..").' };
    }
    if (/[<>:"|?*\x00-\x1f]/.test(seg)) {
      return { ok: false, dir: '', error: `La carpeta "${seg}" contiene caracteres no válidos.` };
    }
  }
  return { ok: true, dir: segments.join('/') };
}

/**
 * Construye y valida la especificación normalizada para crear una nueva Historia de Usuario
 * (.csv en blanco, .md plantilla mínima y .py derivado automáticamente del .md).
 */
export function buildNewStorySpec({
  storyNum,
  storyName,
  csvDir = '',
  mdDir = '',
  pyDir = '',
  projectRootPath = ''
} = {}) {
  const numRaw = String(storyNum ?? '').trim();
  const num = /^\d+$/.test(numRaw) ? parseInt(numRaw, 10) : NaN;
  const validNum = Number.isInteger(num) && num >= 1 && num <= 999;

  const usNumPad = validNum ? String(num).padStart(2, '0') : '00';
  const usCode = `US-${usNumPad}`;
  const usMarker = `us${usNumPad}`;

  const cleanName = sanitizeStoryName(storyName);
  const mdSlug = slugifyStoryName(cleanName, '-');
  const pySlug = slugifyStoryName(cleanName, '_');
  const csvFileName = validNum ? `1-us-${usNumPad}.csv` : '';
  const mdFileName = mdSlug ? `us-${usNumPad}-${mdSlug}.md` : '';
  const pyFileName = pySlug ? `test_${pySlug}.py` : '';

  const csvDirCheck = sanitizeRelDir(csvDir, projectRootPath);
  const mdDirCheck = sanitizeRelDir(mdDir, projectRootPath);
  const pyDirCheck = sanitizeRelDir(pyDir, projectRootPath);

  let error = '';
  if (!validNum) {
    error = 'Ingresa un número de historia entero entre 1 y 999.';
  } else if (!cleanName || mdSlug.length < 2) {
    error = 'Ingresa un nombre descriptivo válido para la historia de usuario.';
  } else if (!csvDirCheck.ok) {
    error = `Ruta .csv inválida: ${csvDirCheck.error}`;
  } else if (!mdDirCheck.ok) {
    error = `Ruta .md inválida: ${mdDirCheck.error}`;
  } else if (!pyDirCheck.ok) {
    error = `Ruta .py inválida: ${pyDirCheck.error}`;
  }

  const csvRelPath = csvFileName ? (csvDirCheck.dir ? `${csvDirCheck.dir}/${csvFileName}` : csvFileName) : '';
  const mdRelPath = mdFileName ? (mdDirCheck.dir ? `${mdDirCheck.dir}/${mdFileName}` : mdFileName) : '';
  const pyRelPath = pyFileName ? (pyDirCheck.dir ? `${pyDirCheck.dir}/${pyFileName}` : pyFileName) : '';
  const usTitle = cleanName ? `Documentación de Pruebas: ${usCode}: ${cleanName}` : '';
  const pyDocTitle = cleanName ? `${usCode}: ${cleanName}` : '';

  const csvContent = '';
  const mdContent = !error
    ? MD_FORMAT.buildDefaultHeader({ usTitle, ruta: pyRelPath })
    : '';
  const pyContent = !error
    ? PY_FORMAT.buildDefaultHeader({ usTitle: pyDocTitle, usMarker })
    : '';

  return {
    ok: !error,
    error,
    num: validNum ? num : null,
    usNumPad,
    usCode,
    usMarker,
    cleanName,
    usTitle,
    csvFileName,
    mdFileName,
    pyFileName,
    csvDir: csvDirCheck.dir,
    mdDir: mdDirCheck.dir,
    pyDir: pyDirCheck.dir,
    csvRelPath,
    mdRelPath,
    pyRelPath,
    csvContent,
    mdContent,
    pyContent
  };
}

/** Sugiere el siguiente número de historia y las carpetas por defecto según los archivos existentes. */
export function suggestNextStoryDefaults(stories = [], mdFiles = [], pyFiles = [], projectDirs = [], csvFiles = []) {
  const existingNums = new Map();
  let maxNum = 0;
  for (const s of (stories || [])) {
    const n = parseInt(s?.storyNum, 10);
    if (Number.isInteger(n) && n >= 1) {
      existingNums.set(n, s.label || `US-${String(n).padStart(2, '0')}`);
      if (n > maxNum) maxNum = n;
    }
  }

  const mostCommonDir = (files, fallback) => {
    const counts = new Map();
    for (const f of (files || [])) {
      const folder = normalizeRelPath(f?.folder || '');
      counts.set(folder, (counts.get(folder) || 0) + 1);
    }
    const best = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0];
    if (best) return best[0];
    if ((projectDirs || []).includes(fallback)) return fallback;
    return fallback;
  };

  const defaultMdDir = mostCommonDir(mdFiles, 'docs/tests');
  return {
    nextNum: maxNum + 1,
    defaultCsvDir: mostCommonDir(csvFiles, defaultMdDir || 'docs/tests'),
    defaultMdDir,
    defaultPyDir: mostCommonDir(pyFiles, 'tests'),
    existingNums,
    existingCsvPaths: new Set((csvFiles || []).map(f => normalizeRelPath(f.path).toLowerCase())),
    existingMdPaths: new Set((mdFiles || []).map(f => normalizeRelPath(f.path).toLowerCase())),
    existingPyPaths: new Set((pyFiles || []).map(f => normalizeRelPath(f.path).toLowerCase()))
  };
}
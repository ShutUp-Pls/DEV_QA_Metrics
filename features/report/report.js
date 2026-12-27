// features/report/report.js — FEATURE: alcance, formato y descarga de informes (<qa-report>).
// Compone <qa-modal> + <qa-checklist> + <qa-button> y genera los informes PDF (jsPDF + autoTable) y Markdown.
//
// Reglas:
//   · Bebe solo de ../common.js, ../interactions.js y ../../components/index.js.
//   · Nunca importa de src/, de features/index.js ni de otras features.
//   · Única fuente de verdad del formato y la descarga de informes: los datos del dominio
//     llegan mediante hooks (getContext, getTestDoc, chartSpecs, collectCode).
//   · Administra el estado global `report` en ../interactions.js.

import {
  CFG, label, DUP, ABSOLUTE, metricaOculta, prioridadQaInfo,
  colorSalud, colorTest, colorMetrica,
  readConfigJson, updateConfigJson
} from '../common.js';
import {
  REPORT_INITIAL_STATE,
  registerFeatureState,
  getFeatureState,
  setFeatureState,
  bindFeatureController,
  unbindFeatureController
} from '../interactions.js';
import {
  $,
  fmt,
  createStyleManager,
  setupFactory,
  getThemeAttr,
  setThemeAttr,
  createModal,
  createChecklist,
  showToast,
  descargarBlob,
  createLineChart,
  createBarChart,
  chartToPng
} from '../../components/index.js';

const TAG_NAME = 'qa-report';
const FEATURE_NAME = 'report';
const CSS_URL = new URL('./report.css', import.meta.url).href;
const DOWNLOAD_GAP_MS = 150;
const PREVIEW_MAX_TESTS = 3;
const OBS_TOP = 5;
const PREVIEW_DEBOUNCE_MS = 450;
const PREFS_KEY = 'REPORT_PREFS';
const controllers = new WeakMap();

const FORMATS = Object.freeze({
  pdf: Object.freeze({ label: 'PDF', heading: 'Descargar informe PDF', idle: 'Descargar informe PDF', defer: true }),
  md: Object.freeze({ label: 'MD', heading: 'Descargar informe Markdown', idle: 'Descargar informe MD', defer: false })
});

registerFeatureState(FEATURE_NAME, REPORT_INITIAL_STATE);

/**
 * Catálogo de bloques de contenido del informe (única fuente de verdad de lo que puede activarse).
 *   · group: tipo de hoja donde aparece el bloque:
 *       'intro'   (hoja introductoria: título, datos del informe e Historia de Usuario),
 *       'general' (hoja general: información de todos los tests),
 *       'test'    (una hoja por cada test seleccionado).
 *   · formats: formatos que soportan el bloque.
 *   · on: activado por defecto.
 * Activar o desactivar un bloque solo decide si se incluye; nunca altera su contenido.
 */
const REPORT_BLOCKS = Object.freeze([
  { id: 'info', group: 'intro', label: 'Información introductoria', formats: ['pdf', 'md'], on: true },
  { id: 'story', group: 'intro', label: 'Historia de usuario', formats: ['pdf', 'md'], on: true },
  { id: 'criteria', group: 'intro', label: 'Criterios de aceptación', formats: ['pdf', 'md'], on: true },
  { id: 'states', group: 'general', label: 'Información introductoria', formats: ['pdf', 'md'], on: true },
  { id: 'weakest', group: 'general', label: 'Top 10 métricas más débiles', formats: ['pdf', 'md'], on: true },
  { id: 'duplicates', group: 'general', label: 'Consultas duplicadas (top 10)', formats: ['pdf', 'md'], on: true },
  { id: 'commitHistory', group: 'general', label: 'Evolución de ejecuciones por commit', formats: ['pdf', 'md'], on: true },
  { id: 'globalCharts', group: 'general', label: 'Visión gráfica global', formats: ['pdf'], on: false },
  { id: 'qaObservations', group: 'general', label: 'Observaciones QA (resumen por prioridad)', formats: ['pdf', 'md'], on: true },
  { id: 'heatmap', group: 'general', label: 'Mapa de calor', formats: ['pdf', 'md'], on: true },
  { id: 'methodology', group: 'general', label: 'Metodología', formats: ['pdf', 'md'], on: true },
  { id: 'testHeader', group: 'test', label: 'Información introductoria', formats: ['pdf', 'md'], on: true },
  { id: 'testError', group: 'test', label: 'Mensaje de error', formats: ['pdf', 'md'], on: true },
  { id: 'testMetrics', group: 'test', label: 'Tabla de métricas del último commit', formats: ['pdf', 'md'], on: true },
  { id: 'testDocs', group: 'test', label: 'Diseño del caso de prueba', formats: ['pdf', 'md'], on: true },
  { id: 'testObservations', group: 'test', label: 'Observaciones QA', formats: ['pdf', 'md'], on: true },
  { id: 'testCode', group: 'test', label: 'Código del test', formats: ['pdf', 'md'], on: false },
  { id: 'testHistory', group: 'test', label: 'Histórico de métricas por commit', formats: ['pdf', 'md'], on: true },
  { id: 'testCharts', group: 'test', label: 'Gráficos de evolución por métrica', formats: ['pdf'], on: false }
]);

/** Tipos de hoja del informe, en el orden en que aparecen en el documento y en las opciones avanzadas. */
const REPORT_SHEETS = Object.freeze([
  { id: 'intro', label: '1 · Hoja introductoria' },
  { id: 'general', label: '2 · Hoja general' },
  { id: 'test', label: '3 · Hoja por test' }
]);

const TEST_BLOCK_IDS = REPORT_BLOCKS.filter(b => b.group === 'test').map(b => b.id);
const CHART_BLOCK_IDS = ['globalCharts', 'testCharts'];
const defaultBlocks = () => new Set(REPORT_BLOCKS.filter(b => b.on).map(b => b.id));
const blocksFor = (format, group = null) =>
  REPORT_BLOCKS.filter(b => b.formats.includes(format) && (!group || b.group === group));

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

/** Hoja a la que pertenece cada bloque y orden por defecto (el del catálogo). */
const BLOCK_GROUP = new Map(REPORT_BLOCKS.map(b => [b.id, b.group]));
const DEFAULT_ORDER = Object.freeze(REPORT_BLOCKS.map(b => b.id));

/** Ids de un orden global que pertenecen a una hoja, en ese orden. */
const idsOf = (order, group) => order.filter(id => BLOCK_GROUP.get(id) === group);

/** Orden guardado depurado: solo ids válidos y, al final, los que falten en su posición por defecto. */
function normalizeOrder(saved = []) {
  const seen = new Set();
  const out = [];
  for (const id of saved) {
    if (BLOCK_GROUP.has(id) && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  for (const id of DEFAULT_ORDER) if (!seen.has(id)) out.push(id);
  return out;
}

/**
 * Registra marcas de sección sobre `arr` (que va recibiendo contenido) y, con `apply()`,
 * reordena los fragmentos entre marcas según `order`. Lo anterior a la primera marca no se mueve.
 */
function sectionRecorder(arr, order) {
  const marks = [];
  return {
    mark: id => marks.push({ id, at: arr.length }),
    apply() {
      if (!marks.length) return;
      const head = arr.slice(0, marks[0].at);
      const segs = marks.map((m, i) => ({
        id: m.id,
        items: arr.slice(m.at, marks[i + 1]?.at ?? arr.length)
      }));
      segs.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
      arr.length = 0;
      arr.push(...head, ...segs.flatMap(s => s.items));
    }
  };
}

/* ══════════════════════════════════════════════════════════════════════
 * 1 · Alcance y agregación del informe
 * ══════════════════════════════════════════════════════════════════════ */

/**
 * Construye un informe acotado a un subconjunto de tests bajo exactamente la misma
 * lógica de agregación que el informe completo, sin mutar `R`.
 */
function scopeReport(R, indices = null, mode = 'all') {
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

  const evaluados = tests.filter(t => !t.skipping && !t.unexecuted && !t.excluded);
  const global = evaluados.length
    ? Math.round(evaluados.reduce((s, t) => s + t.score, 0) / evaluados.length)
    : 0;
  const dupTests = tests.filter(t => !t.unexecuted && !t.excluded && t.dup > (t.metrics[DUP]?.ok ?? CFG.DUP_OK)).length;
  const perCommit = R.commits.map((_, i) => ({ n: tests.filter(t => t.xs.includes(i)).length }));

  const effMode = tests.length === 1
    ? 'single'
    : tests.length === R.tests.length
      ? 'all'
      : 'multi';

  return {
    ...R,
    tests,
    global,
    globalEvaluable: evaluados.length > 0,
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

/** Datos agregados que consumen los informes (PDF y Markdown). */
function buildReportSummary(R) {
  const peores = [];
  R.tests.filter(t => !t.skipping && !t.unexecuted && !t.excluded).forEach(t =>
    R.cols.filter(c => !ABSOLUTE.has(c) && !t.metrics[c].ignored).forEach(c => peores.push({ t, c, m: t.metrics[c] }))
  );
  peores.sort((a, b) => a.m.score - b.m.score);
  const dups = R.tests.filter(t => !t.unexecuted && !t.excluded && t.dup > 0).sort((a, b) => b.dup - a.dup);
  return { peores, dups };
}

/* ══════════════════════════════════════════════════════════════════════
 * 2 · Helpers de formato compartidos (PDF y Markdown)
 * ══════════════════════════════════════════════════════════════════════ */

/** Márgenes de las tablas del PDF; `pdfColumns` ajusta `left` y `right` mientras dibuja cada columna. */
const SMALL_MARGIN = { top: 5, bottom: 5, left: 8, right: 8 };
const COL_GAP = 5;
const MAX_COLUMNS = 3;

/** Agrupa en filas las secciones visibles: una sección `inline` comparte fila con la anterior. */
function layoutRows(ids, inline, shown) {
  const rows = [];
  let row = null;
  for (const id of ids) {
    if (!row || !inline.has(id)) rows.push(row = []);
    if (shown[id]) row.push(id);
  }
  return rows.filter(r => r.length);
}

/**
 * Dibuja las filas de una hoja repartiendo el ancho entre sus secciones.
 * `draw(id, top, width)` recibe un ancho de página virtual y devuelve dónde terminó.
 */
function pdfColumns(rows, pageW, top, draw) {
  let y = top;
  try {
    for (const row of rows) {
      const cw = (pageW - 16 - COL_GAP * (row.length - 1)) / row.length;
      y = Math.max(y, ...row.map((id, i) => {
        SMALL_MARGIN.left = 8 + i * (cw + COL_GAP);
        SMALL_MARGIN.right = pageW - SMALL_MARGIN.left - cw;
        return draw(id, y, cw + 16);
      }));
    }
  } finally {
    SMALL_MARGIN.left = SMALL_MARGIN.right = 8;
  }
  return y;
}

const refLbl = m => (m === 'promedio' ? 'Promedio' : 'Mediana');
const targetKindLbl = m =>
  m.abs ? 'Absoluta'
  : m.targetKind === 'manual' ? 'Manual'
  : m.targetKind === 'min_especial' ? 'Mín. especial'
  : m.targetKind === 'promedio' ? 'Promedio'
  : m.targetKind === 'mediana' ? 'Mediana'
  : '-';

/** Escalón persistente (⤴) de una métrica: cuánto subió, desde qué commit y cuántos tests subieron a la vez. */
function escalonLbl(R, t, m, sinDato = '-') {
  const e = m.abs || metricaOculta(t, m) ? null : m.escalon;
  if (!e) return sinDato;
  const hash = String(R.commits[t.xs[e.i]]?.hash || '').slice(0, 7);
  return `+${fmt(e.delta)} en ${hash}${e.suben > 1 ? ` (suben ${e.suben} de ${e.medidos} tests)` : ''}`;
}

/** Aplica a la celda del PDF el color indicado en su propiedad `fill` ([r, g, b]). */
const colorCell = d => { const c = d.cell.raw?.fill; if (c) d.cell.styles.fillColor = c; };

/** Relleno del nombre del test en el mapa de calor del PDF según el resaltado de su fila (etiquetas con `resalta_fila`). */
const FILL_RESALTADO = Object.freeze({ amarillo: [254, 243, 199], gris: [229, 231, 235] });

/** Matriz 2x2 del diseño del caso: preparación y limpieza arriba, acción y resultado abajo. */
const DOC_GRID = Object.freeze([
  [['setup', 'Setup (Precondiciones)'], ['teardown', 'Teardown (Limpieza)']],
  [['pasos', 'Ejecución (Pasos)'], ['oraculo', 'Verificación (Resultado esperado)']]
]);

/** Indicadores de cada paso, los mismos que muestra la ficha del workspace. */
const STEP_MARKS = Object.freeze({
  implemented: { icon: '✓', fill: [220, 252, 231], ink: [21, 128, 61] },
  empty: { icon: '?', fill: [254, 243, 199], ink: [180, 83, 9] },
  missing: { icon: '✕', fill: [254, 226, 226], ink: [185, 28, 28] }
});

const needsCode = blocks => blocks.has('testCode') || blocks.has('testDocs');

/** Líneas de un campo del caso: las verificadas contra el código o, si no hay, las del .md. */
const docEntries = (steps, doc, key) => (steps?.[key]?.length
  ? steps[key]
  : String(doc[key] || '')
      .split('\n')
      .map(l => ({ text: l.replace(/^•\s*/, '').trim(), status: '' }))
      .filter(e => e.text));

/** Celda del PDF con sangría para los indicadores; `marks` recuerda en qué línea va cada uno. */
function pdfStepCell(td, entries, width) {
  td.setFont(undefined, 'normal');
  td.setFontSize(8.5);
  const lines = [];
  const marks = [];
  for (const e of entries) {
    if (e.status) marks.push({ line: lines.length, status: e.status });
    lines.push(...td.splitTextToSize(pdfSafe(e.text) || ' ', width - 10));
  }
  return {
    content: lines.join('\n') || '-',
    marks,
    styles: { cellPadding: { top: 2, bottom: 2, right: 2, left: 7 } }
  };
}

/** Dibuja el indicador como vector: las fuentes base de jsPDF no incluyen ✓ ni ✕. */
function pdfStepMark(td, status, cx, cy) {
  const mark = STEP_MARKS[status];
  if (!mark) return;
  td.setFillColor(...mark.fill);
  td.setDrawColor(...mark.ink);
  td.setLineWidth(0.2);
  td.circle(cx, cy, 1.5, 'FD');
  td.setLineWidth(0.35);
  if (status === 'implemented') {
    td.line(cx - 0.75, cy, cx - 0.2, cy + 0.55);
    td.line(cx - 0.2, cy + 0.55, cx + 0.8, cy - 0.55);
  } else if (status === 'missing') {
    td.line(cx - 0.6, cy - 0.6, cx + 0.6, cy + 0.6);
    td.line(cx - 0.6, cy + 0.6, cx + 0.6, cy - 0.6);
  } else {
    td.setFont(undefined, 'bold');
    td.setFontSize(7);
    td.setTextColor(...mark.ink);
    td.text(mark.icon, cx, cy + 0.85, { align: 'center' });
  }
}

function pdfSafe(s) {
  if (s == null) return '';
  return String(s).normalize('NFC').replace(/\*\*|__|`/g, '')
    .replace(/[^\x00-\x7F\xA0-\xFF]|\t|\r/g, ch => CFG.PDF_MAP[ch] ?? '')
    .replace(/ {2,}/g, ' ').trim();
}

function pdfSafeCode(s) {
  if (s == null) return '';
  return String(s)
    .normalize('NFC')
    .replace(/\r\n?/g, '\n')
    .replace(/\t/g, '    ')
    .replace(/[^\x00-\x7F\xA0-\xFF]/g, ch => CFG.PDF_MAP[ch] ?? '');
}

function mdCodeBlock(code, lang = 'python') {
  const clean = String(code ?? '').replace(/\r\n?/g, '\n');
  const runs = clean.match(/`+/g) || [];
  const maxLen = runs.reduce((m, r) => Math.max(m, r.length), 2);
  const fence = '`'.repeat(Math.max(3, maxLen + 1));
  return `${fence}${lang}\n${clean}\n${fence}`;
}

function scopeLabel(R) {
  const sc = R.scope;
  if (!sc || sc.mode === 'all') return '';
  if (sc.mode === 'single') return `1/${sc.totalTests} · ${sc.testName}`;
  return `${sc.selectedCount}/${sc.totalTests} seleccionados`;
}

function exportFileName(R, ext, fileBase = '') {
  const base = fileBase || 'metricas';
  const sh = R.last?.hash ? R.last.hash.slice(0, 7) : 'sin_commits';
  const sc = R.scope;
  if (!sc || sc.mode === 'all') return `informe_${base}_${sh}.${ext}`;
  if (sc.mode === 'single') {
    const slug = String(sc.testName || 'test')
      .replace(/[^a-zA-Z0-9_-]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 60);
    return `informe_${base}_${slug || 'test'}_${sh}.${ext}`;
  }
  return `informe_${base}_${sc.selectedCount}tests_${sh}.${ext}`;
}


/** Datos tabulares de evolución por commit para un test (excluye métricas no aplicables). */
function buildTestHistoryData(R, t) {
  const cols = R.cols.filter(c => !t.metrics[c].ignored);
  const rows = t.xs.map((ci, k) => {
    const cObj = R.commits[ci] || { hash: '', fecha: '' };
    const hashShort = String(cObj.hash || '').slice(0, 7);
    const fechaShort = String(cObj.fecha || '').slice(0, 10);
    const vals = cols.map(c => t.metrics[c].vals[k]);
    return { hashShort, fechaShort, passed: t.passRatios[k] || '-', vals };
  });
  return { cols, rows };
}

/** Ordena observaciones QA por prioridad (la más alta primero). */
const sortObs = list =>
  [...(list || [])].sort((a, b) => prioridadQaInfo(a.priority).rank - prioridadQaInfo(b.priority).rank);

/** Observaciones QA de los tests del informe, ordenadas por prioridad y luego por nombre de test. */
function collectObservations(R, getObservations) {
  const out = [];
  for (const t of R.tests) {
    for (const o of getObservations(t) || []) {
      out.push({ t, comment: o.comment, info: prioridadQaInfo(o.priority) });
    }
  }
  return out
    .sort((a, b) => a.info.rank - b.info.rank || a.t.name.localeCompare(b.t.name))
    .slice(0, OBS_TOP);
}

/** Datos tabulares de evolución global por commit (equivalente tabular del gráfico global). */
function buildGlobalHistoryRows(R) {
  return R.commits.map((c, i) => {
    const p = R.perCommit[i] || { n: 0 };
    return {
      hashShort: String(c.hash || '').slice(0, 7),
      fechaShort: String(c.fecha || '').slice(0, 10),
      n: p.n
    };
  });
}

/* ══════════════════════════════════════════════════════════════════════
 * 3 · Generadores de informe (PDF y Markdown)
 * ══════════════════════════════════════════════════════════════════════ */

const SHEET_TOP = 14;
const SHEET_BOTTOM = 12;
const SHEET_MIN_H = 40;
const SHEET_MAX_H = 5000;

/** Gris único de todas las tablas del informe (el de "Información general"). */
const TBL_GRAY = Object.freeze({ fill: [243, 244, 246], text: [55, 65, 81] });
const TBL_LABEL = Object.freeze({ fontStyle: 'bold', fillColor: TBL_GRAY.fill, textColor: TBL_GRAY.text });

/** Hace que todas las tablas autoTable del documento usen el mismo estilo de encabezado. */
function unifyTables(td) {
  if (td.__unifiedTables) return;
  td.__unifiedTables = true;
  const base = td.autoTable.bind(td);
  td.autoTable = opts => base({
    ...opts,
    headStyles: { ...(opts.headStyles || {}), fillColor: TBL_GRAY.fill, textColor: TBL_GRAY.text, fontStyle: 'bold' }
  });
}

/**
 * Cuadrícula campo/valor de dos pares por fila (la estética de "Información introductoria").
 * Cada fila es `[campo, valor, ancho?]`; el valor es un texto o `{ content, fill }` para una celda coloreada.
 * Con `ancho = true` la fila ocupa todo el ancho de la tabla. Devuelve la posición vertical final.
 */
function pdfFieldGrid(td, rows, y, W, title) {
  const wLabel = Math.min(46, (W - 16) * 0.2);
  const wValue = (W - 16) / 2 - wLabel;
  const cell = v => (v && typeof v === 'object'
    ? { content: pdfSafe(String(v.content ?? '')), styles: { fillColor: v.fill, fontStyle: 'bold' } }
    : pdfSafe(String(v ?? '')));
  const body = [];
  for (let i = 0; i < rows.length; i++) {
    const [k, v, wide] = rows[i];
    if (wide) {
      const c = cell(v);
      body.push([pdfSafe(k), typeof c === 'object' ? { ...c, colSpan: 3 } : { content: c, colSpan: 3 }]);
      continue;
    }
    const next = rows[i + 1] && !rows[i + 1][2] ? rows[++i] : null;
    body.push([pdfSafe(k), cell(v), pdfSafe(next?.[0] || ''), cell(next?.[1] ?? '')]);
  }
  td.autoTable({
    startY: y, margin: SMALL_MARGIN, theme: 'grid',
    styles: { fontSize: 9, cellPadding: 2.2 },
    columnStyles: {
      0: { cellWidth: wLabel, ...TBL_LABEL },
      1: { cellWidth: wValue },
      2: { cellWidth: wLabel, ...TBL_LABEL },
      3: { cellWidth: wValue }
    },
    head: [tableTitle(title, 4)],
    body
  });
  return td.lastAutoTable.finalY;
}

/** Fila de encabezado que identifica una tabla, a todo su ancho. */
const tableTitle = (title, colSpan) => [{ content: title, colSpan, styles: { halign: 'center' } }];

const isPending = v => !String(v ?? '').trim() || /^pendiente de definir\.?$/i.test(String(v).trim());

/** Título de la historia sin el prefijo "Documentación de Pruebas". */
const storyHeading = story =>
  String(story?.title || '').replace(/^documentaci[oó]n\s+de\s+pruebas\s*[:\-–—]\s*/i, '').trim();

/** Cláusulas Como / Quiero / Para de la historia ('' si están pendientes). */
function storyClauses(story) {
  const f = story?.fields;
  return [['Como', f?.como], ['Quiero', f?.quiero], ['Para', f?.para]]
    .map(([k, v]) => [k, isPending(v) ? '' : String(v).trim()]);
}

const hasStoryContent = story =>
  storyClauses(story).some(([, v]) => v) || Boolean(String(story?.text || '').trim());

/** Criterios de aceptación del .md: [{ label, name, description, cases }]. */
function acceptanceCriteria(story) {
  return (story?.acs || []).map(ac => ({
    label: ac.label || `AC${ac.num}`,
    name: isPending(ac.name) ? '' : String(ac.name).trim(),
    description: isPending(ac.description) ? '' : String(ac.description).trim(),
    cases: (ac.tests || []).map(t => `[${t.token}]${t.titulo ? ' ' + t.titulo : ''}`)
  }));
}

/** Pares campo/valor de la sección "Información general". */
function infoRows(R, story, testsTxt) {
  return [
    ['Historia de usuario', storyHeading(story) || '-'],
    ['Último commit', R.last?.hash ? String(R.last.hash).slice(0, 7) : '-'],
    ['Criterios de aceptación', String((story?.acs || []).length)],
    ['Fecha del último commit', R.last?.fecha ? String(R.last.fecha).slice(0, 19) : '-'],
    ['Ejecución de sus tests', R.last?.fechaEjecucion ? String(R.last.fechaEjecucion).slice(0, 19) : '-'],
    ['Tests incluidos', testsTxt],
    ['Commits analizados', String(R.commits.length)],
    ['Referencia de puntuación', refLbl(R.refMode)],
    ['Informe generado', new Date().toLocaleString('es-CL')]
  ];
}

/** Título de sección dentro de una hoja del PDF; devuelve la siguiente posición vertical. */
function pdfHeading(td, text, y, size = 12) {
  td.setFont(undefined, 'normal');
  td.setFontSize(size);
  td.setTextColor(0);
  td.text(pdfSafe(text), SMALL_MARGIN.left, y);
  return y + (size >= 14 ? 6 : 4);
}

/** Título principal de una hoja del PDF (azul, igual en todas las hojas); devuelve la siguiente posición vertical. */
function pdfSheetTitle(td, text, y, W) {
  td.setFont(undefined, 'normal');
  td.setFontSize(20);
  td.setTextColor(37, 99, 235);
  const lines = td.splitTextToSize(pdfSafe(text), W - 16);
  td.text(lines, 8, y + 4);
  return y + 13 + (lines.length - 1) * 8;
}

/** Filas con la cantidad de tests por aviso de medición; la de objetivos sin asentar dice además la salud sin ellos. */
function avisosRows(R) {
  const con = id => R.tests.filter(t => t.avisos?.some(a => a.id === id));
  const noPasan = con('no_pasa');
  const sinAsentar = con('sin_asentar');
  const saltos = con('salto_consultas');
  const resto = R.tests.filter(t => !t.skipping && !t.unexecuted && !t.excluded && !sinAsentar.includes(t));
  const saludResto = resto.length ? `${Math.round(resto.reduce((s, t) => s + t.score, 0) / resto.length)}/100` : '-';
  return [
    ...(noPasan.length ? [['Pasaban y ya no pasan (salud 0)', String(noPasan.length)]] : []),
    ...(sinAsentar.length ? [['Objetivo sin asentar', `${sinAsentar.length} (salud global sin ellos: ${saludResto})`]] : []),
    ...(saltos.length ? [['Con salto de consultas por revisar', String(saltos.length)]] : [])
  ];
}

/** Pares campo/valor de la información introductoria de la hoja general (sin repetir la hoja introductoria). */
function generalIntroRows(R, withTotal = true) {
  const cntOf = fn => String(R.tests.filter(fn).length);
  return [
    ['Salud global', { content: R.globalEvaluable ? `${R.global}/100` : '-', fill: colorSalud(R.globalEvaluable ? R.global : null) }],
    ...(withTotal ? [['Tests totales', String(R.tests.length)]] : []),
    ['Omitidos', cntOf(t => t.skipping && !t.unexecuted && !t.excluded)],
    ['Excluidos por etiqueta', cntOf(t => t.excluded)],
    ['Sin ejecuciones', cntOf(t => t.unexecuted && !t.excluded)],
    ...avisosRows(R)
  ];
}

/** Pares campo/valor de la información introductoria de un test (estado, commits, criterio y caso de prueba). */
function testIntroRows(R, t, story, dData) {
  const m = String(t?.name || '').match(/ac(\d+)[-_](\d+[a-z]?)/i);
  const acNum = m ? Number(m[1]) : null;
  const ac = acNum ? (story?.acs || []).find(a => Number(a.num) === acNum) || null : null;
  const caseId = m ? `AC${acNum}-${m[2].toLowerCase()}` : '';
  const acName = ac && !isPending(ac.name) ? String(ac.name).trim() : '';
  const acDesc = ac && !isPending(ac.description) ? String(ac.description).trim() : '';
  const caseDesc = !isPending(dData?.titulo) ? String(dData.titulo).trim() : '';
  const note = String(dData?.descripcion || '').trim();
  const commitTxt = c => (c?.hash ? `${String(c.hash).slice(0, 7)} (${String(c.fecha || '').slice(0, 19)})` : '-');
  const lastC = t.xs.length ? R.commits[t.xs.at(-1)] : null;
  const firstOk = t.ok.indexOf(true);
  const firstPassC = firstOk >= 0 ? R.commits[t.xs[firstOk]] : null;
  const evaluable = !t.skipping && !t.unexecuted && !t.excluded;
  const acTxt = ac ? `${ac.label || `AC${acNum}`}${acName ? ': ' + acName : ''}` : (acNum ? `AC${acNum}` : '-');
  return [
    ['Salud', { content: evaluable ? `${t.score}/100` : '-', fill: colorTest(t) }],
    ['Última ejecución', commitTxt(lastC)],
    ['Commits ejecutados', String(t.nCommits)],
    ['Primer commit PASSED', commitTxt(firstPassC)],
    ['Repeticiones PASSED (última ejecución)', t.unexecuted ? '-' : (t.passRatios.at(-1) || '-')],
    ['Caso de prueba', caseId ? `[${caseId}]` : '-'],
    ...(t.avisos?.length ? [['Avisos de la medición', t.avisos.map(a => a.texto).join('\n'), true]] : []),
    ['Archivo de implementación', t.filePath || '-', true],
    ['Criterio de aceptación', acTxt, true],
    ['Descripción del criterio', acDesc || '-', true],
    ['Descripción del caso de prueba', caseDesc || '-', true],
    ...(note ? [['Nota', note, true]] : [])
  ];
}

/** Convierte pares campo/valor (con celdas coloreadas del PDF) a filas de texto para Markdown. */
const mdRows = rows => rows.map(([k, v]) => [k, v && typeof v === 'object' ? v.content : v]);

async function buildPdf(R, {
  blocks = defaultBlocks(),
  order = DEFAULT_ORDER,
  inline = new Set(),
  codeByTest = null,
  fileBase = '',
  story = null,
  getDoc = () => null,
  getSteps = () => null,
  chartSpecs = null,
  getObservations = () => []
} = {}) {
  const jsPDF = window.jspdf?.jsPDF;
  if (!jsPDF) throw new Error('jsPDF no está disponible.');

  const A4_W = 297;
  const on = id => blocks.has(id);
  const withGlobalCharts = Boolean(on('globalCharts') && window.Chart);
  const withTestCharts = Boolean(on('testCharts') && window.Chart);
  const hasTestBlocks = TEST_BLOCK_IDS.some(on);
  const obsList = on('qaObservations') ? collectObservations(R, getObservations) : [];
  const metricSpec = typeof chartSpecs?.metric === 'function' ? chartSpecs.metric : null;
  const globalSpec = typeof chartSpecs?.global === 'function' ? chartSpecs.global : null;
  const storyText = String(story?.text || '');
  const S = buildReportSummary(R);
  const scLbl = scopeLabel(R);
  const testsTxt = scLbl ? `${R.tests.length} (${scLbl})` : `${R.tests.length}`;

  const showInfo = on('info');
  const showStory = on('story') && hasStoryContent(story);
  const criteria = on('criteria') ? acceptanceCriteria(story) : [];
  const showCriteria = criteria.length > 0;
  const showCommitHistory = on('commitHistory') && R.tests.length > 1 && R.commits.length > 0;
  const showGlobalCharts = Boolean(withGlobalCharts && globalSpec);
  const showHeatmap = on('heatmap') && R.tests.length > 1;
  const showMethod = on('methodology') && CFG.METODOLOGIA.length > 0;
  let doc = null;

  /** Añade una hoja cuya altura se ajusta al alto real de su contenido (medido en un documento auxiliar). */
  function addSheet(renderFn) {
    const scratch = new jsPDF({ orientation: 'portrait', unit: 'mm', format: [A4_W, SHEET_MAX_H] });
    unifyTables(scratch);
    const endY = renderFn(scratch, SHEET_TOP, true);
    const pageH = Math.min(SHEET_MAX_H, Math.max(SHEET_MIN_H, Math.ceil(endY + SHEET_BOTTOM)));
    const orient = A4_W > pageH ? 'landscape' : 'portrait';
    doc ? doc.addPage([A4_W, pageH], orient) : (doc = new jsPDF({ orientation: orient, unit: 'mm', format: [A4_W, pageH] }));
    unifyTables(doc);
    renderFn(doc, SHEET_TOP, false);
  }

  // === 1) Hoja introductoria: información general, historia de usuario y criterios de aceptación ===
  if (showInfo || showStory || showCriteria) addSheet((td, startY) => {
    let W = td.internal.pageSize.getWidth();
    let y = startY;

    y = pdfSheetTitle(td, 'Informe de salud de métricas de ejecución', y, W);

    const parts = {};

    parts.info = () => {
      if (!showInfo) return;
      y = pdfFieldGrid(td, infoRows(R, story, testsTxt), y, W, 'Información introductoria') + 8;
    };

    parts.story = () => {
      if (!showStory) return;
      const heading = storyHeading(story);
      const clauses = storyClauses(story).filter(([, v]) => v);
      if (clauses.length) {
        const titleRow = heading
          ? [[{
              content: pdfSafe(heading),
              colSpan: 2,
              styles: { fontStyle: 'bold', fontSize: 11, textColor: TBL_GRAY.text, fillColor: TBL_GRAY.fill }
            }]]
          : [];
        td.autoTable({
          startY: y, margin: SMALL_MARGIN, theme: 'grid',
          styles: { fontSize: 10, cellPadding: 2.6 },
          columnStyles: { 0: { cellWidth: 28, ...TBL_LABEL } },
          head: [tableTitle('Historia de usuario', 2)],
          body: [...titleRow, ...clauses.map(([k, v]) => [k, pdfSafe(v)])]
        });
      } else {
        td.autoTable({
          startY: y, margin: SMALL_MARGIN, theme: 'grid',
          styles: { fontSize: 10, cellPadding: 2, textColor: [50, 50, 50], fontStyle: 'italic' },
          head: [tableTitle('Historia de usuario', 1)],
          body: [[pdfSafe(storyText)]]
        });
      }
      y = td.lastAutoTable.finalY + 8;
    }

    parts.criteria = () => {
      if (!showCriteria) return;

      // Anchos: Criterio = ancho de su título; Nombre = el doble; el resto, 1/4 descripción y 3/4 casos.
      td.setFont(undefined, 'bold'); td.setFontSize(8.5);
      const wCrit = Math.ceil(td.getTextWidth('Criterio') + 5);
      const wRest = (W - 16) - wCrit * 3;
      td.setFont(undefined, 'normal');

      // Una fila por caso de prueba; criterio, nombre y descripción abarcan todas las filas de sus casos.
      const critRows = [];
      for (const c of criteria) {
        const cases = c.cases.length ? c.cases : ['-'];
        const n = cases.length;
        critRows.push([
          { content: pdfSafe(c.label), rowSpan: n, styles: { fontStyle: 'bold' } },
          { content: pdfSafe(c.name) || '-', rowSpan: n },
          { content: pdfSafe(c.description) || '-', rowSpan: n },
          pdfSafe(cases[0])
        ]);
        for (let i = 1; i < n; i++) critRows.push([pdfSafe(cases[i])]);
      }
      td.autoTable({
        startY: y, margin: SMALL_MARGIN, theme: 'grid',
        styles: { fontSize: 8.5, cellPadding: 2, valign: 'top' },
        headStyles: { fillColor: [55, 65, 81] },
        columnStyles: {
          0: { cellWidth: wCrit },
          1: { cellWidth: wCrit * 2 },
          2: { cellWidth: wRest / 4 },
          3: { cellWidth: wRest * 3 / 4 }
        },
        head: [tableTitle('Criterios de aceptación', 4), ['Criterio', 'Nombre', 'Descripción', 'Casos de prueba']],
        body: critRows
      });
      y = td.lastAutoTable.finalY + 8;
    }
    const shown = { info: showInfo, story: showStory, criteria: showCriteria };
    return pdfColumns(layoutRows(idsOf(order, 'intro'), inline, shown), W, y, (id, top, width) => {
      y = top;
      W = width;
      parts[id]();
      return y;
    });
  });

  // === 2) Hoja general: información de todos los tests ===
  const generalVisible = on('states') || on('weakest') || on('duplicates')
    || showCommitHistory || showGlobalCharts || obsList.length > 0 || showHeatmap || showMethod;

  if (generalVisible) addSheet((td, startY, measure) => {
    let W = td.internal.pageSize.getWidth();
    let y = startY;

    y = pdfSheetTitle(td, 'Resumen general de los tests', y, W);

    const parts = {};

    parts.states = () => {
      if (!on('states')) return;
      y = pdfFieldGrid(td, generalIntroRows(R, !showInfo), y, W, 'Información introductoria') + 8;
    };

    parts.weakest = () => {
      if (!on('weakest')) return;
      td.autoTable({
        startY: y, margin: SMALL_MARGIN, styles: { fontSize: 8 }, headStyles: { fillColor: [55, 65, 81] }, theme: 'grid',
        head: [tableTitle('Top 10 métricas más débiles (último commit)', 7), ['Test', 'Métrica', 'Último', 'Obj. (100)', 'Tipo obj.', 'Máx. hist.', 'Score']],
        body: S.peores.length
          ? S.peores.slice(0, 10).map(p => [
              p.t.name,
              label(p.c),
              fmt(p.m.v),
              fmt(p.m.target),
              targetKindLbl(p.m),
              fmt(p.m.hMax),
              { content: p.m.score, fill: colorSalud(p.m.score) }
            ])
          : [['', 'Sin métricas evaluadas (tests omitidos)', '', '', '', '', '']],
        didParseCell: colorCell
      });
      y = td.lastAutoTable.finalY + 8;
    }

    parts.duplicates = () => {
      if (!on('duplicates')) return;
      td.autoTable({
        startY: y, margin: SMALL_MARGIN, styles: { fontSize: 8 }, headStyles: { fillColor: [55, 65, 81] }, theme: 'grid',
        head: [tableTitle('Consultas duplicadas (top 10)', 5), ['#', 'Test', 'Duplicadas', 'Score', 'Máx. hist.']],
        body: S.dups.length
          ? S.dups.slice(0, 10).map((t, i) => {
              const dm = t.metrics[DUP];
              return [String(i + 1), t.name, fmt(dm.v), { content: dm.score, fill: colorSalud(dm.score) }, fmt(dm.hMax)];
            })
          : [['', 'Sin consultas duplicadas', '', '', '']],
        didParseCell: colorCell
      });
      y = td.lastAutoTable.finalY + 8;
    }


    parts.commitHistory = () => {
      if (!showCommitHistory) return;
      const gHist = buildGlobalHistoryRows(R);
      td.autoTable({
        startY: y, margin: SMALL_MARGIN, theme: 'grid',
        styles: { fontSize: 7.5, halign: 'center', cellPadding: 1.5 },
        headStyles: { fillColor: [55, 65, 81] },
        columnStyles: { 0: { halign: 'left', font: 'courier' } },
        head: [tableTitle('Evolución de ejecuciones por commit', 3), ['Commit', 'Fecha', 'Ejecutados']],
        body: gHist.map(r => [r.hashShort, r.fechaShort, r.n]),
        didParseCell: d => {
          if (d.section === 'body' && d.row.index === gHist.length - 1) d.cell.styles.fontStyle = 'bold';
        }
      });
      y = td.lastAutoTable.finalY + 8;
    }

    parts.globalCharts = () => {
      if (!showGlobalCharts) return;
      y = pdfHeading(td, 'Visión gráfica global', y + 2) + 1;
      const perRow = W - 16 < 200 ? 1 : 2;
      const gw = (W - 16 - 6 * (perRow - 1)) / perRow, gh = gw * 340 / 700;
      if (!measure) ['salud', 'fallos'].forEach((k, j) => {
        const cv = document.createElement('canvas');
        const spec = { ...globalSpec(k, R), size: { w: 700, h: 340 } };
        const ch = spec.type === 'bar' ? createBarChart(cv, spec) : createLineChart(cv, spec);
        if (ch) td.addImage(chartToPng(cv, ch), 'PNG', SMALL_MARGIN.left + (j % perRow) * (gw + 6), y + Math.floor(j / perRow) * (gh + 3), gw, gh);
      });
      y += Math.ceil(2 / perRow) * (gh + 3) + 5;
    }

    parts.qaObservations = () => {
      if (!obsList.length) return;
      td.autoTable({
        startY: y, margin: SMALL_MARGIN, theme: 'grid',
        styles: { fontSize: 8, cellPadding: 2, valign: 'middle' },
        headStyles: { fillColor: [55, 65, 81] },
        columnStyles: { 0: { cellWidth: 56, fontSize: 7.2 }, 1: { cellWidth: 24, halign: 'center' } },
        head: [tableTitle(`Observaciones QA (top ${OBS_TOP})`, 3), ['Test', 'Prioridad', 'Comentario']],
        body: obsList.map(o => [
          o.t.name.replace(/^test_/, ''),
          { content: pdfSafe(o.info.value), fill: o.info.color },
          pdfSafe(o.comment) || '-'
        ]),
        didParseCell: colorCell
      });
      y = td.lastAutoTable.finalY + 8;
    }

    parts.heatmap = () => {
      if (!showHeatmap) return;
      td.autoTable({
        startY: y, margin: SMALL_MARGIN, theme: 'grid', styles: { fontSize: 7, halign: 'center', cellPadding: 1.6 }, headStyles: { fillColor: [55, 65, 81] }, columnStyles: { 0: { halign: 'left', cellWidth: 48 } },
        head: [tableTitle('Mapa de calor: salud por test y métrica', R.cols.length + 2), ['Test', 'Salud', ...R.cols.map(label)]],
        body: R.tests.map(t => [
          { content: t.name.replace(/^test_/, ''), fill: FILL_RESALTADO[t.resaltada] || null },
          { content: (t.skipping || t.unexecuted || t.excluded) ? '-' : t.score, fill: colorTest(t) },
          ...R.cols.map(c => {
            const m = t.metrics[c];
            return { content: metricaOculta(t, m) ? '-' : (m.abs ? fmt(m.v) : m.score), fill: colorMetrica(t, m) };
          })
        ]),
        didParseCell: d => { if (d.section === 'body') colorCell(d); }
      });
      y = td.lastAutoTable.finalY + 8;
    }

    parts.methodology = () => {
      if (!showMethod) return;
      y = pdfHeading(td, 'Metodología', y + 2) + 2;
      for (const sec of CFG.METODOLOGIA) {
        td.setFont(undefined, 'bold'); td.setFontSize(10.5); td.setTextColor(37, 99, 235); td.text(pdfSafe(sec.title), SMALL_MARGIN.left, y); y += 5;
        td.setFont(undefined, 'normal'); td.setFontSize(9); td.setTextColor(40);
        for (const s of sec.items) { const L = td.splitTextToSize('- ' + pdfSafe(s), W - 20); td.text(L, SMALL_MARGIN.left + 2, y); y += L.length * 4 + 1; }
        y += 2;
      }
    }
    const shown = {
      states: on('states'),
      weakest: on('weakest'),
      duplicates: on('duplicates'),
      commitHistory: showCommitHistory,
      globalCharts: showGlobalCharts,
      qaObservations: obsList.length > 0,
      heatmap: showHeatmap,
      methodology: showMethod
    };
    return pdfColumns(layoutRows(idsOf(order, 'general'), inline, shown), W, y, (id, top, width) => {
      y = top;
      W = width;
      parts[id]();
      return y;
    });
  });

  // === 3) Hoja por test ===
  if (hasTestBlocks) R.tests.forEach(t => addSheet((td, startY, measure) => {
    let W = td.internal.pageSize.getWidth();
    let y = pdfSheetTitle(td, t.name, startY, W);

    const parts = {};

    parts.testHeader = () => {
      if (!on('testHeader')) return;
      y = pdfFieldGrid(td, testIntroRows(R, t, story, getDoc(t)), y, W, 'Información introductoria') + 6;
    };

    parts.testError = () => {
      if (!(on('testError') && t.errMsg)) return;
      td.setTextColor(185, 28, 28); td.setFont('courier', 'bold'); td.setFontSize(8.5);
      const L = td.splitTextToSize(pdfSafe(t.errMsg), W - 18).slice(0, 6);
      td.text(L, SMALL_MARGIN.left + 2, y); td.setFont('helvetica', 'normal'); td.setTextColor(0); y += L.length * 3.7 + 3;
    }

    parts.testMetrics = () => {
      if (!on('testMetrics')) return;
      td.autoTable({
        startY: y, margin: SMALL_MARGIN, theme: 'grid', styles: { fontSize: 8, cellPadding: 1.8 }, headStyles: { fillColor: [55, 65, 81], halign: 'center' },
        head: [tableTitle('Métricas del último commit', 10), ['Métrica', 'Último', 'Mín. hist.', 'Mediana (OK)', 'Promedio (OK)', 'Obj. (100)', 'Tipo obj.', 'Máx. hist.', 'Escalón', 'Score']],
        body: R.cols.map(c => {
          const m = t.metrics[c];
          const hide = metricaOculta(t, m);
          return [
            label(c),
            hide ? '-' : fmt(m.v),
            fmt(m.hMin),
            fmt(m.passMed),
            fmt(m.passAvg),
            m.abs ? `<=${fmt(m.ok ?? CFG.DUP_OK)}` : fmt(m.target),
            targetKindLbl(m),
            fmt(m.hMax),
            escalonLbl(R, t, m),
            { content: hide ? (m.ignored ? 'No aplica' : 'Omitido') : m.score, fill: colorMetrica(t, m) }
          ];
        }),
        didParseCell: d => {
          if (d.section !== 'body') return;
          colorCell(d);
          if (d.column.index > 0 && d.column.index < 10) d.cell.styles.halign = 'center';
        }
      });
      y = td.lastAutoTable.finalY + 4;
    }

    const dData = on('testDocs') ? getDoc(t) : null;
    parts.testDocs = () => {
      if (!(dData && (dData.setup || dData.pasos || dData.oraculo || dData.teardown || dData.ajustes))) return;
      const wCol = (W - 16) / 2;
      const steps = getSteps(t, codeByTest?.get(t.name) || null);
      const body = DOC_GRID.flatMap(row => [
        row.map(([, title]) => ({ content: title, styles: { ...TBL_LABEL } })),
        row.map(([key]) => pdfStepCell(td, docEntries(steps, dData, key), wCol))
      ]);
      if (dData.ajustes) {
        body.push(
          [{ content: 'Ajustes de gráficos', colSpan: 2, styles: { ...TBL_LABEL } }],
          [{ content: pdfSafe(dData.ajustes.replace(/^•\s*/gm, '')), colSpan: 2 }]
        );
      }
      td.autoTable({
        startY: y, margin: SMALL_MARGIN, theme: 'grid',
        styles: { fontSize: 8.5, cellPadding: 2, valign: 'top' },
        headStyles: { halign: 'center' },
        columnStyles: { 0: { cellWidth: wCol }, 1: { cellWidth: wCol } },
        head: [[{ content: 'Diseño del caso de prueba', colSpan: 2 }]],
        body,
        didDrawCell: d => {
          const marks = d.cell.raw?.marks;
          if (d.section !== 'body' || !marks?.length) return;
          const fontH = d.cell.styles.fontSize / td.internal.scaleFactor;
          const lineH = fontH * td.getLineHeightFactor();
          const top = d.cell.y + d.cell.padding('top');
          for (const m of marks) {
            pdfStepMark(td, m.status, d.cell.x + 3.8, top + fontH * 0.52 + m.line * lineH);
          }
        }
      });
      y = td.lastAutoTable.finalY + 4;
    }

    const tObs = on('testObservations') ? sortObs(getObservations(t)) : [];
    parts.testObservations = () => {
      if (!tObs.length) return;
      td.autoTable({
        startY: y, margin: SMALL_MARGIN, theme: 'grid',
        styles: { fontSize: 8.5, cellPadding: 2 },
        headStyles: { fillColor: [55, 65, 81] },
        columnStyles: { 0: { cellWidth: 28, halign: 'center' } },
        head: [tableTitle('Observaciones QA', 2), ['Prioridad', 'Observación QA']],
        body: tObs.map(o => {
          const info = prioridadQaInfo(o.priority);
          return [{ content: pdfSafe(info.value), fill: info.color }, pdfSafe(o.comment) || '-'];
        }),
        didParseCell: colorCell
      });
      y = td.lastAutoTable.finalY + 4;
    }

    parts.testCode = () => {
      if (!on('testCode')) return;
      const codeInfo = codeByTest?.get(t.name) || null;
      const codeHeader = codeInfo
        ? `Código del test (${pdfSafe(codeInfo.path)} · líneas ${codeInfo.startLine}-${codeInfo.endLine})`
        : 'Código del test';
      td.autoTable({
        startY: y,
        margin: SMALL_MARGIN,
        theme: 'grid',
        headStyles: { fillColor: [30, 41, 59], fontSize: 8 },
        bodyStyles: codeInfo
          ? { font: 'courier', fontSize: 7.2, cellPadding: 2.4, fillColor: [248, 250, 252], textColor: [30, 41, 59] }
          : { fontSize: 8, fontStyle: 'italic', textColor: [107, 114, 128], cellPadding: 2.2 },
        head: [[codeHeader]],
        body: [[codeInfo ? pdfSafeCode(codeInfo.code) : 'Código no ubicado en el proyecto.']]
      });
      y = td.lastAutoTable.finalY + 4;
    }

    const hist = on('testHistory') ? buildTestHistoryData(R, t) : null;
    parts.testHistory = () => {
      if (!hist?.rows.length) return;
      td.autoTable({
        startY: y, margin: SMALL_MARGIN, theme: 'grid',
        styles: { fontSize: 6.8, halign: 'center', cellPadding: 1.4 },
        headStyles: { fillColor: [55, 65, 81], halign: 'center' },
        columnStyles: { 0: { halign: 'left', font: 'courier' } },
        head: [tableTitle('Histórico de métricas por commit', hist.cols.length + 3), ['Commit', 'Fecha', 'PASSED', ...hist.cols.map(label)]],
        body: hist.rows.map(r => [
          r.hashShort,
          r.fechaShort,
          r.passed,
          ...r.vals.map(v => v == null ? '-' : fmt(v))
        ]),
        didParseCell: d => {
          if (d.section !== 'body') return;
          colorCell(d);
          if (d.row.index === hist.rows.length - 1) d.cell.styles.fontStyle = 'bold';
        }
      });
      y = td.lastAutoTable.finalY + 5;
    }

    parts.testCharts = () => {
      if (!(withTestCharts && metricSpec && !t.unexecuted && t.xs.length)) return;
      const chartCols = R.cols.filter(c => !t.metrics[c].ignored);
      if (chartCols.length) {
        const perRow = Math.max(1, Math.round((W - 16) / 70));
        const gw = (W - 16 - 3 * (perRow - 1)) / perRow, gh = gw * 230 / 400;
        if (!measure) chartCols.forEach((c, k) => {
          const cv = document.createElement('canvas');
          const ch = createLineChart(cv, { ...metricSpec(t, c, R), size: { w: 400, h: 230 } });
          if (ch) td.addImage(chartToPng(cv, ch), 'PNG', SMALL_MARGIN.left + (k % perRow) * (gw + 3), y + Math.floor(k / perRow) * (gh + 3), gw, gh);
        });
        y += Math.ceil(chartCols.length / perRow) * (gh + 3) + 4;
      }
    }
    const shown = {
      testHeader: on('testHeader'),
      testError: Boolean(on('testError') && t.errMsg),
      testMetrics: on('testMetrics'),
      testDocs: Boolean(dData && (dData.setup || dData.pasos || dData.oraculo || dData.teardown || dData.ajustes)),
      testObservations: tObs.length > 0,
      testCode: on('testCode'),
      testHistory: Boolean(hist?.rows.length),
      testCharts: Boolean(withTestCharts && metricSpec && !t.unexecuted && t.xs.length
        && R.cols.some(c => !t.metrics[c].ignored))
    };
    return pdfColumns(layoutRows(idsOf(order, 'test'), inline, shown), W, y, (id, top, width) => {
      y = top;
      W = width;
      parts[id]();
      return y;
    });
  }));

  if (!doc) throw new Error('El contenido seleccionado no genera ninguna sección para este informe.');
  const n = doc.getNumberOfPages();
  for (let p = 1; p <= n; p++) { doc.setPage(p); doc.setFontSize(8); doc.setTextColor(120); doc.text(`Página ${p} de ${n}`, A4_W - 8, doc.internal.pageSize.getHeight() - 5, { align: 'right' }); }
  return { blob: doc.output('blob'), fileName: exportFileName(R, 'pdf', fileBase) };
}

async function buildMarkdown(R, {
  blocks = defaultBlocks(),
  order = DEFAULT_ORDER,
  codeByTest = null,
  fileBase = '',
  story = null,
  getDoc = () => null,
  getSteps = () => null,
  getObservations = () => []
} = {}) {
  const on = id => blocks.has(id);
  const hasTestBlocks = TEST_BLOCK_IDS.some(on);
  const obsList = on('qaObservations') ? collectObservations(R, getObservations) : [];
  const storyText = String(story?.text || '');
  const S = buildReportSummary(R);
  const scLbl = scopeLabel(R);
  const testsTxt = scLbl ? `${R.tests.length} (${scLbl})` : `${R.tests.length}`;
  const cell = v => String(v ?? '').replace(/\r\n/g, '\n').replace(/\|/g, '\\|').replace(/\n/g, '<br>').trim();
  const quote = s => String(s ?? '').replace(/\r\n/g, '\n').split('\n').map(l => `> ${l}`).join('\n');
  const tbl = (h, rows) => `| ${h.map(cell).join(' | ')} |\n| ${h.map(() => '---').join(' | ')} |\n` + rows.map(r => `| ${r.map(cell).join(' | ')} |`).join('\n');

  const storyOn = on('story') && hasStoryContent(story);
  const criteria = on('criteria') ? acceptanceCriteria(story) : [];
  const out = [];

  // 1) Hoja introductoria
  if (on('info') || storyOn || criteria.length) out.push('# Informe de salud de métricas');
  const introRec = sectionRecorder(out, idsOf(order, 'intro'));
  introRec.mark('info');
  if (on('info')) out.push(tbl(['Campo', 'Valor'], infoRows(R, story, testsTxt)));
  introRec.mark('story');
  if (storyOn) {
    out.push('## Historia de usuario');
    const heading = storyHeading(story);
    if (heading) out.push(`**${heading}**`);
    const clauses = storyClauses(story).filter(([, v]) => v);
    out.push(clauses.length
      ? clauses.map(([k, v]) => `> **${k}:** ${v}`).join('\n>\n')
      : quote(storyText));
  }
  introRec.mark('criteria');
  if (criteria.length) {
    out.push('## Criterios de aceptación', tbl(
      ['Criterio', 'Nombre', 'Descripción', 'Casos de prueba'],
      criteria.map(c => [c.label, c.name || '-', c.description || '-', c.cases.join('\n') || '-'])
    ));
  }
  introRec.apply();

  // 2) Hoja general
  const general = [];
  const genRec = sectionRecorder(general, idsOf(order, 'general'));
  genRec.mark('states');
  if (on('states')) general.push(tbl(['Campo', 'Valor'], mdRows(generalIntroRows(R, !on('info')))));
  genRec.mark('weakest');
  if (on('weakest')) general.push('### Top 10 métricas más débiles', S.peores.length ? tbl(
    ['Test', 'Métrica', 'Último', 'Obj. (100)', 'Tipo obj.', 'Máx. hist.', 'Score'],
    S.peores.slice(0, 10).map(p => [p.t.name, label(p.c), fmt(p.m.v), fmt(p.m.target), targetKindLbl(p.m), fmt(p.m.hMax), p.m.score])
  ) : '_Sin datos._');
  genRec.mark('duplicates');
  if (on('duplicates')) general.push('### Consultas duplicadas (top 10)', S.dups.length ? tbl(
    ['#', 'Test', 'Duplicadas', 'Score', 'Máx. hist.'],
    S.dups.slice(0, 10).map((t, i) => {
      const dm = t.metrics[DUP];
      return [i + 1, t.name, fmt(dm.v), dm.score, fmt(dm.hMax)];
    })
  ) : '_Sin consultas duplicadas._');
  genRec.mark('commitHistory');
  if (on('commitHistory') && R.tests.length > 1 && R.commits.length) {
    const gHist = buildGlobalHistoryRows(R);
    general.push('### Evolución de ejecuciones por commit', tbl(
      ['Commit', 'Fecha', 'Ejecutados'],
      gHist.map(r => [`\`${r.hashShort}\``, r.fechaShort, r.n])
    ));
  }
  genRec.mark('qaObservations');
  if (obsList.length) {
    general.push(`### Observaciones QA (top ${OBS_TOP})`, tbl(
      ['Test', 'Prioridad', 'Comentario'],
      obsList.map(o => [o.t.name.replace(/^test_/, ''), o.info.value, o.comment])
    ));
  }
  genRec.mark('heatmap');
  if (on('heatmap') && R.tests.length > 1) {
    general.push('### Mapa de calor', tbl(
      ['Test', 'Salud', ...R.cols.map(label)],
      R.tests.map(t => [
        t.name.replace(/^test_/, ''),
        // Sin colores en Markdown: el excluido por etiqueta muestra su texto corto (S/IMPL, P/FP)
        t.excluded ? (t.excludedShort || '—') : (t.skipping || t.unexecuted) ? '—' : t.score,
        ...R.cols.map(c => {
          const m = t.metrics[c];
          return metricaOculta(t, m) ? '—' : (m.abs ? fmt(m.v) : m.score);
        })
      ])
    ));
  }
  genRec.mark('methodology');
  if (on('methodology') && CFG.METODOLOGIA.length) {
    general.push('### Metodología', ...CFG.METODOLOGIA.flatMap(sec => [`#### ${sec.title}`, sec.items.map(i => `- ${i}`).join('\n')]));
  }
  genRec.apply();
  if (general.length) {
    if (out.length) out.push('---');
    out.push('## Resumen general de los tests', ...general);
  }

  // 3) Hoja por test
  if (hasTestBlocks) {
    if (out.length) out.push('---');
    out.push('## Detalle por test');
  }
  for (const t of (hasTestBlocks ? R.tests : [])) {
    out.push(`### \`${t.name}\``);
    const rec = sectionRecorder(out, idsOf(order, 'test'));
    rec.mark('testHeader');
    if (on('testHeader')) out.push(tbl(['Campo', 'Valor'], mdRows(testIntroRows(R, t, story, getDoc(t)))));
    rec.mark('testError');
    if (on('testError') && t.errMsg) out.push(`\`\`\`text\n${t.errMsg}\n\`\`\``);
    rec.mark('testMetrics');
    if (on('testMetrics')) out.push(tbl(
      ['Métrica', 'Último', 'Mín. hist.', 'Mediana (OK)', 'Promedio (OK)', 'Obj. (100)', 'Tipo obj.', 'Máx. hist.', 'Escalón ⤴', 'Score'],
      R.cols.map(c => {
        const m = t.metrics[c];
        const hide = metricaOculta(t, m);
        return [
          label(c),
          hide ? '—' : fmt(m.v),
          fmt(m.hMin),
          fmt(m.passMed),
          fmt(m.passAvg),
          m.abs ? `≤${fmt(m.ok ?? CFG.DUP_OK)}` : fmt(m.target),
          targetKindLbl(m),
          fmt(m.hMax),
          escalonLbl(R, t, m, '—'),
          hide ? (m.ignored ? 'No aplica' : 'Omitido') : m.score
        ];
      })
    ));
    rec.mark('testDocs');
    const dData = on('testDocs') ? getDoc(t) : null;
    if (dData && (dData.setup || dData.pasos || dData.oraculo || dData.teardown || dData.ajustes)) {
      const steps = getSteps(t, codeByTest?.get(t.name) || null);
      const stepsMd = key => docEntries(steps, dData, key)
        .map(e => `${STEP_MARKS[e.status]?.icon || ''} ${e.text}`.trim())
        .join('\n') || '-';
      const [[top, bottom], [left, right]] = DOC_GRID;
      out.push('#### Diseño del caso de prueba', tbl(
        [top[1], bottom[1]],
        [
          [stepsMd(top[0]), stepsMd(bottom[0])],
          [`**${left[1]}**`, `**${right[1]}**`],
          [stepsMd(left[0]), stepsMd(right[0])]
        ]
      ));
      if (dData.ajustes) out.push('**Ajustes de gráficos**', dData.ajustes.replace(/^•\s*/gm, '- '));
    }
    rec.mark('testObservations');
    const tObs = on('testObservations') ? sortObs(getObservations(t)) : [];
    if (tObs.length) {
      out.push('#### Observaciones QA', tbl(
        ['Prioridad', 'Comentario'],
        tObs.map(o => [prioridadQaInfo(o.priority).value, o.comment])
      ));
    }
    rec.mark('testCode');
    if (on('testCode')) {
      const codeInfo = codeByTest?.get(t.name) || null;
      if (codeInfo) {
        out.push(
          '#### Código del test',
          `_Archivo: \`${codeInfo.path}\` (líneas ${codeInfo.startLine}–${codeInfo.endLine})_`,
          mdCodeBlock(codeInfo.code, 'python')
        );
      } else {
        out.push('#### Código del test', '_Código no ubicado en el proyecto._');
      }
    }
    rec.mark('testHistory');
    const hist = on('testHistory') ? buildTestHistoryData(R, t) : null;
    if (hist?.rows.length) {
      out.push('#### Histórico de métricas por commit', tbl(
        ['Commit', 'Fecha', 'PASSED', ...hist.cols.map(label)],
        hist.rows.map(r => [
          `\`${r.hashShort}\``,
          r.fechaShort,
          r.passed,
          ...r.vals.map(v => v == null ? '—' : fmt(v))
        ])
      ));
    }
    rec.apply();
  }
  if (!out.length) throw new Error('El contenido seleccionado no genera ninguna sección para este informe.');
  const text = out.join('\n\n') + '\n';
  return {
    blob: new Blob([text], { type: 'text/markdown;charset=utf-8' }),
    fileName: exportFileName(R, 'md', fileBase),
    text
  };
}

const BUILDERS = Object.freeze({ pdf: buildPdf, md: buildMarkdown });

/* ══════════════════════════════════════════════════════════════════════
 * 4 · Custom Element <qa-report>
 * ══════════════════════════════════════════════════════════════════════ */

export class QaReport extends HTMLElement {
  static get observedAttributes() {
    return ['theme'];
  }

  constructor() {
    super();

    this._format = 'pdf';
    this._selected = new Set();
    this._blocks = defaultBlocks();
    this._order = [...DEFAULT_ORDER];
    this._inline = new Set();
    this._advanced = false;
    this._previewTimer = null;
    this._previewSeq = 0;
    this._previewUrl = '';
    this._context = null;
    this._busy = false;
    this._prefsPromise = null;
    this._triggers = { pdf: null, md: null };
    this._triggerHandlers = {
      pdf: () => this.open('pdf'),
      md: () => this.open('md')
    };

    // Hooks de dominio (inyectados desde src/)
    this._hooks = {
      getContext: null,
      getTestDoc: null,
      getTestSteps: null,
      getTestObservations: null,
      chartSpecs: null,
      collectCode: null,
      onBeforeOpen: null,
      onError: null,
      onDone: null
    };

    const root = this.attachShadow({ mode: 'open' });
    this._styles = createStyleManager(root, CSS_URL);

    const modalEl = document.createElement('qa-modal');
    modalEl.setAttribute('part', 'modal');
    modalEl.innerHTML = `
      <div class="rp-layout" data-ref="layout">
        <div class="rp-side" data-ref="side">
          <div class="rp-lbl" data-ref="selLbl">Selecciona los tests a incluir en el informe</div>

          <qa-checklist
            data-ref="checklist"
            class="rp-checklist"
            search-placeholder="Buscar por nombre o AC..."
            empty-text="No hay tests disponibles."
            no-match-text="No hay tests que coincidan con la búsqueda."
          ></qa-checklist>

          <div class="rp-opts">
            <div class="rp-quick" data-ref="quickOpts">
              <label class="rp-chk hidden" data-ref="chartsWrap">
                <input type="checkbox" data-ref="chartsChk"> Incluir gráficos en el PDF
              </label>
              <label class="rp-chk">
                <input type="checkbox" data-ref="codeChk"> Incluir código de cada test
              </label>
            </div>
            <qa-button
              class="rp-adv-toggle"
              data-ref="advToggle"
              variant="ghost"
              size="xs"
              aria-expanded="false"
              title="Elegir el contenido de cada hoja del informe con vista previa en vivo"
            >⚙ Opciones avanzadas ›</qa-button>
          </div>

          <div class="rp-adv hidden" data-ref="advPanel">
            <div class="rp-adv-head">
              <span class="rp-adv-title">Contenido del informe</span>
              <qa-button data-ref="advReset" variant="ghost" size="xs" title="Restablecer el contenido por defecto">↺ Por defecto</qa-button>
            </div>
            ${REPORT_SHEETS.map(s => `
            <div class="rp-sheet-head">
              <div class="rp-adv-sub">${s.label}</div>
            </div>
            <qa-checklist
              data-ref="blocks-${s.id}"
              class="rp-block-list"
              hide-search
              sortable
              empty-text="Sin contenido disponible para este formato."
            ></qa-checklist>`).join('')}
          </div>
        </div>

        <section class="rp-pv-main hidden" data-ref="pvPanel">
          <div class="rp-pv-bar">
            <span class="rp-pv-status" data-ref="pvStatus"></span>
            <qa-button data-ref="pvRefresh" size="xs" title="Volver a generar la vista previa">🔄 Actualizar</qa-button>
          </div>
          <div class="rp-pv-stage">
            <iframe class="rp-pv-frame hidden" data-ref="pvFrame" title="Vista previa del informe PDF"></iframe>
            <pre class="rp-pv-text hidden" data-ref="pvText"></pre>
            <div class="rp-pv-msg" data-ref="pvMsg"></div>
          </div>
        </section>
      </div>

      <div class="rp-row" slot="footer">
        <qa-button variant="ghost" size="sm" data-modal-close>Cancelar</qa-button>
        <qa-button size="sm" data-ref="confirmSeparate">Descargar por separado</qa-button>
        <qa-button variant="primary" size="sm" data-ref="confirm">Descargar</qa-button>
      </div>
    `;
    root.append(modalEl);

    const q = ref => modalEl.querySelector(`[data-ref="${ref}"]`);
    this._layout = q('layout');
    this._selLbl = q('selLbl');
    this._chartsWrap = q('chartsWrap');
    this._chartsChk = q('chartsChk');
    this._codeChk = q('codeChk');
    this._quickOpts = q('quickOpts');
    this._advToggle = q('advToggle');
    this._advPanel = q('advPanel');
    this._pvPanel = q('pvPanel');
    this._confirmBtn = q('confirm');
    this._confirmSepBtn = q('confirmSeparate');
    this._pvStatus = q('pvStatus');
    this._pvFrame = q('pvFrame');
    this._pvText = q('pvText');
    this._pvMsg = q('pvMsg');

    this._modal = createModal(modalEl, {
      heading: FORMATS.pdf.heading,
      initialFocus: '[data-ref="confirm"]',
      onClose: () => {
        this._setAdvanced(false);
        this._publishState({ open: false });
      }
    });

    this._checklist = createChecklist(q('checklist'), {
      actions: this._checklistActions(),
      onChange: ({ selected }) => {
        this._selected = new Set(selected.map(Number).filter(Number.isInteger));
        this._renderBody();
      },
      onAction: detail => this._onChecklistAction(detail)
    });

    const blockActions = [
      { id: 'all', label: 'Todos' },
      { id: 'none', label: 'Ninguno' }
    ];
    this._blockLists = Object.fromEntries(REPORT_SHEETS.map(s => [
      s.id,
      createChecklist(q(`blocks-${s.id}`), {
        actions: blockActions,
        onChange: ({ selected }) => this._onBlocksChange(s.id, selected),
        onAction: ({ actionId }) => this._onBlocksAction(s.id, actionId),
        onReorder: ({ ids, inline }) => this._onBlocksReorder(s.id, ids, inline)
      })
    ]));

    this._bindInternalEvents();
  }

  connectedCallback() {
    this._syncTheme();
    bindFeatureController(FEATURE_NAME, this);
    this._loadPrefs();
  }

  disconnectedCallback() {
    unbindFeatureController(FEATURE_NAME, this);
  }

  attributeChangedCallback(name, oldVal, newVal) {
    if (oldVal === newVal) return;
    if (name === 'theme') this._syncTheme();
  }

  /* ── Propiedades estándar ── */

  get theme() { return getThemeAttr(this); }
  set theme(val) { setThemeAttr(this, val); }

  get busy() { return this._busy; }

  /* ── API pública ── */

  getState() {
    return getFeatureState(FEATURE_NAME);
  }

  configure(cfg = {}) {
    if (cfg.theme !== undefined) this.theme = cfg.theme;
    for (const k of Object.keys(this._hooks)) {
      if (cfg[k] !== undefined) this._hooks[k] = cfg[k];
    }
    if (cfg.triggers !== undefined) this.setTriggers(cfg.triggers || {});
    return this;
  }

  /** Vincula los botones que abren el diálogo de cada formato (`{ pdf, md }` por id o elemento). */
  setTriggers(triggers = {}) {
    for (const f of Object.keys(FORMATS)) {
      if (!(f in triggers)) continue;
      const prev = this._triggers[f];
      if (prev?.el) prev.el.removeEventListener('click', this._triggerHandlers[f]);
      const raw = triggers[f];
      const el = typeof raw === 'string' ? $(raw) : (raw || null);
      this._triggers[f] = el
        ? { el, idle: String(el.textContent || '').trim() || FORMATS[f].idle }
        : null;
      if (el) el.addEventListener('click', this._triggerHandlers[f]);
    }
    return this;
  }

  /** Abre el diálogo previo a la descarga para el formato indicado. */
  open(format = 'pdf') {
    if (this._busy) return false;
    this._hooks.onBeforeOpen?.();
    const ctx = this._readContext();
    if (!ctx?.report?.tests?.length) return false;

    this._context = ctx;
    this._format = format === 'md' ? 'md' : 'pdf';
    this._selected = new Set(ctx.report.tests.map((_, i) => i));
    this._setAdvanced(false);
    this._renderBody({ resetItems: true });
    this._modal.show();
    this._publishState({ open: true, format: this._format });
    this._emit('report-open', { format: this._format });
    return true;
  }

  close() {
    this._modal?.close('api');
  }

  /**
   * Genera y descarga el informe:
   *   - Todos los tests sin `separateReports` → informe completo.
   *   - `separateReports: true` → un archivo por cada test indicado.
   */
  async generate(format = 'pdf', {
    indices = null,
    blocks = null,
    separateReports = false
  } = {}) {
    if (this._busy) return false;
    const fmtKey = format === 'md' ? 'md' : 'pdf';
    const meta = FORMATS[fmtKey];
    const ctx = this._readContext();
    const R = ctx?.report;
    if (!R?.tests?.length) return false;

    const list = (Array.isArray(indices) ? indices : R.tests.map((_, i) => i))
      .filter(i => Number.isInteger(i) && R.tests[i]);
    if (!list.length) {
      showToast('Selecciona al menos un test para exportar.', 'warn');
      return false;
    }

    const allowed = new Set(blocksFor(fmtKey).map(b => b.id));
    const effBlocks = new Set([...(blocks || defaultBlocks())].filter(id => allowed.has(id)));
    if (!effBlocks.size) {
      showToast('Selecciona al menos un bloque de contenido para el informe.', 'warn');
      return false;
    }

    const build = async (...args) => {
      const res = await BUILDERS[fmtKey](...args);
      descargarBlob(res.blob, res.fileName);
    };
    const baseOpts = this._buildOpts(ctx, effBlocks);

    this._setBusy(
      fmtKey,
      true,
      separateReports ? `Generando ${meta.label} (1/${list.length})...` : `Generando ${meta.label}...`
    );

    try {
      if (meta.defer) await wait(30);

      if (separateReports) {
        const tests = list.map(i => R.tests[i]);
        const codeByTest = needsCode(effBlocks) ? await this._collectCode(tests) : null;
        for (let k = 0; k < list.length; k++) {
          this._setTriggerText(fmtKey, `Generando ${meta.label} (${k + 1}/${list.length})...`);
          const scoped = scopeReport(R, [list[k]], 'multi');
          if (!scoped) continue;
          await build(scoped, { ...baseOpts, codeByTest });
          if (k < list.length - 1) await wait(DOWNLOAD_GAP_MS);
        }
        if (list.length > 1) {
          showToast(`✔ ${list.length} informes ${meta.label} descargados por separado.`, 'ok');
        }
      } else {
        const isAll = list.length === R.tests.length;
        const scoped = scopeReport(R, isAll ? null : list, isAll ? 'all' : 'multi');
        const codeByTest = needsCode(effBlocks) ? await this._collectCode(scoped.tests) : null;
        await build(scoped, { ...baseOpts, codeByTest });
      }

      const detail = { format: fmtKey, count: list.length, separate: Boolean(separateReports) };
      this._publishState({ status: 'done' });
      this._hooks.onDone?.(detail);
      this._emit('report-done', detail);
      return true;
    } catch (e) {
      const message = `Error ${meta.label}: ${e?.message || e}`;
      this._publishState({ status: 'error' });
      this._hooks.onError?.(message);
      this._emit('report-error', { format: fmtKey, error: message });
      return false;
    } finally {
      this._setBusy(fmtKey, false);
    }
  }

  /* ── Internos: preferencias persistidas en config.json ── */

  /** Carga (una vez) los bloques de contenido usados en el último informe descargado. */
  _loadPrefs() {
    if (!this._prefsPromise) {
      this._prefsPromise = readConfigJson()
        .then(res => {
          const savedOrder = res?.data?.[PREFS_KEY]?.order;
          if (Array.isArray(savedOrder)) this._order = normalizeOrder(savedOrder);
          const savedInline = res?.data?.[PREFS_KEY]?.inline;
          if (Array.isArray(savedInline)) this._inline = new Set(savedInline.filter(id => BLOCK_GROUP.has(id)));
          const saved = res?.data?.[PREFS_KEY]?.blocks;
          if (!Array.isArray(saved) || !saved.length) return void (this._modal?.open && this._renderBody());
          const valid = new Set(REPORT_BLOCKS.map(b => b.id));
          const migrated = saved.includes('header')
            ? saved.flatMap(id => (id === 'header' ? ['info'] : id === 'story' ? ['story', 'criteria'] : [id]))
            : saved;
          const next = new Set(migrated.filter(id => valid.has(id)));
          if (!next.size) return;
          this._blocks = next;
          if (this._modal?.open) this._renderBody();
        })
        .catch(() => {});
    }
    return this._prefsPromise;
  }

  /** Guarda en config.json los bloques de contenido del informe recién descargado. */
  async _savePrefs(blocks, order = this._order, inline = this._inline) {
    const ids = REPORT_BLOCKS.map(b => b.id).filter(id => blocks.has(id));
    if (!ids.length) return;
    const current = await readConfigJson();
    if (!current.ok) return;
    const res = await updateConfigJson(cfg => ({
      ...cfg,
      [PREFS_KEY]: { blocks: ids, order: normalizeOrder(order), inline: [...inline] }
    }));
    if (!res.ok) console.warn('[report] No se pudieron guardar las preferencias del informe:', res.error);
  }

  /* ── Internos ── */

  _onDestroy() {
    for (const f of Object.keys(FORMATS)) {
      const trig = this._triggers[f];
      if (trig?.el) trig.el.removeEventListener('click', this._triggerHandlers[f]);
      this._triggers[f] = null;
    }
    this._modal?.close('destroy');
  }

  _readContext() {
    const ctx = typeof this._hooks.getContext === 'function' ? this._hooks.getContext() : null;
    return ctx && ctx.report ? ctx : null;
  }

  async _collectCode(tests = []) {
    if (typeof this._hooks.collectCode !== 'function' || !tests.length) return null;
    try {
      const res = await this._hooks.collectCode(tests);
      return res instanceof Map ? res : null;
    } catch (_) {
      return null;
    }
  }

  _descriptors() {
    const R = this._context?.report;
    if (!R) return [];
    const list = this._context.tests;
    return Array.isArray(list) && list.length === R.tests.length
      ? list
      : R.tests.map(t => ({ name: t.name }));
  }

  _buildItems() {
    return this._descriptors().map((d, idx) => ({
      id: String(idx),
      label: d.name,
      title: d.name,
      searchText: String(d.searchExtra || ''),
      score: d.score || null
    }));
  }

  /** Índice del test abierto en la aplicación, o -1 si no hay un test particular seleccionado. */
  _currentIndex() {
    const cur = Number(this._context?.currentIndex);
    return Number.isInteger(cur) && cur >= 0 && this._context?.report?.tests?.[cur] ? cur : -1;
  }

  _checklistActions() {
    const cur = this._currentIndex();
    const actions = [];
    if (cur >= 0) {
      actions.push({
        id: 'current',
        label: 'Actual',
        title: `Seleccionar solo el test activo (${this._context.report.tests[cur].name})`
      });
    }
    actions.push({ id: 'all', label: 'Todos' }, { id: 'none', label: 'Ninguno' });
    return actions;
  }

  _renderBody({ resetItems = false } = {}) {
    const R = this._context?.report;
    if (!R) return;

    const meta = FORMATS[this._format];
    const isPdf = this._format === 'pdf';
    this._modal.setTitle(meta.heading);
    this._chartsWrap.classList.toggle('hidden', !isPdf);
    const chartsOn = CHART_BLOCK_IDS.filter(id => this._blocks.has(id)).length;
    this._chartsChk.checked = chartsOn === CHART_BLOCK_IDS.length;
    this._chartsChk.indeterminate = chartsOn > 0 && chartsOn < CHART_BLOCK_IDS.length;
    this._codeChk.checked = this._blocks.has('testCode');
    this._renderBlockLists();

    const selectedIds = [...this._selected].map(String);
    if (resetItems) {
      this._checklist.setState({
        items: this._buildItems(),
        selected: selectedIds,
        query: '',
        actions: this._checklistActions()
      });
    } else {
      this._checklist.setSelected(selectedIds);
    }

    const total = R.tests.length;
    const count = this._selected.size;
    const noContent = this._effectiveBlocks().size === 0;
    this._selLbl.textContent = `Selecciona los tests a incluir en el informe · ${count}/${total} seleccionados`;

    this._confirmBtn.disabled = count === 0 || noContent;
    this._confirmBtn.textContent = count > 0 && count === total
      ? `Descargar ${meta.label} completo`
      : `Descargar ${meta.label}${count ? ` (${count})` : ''}`;
    this._confirmBtn.title = noContent ? 'Activa al menos una sección en las opciones avanzadas' : '';

    this._confirmSepBtn.disabled = count < 2 || noContent;
    this._confirmSepBtn.title = count < 2
      ? 'Selecciona al menos 2 tests para descargarlos en archivos individuales'
      : `Genera un archivo ${meta.label} individual por cada test seleccionado`;

    this._schedulePreview();
  }

  _onChecklistAction({ actionId, visibleIds = [] }) {
    const R = this._context?.report;
    if (!R) return;
    const visible = visibleIds.map(Number).filter(Number.isInteger);

    if (actionId === 'current') {
      const cur = this._currentIndex();
      if (cur < 0) return;
      this._selected = new Set([cur]);
    } else if (actionId === 'all') {
      visible.forEach(i => this._selected.add(i));
    } else if (actionId === 'none') {
      visible.forEach(i => this._selected.delete(i));
    }
    this._renderBody();
  }

  /** Bloques activos que soporta el formato indicado. */
  _effectiveBlocks(format = this._format) {
    return new Set(blocksFor(format).filter(b => this._blocks.has(b.id)).map(b => b.id));
  }

  _renderBlockLists() {
    for (const group of Object.keys(this._blockLists)) {
      const list = this._orderedBlocks(group);
      const selected = list.filter(b => this._blocks.has(b.id)).map(b => b.id);
      this._blockLists[group].columns = this._format === 'pdf' ? MAX_COLUMNS : 1;
      this._blockLists[group].setState({
        items: list.map(b => ({
          id: b.id,
          label: b.label,
          title: b.label,
          inline: this._inline.has(b.id),
          badges: b.formats.length === 1
            ? [{ label: `Solo ${b.formats[0].toUpperCase()}`, tone: 'info', size: 'xs', pill: true }]
            : []
        })),
        selected,
        summary: `${selected.length} de ${list.length} activos`
      });
    }
  }

  _onBlocksChange(group, selected = []) {
    for (const b of blocksFor(this._format, group)) this._blocks.delete(b.id);
    selected.forEach(id => this._blocks.add(id));
    this._renderBody();
  }

  /** Bloques de una hoja que soporta el formato actual, en el orden elegido por el usuario. */
  _orderedBlocks(group) {
    const byId = new Map(blocksFor(this._format, group).map(b => [b.id, b]));
    return idsOf(this._order, group).map(id => byId.get(id)).filter(Boolean);
  }

  /** Aplica un reordenamiento de la lista visible ocupando los mismos huecos del orden global. */
  _onBlocksReorder(group, ids = [], inline = []) {
    if (this._format === 'pdf') {
      ids.forEach(id => this._inline.delete(id));
      inline.forEach(id => this._inline.add(id));
    }
    const visible = new Set(ids);
    const queue = [...ids];
    this._order = this._order.map(id => (
      BLOCK_GROUP.get(id) === group && visible.has(id) ? queue.shift() : id
    ));
    this._renderBody();
  }

  _onBlocksAction(group, actionId) {
    for (const b of blocksFor(this._format, group)) {
      if (actionId === 'all') this._blocks.add(b.id);
      else if (actionId === 'none') this._blocks.delete(b.id);
    }
    this._renderBody();
  }

  /** Opciones comunes de los generadores (descarga y vista previa comparten exactamente las mismas). */
  _buildOpts(ctx, blocks) {
    return {
      blocks,
      order: this._order,
      inline: this._inline,
      fileBase: ctx?.fileBase || '',
      story: ctx?.story || null,
      getDoc: t => this._hooks.getTestDoc?.(t) || null,
      getSteps: (t, code) => this._hooks.getTestSteps?.(t, code) || null,
      getObservations: t => this._hooks.getTestObservations?.(t) || [],
      chartSpecs: this._hooks.chartSpecs || null
    };
  }

  /* ── Opciones avanzadas: secciones por hoja y vista previa en vivo ── */

  _setAdvanced(open) {
    const next = Boolean(open);
    this._advanced = next;
    this._layout.classList.toggle('is-adv', next);
    this._advPanel.classList.toggle('hidden', !next);
    this._pvPanel.classList.toggle('hidden', !next);
    this._quickOpts.classList.toggle('hidden', next);
    this._advToggle.textContent = next ? '⚙ Ocultar opciones avanzadas ‹' : '⚙ Opciones avanzadas ›';
    this._advToggle.setAttribute('aria-expanded', String(next));

    if (next) {
      this._modal.style.setProperty('--mo-width', '1200px');
      this._modal.style.setProperty('--mo-max-h', '94vh');
      this._showPreview('msg', 'Preparando vista previa…');
      this._schedulePreview(0);
    } else {
      this._modal.style.removeProperty('--mo-width');
      this._modal.style.removeProperty('--mo-max-h');
      this._cancelPreview();
      this._revokePreview();
    }
  }

  _showPreview(kind, text = '') {
    this._pvFrame.classList.toggle('hidden', kind !== 'pdf');
    this._pvText.classList.toggle('hidden', kind !== 'md');
    this._pvMsg.classList.toggle('hidden', kind !== 'msg');
    if (kind === 'msg') this._pvMsg.textContent = text;
  }

  _revokePreview() {
    if (this._previewUrl) {
      URL.revokeObjectURL(this._previewUrl);
      this._previewUrl = '';
    }
    this._pvFrame.src = 'about:blank';
  }

  _cancelPreview() {
    clearTimeout(this._previewTimer);
    this._previewTimer = null;
    this._previewSeq++;
  }

  _schedulePreview(delay = PREVIEW_DEBOUNCE_MS) {
    if (!this._advanced) return;
    clearTimeout(this._previewTimer);
    this._pvStatus.textContent = 'Actualizando vista previa…';
    this._previewTimer = setTimeout(() => this._runPreview(), delay);
  }

  /** Genera el informe con los bloques activos para un máximo de PREVIEW_MAX_TESTS tests y lo muestra. */
  async _runPreview() {
    this._previewTimer = null;
    const seq = ++this._previewSeq;
    const ctx = this._context;
    const R = ctx?.report;
    if (!R || !this._advanced) return;

    const fmtKey = this._format;
    const meta = FORMATS[fmtKey];
    const blocks = this._effectiveBlocks(fmtKey);
    const total = this._selected.size;
    const picked = [...this._selected].sort((a, b) => a - b).slice(0, PREVIEW_MAX_TESTS);

    if (!picked.length) {
      this._revokePreview();
      this._pvStatus.textContent = 'Sin tests seleccionados';
      this._showPreview('msg', 'Selecciona al menos un test para ver la vista previa.');
      return;
    }
    if (!blocks.size) {
      this._revokePreview();
      this._pvStatus.textContent = 'Sin contenido seleccionado';
      this._showPreview('msg', 'Activa al menos una sección para ver la vista previa.');
      return;
    }

    const names = picked.map(i => R.tests[i]?.name).filter(Boolean);
    this._pvStatus.textContent = `Generando ${meta.label} con ${picked.length} de ${total} tests…`;
    this._pvStatus.title = names.join('\n');

    try {
      await wait(30);
      if (seq !== this._previewSeq) return;

      const scoped = scopeReport(R, picked, 'multi');
      const codeByTest = needsCode(blocks) ? await this._collectCode(scoped.tests) : null;
      if (seq !== this._previewSeq) return;

      const res = await BUILDERS[fmtKey](scoped, { ...this._buildOpts(ctx, blocks), codeByTest });
      if (seq !== this._previewSeq) return;

      if (fmtKey === 'pdf') {
        const url = URL.createObjectURL(res.blob);
        const old = this._previewUrl;
        this._previewUrl = url;
        this._pvFrame.src = `${url}#toolbar=0&navpanes=0`;
        if (old) setTimeout(() => URL.revokeObjectURL(old), 1000);
        this._showPreview('pdf');
      } else {
        this._pvText.textContent = res.text ?? await res.blob.text();
        this._pvText.scrollTop = 0;
        this._showPreview('md');
      }

      this._pvStatus.textContent = total > picked.length
        ? `Vista previa con ${picked.length} de ${total} tests (máx. ${PREVIEW_MAX_TESTS}); la descarga incluye todos`
        : `Vista previa con ${picked.length} ${picked.length === 1 ? 'test' : 'tests'}`;
    } catch (e) {
      if (seq !== this._previewSeq) return;
      this._revokePreview();
      this._pvStatus.textContent = 'No se pudo generar la vista previa';
      this._showPreview('msg', `No se pudo generar la vista previa: ${e?.message || e}`);
    }
  }

  _confirm(separate = false) {
    const indices = [...this._selected].sort((a, b) => a - b);
    if (!indices.length) return;
    const format = this._format;
    const blocksSnapshot = new Set(this._blocks);
    const orderSnapshot = [...this._order];
    const inlineSnapshot = new Set(this._inline);
    const opts = {
      indices,
      blocks: this._effectiveBlocks(format),
      separateReports: Boolean(separate)
    };
    this._modal.close('confirm');
    this.generate(format, opts).then(ok => {
      if (ok) this._savePrefs(blocksSnapshot, orderSnapshot, inlineSnapshot);
    });
  }

  _setBusy(fmtKey, busy, text = '') {
    this._busy = Boolean(busy);
    const trig = this._triggers[fmtKey];
    if (trig?.el) {
      trig.el.disabled = this._busy;
      trig.el.textContent = this._busy ? text : trig.idle;
    }
    this._publishState(
      this._busy
        ? { generating: true, format: fmtKey, status: 'generating' }
        : { generating: false }
    );
  }

  _setTriggerText(fmtKey, text) {
    const trig = this._triggers[fmtKey];
    if (trig?.el) trig.el.textContent = text;
  }

  _syncTheme() {
    const t = this.theme;
    this._styles.setTheme(t);
    if (this._modal) this._modal.theme = t;
    if (this._checklist) this._checklist.theme = t;
    Object.values(this._blockLists || {}).forEach(c => { c.theme = t; });
    this._modal?.querySelectorAll('qa-button').forEach(b => { b.theme = t; });
  }

  _bindInternalEvents() {
    this._modal.addEventListener('click', e => {
      const el = e.target.closest?.('[data-ref]');
      const ref = el?.dataset.ref;
      if (ref === 'confirm') {
        if (!el.disabled) this._confirm(false);
      } else if (ref === 'confirmSeparate') {
        if (!el.disabled) this._confirm(true);
      } else if (ref === 'advToggle') {
        this._setAdvanced(!this._advanced);
      } else if (ref === 'pvRefresh') {
        this._schedulePreview(0);
      } else if (ref === 'advReset') {
        this._blocks = defaultBlocks();
        this._order = [...DEFAULT_ORDER];
        this._inline.clear();
        this._renderBody();
      }
    });

    this._modal.addEventListener('change', e => {
      const ref = e.target?.dataset?.ref;
      if (ref === 'chartsChk') {
        CHART_BLOCK_IDS.forEach(id => (e.target.checked ? this._blocks.add(id) : this._blocks.delete(id)));
        this._renderBody();
      } else if (ref === 'codeChk') {
        if (e.target.checked) this._blocks.add('testCode');
        else this._blocks.delete('testCode');
        this._renderBody();
      }
    });
  }

  _publishState(patch) {
    setFeatureState(FEATURE_NAME, patch);
  }

  _emit(name, detail = {}) {
    this.dispatchEvent(new CustomEvent(name, { bubbles: true, composed: true, detail }));
  }
}

if (!customElements.get(TAG_NAME)) {
  customElements.define(TAG_NAME, QaReport);
}

/* ══════════════════════════════════════════════════════════════════════
 * 5 · Fábrica JS y estado global
 * ══════════════════════════════════════════════════════════════════════ */

/** Estado global actual de la feature de informes. */
export function getReportState() {
  return getFeatureState(FEATURE_NAME);
}

export function createReport(target = null, cfg = {}) {
  const el = setupFactory(target, TAG_NAME, {}, controllers);
  if (!el) return null;
  el.configure(cfg);
  return el;
}

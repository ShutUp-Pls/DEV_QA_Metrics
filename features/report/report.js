// features/report/report.js — FEATURE: alcance, formato y descarga de informes (<qa-report>).
// Compone <qa-modal> + <qa-checklist> + <qa-button> y genera los informes PDF (jsPDF + autoTable) y Markdown.
//
// Reglas:
//   · Bebe solo de ../common.js, ../interactions.js y ../../components/index.js.
//   · Nunca importa de src/, de features/index.js ni de otras features.
//   · Única fuente de verdad del formato y la descarga de informes: los datos del dominio
//     llegan mediante hooks (getContext, getProject, getTestDoc, chartSpecs, collectCode).
//   · Administra el estado global `report` en ../interactions.js.

import {
  CFG, label, piso, DUP, ABSOLUTE, metricaOculta, prioridadQaInfo,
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
  createContextMenu,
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
const PREVIEW_MAX = 3;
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
 *       'general' (resumen de una historia de usuario: información de todos sus tests),
 *       'test'    (una hoja por cada test seleccionado),
 *       'projIntro' (portada del proyecto) y 'project' (resumen del proyecto).
 *     Qué hojas lleva cada informe lo decide REPORT_MODES. 'general' está en los dos: el informe por
 *     test lo usa una vez y el informe por historia lo repite en cada historia, con el mismo código.
 *     Un bloque nuevo en 'general' aparece, por tanto, en ambos informes.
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
  { id: 'testCharts', group: 'test', label: 'Gráficos de evolución por métrica', formats: ['pdf'], on: false },
  { id: 'projInfo', group: 'projIntro', label: 'Información introductoria', formats: ['pdf', 'md'], on: true },
  { id: 'projStories', group: 'projIntro', label: 'Historias de usuario', formats: ['pdf', 'md'], on: true },
  { id: 'projStates', group: 'project', label: 'Información introductoria', formats: ['pdf', 'md'], on: true },
  { id: 'projHealth', group: 'project', label: 'Salud por historia', formats: ['pdf', 'md'], on: true },
  { id: 'projCharts', group: 'project', label: 'Visión gráfica del proyecto', formats: ['pdf'], on: false },
  { id: 'projWeakest', group: 'project', label: 'Top 10 métricas más débiles', formats: ['pdf', 'md'], on: true },
  { id: 'projDuplicates', group: 'project', label: 'Consultas duplicadas (top 10)', formats: ['pdf', 'md'], on: true },
  { id: 'projObservations', group: 'project', label: 'Observaciones QA (resumen por prioridad)', formats: ['pdf', 'md'], on: true },
  { id: 'projMethodology', group: 'project', label: 'Metodología', formats: ['pdf', 'md'], on: true }
]);

/**
 * Formas de organizar el informe. Comparten diálogo, opciones y vista previa; cambian las hojas y qué se elige.
 *   · sheets: hojas en el orden del documento y de las opciones avanzadas (`group` del catálogo).
 *   · off: bloques que en este informe empiezan desactivados aunque su valor por defecto sea activo.
 *   · charts: bloques que activa «Incluir gráficos en el PDF».
 */
const REPORT_MODES = Object.freeze({
  test: Object.freeze({
    menu: '🧪 Por test',
    menuTitle: 'Resumen de la historia activa y una hoja por cada test',
    heading: 'por test',
    sheets: [
      { group: 'intro', label: '1 · Hoja introductoria' },
      { group: 'general', label: '2 · Hoja general' },
      { group: 'test', label: '3 · Hoja por test' }
    ],
    off: [],
    charts: ['globalCharts', 'testCharts'],
    one: 'test',
    many: 'tests',
    pick: 'Selecciona los tests a incluir en el informe',
    pickOne: 'Selecciona al menos un test',
    none: 'Sin tests seleccionados',
    selected: 'seleccionados',
    current: 'Seleccionar solo el test activo',
    search: 'Buscar por nombre o AC...',
    empty: 'No hay tests disponibles.',
    noMatch: 'No hay tests que coincidan con la búsqueda.'
  }),
  story: Object.freeze({
    menu: '📚 Por historia de usuario',
    menuTitle: 'Resumen del proyecto y una hoja por cada historia de usuario',
    heading: 'por historia de usuario',
    sheets: [
      { group: 'projIntro', label: '1 · Portada del proyecto' },
      { group: 'project', label: '2 · Resumen del proyecto' },
      { group: 'general', label: '3 · Hoja por historia' }
    ],
    // La metodología ya va en el resumen del proyecto: repetirla en cada historia es opcional
    off: ['methodology'],
    charts: ['projCharts', 'globalCharts'],
    one: 'historia',
    many: 'historias',
    pick: 'Selecciona las historias a incluir en el informe',
    pickOne: 'Selecciona al menos una historia',
    none: 'Sin historias seleccionadas',
    selected: 'seleccionadas',
    current: 'Seleccionar solo la historia activa',
    search: 'Buscar por nombre de la historia...',
    empty: 'No hay historias disponibles.',
    noMatch: 'No hay historias que coincidan con la búsqueda.'
  })
});

const modeKey = mode => (Object.hasOwn(REPORT_MODES, mode) ? mode : 'test');
const modeGroups = mode => REPORT_MODES[mode].sheets.map(s => s.group);
/** Todas las hojas, en un orden válido para los dos informes (el panel oculta las que no son del actual). */
const SHEET_GROUPS = Object.freeze(['intro', 'projIntro', 'project', 'general', 'test']);

/** Bloques de un informe que soporta el formato, opcionalmente solo los de una hoja. */
const blocksFor = (format, mode, group = null) => {
  const groups = group ? [group] : modeGroups(mode);
  return REPORT_BLOCKS.filter(b => b.formats.includes(format) && groups.includes(b.group));
};
const defaultBlocks = (mode = 'test') => new Set(REPORT_BLOCKS
  .filter(b => b.on && modeGroups(mode).includes(b.group) && !REPORT_MODES[mode].off.includes(b.id))
  .map(b => b.id));

const TEST_BLOCK_IDS = REPORT_BLOCKS.filter(b => b.group === 'test').map(b => b.id);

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

/** Preferencias de contenido de un informe: bloques activos, su orden y los que comparten fila. */
const defaultPrefs = mode => ({ blocks: defaultBlocks(mode), order: [...DEFAULT_ORDER], inline: new Set() });

/** Preferencias guardadas de cada informe; antes del informe por historia se guardaban sin separar y son las de «por test». */
const splitSavedPrefs = saved => (saved?.test || saved?.story
  ? { ...(saved.test ? { test: saved.test } : {}), ...(saved.story ? { story: saved.story } : {}) }
  : saved?.blocks ? { test: saved } : {});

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

const esEvaluable = t => !t.skipping && !t.unexecuted && !t.excluded;

/** Salud global de un grupo de tests: la media de los evaluables. */
function saludMedia(tests) {
  const evaluados = tests.filter(esEvaluable);
  return {
    global: evaluados.length ? Math.round(evaluados.reduce((s, t) => s + t.score, 0) / evaluados.length) : 0,
    globalEvaluable: evaluados.length > 0
  };
}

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
    ...saludMedia(tests),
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

const byWeakness = (a, b) => a.m.score - b.m.score;
/**
 * Entre historias muchas métricas empatan a 0: va antes la que más supera su objetivo, en proporción
 * (las que no tienen, de tests que nunca pasaron, al final), no la de la primera historia.
 */
const excess = ({ c, m }) => (m.target == null ? -Infinity : (m.v - m.target) / Math.max(Math.abs(m.target), piso(c) || 1));
const byWeaknessAcross = (a, b) => byWeakness(a, b) || Math.sign(excess(b) - excess(a)) || 0;
const byDuplicates = (a, b) => b.t.dup - a.t.dup;

/** Rankings de los tests de una historia; `us` la identifica cuando el informe reúne varias. */
function buildReportSummary(R, us = '') {
  const peores = [];
  R.tests.filter(esEvaluable).forEach(t =>
    R.cols.filter(c => !ABSOLUTE.has(c) && !t.metrics[c].ignored).forEach(c => peores.push({ us, t, c, m: t.metrics[c] }))
  );
  peores.sort(byWeakness);
  const dups = R.tests.filter(t => !t.unexecuted && !t.excluded && t.dup > 0).map(t => ({ us, t })).sort(byDuplicates);
  return { peores, dups };
}

/** Proyecto acotado a las historias elegidas (`indices` nulo = todas), con sus datos agregados. */
function scopeProject(project, indices = null) {
  const all = project?.stories || [];
  const stories = (indices ? indices.map(i => all[i]).filter(Boolean) : all)
    .map(s => ({ ...s, report: scopeReport(s.report) }));
  if (!stories.length) return null;

  const tests = stories.flatMap(s => s.report.tests);
  const parts = stories.map(s => buildReportSummary(s.report, s.short));
  const commits = new Map(stories.flatMap(s => s.report.commits.map(c => [String(c.hash).slice(0, 7), c])));
  const lasts = stories.map(s => s.report.last).filter(l => l?.hash);
  const time = v => Date.parse(String(v || '').replace(' ', 'T')) || 0;
  const last = lasts.reduce((a, b) => (!a || time(b.fecha) > time(a.fecha) ? b : a), null);

  return {
    name: project.name || '',
    stories,
    totalStories: all.length,
    tests,
    ...saludMedia(tests),
    commitCount: commits.size,
    last,
    lastRun: lasts.map(l => String(l.fechaEjecucion || '')).sort().at(-1) || '',
    enUltimo: last ? lasts.filter(l => String(l.hash).slice(0, 7) === String(last.hash).slice(0, 7)).length : 0,
    refMode: stories[0].report.refMode,
    peores: parts.flatMap(p => p.peores).sort(byWeaknessAcross),
    dups: parts.flatMap(p => p.dups).sort(byDuplicates)
  };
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

/** Como `pdfSafe`, pero conserva los saltos de línea. */
const pdfSafeLines = s => String(s ?? '').split('\n').map(pdfSafe).join('\n');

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

/** Nombre del informe por historia: proyecto, historias incluidas si no son todas y último commit. */
function exportProjectFileName(P, ext) {
  const slug = v => String(v || '').replace(/[^\p{L}\p{N}_-]+/gu, '_').replace(/^_+|_+$/g, '').slice(0, 60);
  const sh = P.last?.hash ? String(P.last.hash).slice(0, 7) : 'sin_commits';
  const scope = P.stories.length === P.totalStories
    ? ''
    : `_${P.stories.length === 1 ? slug(P.stories[0].short) : `${P.stories.length}historias`}`;
  return `informe_proyecto_${slug(P.name) || 'metricas'}${scope}_${sh}.${ext}`;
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

/**
 * Observaciones QA más prioritarias, ordenadas por prioridad, historia y nombre de test.
 * Cada fuente es una historia: `{ report, getObservations, us }`.
 */
function collectObservations(sources) {
  const out = [];
  for (const { report, getObservations, us = '' } of sources) {
    for (const t of report.tests) {
      for (const o of getObservations(t) || []) {
        out.push({ us, t, comment: o.comment, info: prioridadQaInfo(o.priority) });
      }
    }
  }
  return out
    .sort((a, b) => a.info.rank - b.info.rank
      || a.us.localeCompare(b.us, undefined, { numeric: true })
      || a.t.name.localeCompare(b.t.name))
    .slice(0, OBS_TOP);
}

/*
 * Tablas `{ head, rows }` que comparten el PDF, el Markdown, el resumen de una historia y el del
 * proyecto. Con `byStory` llevan delante la historia de cada fila. Una celda es un texto o
 * `{ content, fill }`; `fill` solo lo usa el PDF.
 */

const storyCol = (byStory, v) => (byStory ? [v] : []);

const weakestTable = (peores, byStory = false) => ({
  head: [...storyCol(byStory, 'Historia'), 'Test', 'Métrica', 'Último', 'Obj. (100)', 'Tipo obj.', 'Máx. hist.', 'Score'],
  rows: peores.slice(0, 10).map(p => [
    ...storyCol(byStory, p.us),
    p.t.name,
    label(p.c),
    fmt(p.m.v),
    fmt(p.m.target),
    targetKindLbl(p.m),
    fmt(p.m.hMax),
    { content: p.m.score, fill: colorSalud(p.m.score) }
  ])
});

const duplicatesTable = (dups, byStory = false) => ({
  head: ['#', ...storyCol(byStory, 'Historia'), 'Test', 'Duplicadas', 'Score', 'Máx. hist.'],
  rows: dups.slice(0, 10).map(({ us, t }, i) => {
    const dm = t.metrics[DUP];
    return [
      String(i + 1),
      ...storyCol(byStory, us),
      t.name,
      fmt(dm.v),
      { content: dm.score, fill: colorSalud(dm.score) },
      fmt(dm.hMax)
    ];
  })
});

const observationsTable = (obs, byStory = false) => ({
  head: [...storyCol(byStory, 'Historia'), 'Test', 'Prioridad', 'Comentario'],
  rows: obs.map(o => [
    ...storyCol(byStory, o.us),
    o.t.name.replace(/^test_/, ''),
    { content: o.info.value, fill: o.info.color },
    o.comment
  ])
});

/** Salud y estado de los tests de cada historia, con el total del proyecto en la última fila. */
function storiesHealthTable(P) {
  const row = (name, R, last) => {
    const n = fn => String(R.tests.filter(fn).length);
    return [
      name,
      { content: R.globalEvaluable ? R.global : '-', fill: colorSalud(R.globalEvaluable ? R.global : null) },
      String(R.tests.length),
      n(esEvaluable),
      n(t => esEvaluable(t) && t.failing),
      n(t => t.skipping && !t.unexecuted && !t.excluded),
      n(t => t.excluded),
      n(t => t.unexecuted && !t.excluded),
      n(t => t.avisos?.some(a => a.id === 'sin_asentar')),
      last?.hash ? String(last.hash).slice(0, 7) : '-'
    ];
  };
  return {
    head: ['Historia', 'Salud', 'Tests', 'Evaluados', 'No pasan', 'Omitidos', 'Excluidos', 'Sin ejecutar', 'Obj. sin asentar', 'Último commit'],
    rows: [
      ...P.stories.map(s => row(storyName(s), s.report, s.report.last)),
      row(P.stories.length === 1 ? 'Total' : `Total (${P.stories.length} historias)`, P, P.last)
    ]
  };
}

/** Historias del informe: qué pide cada una y cuánto la cubre. */
const storiesTable = P => ({
  head: ['Historia de usuario', 'Descripción', 'Criterios', 'Tests'],
  rows: P.stories.map(s => {
    const clauses = storyClauses(s.story).filter(([, v]) => v);
    return [
      storyName(s),
      clauses.length
        ? clauses.map(([k, v]) => `${k}: ${v}`).join('\n').replace(/\n\s*\n/g, '\n')
        : (String(s.story?.text || '').trim() || '-'),
      String((s.story?.acs || []).length),
      String(s.report.tests.length)
    ];
  })
});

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

const NO_CONTENT = 'El contenido seleccionado no genera ninguna sección para este informe.';
const SALUD_PROYECTO = 'Salud del proyecto';

/** Historia del proyecto como fuente de observaciones QA (llegan ya leídas de su .md, por nombre de test). */
const storySource = s => ({
  report: s.report,
  us: s.short,
  getObservations: t => s.observations?.get(t.name) || []
});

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

/** Nombre de una historia del proyecto: su título o, si no tiene, el del par de archivos. */
const storyName = s => storyHeading(s.story) || s.label || s.short || '';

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

/** Pares campo/valor de la portada del proyecto. */
function projectInfoRows(P) {
  const nStories = P.stories.length === P.totalStories
    ? String(P.totalStories)
    : `${P.stories.length} (${P.stories.length}/${P.totalStories} seleccionadas)`;
  return [
    ['Proyecto', P.name || '-'],
    ['Último commit medido', P.last?.hash ? String(P.last.hash).slice(0, 7) : '-'],
    ['Historias incluidas', nStories],
    ['Fecha de ese commit', P.last?.fecha ? String(P.last.fecha).slice(0, 19) : '-'],
    ['Tests incluidos', String(P.tests.length)],
    ['Última ejecución de tests', P.lastRun ? P.lastRun.slice(0, 19) : '-'],
    ['Commits analizados', String(P.commitCount)],
    ['Historias medidas en ese commit', P.last ? `${P.enUltimo} de ${P.stories.length}` : '-'],
    ['Referencia de puntuación', refLbl(P.refMode)],
    ['Informe generado', new Date().toLocaleString('es-CL')]
  ];
}

/**
 * Pares campo/valor con la salud y el estado de los tests (sin repetir la hoja introductoria).
 * `R` es el informe de una historia o el proyecto acotado.
 */
function generalIntroRows(R, withTotal = true, saludLbl = 'Salud global') {
  const cntOf = fn => String(R.tests.filter(fn).length);
  return [
    [saludLbl, { content: R.globalEvaluable ? `${R.global}/100` : '-', fill: colorSalud(R.globalEvaluable ? R.global : null) }],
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

const A4_W = 297;

/** Documento PDF por hojas: cada una ocupa una página con la altura exacta de su contenido. */
function createPdfDoc() {
  const jsPDF = window.jspdf?.jsPDF;
  if (!jsPDF) throw new Error('jsPDF no está disponible.');
  let doc = null;
  return {
    /** Añade una hoja cuya altura se ajusta al alto real de su contenido (medido en un documento auxiliar). */
    addSheet(renderFn) {
      const scratch = new jsPDF({ orientation: 'portrait', unit: 'mm', format: [A4_W, SHEET_MAX_H] });
      unifyTables(scratch);
      const endY = renderFn(scratch, SHEET_TOP, true);
      const pageH = Math.min(SHEET_MAX_H, Math.max(SHEET_MIN_H, Math.ceil(endY + SHEET_BOTTOM)));
      const orient = A4_W > pageH ? 'landscape' : 'portrait';
      doc ? doc.addPage([A4_W, pageH], orient) : (doc = new jsPDF({ orientation: orient, unit: 'mm', format: [A4_W, pageH] }));
      unifyTables(doc);
      renderFn(doc, SHEET_TOP, false);
    },
    /** Numera las páginas y devuelve el archivo. */
    finish() {
      if (!doc) throw new Error(NO_CONTENT);
      const n = doc.getNumberOfPages();
      for (let p = 1; p <= n; p++) { doc.setPage(p); doc.setFontSize(8); doc.setTextColor(120); doc.text(`Página ${p} de ${n}`, A4_W - 8, doc.internal.pageSize.getHeight() - 5, { align: 'right' }); }
      return doc.output('blob');
    }
  };
}

/**
 * Añade una hoja compuesta por bloques: título y `parts[id](td, y, W, measure)`, que dibuja el bloque y
 * devuelve dónde terminó, para los bloques de `group` con `shown[id]`, en el orden y las filas elegidos.
 */
function addBlockSheet(pdf, { title, group, shown, parts, order, inline }) {
  const rows = layoutRows(idsOf(order, group), inline, shown);
  if (!rows.length) return;
  pdf.addSheet((td, startY, measure) => {
    const W = td.internal.pageSize.getWidth();
    const y = pdfSheetTitle(td, title, startY, W);
    return pdfColumns(rows, W, y, (id, top, width) => parts[id](td, top, width, measure));
  });
}

/** Tabla de un ranking o resumen en el PDF; sin filas muestra `empty` en la columna del test. */
function pdfTable(td, y, title, { head, rows }, { empty = '', ...opts } = {}) {
  const emptyRow = head.map((h, i) => (i === Math.max(0, head.indexOf('Test')) ? empty : ''));
  td.autoTable({
    startY: y, margin: SMALL_MARGIN, theme: 'grid',
    styles: { fontSize: 8 },
    didParseCell: colorCell,
    ...opts,
    head: [tableTitle(title, head.length), head],
    body: rows.length ? rows : [emptyRow]
  });
  return td.lastAutoTable.finalY + 8;
}

const pdfWeakest = (td, y, peores, byStory) => pdfTable(td, y,
  'Top 10 métricas más débiles (último commit)', weakestTable(peores, byStory),
  { empty: 'Sin métricas evaluadas (tests omitidos)' });

const pdfDuplicates = (td, y, dups, byStory) => pdfTable(td, y,
  'Consultas duplicadas (top 10)', duplicatesTable(dups, byStory),
  { empty: 'Sin consultas duplicadas' });

function pdfObservations(td, y, obs, byStory = false) {
  const { head, rows } = observationsTable(obs, byStory);
  const k = byStory ? 1 : 0;
  return pdfTable(td, y, `Observaciones QA (top ${OBS_TOP})`, {
    head,
    rows: rows.map(r => r.map((v, i) => {
      if (v?.fill) return { ...v, content: pdfSafe(v.content) };
      return i === r.length - 1 ? (pdfSafe(v) || '-') : v;
    }))
  }, {
    styles: { fontSize: 8, cellPadding: 2, valign: 'middle' },
    columnStyles: {
      ...(byStory ? { 0: { cellWidth: 20 } } : {}),
      [k]: { cellWidth: 56, fontSize: 7.2 },
      [k + 1]: { cellWidth: 24, halign: 'center' }
    }
  });
}

function pdfMethodology(td, top, W) {
  let y = pdfHeading(td, 'Metodología', top + 2) + 2;
  for (const sec of CFG.METODOLOGIA) {
    td.setFont(undefined, 'bold'); td.setFontSize(10.5); td.setTextColor(37, 99, 235); td.text(pdfSafe(sec.title), SMALL_MARGIN.left, y); y += 5;
    td.setFont(undefined, 'normal'); td.setFontSize(9); td.setTextColor(40);
    for (const s of sec.items) { const L = td.splitTextToSize('- ' + pdfSafe(s), W - 20); td.text(L, SMALL_MARGIN.left + 2, y); y += L.length * 4 + 1; }
    y += 2;
  }
  return y;
}

/** Gráficos en cuadrícula; cada elemento es `{ spec, w, h }` con su tamaño en píxeles (misma proporción por fila). */
function pdfCharts(td, top, W, measure, title, charts, perRow) {
  const y = pdfHeading(td, title, top + 2) + 1;
  const gw = (W - 16 - 6 * (perRow - 1)) / perRow;
  const gh = Math.max(...charts.map(c => gw * c.h / c.w));
  if (!measure) charts.forEach(({ spec, w, h }, j) => {
    const cv = document.createElement('canvas');
    const sized = { ...spec, size: { w, h } };
    const ch = spec.type === 'bar' ? createBarChart(cv, sized) : createLineChart(cv, sized);
    if (ch) td.addImage(chartToPng(cv, ch), 'PNG', SMALL_MARGIN.left + (j % perRow) * (gw + 6), y + Math.floor(j / perRow) * (gh + 3), gw, gw * h / w);
  });
  return y + Math.ceil(charts.length / perRow) * (gh + 3) + 5;
}

/**
 * Hoja con el resumen de una historia de usuario: la «Hoja general» del informe por test y la
 * hoja de cada historia del informe por historia.
 */
function addStorySummarySheet(pdf, R, {
  title, withTotal, blocks, order, inline, chartSpecs, getObservations
}) {
  const on = id => blocks.has(id);
  const S = buildReportSummary(R);
  const obsList = on('qaObservations') ? collectObservations([{ report: R, getObservations }]) : [];
  const globalSpec = typeof chartSpecs?.global === 'function' ? chartSpecs.global : null;

  const shown = {
    states: on('states'),
    weakest: on('weakest'),
    duplicates: on('duplicates'),
    commitHistory: on('commitHistory') && R.tests.length > 1 && R.commits.length > 0,
    globalCharts: Boolean(on('globalCharts') && window.Chart && globalSpec),
    qaObservations: obsList.length > 0,
    heatmap: on('heatmap') && R.tests.length > 1,
    methodology: on('methodology') && CFG.METODOLOGIA.length > 0
  };

  const parts = {
    states: (td, y, W) => pdfFieldGrid(td, generalIntroRows(R, withTotal), y, W, 'Información introductoria') + 8,
    weakest: (td, y) => pdfWeakest(td, y, S.peores),
    duplicates: (td, y) => pdfDuplicates(td, y, S.dups),
    commitHistory: (td, y) => {
      const gHist = buildGlobalHistoryRows(R);
      td.autoTable({
        startY: y, margin: SMALL_MARGIN, theme: 'grid',
        styles: { fontSize: 7.5, halign: 'center', cellPadding: 1.5 },
        columnStyles: { 0: { halign: 'left', font: 'courier' } },
        head: [tableTitle('Evolución de ejecuciones por commit', 3), ['Commit', 'Fecha', 'Ejecutados']],
        body: gHist.map(r => [r.hashShort, r.fechaShort, r.n]),
        didParseCell: d => {
          if (d.section === 'body' && d.row.index === gHist.length - 1) d.cell.styles.fontStyle = 'bold';
        }
      });
      return td.lastAutoTable.finalY + 8;
    },
    globalCharts: (td, y, W, measure) => pdfCharts(td, y, W, measure, 'Visión gráfica global',
      ['salud', 'fallos'].map(k => ({ spec: globalSpec(k, R), w: 700, h: 340 })), W - 16 < 200 ? 1 : 2),
    qaObservations: (td, y) => pdfObservations(td, y, obsList),
    heatmap: (td, y) => {
      td.autoTable({
        startY: y, margin: SMALL_MARGIN, theme: 'grid', styles: { fontSize: 7, halign: 'center', cellPadding: 1.6 }, columnStyles: { 0: { halign: 'left', cellWidth: 48 } },
        head: [tableTitle('Mapa de calor: salud por test y métrica', R.cols.length + 2), ['Test', 'Salud', ...R.cols.map(label)]],
        body: R.tests.map(t => [
          { content: t.name.replace(/^test_/, ''), fill: FILL_RESALTADO[t.resaltada] || null },
          { content: esEvaluable(t) ? t.score : '-', fill: colorTest(t) },
          ...R.cols.map(c => {
            const m = t.metrics[c];
            return { content: metricaOculta(t, m) ? '-' : (m.abs ? fmt(m.v) : m.score), fill: colorMetrica(t, m) };
          })
        ]),
        didParseCell: d => { if (d.section === 'body') colorCell(d); }
      });
      return td.lastAutoTable.finalY + 8;
    },
    methodology: pdfMethodology
  };

  addBlockSheet(pdf, { title, group: 'general', shown, parts, order, inline });
}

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
  const pdf = createPdfDoc();
  const { addSheet } = pdf;
  const on = id => blocks.has(id);
  const withTestCharts = Boolean(on('testCharts') && window.Chart);
  const hasTestBlocks = TEST_BLOCK_IDS.some(on);
  const metricSpec = typeof chartSpecs?.metric === 'function' ? chartSpecs.metric : null;
  const storyText = String(story?.text || '');
  const scLbl = scopeLabel(R);
  const testsTxt = scLbl ? `${R.tests.length} (${scLbl})` : `${R.tests.length}`;

  const showInfo = on('info');
  const showStory = on('story') && hasStoryContent(story);
  const criteria = on('criteria') ? acceptanceCriteria(story) : [];
  const showCriteria = criteria.length > 0;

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

  // === 2) Hoja general: resumen de la historia ===
  addStorySummarySheet(pdf, R, {
    title: 'Resumen general de los tests',
    withTotal: !showInfo,
    blocks, order, inline, chartSpecs, getObservations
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

  return { blob: pdf.finish(), fileName: exportFileName(R, 'pdf', fileBase) };
}

/** Informe PDF por historia: portada del proyecto, resumen del proyecto y el resumen de cada historia. */
async function buildProjectPdf(P, {
  blocks = defaultBlocks('story'),
  order = DEFAULT_ORDER,
  inline = new Set(),
  chartSpecs = null
} = {}) {
  const pdf = createPdfDoc();
  const on = id => blocks.has(id);
  const obsList = on('projObservations') ? collectObservations(P.stories.map(storySource)) : [];
  const projectSpec = typeof chartSpecs?.project === 'function' ? chartSpecs.project : null;

  // === 1) Portada del proyecto ===
  addBlockSheet(pdf, {
    title: 'Informe de salud del proyecto',
    group: 'projIntro',
    order,
    inline,
    shown: { projInfo: on('projInfo'), projStories: on('projStories') },
    parts: {
      projInfo: (td, y, W) => pdfFieldGrid(td, projectInfoRows(P), y, W, 'Información introductoria') + 8,
      projStories: (td, y, W) => {
        const { head, rows } = storiesTable(P);
        return pdfTable(td, y, 'Historias de usuario', { head, rows: rows.map(r => r.map(pdfSafeLines)) }, {
          styles: { fontSize: 8.5, cellPadding: 2, valign: 'top' },
          columnStyles: {
            0: { cellWidth: (W - 16) * 0.24, fontStyle: 'bold' },
            2: { cellWidth: 18, halign: 'center' },
            3: { cellWidth: 14, halign: 'center' }
          }
        });
      }
    }
  });

  // === 2) Resumen del proyecto ===
  addBlockSheet(pdf, {
    title: 'Resumen del proyecto',
    group: 'project',
    order,
    inline,
    shown: {
      projStates: on('projStates'),
      projHealth: on('projHealth'),
      projCharts: Boolean(on('projCharts') && window.Chart && projectSpec),
      projWeakest: on('projWeakest'),
      projDuplicates: on('projDuplicates'),
      projObservations: obsList.length > 0,
      projMethodology: on('projMethodology') && CFG.METODOLOGIA.length > 0
    },
    parts: {
      projStates: (td, y, W) =>
        pdfFieldGrid(td, generalIntroRows(P, !on('projInfo'), SALUD_PROYECTO), y, W, 'Información introductoria') + 8,
      projHealth: (td, y, W) => {
        const { head, rows } = storiesHealthTable(P);
        return pdfTable(td, y, 'Salud por historia (último commit de cada una)', {
          head,
          rows: rows.map(([name, ...r]) => [pdfSafe(name), ...r])
        }, {
          styles: { fontSize: 8, halign: 'center', cellPadding: 1.8 },
          columnStyles: { 0: { halign: 'left', cellWidth: (W - 16) * 0.32 }, 9: { font: 'courier' } },
          didParseCell: d => {
            if (d.section !== 'body') return;
            colorCell(d);
            if (d.row.index === rows.length - 1) d.cell.styles.fontStyle = 'bold';
          }
        });
      },
      projCharts: (td, y, W, measure) => pdfCharts(td, y, W, measure, 'Visión gráfica del proyecto',
        [{ spec: projectSpec(P.stories), w: 1100, h: Math.max(240, 90 + P.stories.length * 24) }], 1),
      projWeakest: (td, y) => pdfWeakest(td, y, P.peores, true),
      projDuplicates: (td, y) => pdfDuplicates(td, y, P.dups, true),
      projObservations: (td, y) => pdfObservations(td, y, obsList, true),
      projMethodology: pdfMethodology
    }
  });

  // === 3) Hoja por historia: el mismo resumen del informe por test ===
  for (const s of P.stories) {
    addStorySummarySheet(pdf, s.report, {
      title: storyName(s),
      withTotal: true,
      blocks, order, inline, chartSpecs,
      getObservations: storySource(s).getObservations
    });
  }

  return { blob: pdf.finish(), fileName: exportProjectFileName(P, 'pdf') };
}

/* ── Markdown ── */

const mdCell = v => String((v && typeof v === 'object' ? v.content : v) ?? '')
  .replace(/\r\n/g, '\n').replace(/\|/g, '\\|').replace(/\n/g, '<br>').trim();
const mdTable = (head, rows) =>
  `| ${head.map(mdCell).join(' | ')} |\n| ${head.map(() => '---').join(' | ')} |\n`
  + rows.map(r => `| ${r.map(mdCell).join(' | ')} |`).join('\n');
const mdSpec = ({ head, rows }) => mdTable(head, rows);
const mdResult = (out, fileName) => {
  if (!out.length) throw new Error(NO_CONTENT);
  const text = out.join('\n\n') + '\n';
  return { blob: new Blob([text], { type: 'text/markdown;charset=utf-8' }), fileName, text };
};

const mdWeakest = (h, peores, byStory) =>
  [`${h} Top 10 métricas más débiles`, peores.length ? mdSpec(weakestTable(peores, byStory)) : '_Sin datos._'];
const mdDuplicates = (h, dups, byStory) =>
  [`${h} Consultas duplicadas (top 10)`, dups.length ? mdSpec(duplicatesTable(dups, byStory)) : '_Sin consultas duplicadas._'];
const mdObservations = (h, obs, byStory) =>
  (obs.length ? [`${h} Observaciones QA (top ${OBS_TOP})`, mdSpec(observationsTable(obs, byStory))] : []);
const mdMethodology = h => (CFG.METODOLOGIA.length
  ? [`${h} Metodología`, ...CFG.METODOLOGIA.flatMap(sec => [`${h}# ${sec.title}`, sec.items.map(i => `- ${i}`).join('\n')])]
  : []);

/** Fragmentos de los bloques activos de una hoja, en el orden elegido; `parts[id]()` devuelve los suyos. */
const mdBlocks = (group, blocks, order, parts) =>
  idsOf(order, group).filter(id => blocks.has(id) && parts[id]).flatMap(id => parts[id]());

/** Resumen de una historia de usuario en Markdown (gemelo de `addStorySummarySheet`); `h` es el nivel de sus títulos. */
function mdStorySummary(R, { h = '###', withTotal, blocks, order, getObservations }) {
  const S = buildReportSummary(R);
  return mdBlocks('general', blocks, order, {
    states: () => [mdTable(['Campo', 'Valor'], mdRows(generalIntroRows(R, withTotal)))],
    weakest: () => mdWeakest(h, S.peores),
    duplicates: () => mdDuplicates(h, S.dups),
    commitHistory: () => (R.tests.length > 1 && R.commits.length
      ? [`${h} Evolución de ejecuciones por commit`, mdTable(
          ['Commit', 'Fecha', 'Ejecutados'],
          buildGlobalHistoryRows(R).map(r => [`\`${r.hashShort}\``, r.fechaShort, r.n])
        )]
      : []),
    qaObservations: () => mdObservations(h, collectObservations([{ report: R, getObservations }])),
    heatmap: () => (R.tests.length > 1
      ? [`${h} Mapa de calor`, mdTable(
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
        )]
      : []),
    methodology: () => mdMethodology(h)
  });
}

/** Informe Markdown por historia, con las mismas hojas que el PDF. */
async function buildProjectMarkdown(P, { blocks = defaultBlocks('story'), order = DEFAULT_ORDER } = {}) {
  const sections = [
    ['# Informe de salud del proyecto', mdBlocks('projIntro', blocks, order, {
      projInfo: () => [mdTable(['Campo', 'Valor'], mdRows(projectInfoRows(P)))],
      projStories: () => ['## Historias de usuario', mdSpec(storiesTable(P))]
    })],
    ['## Resumen del proyecto', mdBlocks('project', blocks, order, {
      projStates: () => [mdTable(['Campo', 'Valor'], mdRows(generalIntroRows(P, !blocks.has('projInfo'), SALUD_PROYECTO)))],
      projHealth: () => ['### Salud por historia', mdSpec(storiesHealthTable(P))],
      projWeakest: () => mdWeakest('###', P.peores, true),
      projDuplicates: () => mdDuplicates('###', P.dups, true),
      projObservations: () => mdObservations('###', collectObservations(P.stories.map(storySource)), true),
      projMethodology: () => mdMethodology('###')
    })],
    ['## Detalle por historia', P.stories.flatMap(s => {
      const body = mdStorySummary(s.report, {
        h: '####', withTotal: true, blocks, order, getObservations: storySource(s).getObservations
      });
      return body.length ? [`### ${storyName(s)}`, ...body] : [];
    })]
  ].filter(([, body]) => body.length);
  const out = sections.flatMap(([title, body], i) => [...(i ? ['---'] : []), title, ...body]);
  return mdResult(out, exportProjectFileName(P, 'md'));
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
  const storyText = String(story?.text || '');
  const scLbl = scopeLabel(R);
  const testsTxt = scLbl ? `${R.tests.length} (${scLbl})` : `${R.tests.length}`;
  const quote = s => String(s ?? '').replace(/\r\n/g, '\n').split('\n').map(l => `> ${l}`).join('\n');


  const storyOn = on('story') && hasStoryContent(story);
  const criteria = on('criteria') ? acceptanceCriteria(story) : [];
  const out = [];

  // 1) Hoja introductoria
  if (on('info') || storyOn || criteria.length) out.push('# Informe de salud de métricas');
  const introRec = sectionRecorder(out, idsOf(order, 'intro'));
  introRec.mark('info');
  if (on('info')) out.push(mdTable(['Campo', 'Valor'], infoRows(R, story, testsTxt)));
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
    out.push('## Criterios de aceptación', mdTable(
      ['Criterio', 'Nombre', 'Descripción', 'Casos de prueba'],
      criteria.map(c => [c.label, c.name || '-', c.description || '-', c.cases.join('\n') || '-'])
    ));
  }
  introRec.apply();

  // 2) Hoja general
  const general = mdStorySummary(R, { withTotal: !on('info'), blocks, order, getObservations });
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
    if (on('testHeader')) out.push(mdTable(['Campo', 'Valor'], mdRows(testIntroRows(R, t, story, getDoc(t)))));
    rec.mark('testError');
    if (on('testError') && t.errMsg) out.push(`\`\`\`text\n${t.errMsg}\n\`\`\``);
    rec.mark('testMetrics');
    if (on('testMetrics')) out.push(mdTable(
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
      out.push('#### Diseño del caso de prueba', mdTable(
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
      out.push('#### Observaciones QA', mdTable(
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
      out.push('#### Histórico de métricas por commit', mdTable(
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
  return mdResult(out, exportFileName(R, 'md', fileBase));
}

/** Generadores por forma de organizar el informe y formato. */
const BUILDERS = Object.freeze({
  test: Object.freeze({ pdf: buildPdf, md: buildMarkdown }),
  story: Object.freeze({ pdf: buildProjectPdf, md: buildProjectMarkdown })
});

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
    this._mode = 'test';
    this._selected = new Set();
    // Preferencias de contenido de cada informe; `_blocks`, `_order` e `_inline` son las del actual
    this._prefs = Object.fromEntries(Object.keys(REPORT_MODES).map(m => [m, defaultPrefs(m)]));
    this._loadSeq = 0;
    this._advanced = false;
    this._previewTimer = null;
    this._previewSeq = 0;
    this._previewUrl = '';
    this._context = null;
    this._busy = false;
    this._prefsPromise = null;
    this._triggers = { pdf: null, md: null };
    this._triggerHandlers = {
      pdf: e => this._toggleMenu('pdf', e),
      md: e => this._toggleMenu('md', e)
    };

    // Hooks de dominio (inyectados desde src/)
    this._hooks = {
      getContext: null,
      getProject: null,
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
          <div class="rp-lbl" data-ref="selLbl"></div>

          <qa-checklist
            data-ref="checklist"
            class="rp-checklist"
          ></qa-checklist>

          <div class="rp-opts">
            <div class="rp-quick" data-ref="quickOpts">
              <label class="rp-chk hidden" data-ref="chartsWrap">
                <input type="checkbox" data-ref="chartsChk"> Incluir gráficos en el PDF
              </label>
              <label class="rp-chk" data-ref="codeWrap">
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
            ${SHEET_GROUPS.map(g => `
            <div class="rp-sheet" data-ref="sheet-${g}">
              <div class="rp-adv-sub" data-ref="sheetLbl-${g}"></div>
              <qa-checklist
                data-ref="blocks-${g}"
                class="rp-block-list"
                hide-search
                sortable
                empty-text="Sin contenido disponible para este formato."
              ></qa-checklist>
            </div>`).join('')}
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
    const menuEl = document.createElement('qa-context-menu');
    menuEl.setAttribute('part', 'menu');
    root.append(modalEl, menuEl);

    const q = ref => modalEl.querySelector(`[data-ref="${ref}"]`);
    this._layout = q('layout');
    this._selLbl = q('selLbl');
    this._chartsWrap = q('chartsWrap');
    this._chartsChk = q('chartsChk');
    this._codeWrap = q('codeWrap');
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
        this._loadSeq++;
        this._setAdvanced(false);
        this._publishState({ open: false });
      }
    });

    this._menu = createContextMenu(menuEl, {
      ariaLabel: 'Cómo organizar el informe',
      onAction: ({ context, actionId }) => this.open(context, actionId)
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
    this._sheets = Object.fromEntries(SHEET_GROUPS.map(g => [g, { el: q(`sheet-${g}`), label: q(`sheetLbl-${g}`) }]));
    this._blockLists = Object.fromEntries(SHEET_GROUPS.map(g => [
      g,
      createChecklist(q(`blocks-${g}`), {
        actions: blockActions,
        onChange: ({ selected }) => this._onBlocksChange(g, selected),
        onAction: ({ actionId }) => this._onBlocksAction(g, actionId),
        onReorder: ({ ids, inline }) => this._onBlocksReorder(g, ids, inline)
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

  get _blocks() { return this._prefs[this._mode].blocks; }
  get _order() { return this._prefs[this._mode].order; }
  set _order(order) { this._prefs[this._mode].order = order; }
  get _inline() { return this._prefs[this._mode].inline; }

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

  /** Vincula los botones de cada formato (`{ pdf, md }` por id o elemento), que ofrecen el informe por test o por historia. */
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
      if (el) {
        el.setAttribute('title', 'Elegir si el informe se organiza por test o por historia de usuario');
        el.addEventListener('click', this._triggerHandlers[f]);
      }
    }
    return this;
  }

  /** Abre el diálogo previo a la descarga para el formato y la forma de organizar el informe indicados. */
  async open(format = 'pdf', mode = 'test') {
    if (this._busy) return false;
    this._hooks.onBeforeOpen?.();
    const seq = ++this._loadSeq;
    this._format = format === 'md' ? 'md' : 'pdf';

    if (modeKey(mode) === 'test') {
      const ctx = this._readContext();
      if (!ctx?.report?.tests?.length) return false;
      this._showDialog('test', ctx);
      return true;
    }

    // Las historias se leen al abrir: el diálogo aparece ya y su lista se completa al terminar
    this._showDialog('story', { stories: [], loading: true });
    const ctx = await this._readProject();
    if (seq !== this._loadSeq) return false;
    if (!ctx) {
      this._modal.close('empty');
      return false;
    }
    this._setContext(ctx);
    return true;
  }

  close() {
    this._modal?.close('api');
  }

  /**
   * Genera y descarga el informe por test o por historia (`mode`):
   *   - Sin `separateReports` → un archivo con los tests o historias indicados (todos si no se indican).
   *   - `separateReports: true` → un archivo por cada test o historia.
   * `context` evita volver a leer los datos cuando el diálogo ya los tiene.
   */
  async generate(format = 'pdf', {
    mode = 'test',
    indices = null,
    blocks = null,
    separateReports = false,
    context = null
  } = {}) {
    if (this._busy) return false;
    const fmtKey = format === 'md' ? 'md' : 'pdf';
    const kind = modeKey(mode);
    const meta = FORMATS[fmtKey];
    const M = REPORT_MODES[kind];
    const ctx = context || (kind === 'story' ? await this._readProject() : this._readContext());
    const units = this._units(kind, ctx);
    if (!units.length) return false;

    const list = (Array.isArray(indices) ? indices : units.map((_, i) => i)).filter(i => units[i]);
    if (!list.length) {
      showToast(`${M.pickOne} para exportar.`, 'warn');
      return false;
    }

    const allowed = new Set(blocksFor(fmtKey, kind).map(b => b.id));
    const effBlocks = new Set([...(blocks || defaultBlocks(kind))].filter(id => allowed.has(id)));
    if (!effBlocks.size) {
      showToast('Selecciona al menos un bloque de contenido para el informe.', 'warn');
      return false;
    }

    const batches = separateReports ? list.map(i => [i]) : [list];
    const progress = k => (separateReports
      ? `Generando ${meta.label} (${k + 1}/${batches.length})...`
      : `Generando ${meta.label}...`);
    this._setBusy(fmtKey, true, progress(0));

    try {
      if (meta.defer) await wait(30);
      const codeByTest = kind === 'test' && needsCode(effBlocks)
        ? await this._collectCode(list.map(i => units[i]))
        : null;

      for (let k = 0; k < batches.length; k++) {
        this._setTriggerText(fmtKey, progress(k));
        const res = await this._build(fmtKey, kind, ctx, batches[k], effBlocks, codeByTest);
        descargarBlob(res.blob, res.fileName);
        if (k < batches.length - 1) await wait(DOWNLOAD_GAP_MS);
      }
      if (batches.length > 1) {
        showToast(`✔ ${batches.length} informes ${meta.label} descargados por separado.`, 'ok');
      }

      const detail = { format: fmtKey, mode: kind, count: list.length, separate: Boolean(separateReports) };
      this._publishState({ status: 'done' });
      this._hooks.onDone?.(detail);
      this._emit('report-done', detail);
      return true;
    } catch (e) {
      const message = `Error ${meta.label}: ${e?.message || e}`;
      this._publishState({ status: 'error' });
      this._hooks.onError?.(message);
      this._emit('report-error', { format: fmtKey, mode: kind, error: message });
      return false;
    } finally {
      this._setBusy(fmtKey, false);
    }
  }

  /** Genera (sin descargar) el informe de los tests o historias indicados; lo comparten la descarga y la vista previa. */
  _build(fmtKey, mode, ctx, indices, blocks, codeByTest = null) {
    const { order, inline } = this._prefs[mode];
    const opts = { blocks, order, inline, chartSpecs: this._hooks.chartSpecs || null };
    const all = indices.length === this._units(mode, ctx).length;

    if (mode === 'story') return BUILDERS.story[fmtKey](scopeProject(ctx, all ? null : indices), opts);
    return BUILDERS.test[fmtKey](scopeReport(ctx.report, all ? null : indices, all ? 'all' : 'multi'), {
      ...opts,
      codeByTest,
      fileBase: ctx.fileBase || '',
      story: ctx.story || null,
      getDoc: t => this._hooks.getTestDoc?.(t) || null,
      getSteps: (t, code) => this._hooks.getTestSteps?.(t, code) || null,
      getObservations: t => this._hooks.getTestObservations?.(t) || []
    });
  }

  /* ── Internos: preferencias persistidas en config.json ── */

  /** Carga (una vez) el contenido usado en el último informe descargado de cada tipo. */
  _loadPrefs() {
    if (!this._prefsPromise) {
      this._prefsPromise = readConfigJson()
        .then(res => {
          const saved = splitSavedPrefs(res?.data?.[PREFS_KEY]);
          for (const mode of Object.keys(saved)) this._applySavedPrefs(mode, saved[mode]);
          if (this._modal?.open) this._renderBody();
        })
        .catch(() => {});
    }
    return this._prefsPromise;
  }

  _applySavedPrefs(mode, { blocks, order, inline } = {}) {
    const prefs = this._prefs[mode];
    if (Array.isArray(order)) prefs.order = normalizeOrder(order);
    if (Array.isArray(inline)) prefs.inline = new Set(inline.filter(id => BLOCK_GROUP.has(id)));
    if (!Array.isArray(blocks)) return;
    const groups = modeGroups(mode);
    const migrated = blocks.includes('header')
      ? blocks.flatMap(id => (id === 'header' ? ['info'] : id === 'story' ? ['story', 'criteria'] : [id]))
      : blocks;
    const next = new Set(migrated.filter(id => groups.includes(BLOCK_GROUP.get(id))));
    if (next.size) prefs.blocks = next;
  }

  /** Guarda en config.json el contenido del informe recién descargado, sin tocar el del otro tipo. */
  async _savePrefs(mode, { blocks, order, inline }) {
    const own = id => modeGroups(mode).includes(BLOCK_GROUP.get(id));
    const ids = DEFAULT_ORDER.filter(id => own(id) && blocks.has(id));
    if (!ids.length) return;
    const current = await readConfigJson();
    if (!current.ok) return;
    const res = await updateConfigJson(cfg => ({
      ...cfg,
      [PREFS_KEY]: {
        ...splitSavedPrefs(cfg?.[PREFS_KEY]),
        [mode]: { blocks: ids, order: normalizeOrder(order).filter(own), inline: [...inline].filter(own) }
      }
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
    this._menu?.close('destroy', { silent: true });
    this._modal?.close('destroy');
  }

  /** Muestra bajo el botón pulsado las formas de organizar el informe; un segundo clic las cierra. */
  _toggleMenu(format, e) {
    if (this._busy) return;
    if (this._menu.hasAttribute('open')) {
      this._menu.close('trigger');
      return;
    }
    const el = this._triggers[format]?.el;
    if (!el) return;
    const { left, bottom } = el.getBoundingClientRect();
    const hasTests = this._units('test', this._readContext()).length > 0;
    this._menu.open({
      x: left,
      y: bottom + 4,
      title: FORMATS[format].heading,
      context: format,
      originalEvent: e,
      actions: Object.entries(REPORT_MODES).map(([id, m]) => ({
        id,
        label: m.menu,
        disabled: id === 'test' && !hasTests,
        title: id === 'test' && !hasTests ? 'La historia activa no tiene tests' : m.menuTitle
      }))
    });
  }

  /** Elementos que se eligen en el diálogo: los tests de la historia activa o las historias del proyecto. */
  _units(mode = this._mode, ctx = this._context) {
    return (mode === 'story' ? ctx?.stories : ctx?.report?.tests) || [];
  }

  _showDialog(mode, ctx) {
    const M = REPORT_MODES[mode];
    this._mode = mode;
    this._setAdvanced(false);
    this._checklist.setAttribute('search-placeholder', M.search);
    this._checklist.setAttribute('no-match-text', M.noMatch);
    this._setContext(ctx);
    this._modal.show();
    this._publishState({ open: true, format: this._format, mode });
    this._emit('report-open', { format: this._format, mode });
  }

  /** Estrena datos en el diálogo, con todos sus tests o historias seleccionados. */
  _setContext(ctx) {
    this._context = ctx;
    this._selected = new Set(this._units().map((_, i) => i));
    this._checklist.setAttribute('empty-text', ctx.loading ? 'Leyendo las historias del proyecto…' : REPORT_MODES[this._mode].empty);
    this._renderBody({ resetItems: true });
  }

  /** Lee las historias del proyecto; avisa de las que no se pudieron leer y devuelve null si no queda ninguna. */
  async _readProject() {
    try {
      const ctx = await this._hooks.getProject?.();
      if (ctx?.errors?.length) {
        showToast(`Historias fuera del informe: ${ctx.errors.map(e => `${e.label} (${e.error})`).join('; ')}`, 'warn');
      }
      if (ctx?.stories?.length) return ctx;
      showToast('No hay historias de usuario para el informe.', 'warn');
    } catch (e) {
      this._hooks.onError?.(`No se pudieron leer las historias del proyecto: ${e?.message || e}`);
    }
    return null;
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
    const units = this._units();
    if (this._mode === 'story') {
      return units.map(s => ({
        name: storyName(s),
        searchExtra: `${s.short} ${s.label}`,
        score: {
          value: s.report.globalEvaluable ? s.report.global : null,
          label: s.report.globalEvaluable ? `${s.report.global}/100` : '—',
          title: 'Salud global de la historia en su último commit'
        }
      }));
    }
    const list = this._context?.tests;
    return Array.isArray(list) && list.length === units.length
      ? list
      : units.map(t => ({ name: t.name }));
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

  /** Índice del test o la historia abiertos en la aplicación, o -1 si no hay ninguno en particular. */
  _currentIndex() {
    const cur = Number(this._context?.currentIndex);
    return Number.isInteger(cur) && this._units()[cur] ? cur : -1;
  }

  _checklistActions() {
    const cur = this._currentIndex();
    const actions = [];
    if (cur >= 0) {
      actions.push({
        id: 'current',
        label: 'Actual',
        title: `${REPORT_MODES[this._mode].current} (${this._descriptors()[cur].name})`
      });
    }
    const [all, none] = this._mode === 'story' ? ['Todas', 'Ninguna'] : ['Todos', 'Ninguno'];
    actions.push({ id: 'all', label: all }, { id: 'none', label: none });
    return actions;
  }

  _renderBody({ resetItems = false } = {}) {
    if (!this._context) return;

    const M = REPORT_MODES[this._mode];
    const meta = FORMATS[this._format];
    const isPdf = this._format === 'pdf';
    this._modal.setTitle(`${meta.heading} ${M.heading}`);
    this._chartsWrap.classList.toggle('hidden', !isPdf);
    this._codeWrap.classList.toggle('hidden', this._mode !== 'test');
    const chartsOn = M.charts.filter(id => this._blocks.has(id)).length;
    this._chartsChk.checked = chartsOn === M.charts.length;
    this._chartsChk.indeterminate = chartsOn > 0 && chartsOn < M.charts.length;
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

    const total = this._units().length;
    const count = this._selected.size;
    const noContent = this._effectiveBlocks().size === 0;
    this._selLbl.textContent = this._context.loading
      ? 'Leyendo las historias del proyecto…'
      : `${M.pick} · ${count}/${total} ${M.selected}`;

    this._confirmBtn.disabled = count === 0 || noContent;
    this._confirmBtn.textContent = count > 0 && count === total
      ? `Descargar ${meta.label} completo`
      : `Descargar ${meta.label}${count ? ` (${count})` : ''}`;
    this._confirmBtn.title = noContent ? 'Activa al menos una sección en las opciones avanzadas' : '';

    this._confirmSepBtn.disabled = count < 2 || noContent;
    this._confirmSepBtn.title = count < 2
      ? `Selecciona al menos 2 ${M.many} para descargar archivos individuales`
      : `Genera un archivo ${meta.label} individual por cada ${M.one} de la selección`;

    this._schedulePreview();
  }

  _onChecklistAction({ actionId, visibleIds = [] }) {
    if (!this._context) return;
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
    return new Set(blocksFor(format, this._mode).filter(b => this._blocks.has(b.id)).map(b => b.id));
  }

  _renderBlockLists() {
    const { sheets } = REPORT_MODES[this._mode];
    for (const g of SHEET_GROUPS) {
      const sheet = sheets.find(s => s.group === g);
      this._sheets[g].el.classList.toggle('hidden', !sheet);
      if (sheet) this._sheets[g].label.textContent = sheet.label;
    }
    for (const { group } of sheets) {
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
    for (const b of blocksFor(this._format, this._mode, group)) this._blocks.delete(b.id);
    selected.forEach(id => this._blocks.add(id));
    this._renderBody();
  }

  /** Bloques de una hoja que soporta el formato actual, en el orden elegido por el usuario. */
  _orderedBlocks(group) {
    const byId = new Map(blocksFor(this._format, this._mode, group).map(b => [b.id, b]));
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
    for (const b of blocksFor(this._format, this._mode, group)) {
      if (actionId === 'all') this._blocks.add(b.id);
      else if (actionId === 'none') this._blocks.delete(b.id);
    }
    this._renderBody();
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

  /** Genera el informe con los bloques activos para un máximo de PREVIEW_MAX tests o historias y lo muestra. */
  async _runPreview() {
    this._previewTimer = null;
    const seq = ++this._previewSeq;
    const ctx = this._context;
    if (!ctx || ctx.loading || !this._advanced) return;

    const mode = this._mode;
    const M = REPORT_MODES[mode];
    const units = this._units();
    const fmtKey = this._format;
    const meta = FORMATS[fmtKey];
    const blocks = this._effectiveBlocks(fmtKey);
    const total = this._selected.size;
    const picked = [...this._selected].sort((a, b) => a - b).slice(0, PREVIEW_MAX);

    if (!picked.length) {
      this._revokePreview();
      this._pvStatus.textContent = M.none;
      this._showPreview('msg', `${M.pickOne} para ver la vista previa.`);
      return;
    }
    if (!blocks.size) {
      this._revokePreview();
      this._pvStatus.textContent = 'Sin contenido seleccionado';
      this._showPreview('msg', 'Activa al menos una sección para ver la vista previa.');
      return;
    }

    const names = this._descriptors().filter((_, i) => picked.includes(i)).map(d => d.name);
    const noun = n => (n === 1 ? M.one : M.many);
    this._pvStatus.textContent = `Generando ${meta.label} con ${picked.length} de ${total} ${noun(total)}…`;
    this._pvStatus.title = names.join('\n');

    try {
      await wait(30);
      if (seq !== this._previewSeq) return;

      const codeByTest = mode === 'test' && needsCode(blocks)
        ? await this._collectCode(picked.map(i => units[i]))
        : null;
      if (seq !== this._previewSeq) return;

      const res = await this._build(fmtKey, mode, ctx, picked, blocks, codeByTest);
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
        ? `Vista previa con ${picked.length} de ${total} ${M.many} (máx. ${PREVIEW_MAX}); la descarga incluye la selección completa`
        : `Vista previa con ${picked.length} ${noun(picked.length)}`;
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
    const mode = this._mode;
    const { blocks, order, inline } = this._prefs[mode];
    const snapshot = { blocks: new Set(blocks), order: [...order], inline: new Set(inline) };
    const opts = {
      mode,
      indices,
      blocks: this._effectiveBlocks(format),
      separateReports: Boolean(separate),
      // Las historias ya están leídas; los tests se releen de la historia activa
      context: mode === 'story' ? this._context : null
    };
    this._modal.close('confirm');
    this.generate(format, opts).then(ok => {
      if (ok) this._savePrefs(mode, snapshot);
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
    if (this._menu) this._menu.theme = t;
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
        this._prefs[this._mode] = defaultPrefs(this._mode);
        this._renderBody();
      }
    });

    this._modal.addEventListener('change', e => {
      const ref = e.target?.dataset?.ref;
      if (ref === 'chartsChk') {
        REPORT_MODES[this._mode].charts.forEach(id => (e.target.checked ? this._blocks.add(id) : this._blocks.delete(id)));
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

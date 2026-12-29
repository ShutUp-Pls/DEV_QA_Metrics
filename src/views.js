// src/views.js — las dos pantallas del análisis: "Resumen" y "Detalle".
//
// CAPA: aplicación (src/). Prepara los descriptores de datos del dominio y
// consume components/index.js y features/index.js.
//
//   src/views.js ──► src/{domain,workspace,medicion}.js, components/index.js, features/index.js

import {
  state, mdInfoDe, descDe, parseMd, upsertNotaEnMd, upsertDocCampoEnMd, normalizeDocDisplay,
  upsertHistoriaUsuarioEnMd, upsertAcInMd, upsertAcTestIndexInMd, testsPorCriterioAceptacion,
  aplicarAlcanceMetricas,
  editarAjusteMetrica, normalizarAjustes, agruparColumnasPorSeccion,
  listarCriteriosAceptacion, calcularSiguienteAcDisponible, calcularSiguienteSerieAc,
  testScoreLabel, splitTitleParentheses, observacionesQaDe, etiquetasSistemaDe, ajustesSaludDe, definicionAjusteSalud,
  defaultPyPathForPair, inferUsMarker,
  validarAjusteMetrica,
  buildNewStorySpec, suggestNextStoryDefaults
} from './domain.js';
import {
  getWorkspaceCtrl,
  flushWorkspaceMdSync,
  autoLoadCodeForCurrentTest,
  renderMdEditorForCurrentTest,
  writeMdToDisk,
  collectTestsCode,
  openObservationEditor
} from './workspace.js';
import { dibujarMedicion } from './medicion.js';
import {
  $, escapeHtml, fmt, rgb, renderButton, showToast, copiarAlPortapapeles,
  createTabs, createLineChart, createBarChart, createEditableLineChart,
  absoluteBands, evolutionBands,
  createSectionedTable, createGroupedColumnsTable,
  createModal
} from '../components/index.js';
import {
  CFG, ABSOLUTE, label, labelU, unidad, mide, fmtU, metricaOculta, prioridadQaInfo, isProjectRouteConnected, syncActiveProjectStory,
  colorSalud, colorTest, colorMetrica, locatePythonTest, verifyTestStepsInPython,
  getProjectCsvFiles, getProjectMdFiles, getProjectPyFiles, getProjectPairs
} from '../features/index.js';

/* ══════════════════════════════════════════════════════════════════════
 * 1 · Pestañas (controladas desde el selector de tests)
 * ══════════════════════════════════════════════════════════════════════ */

const tabCallbacks = {};

/** Registra un callback que se ejecuta al mostrar una pestaña. */
export function onTabShow(name, fn) {
  (tabCallbacks[name] ||= []).push(fn);
}

function getTestSelectorValue(R = state.report.data) {
  if (!R) return '';
  if (state.ui.tab === 'resumen') return 'all';
  if (state.ui.testIdx === -1 || !R.tests.length) return 'story';
  return String(state.ui.testIdx);
}

function syncStorySelectorOption() {
  const sel = $('testSelector');
  if (!sel || !state.report.data) return;
  const acCount = listarCriteriosAceptacion(state.report.data, state.md.raw).length;
  sel.updateOption('story', { label: `Historia de usuario y criterios (${acCount})` });
}

function buildTestSelectorOptions(R = state.report.data) {
  if (!R) return [];
  const hasPair = Boolean(state.pairs.activeKey && isProjectRouteConnected());
  const acCount = listarCriteriosAceptacion(R, state.md.raw).length;
  const allLabel = R.tests.length
    ? `Resumen de todos los tests (${R.tests.length})`
    : 'Resumen de todos los tests (0)';
  return [
    { value: 'all', label: allLabel, deletable: false, score: globalOptionScore(R) },
    {
      value: 'story',
      label: `Historia de usuario y criterios (${acCount})`,
      title: 'Definición de la historia de usuario y sus criterios de aceptación',
      deletable: false
    },
    ...R.tests.map((t, i) => ({
      value: String(i),
      ...testOptionMeta(t),
      title: t.name,
      deletable: hasPair
    }))
  ];
}

/** Texto y etiqueta de salud (<qa-score>) de la opción de un test en el selector. */
function testOptionMeta(t) {
  return {
    label: t.name,
    score: {
      value: (t.skipping || t.unexecuted || t.excluded) ? null : t.score,
      label: testScoreLabel(t, { withDenominator: true }),
      title: 'Salud del test en el último commit'
    }
  };
}

/** Etiqueta de salud global para la opción "Todos los tests" del selector. */
function globalOptionScore(R) {
  return R?.globalEvaluable
    ? { value: R.global, title: 'Salud global (sin tests omitidos)' }
    : null;
}

export function showTab(n) {
  state.ui.tab = n;
  // «Resumen» es la primera pestaña; al volver al detalle se retoma la última que estaba abierta
  if (n === 'resumen') detailTabsCtrl?.setValue('resumen', { silent: true });
  else if (detailTabsCtrl?.value === 'resumen') detailTabsCtrl.setValue(ultimaPestanaDetalle, { silent: true });
  syncDetailTabsAvailability();
  const sel = $('testSelector');
  if (sel && state.report.data) {
    sel.setValue(getTestSelectorValue(), { silent: true });
  }
  renderTestScoreBadge();
  (tabCallbacks[n] || []).forEach(fn => {
    try {
      Promise.resolve(fn()).catch(e => console.error(`[showTab:${n}:async]`, e));
    } catch (e) {
      console.error(`[showTab:${n}]`, e);
    }
  });
}

/* ══════════════════════════════════════════════════════════════════════
 * 2 · Resumen: KPIs y mapa de calor
 * ══════════════════════════════════════════════════════════════════════ */

/** Prepara el descriptor del mapa de calor para `<qa-table>`. */
/** Prepara el descriptor del mapa de calor para `<qa-table>`. */
export function heatmapTableSpec(R = state.report.data) {
  const sections = agruparColumnasPorSeccion(R.cols);

  const columnGroups = sections.map(sec => ({
    id: sec.id,
    title: sec.title,
    columns: sec.cols.map(c => ({
      key: c,
      // Las evolutivas muestran su salud; las absolutas, su valor
      label: ABSOLUTE.has(c) ? labelU(c) : label(c),
      title: `${mide(c)}${ABSOLUTE.has(c) ? '' : ` Se mide en ${unidad(c) || 'su propia unidad'}; aquí se ve su salud, en puntos de 0 a 100.`}`.trim(),
      allInactive: R.tests.length > 0 && R.tests.every(t => metricaOculta(t, t.metrics[c]))
    }))
  }));

  const rows = R.tests.map((t, idx) => {
    const hasDoc = Boolean(mdInfoDe(t)?.data);

    const badges = [];
    if (t.unexecuted) {
      badges.push({
        text: 'Sin CSV',
        tone: 'neutral',
        title: 'Test creado en .md/.py sin ejecuciones registradas en el CSV todavía'
      });
    }
    if (t.absent && !t.unexecuted) {
      badges.push({
        text: 'Ausente',
        tone: 'neutral',
        title: 'No apareció en el último commit; métricas tomadas de su última ejecución'
      });
    }
    for (const a of t.avisos || []) badges.push({ text: a.corto, tone: 'neutral', title: a.texto });
    const cells = {};
    for (const c of R.cols) {
      const m = t.metrics[c];
      if (metricaOculta(t, m)) {
        const why = m.ignored
          ? `No aplica${m.ignoredReason ? ': ' + m.ignoredReason : ''}`
          : '';
        cells[c] = {
          text: '—',
          bg: rgb(colorMetrica(t, m)),
          title: why,
          inactive: true
        };
      } else {
        cells[c] = {
          text: m.abs ? fmt(m.v) : String(m.score),
          bg: rgb(colorMetrica(t, m)),
          inactive: false
        };
      }
    }

    return {
      id: t.name,
      name: t.name,
      badges,
      highlight: t.resaltada === 'gris' ? 'muted' : Boolean(t.resaltada),
      actionButton: botonCodigoDe(t, idx),
      actionBadges: hasDoc ? [insigniaObservacionDe(t, idx), ...insigniasEtiquetasDe(t, idx)] : [],
      fixedCells: [
        {
          text: (t.skipping || t.unexecuted || t.excluded) ? '—' : String(t.score),
          bold: true,
          bg: rgb(colorTest(t))
        }
      ],
      cells
    };
  });

  return {
    fixedColumns: [
      { key: 'test', label: 'Test' },
      { key: 'score', label: 'Salud (0-100)', title: 'Puntos de 0 a 100: media de la salud de sus métricas evolutivas' }
    ],
    columnGroups,
    rows,
    onAction: (action, dataset) => {
      if (action === 'open-test') abrirTestEnDetalle(+dataset.idx);
      else if (action === 'open-obs') abrirObservacionDeTest(+dataset.idx);
    }
  };
}

/* ── Acciones de cada fila del mapa de calor ── */

/** Estado de la trazabilidad (✓ ? ✕) de los pasos de cada test frente a su código: test → 'ok' | 'warn' | 'fail' | ''. */
const trazaPasos = { seq: 0, sig: '', map: new Map() };

const BOTON_CODIGO = {
  ok: { variant: 'link', title: 'todos los pasos están implementados en el código (✓)' },
  warn: { variant: 'warning', title: 'hay pasos con su comentario pero sin código debajo (?)' },
  fail: { variant: 'danger', title: 'hay pasos documentados que no están en el código (✕)' },
  '': { variant: 'ghost', title: 'sin trazabilidad: falta el caso en el .md, el código o los pasos' }
};

/** Botón de código que abre el test; su color resume la trazabilidad: rojo (✕) > ámbar (?) > acento (todo ✓) > neutro. */
function botonCodigoDe(t, idx) {
  const info = BOTON_CODIGO[trazaPasos.map.get(t.name) || ''];
  return {
    icon: 'codigo',
    size: 'xs',
    variant: info.variant,
    title: `Abrir el test: ${info.title}`,
    dataset: { action: 'open-test', idx }
  };
}

/** Color de la insignia de observación QA cuando solo tiene prioridad o solo comentario. */
const OBS_INCOMPLETA = { bg: 'rgb(200, 170, 245)' };

/** Insignia de la observación QA: color de su prioridad, "Incompleta" si le falta prioridad o comentario, gris si no hay. */
function insigniaObservacionDe(t, idx) {
  const o = observacionesQaDe(t)[0] || null;
  const base = { action: 'open-obs', dataset: { idx }, icon: 'nota' };
  if (!o) {
    return { ...base, text: '–', className: 'is-vacia', tone: 'neutral', title: 'Sin observación QA. Clic para escribirla' };
  }
  if (!o.priority || !o.comment) {
    return {
      ...base,
      text: 'Incompleta',
      ...OBS_INCOMPLETA,
      title: `${o.priority ? `Prioridad ${o.priority} sin comentario` : `Comentario sin prioridad: ${o.comment}`}. Clic para editarla`
    };
  }
  const info = prioridadQaInfo(o.priority);
  return {
    ...base,
    text: info.value,
    bg: rgb(info.color),
    title: `${info.value}: ${o.comment}. Clic para editarla`
  };
}

/** Una insignia por etiqueta del sistema escrita en el caso (afirmada o negada con `!`); abren el editor de observaciones. */
function insigniasEtiquetasDe(t, idx) {
  const fijas = etiquetasSistemaDe(t)
    .filter(g => g.estado)
    .map(g => ({
      text: g.estado === 'off' ? `!${g.id}` : g.id,
      // Mismo color que la fila que pinta: amarillo → warn, gris → neutral
      tone: g.estado === 'off' || !g.definida || g.resalta === 'gris' ? 'neutral' : (g.resalta === 'amarillo' ? 'warn' : 'info'),
      bordered: true,
      action: 'open-obs',
      dataset: { idx },
      title: `${g.estado === 'off' ? 'Negada: la herramienta no la verifica ni la aplica' : (g.motivo || 'Etiqueta del sistema')}. Clic para editar`
    }));
  // Ajustes de salud por métrica: "Mem. peak +50%" (sum) o "Mem. peak −50%" (res)
  const ajustes = ajustesSaludDe(t).map(a => {
    const nombre = a.cols.length === 1 ? label(a.cols[0]) : a.metrica;
    const txt = `${nombre} ${a.modo === 'res' ? '−' : '+'}${a.pct}%`;
    const sinMetrica = !a.cols.length;
    return {
      text: a.estado === 'off' ? `!${txt}` : txt,
      tone: a.estado === 'off' || sinMetrica ? 'neutral' : (a.modo === 'res' ? 'warn' : 'info'),
      bordered: true,
      action: 'open-obs',
      dataset: { idx },
      title: `${a.id}: ${sinMetrica ? 'no coincide con ninguna métrica del informe; no tiene efecto'
        : a.estado === 'off' ? 'negada, no se aplica'
        : a.modo === 'res' ? `baja la salud de la métrica un ${a.pct} % de lo que tiene`
        : `sube la salud de la métrica un ${a.pct} % de lo que le falta para 100`}. Clic para editar`
    };
  });
  return [...fijas, ...ajustes];
}

/** Estado de trazabilidad de un test a partir de su código ya ubicado. */
function trazaPasosDe(t, codeInfo) {
  const doc = mdInfoDe(t)?.data;
  if (!doc || !codeInfo?.code) return '';
  const fields = ['setup', 'pasos', 'oraculo', 'teardown'].map(id => ({ id, value: doc[id] || '' }));
  const range = locatePythonTest(codeInfo.code, [codeInfo.funcName]);
  const res = verifyTestStepsInPython(fields, codeInfo.code, range);
  if (!res?.total) return '';
  if (res.missing) return 'fail';
  if (res.empty) return 'warn';
  return 'ok';
}

/**
 * Recalcula en segundo plano la trazabilidad de todos los tests (lee el .py activo una vez)
 * y vuelve a pintar el mapa de calor solo si cambió algún estado.
 */
async function actualizarTrazaPasos(R) {
  const seq = ++trazaPasos.seq;
  let codes = new Map();
  try {
    codes = await collectTestsCode(R.tests);
  } catch (e) {
    console.error('[heatmap:traza]', e);
  }
  if (seq !== trazaPasos.seq || R !== state.report.data) return;
  const map = new Map(R.tests.map(t => [t.name, trazaPasosDe(t, codes.get(t.name))]));
  const sig = [...map].map(([k, v]) => `${k}=${v}`).join('|');
  if (sig === trazaPasos.sig) return;
  trazaPasos.sig = sig;
  trazaPasos.map = map;
  createGroupedColumnsTable($('heat'), heatmapTableSpec(R));
}

/** Abre el test en el Workspace con el editor de su observación QA. */
export function abrirObservacionDeTest(idx) {
  if (!state.report.data?.tests[idx]) return;
  state.ui.testIdx = idx;
  ponerPestanaDetalle('workspace');
  showTab('detalle');
  if (!openObservationEditor()) {
    showToast('El test no tiene caso en el .md: no se puede editar su observación QA.', 'warn');
  }
}

/** Dibuja la pantalla de resumen (mapa de calor y salud global). */
export function render() {
  const R = state.report.data;
  if (!R) return;
  $('res').classList.remove('hidden');

  renderTestScoreBadge();
  createGroupedColumnsTable($('heat'), heatmapTableSpec(R));
  actualizarTrazaPasos(R);
}

/* ══════════════════════════════════════════════════════════════════════
 * 3 · Detalle: navegación entre tests
 * ══════════════════════════════════════════════════════════════════════ */

const DOC_SECTIONS = [
  ['setup', 'Setup'],
  ['pasos', 'Ejecución'],
  ['oraculo', 'Verificación'],
  ['teardown', 'Teardown'],
  ['etiquetas', 'Etiquetas']
];

const STORY_SECTIONS = [
  ['story:como', 'Como', ''],
  ['story:quiero', 'Quiero', ''],
  ['story:para', 'Para', '']
];

const isPendingStoryText = v => !String(v || '').trim() || /^pendiente de definir\.?$/i.test(String(v).trim());

const chartEditCols = new Set();
let detailTabsCtrl = null;
let ultimaPestanaDetalle = 'workspace';
let metricsTableCtrl = null;
let metricsTableCollapseState = { sections: {}, inactive: {} };

/** Abre sin avisos una pestaña del detalle y la recuerda para cuando se vuelva desde el resumen. */
function ponerPestanaDetalle(id) {
  ultimaPestanaDetalle = id;
  detailTabsCtrl?.setValue(id, { silent: true });
}

/** Inicializa las pestañas del análisis: Resumen (todos los tests) y las tres del test abierto. */
export function initDetailTabs() {
  detailTabsCtrl = createTabs('detailTabs', {
    theme: 'light',
    onChange: ({ value, prev }) => {
      if (prev === 'workspace') flushWorkspaceMdSync();
      if (value === 'resumen') return void seleccionarTest('all');
      ultimaPestanaDetalle = value;
      // Desde el resumen se abre el último test visto; showTab ya dibuja la pestaña elegida
      if (state.ui.tab === 'resumen') return void showTab('detalle');
      if (value === 'graficos') {
        renderTestMetricsTable();
        requestAnimationFrame(() => {
          try { drawTestMetricCharts(); } catch (e) { console.error('[charts:test]', e); }
        });
      } else if (value === 'global') {
        requestAnimationFrame(() => {
          try { drawGlobalCharts(); } catch (e) { console.error('[charts:global]', e); }
        });
      } else if (value === 'medicion') {
        dibujarMedicion();
      }
    }
  });
  syncDetailTabsAvailability();
  return detailTabsCtrl;
}

/** ¿Está abierta la pestaña «Medido hasta»? Compara historias, así que cambiar de historia no sale de ella. */
export const enMedicion = () => detailTabsCtrl?.value === 'medicion';

/** Sincroniza las pestañas habilitadas en `detailTabs` según haya test individual y datos globales. */
export function syncDetailTabsAvailability() {
  if (!detailTabsCtrl) return;
  const R = state.report.data;
  const hasTest = Boolean(R && state.ui.testIdx >= 0 && R.tests[state.ui.testIdx]);
  const hasGlobal = Boolean(R && R.tests.length > 0 && R.commits.length > 0);
  detailTabsCtrl.setTabDisabled('graficos', !hasTest, { fallback: false });
  detailTabsCtrl.setTabDisabled('global', !hasGlobal, { fallback: false });
  const actual = detailTabsCtrl.value;
  if ((actual === 'graficos' && !hasTest) || (actual === 'global' && !hasGlobal)) ponerPestanaDetalle('workspace');
}

onTabShow('detalle', () => {
  if (enMedicion()) dibujarMedicion();
  return state.report.data ? renderDetalleTab() : undefined;
});

/** Cierra los editores abiertos del panel (ficha + gráficos) y reinicia plegado del test. */
export function resetDetalleUiState({ resetTab = false } = {}) {
  chartEditCols.clear();
  metricsTableCollapseState = { sections: {}, inactive: {} };
  getWorkspaceCtrl()?.closeSheetEditors({ rerender: false });
  if (resetTab && !enMedicion()) ponerPestanaDetalle('workspace');
}

function cerrarEditores() {
  resetDetalleUiState();
}

/** Abre un test concreto en el panel de detalle (usado desde el mapa de calor). */
export function abrirTestEnDetalle(idx) {
  if (!state.report.data?.tests[idx]) return;
  state.ui.testIdx = idx;
  showTab('detalle');
}

export function refrescarListaTests(keepCurrent = false, preserveUi = false, renderNow = true) {
  const R = state.report.data;
  if (!R) return;

  const sel = $('testSelector');
  const hasPair = Boolean(state.pairs.activeKey && isProjectRouteConnected());

  if (!R.tests.length) {
    state.ui.testIdx = -1;
    sel?.setState({
      options: buildTestSelectorOptions(R),
      value: getTestSelectorValue(R),
      allowAdd: hasPair
    });
    renderTestScoreBadge();
    if (renderNow && state.ui.tab === 'detalle') {
      syncDetailTabsAvailability();
      renderCodeReportPanel({ preserveMdScroll: preserveUi });
      renderTestMetricsTable();
      try { drawTestMetricCharts(); } catch (e) { console.error('[charts:test]', e); }
      try { drawGlobalCharts(); } catch (e) { console.error('[charts:global]', e); }
    }
    return;
  }

  if (!keepCurrent || (state.ui.testIdx !== -1 && !R.tests[state.ui.testIdx])) {
    state.ui.testIdx = 0;
  }

  sel?.setState({
    options: buildTestSelectorOptions(R),
    value: getTestSelectorValue(R),
    allowAdd: hasPair
  });
  renderTestScoreBadge();

  if (renderNow && state.ui.tab === 'detalle') {
    return seleccionarTest(getTestSelectorValue(R), { preserveUi });
  }
}

export async function seleccionarTest(rawValue = undefined, { preserveUi = false } = {}) {
  const raw = rawValue !== undefined ? String(rawValue) : ($('testSelector')?.value ?? '');
  if (raw === 'all') {
    if (state.ui.tab !== 'resumen') {
      showTab('resumen');
    } else {
      renderTestScoreBadge();
    }
    return;
  }
  if (raw === 'story') {
    state.ui.testIdx = -1;
    if (enMedicion()) dibujarMedicion();
    if (state.ui.tab !== 'detalle') {
      if (!preserveUi) cerrarEditores();
      showTab('detalle');
      return;
    }
    if (!preserveUi) cerrarEditores();
    syncDetailTabsAvailability();
    renderCodeReportPanel({ preserveMdScroll: preserveUi });
    if (!preserveUi) getWorkspaceCtrl()?.setSheetScrollTop(0);
    renderTestMetricsTable();
    drawTestMetricCharts();
    drawGlobalCharts();
    return;
  }

  const val = +raw;
  if (isNaN(val) || !state.report.data?.tests[val]) return;
  state.ui.testIdx = val;
  if (enMedicion()) dibujarMedicion();

  if (state.ui.tab !== 'detalle') {
    if (!preserveUi) cerrarEditores();
    showTab('detalle');
    return;
  }

  if (!preserveUi) cerrarEditores();
  syncDetailTabsAvailability();
  renderCodeReportPanel({ preserveMdScroll: preserveUi });
  if (!preserveUi) getWorkspaceCtrl()?.setSheetScrollTop(0);
  renderTestMetricsTable();
  drawTestMetricCharts();
  await autoLoadCodeForCurrentTest(false, { preserveView: preserveUi });
}

export async function renderDetalleTab({ preserveUi = false } = {}) {
  const R = state.report.data;
  if (!R) return;

  const sel = $('testSelector');
  const expectedOpts = R.tests.length + 2;
  if (!sel || sel.options.length !== expectedOpts) {
    refrescarListaTests(true, preserveUi, false);
  }

  if (!R.tests.length || state.ui.testIdx === -1) {
    state.ui.testIdx = -1;
    if (!preserveUi) cerrarEditores();
    syncDetailTabsAvailability();
    sel?.setValue('story', { silent: true });
    renderTestScoreBadge();
    renderCodeReportPanel({ preserveMdScroll: preserveUi });
    if (!preserveUi) getWorkspaceCtrl()?.setSheetScrollTop(0);
    renderTestMetricsTable();
    requestAnimationFrame(() => {
      try { drawTestMetricCharts(); } catch (e) { console.error('[charts:test]', e); }
      try { drawGlobalCharts(); } catch (e) { console.error('[charts:global]', e); }
    });
    return;
  }

  if (!R.tests[state.ui.testIdx]) {
    state.ui.testIdx = 0;
  }
  sel?.setValue(String(state.ui.testIdx), { silent: true });
  if (!preserveUi) cerrarEditores();
  syncDetailTabsAvailability();
  renderCodeReportPanel({ preserveMdScroll: preserveUi });
  if (!preserveUi) getWorkspaceCtrl()?.setSheetScrollTop(0);
  renderTestMetricsTable();

  const codeLoad = autoLoadCodeForCurrentTest(false, { preserveView: preserveUi });
  requestAnimationFrame(() => {
    try { drawTestMetricCharts(); } catch (e) { console.error('[charts:test]', e); }
    try { drawGlobalCharts(); } catch (e) { console.error('[charts:global]', e); }
  });
  return codeLoad;
}

/* ══════════════════════════════════════════════════════════════════════
 * 4 · Detalle: ficha del test (descriptor agnóstico para <qa-sheet>)
 * ══════════════════════════════════════════════════════════════════════ */

/** Actualiza la pill de salud global (Todos los tests) o del test activo en la barra superior. */
function renderTestScoreBadge(t) {
  const el = $('codeTestScore');
  const R = state.report.data;
  if (!el) return;
  if (!R || !R.tests.length) {
    el.textContent = '';
    el.classList.add('hidden');
    return;
  }

  if (state.ui.tab === 'resumen' || state.ui.testIdx < 0) {
    const refTxt = R.refMode === 'promedio' ? 'Promedio' : 'Mediana';
    el.value = R.globalEvaluable ? R.global : null;
    el.label = `Salud global: ${R.globalEvaluable ? `${R.global}/100` : '—'}`;
    el.title = `Salud global sin tests omitidos (referencia: ${refTxt})`;
    el.classList.remove('hidden');
    return;
  }

  const test = t || (state.ui.testIdx >= 0 ? R.tests[state.ui.testIdx] : null);
  if (!test) {
    el.textContent = '';
    el.classList.add('hidden');
    return;
  }
  el.value = (test.skipping || test.unexecuted || test.excluded) ? null : test.score;
  el.label = test.excluded
    ? (test.excludedBadge || 'Excluido')
    : test.unexecuted
    ? 'Sin ejecuciones'
    : test.skipping
      ? 'Omitido'
      : `Salud: ${test.score}/100`;
  el.title = 'Puntuación del test en el último commit';
  el.classList.remove('hidden');
}

/** Límite de 0 puntos de una métrica evolutiva (el máximo histórico si la métrica es de otra versión). */
const limiteCeroVista = m => (m.limite0 !== undefined ? m.limite0 : m.hMax);

/** Hash corto del commit de la posición `i` de la serie de un test. */
function commitCorto(R, t, i) {
  const c = R?.commits?.[t?.xs?.[i]];
  return c?.hash ? String(c.hash).slice(0, 7) : `el commit ${i + 1}`;
}

/** Cuántos tests de la historia suben en el mismo commit que un escalón (vacío si solo sube este). */
const escalonComunTxt = e => (e.suben > 1 ? ` En ese commit suben ${e.suben} de los ${e.medidos} tests medidos de la historia.` : '');

/** Prepara el descriptor de la tabla de métricas por secciones para `<qa-table>`. */
export function metricsTableSpec(t, R = state.report.data) {
  const colSections = agruparColumnasPorSeccion(R.cols);

  const sections = colSections.map(sec => ({
    id: sec.id,
    title: sec.title,
    rows: sec.cols.map(c => {
      const m = t.metrics[c];
      const hideBySkip = metricaOculta(t, m);
      const bg = rgb(colorMetrica(t, m));
      const okLim = m.ok ?? CFG.DUP_OK;
      const riskLim = m.risk ?? CFG.DUP_RISK;
      const customMark = m.isCustom ? ' (manual)' : '';
      const rng = m.abs
        ? `${fmt(okLim)}–${fmt(riskLim)}${customMark}`
        : (m.target !== null && limiteCeroVista(m) !== null
            ? `${fmt(m.target)}–${fmt(limiteCeroVista(m))}${m.minEspecial !== null && m.targetKind === 'min_especial' ? ' ★' : ''}${customMark}`
            : '-');
      const reasonNote = m.customReason ? ` | Motivo: ${m.customReason}` : '';
      const rngTitle = m.abs
        ? `100 pts con ≤${fmt(okLim)} · 0 pts con ≥${fmtU(riskLim, c)} (lineal entre ambos)${m.isCustom ? ' (Manual)' : ''}${reasonNote}`
        : (m.target !== null
            ? `Objetivo 100 pts (${m.targetKind === 'manual' ? 'Manual' : m.targetKind === 'min_especial' ? 'Mín. especial' : (m.refMode === 'promedio' ? 'Promedio' : 'Mediana')}): ${fmtU(m.target, c)} | Límite 0 pts${m.custom?.max != null ? ' (manual)' : ''}: ${fmtU(limiteCeroVista(m), c)} | Máx. (OK): ${fmtU(m.hMax, c)} | Mín. (OK): ${fmtU(m.hMin, c)} | Mediana: ${fmtU(m.passMed, c)} | Promedio: ${fmtU(m.passAvg, c)}${reasonNote}`
            : 'Sin commits exitosos');
      const marcas = hideBySkip ? '' : `${m.ajustesSalud?.length ? ' ±' : ''}${!m.abs && m.escalon ? ' ⤴' : ''}`;
      const scoreTxt = hideBySkip ? (m.ignored ? 'No aplica' : 'Omitido') : `${m.score}${marcas}`;
      const scoreTitle = m.ignored
        ? m.ignoredReason
        : [
            t.failing && !m.abs
              ? 'El test no pasa en el último commit: su salud es 0 y este valor es de una corrida fallida.'
              : m.ajustesSalud?.length
              ? `Ajuste de salud (${m.ajustesSalud.map(a => a.id).join(', ')}): ${m.scoreSinAjuste} → ${m.score}. El motivo está en las Notas del caso.`
              : '',
            !m.abs && m.escalon
              ? `Escalón persistente desde ${commitCorto(R, t, m.escalon.i)}: ${fmtU(m.escalon.desde, c)} → ${fmtU(m.escalon.hasta, c)} (+${fmtU(m.escalon.delta, c)}), aunque la salud no lo muestre.${escalonComunTxt(m.escalon)}`
              : ''
          ].filter(Boolean).join(' ');

      return {
        id: c,
        inactive: hideBySkip,
        cells: [
          { text: labelU(c), bold: true, title: mide(c) },
          { text: hideBySkip ? '—' : fmt(m.v) },
          { text: rng, title: rngTitle },
          { text: scoreTxt, bold: true, bg, title: scoreTitle }
        ]
      };
    })
  }));

  return {
    density: 'compact',
    columns: [
      { key: 'metric', label: 'Métrica (unidad)' },
      { key: 'last', label: 'Último', title: 'Valor en el último commit, en la unidad de la métrica' },
      {
        key: 'range',
        label: 'Obj.–Lím. 0',
        title: 'Objetivo 100 pts – Límite de 0 pts, en la unidad de la métrica (★ = mínimo especial)'
      },
      { key: 'score', label: 'Score (0-100)', title: 'Salud de la métrica, en puntos de 0 a 100. ± = ajuste de salud por etiqueta; ⤴ = escalón persistente' }
    ],
    sections,
    labels: {
      showInactive: n => `Mostrar ${n} ${n === 1 ? 'métrica sin uso' : 'métricas sin uso'}`,
      hideInactive: n => `Ocultar ${n} ${n === 1 ? 'métrica sin uso' : 'métricas sin uso'}`
    }
  };
}

/**
 * Refleja en toda la página los cambios hechos directamente sobre `state.md.raw`
 * desde el editor Markdown sin perturbar el cursor ni el foco del textarea.
 */
export function sincronizarVistaDesdeMd() {
  parseMd(state.md.raw, undefined, { markClean: false });
  state.registry.usStory = state.md.usStory;
  state.registry.storyFields = { ...state.md.storyFields };
  state.registry.acs.clear();
  for (const ac of state.md.acs) state.registry.acs.set(ac.num, ac);
  for (const [id, doc] of Object.entries(state.md.docs || {})) {
    const regTest = state.registry.tests.get(id);
    if (regTest && doc?.titulo) regTest.titulo = doc.titulo;
  }

  if (!state.report.data) return;

  aplicarAlcanceMetricas();
  render();

  const sel = $('testSelector');
  syncStorySelectorOption();
  if (sel && state.report.data.tests.length) {
    state.report.data.tests.forEach((t, i) => {
      sel.updateOption(String(i), testOptionMeta(t));
    });
    sel.updateOption('all', { score: globalOptionScore(state.report.data) });
  }

  renderCodeReportPanel({ skipMdEditor: true });
  if (state.ui.tab === 'detalle') {
    renderTestMetricsTable();
    drawTestMetricCharts();
    drawGlobalCharts();
  }
}

/** Renderiza la tabla de métricas del último commit integrada en la grilla de gráficos. */
export function renderTestMetricsTable() {
  const R = state.report.data;
  const t = (R && state.ui.tab === 'detalle' && state.ui.testIdx >= 0)
    ? (R.tests[state.ui.testIdx] || null)
    : null;
  const mount = $('testMetricsTable');
  const card = $('metricsTableCard');
  const noticesEl = $('metricsTableNotices');

  if (!t || !mount) {
    if (metricsTableCtrl) {
      metricsTableCtrl.destroy();
      metricsTableCtrl = null;
    }
    if (noticesEl) noticesEl.innerHTML = '';
    card?.classList.add('hidden');
    return;
  }

  card?.classList.remove('hidden');

  if (noticesEl) {
    const notices = [];
    if (t.excluded) {
      notices.push(
        `<div class="metrics-notice skip"><b>${escapeHtml(t.excludedBadge || 'Excluido')} (etiqueta ${escapeHtml(t.excludedTag)}):</b> ${escapeHtml(t.excluded)}. El test no cuenta en la salud de la historia ni en la global.</div>`
      );
    }
    if (t.unexecuted) {
      notices.push(
        `<div class="metrics-notice pass"><b>Test sin ejecuciones en el CSV:</b> todavía no tiene métricas registradas. Ejecútalo desde la Consola pytest para registrar sus resultados.</div>`
      );
    } else if (t.absent) {
      notices.push(
        `<div class="metrics-notice skip"><b>Ausente en el último commit:</b> este test no figura en el último commit del CSV; las métricas corresponden a su última ejecución registrada.</div>`
      );
    }
    for (const a of t.avisos || []) {
      notices.push(`<div class="metrics-notice skip">${escapeHtml(a.texto)}</div>`);
    }
    noticesEl.innerHTML = notices.join('');
  }

  metricsTableCtrl = createSectionedTable(mount, {
    ...metricsTableSpec(t, R),
    collapseState: metricsTableCollapseState,
    theme: 'light',
    stickyHeader: true
  });
}

/** Envía los datos del test activo a la ficha y sincroniza el editor .md de `<qa-workspace>`. */
export function renderCodeReportPanel({
  skipMdEditor = false,
  preserveMdScroll = false,
  preserveMdFocusRange = false
} = {}) {
  const ws = getWorkspaceCtrl();
  const R = state.report.data;
  const t = state.ui.testIdx >= 0 ? (R?.tests?.[state.ui.testIdx] || null) : null;
  renderTestScoreBadge(t);

  if (!ws) return;

  if (!t) {
    const pair = state.pairs.map.get(state.pairs.activeKey);
    const rawTitle = state.md.usTitle || pair?.label || '';
    const cleanTitle = rawTitle.replace(/^documentaci[oó]n\s+de\s+pruebas\s*[:\-–—]\s*/i, '').trim() || rawTitle;
    const activePyPath = pair?.pyStatus === 'ok' ? pair.pyPath : '';
    const tertiary = pair?.mdPath ? `${pair.mdPath}${activePyPath ? ' · ' + activePyPath : ''}` : '';
    const hasStoryData = Boolean(pair || state.md.raw);

    ws.setRightPaneMode('md');
    ws.setObservationState({ visible: false });
    ws.setHeader({
      title: 'Historia de usuario',
      subtitle: cleanTitle,
      emptySubtitle: 'Sin historia cargada',
      tertiary
    });

    const sf = state.md.storyFields || { como: '', quiero: '', para: '', structured: false };
    const storyFields = STORY_SECTIONS.map(([id, title, placeholder]) => {
      const key = id.slice('story:'.length);
      const val = sf[key] || '';
      return {
        id,
        title,
        value: isPendingStoryText(val) ? '' : val,
        emptyText: 'Pendiente de definir.',
        placeholder
      };
    });

    const acs = listarCriteriosAceptacion(R, state.md.raw);
    const testsByAc = testsPorCriterioAceptacion(R);
    const nextAcNum = calcularSiguienteAcDisponible(R, state.md.raw);

    const acFields = acs.map((ac, idx) => {
      const linked = testsByAc.get(ac.num) || [];
      const meta = linked.length
        ? `(${linked.length} ${linked.length === 1 ? 'test' : 'tests'})`
        : '';
      const subfields = (ac.tests || []).map(sub => {
        const linkedTest = (R?.tests || []).find(item => mdInfoDe(item)?.id === sub.id) || null;
        const linkedDoc = state.md.docs?.[sub.id] || null;
        return {
          id: `ac-item:${ac.num}:${sub.token}`,
          title: `[${sub.token}]`,
          meta: linkedTest ? linkedTest.name : (linkedDoc?.firmaImpl || ''),
          value: sub.titulo || '',
          emptyText: 'Sin descripción.',
          placeholder: 'Descripción del caso',
          deletable: true,
          deleteTitle: (linkedTest || linkedDoc)
            ? `Eliminar [${sub.token}] junto con su caso de prueba asociado (${linkedTest?.name || sub.labelId})`
            : `Eliminar [${sub.token}] de ${ac.label}`
        };
      });
      return {
        id: `ac:${ac.num}`,
        divider: idx === 0 ? `Criterios de aceptación (${acs.length})` : '',
        title: ac.label,
        meta,
        name: ac.name || '',
        nameEditable: true,
        namePlaceholder: 'Nombre',
        value: ac.description || '',
        emptyText: 'Pendiente de definir.',
        placeholder: 'Descripción',
        deletable: true,
        deleteTitle: linked.length > 0
          ? `Eliminar ${ac.label} junto con ${linked.length === 1 ? 'su test asociado' : `sus ${linked.length} tests asociados`}`
          : `Eliminar ${ac.label}`,
        subfields,
        addSubfield: {
          label: `Añadir [${ac.next.serialStr}]`,
          title: `Añadir campo [${ac.next.serialStr}] bajo ${ac.label}`,
          itemTitle: `[${ac.next.serialStr}]`,
          placeholder: 'Descripción del caso',
          saveLabel: 'Guardar'
        }
      };
    });

    ws.setSheetData({
      hasData: hasStoryData,
      emptyText: 'Sin historia de usuario cargada.',
      fields: [...storyFields, ...acFields],
      addField: {
        divider: acFields.length === 0 ? 'Criterios de aceptación (0)' : '',
        showEmpty: acFields.length === 0,
        label: `Añadir criterio (AC${nextAcNum})`,
        title: 'Añadir un nuevo criterio de aceptación a la historia',
        itemTitle: `AC${nextAcNum}`,
        hasName: true,
        namePlaceholder: 'Nombre',
        placeholder: 'Descripción',
        saveLabel: 'Guardar criterio',
        emptyText: 'Sin criterios de aceptación.'
      },
      notices: [],
      tableSection: null,
      note: null
    });

    if (!skipMdEditor) {
      renderMdEditorForCurrentTest({
        jump: !preserveMdScroll,
        preserveScroll: preserveMdScroll,
        preserveFocusRange: preserveMdFocusRange
      });
    }
    return;
  }

  const md = mdInfoDe(t);
  const dData = md?.data;
  const desc = descDe(t);
  const { main: mainTitle, tertiary: tertiaryTitle } = splitTitleParentheses(dData?.titulo);
  const docSubtitle = md ? `${md.labelId}${mainTitle ? ': ' + mainTitle : ''}` : '';

  ws.setRightPaneMode('code');
  ws.setHeader({
    title: 'Documentación',
    subtitle: docSubtitle,
    tertiary: tertiaryTitle
  });

  const fields = DOC_SECTIONS.map(([key, title]) => ({
    id: key,
    title,
    value: dData?.[key] || '',
    emptyText: 'No especificado',
    placeholder: title
  }));

  const notices = [];
  if (t.errMsg) {
    notices.push({
      kind: 'error',
      title: `Mensaje de error del último commit (${t.passRatios.at(-1) || '0/0'} PASSED)`,
      code: t.errMsg
    });
  }

  const observaciones = observacionesQaDe(t);
  for (const o of observaciones) {
    const info = prioridadQaInfo(o.priority);
    notices.push({
      title: `Observación QA · ${info.value}`,
      text: o.comment,
      tone: info.tone === 'neutral' ? 'info' : info.tone
    });
  }
  ws.setObservationState({
    visible: true,
    enabled: Boolean(md),
    observations: observaciones,
    tags: md?.data ? etiquetasSistemaDe(t) : [],
    metricAdjust: md?.data && definicionAjusteSalud()
      ? {
          motivo: String(definicionAjusteSalud().motivo || ''),
          metrics: state.report.data.cols
            // Las métricas absolutas no entran en la salud; el puntaje que se muestra es el previo a los ajustes
            .filter(c => t.metrics[c] && !t.metrics[c].ignored && !t.metrics[c].abs)
            .map(c => ({ id: c, label: label(c), score: metricaOculta(t, t.metrics[c]) ? null : (t.metrics[c].scoreSinAjuste ?? t.metrics[c].score) })),
          items: ajustesSaludDe(t).map(a => ({ id: a.id, estado: a.estado, metrica: a.metrica, modo: a.modo, pct: a.pct, valida: a.cols.length > 0 }))
        }
      : null,
    testName: t.name,
    reason: md ? '' : 'El test no tiene ID tipo ACx_yyy en su nombre: no se puede registrar en el .md.'
  });

  ws.setSheetData({
    hasData: true,
    fields,
    addField: null,
    notices,
    tableSection: null,
    note: {
      title: 'Nota (.md)',
      value: desc,
      tone: t.skipping ? 'skip' : 'pass',
      emptyText: 'Sin descripción registrada en el .md.',
      placeholder: 'Nota del caso de prueba'
    }
  });

  if (!skipMdEditor) {
    renderMdEditorForCurrentTest({
      jump: !preserveMdScroll && ws.docViewMode === 'md',
      preserveScroll: preserveMdScroll,
      preserveFocusRange: preserveMdFocusRange
    });
  }
}

/* ══════════════════════════════════════════════════════════════════════
 * 5 · Detalle: handlers de edición de la ficha (.md)
 * ══════════════════════════════════════════════════════════════════════ */

export async function guardarNotaEnInforme(rawNota) {
  const t = state.report.data?.tests?.[state.ui.testIdx];
  const info = mdInfoDe(t);
  if (!info) return showToast('El test no tiene ID tipo ACx_yyy en su nombre.', 'warn');

  const { id, labelId } = info;
  const newDesc = String(rawNota ?? '').trim();
  const doc = (state.md.docs[id] ||= {});
  doc.descripcion = newDesc;

  state.md.raw = upsertNotaEnMd(state.md.raw, {
    labelId,
    titulo: doc.titulo || t.name,
    testName: t.name,
    nota: newDesc
  });

  state.md.dirty = true;
  render();
  await guardarMdActualizado();
}

export async function anadirCriterioEnInforme(payload) {
  const pair = state.pairs.map.get(state.pairs.activeKey);
  if (!pair && !state.md.raw) return;

  const isObj = payload && typeof payload === 'object';
  if (isObj && String(payload.parentId || '').startsWith('ac:')) {
    const acNum = Number(payload.parentId.slice('ac:'.length));
    if (!Number.isInteger(acNum) || acNum < 1) return;
    const nextInfo = calcularSiguienteSerieAc(acNum, state.report.data, state.md.raw);
    state.md.raw = upsertAcTestIndexInMd(state.md.raw, {
      acNum,
      token: nextInfo.serialStr,
      titulo: String(payload.value ?? payload.description ?? '').trim(),
      overwrite: true,
      usTitle: state.md.usTitle || state.registry.usTitle || (pair?.label ? `Documentación de Pruebas: ${pair.label}` : ''),
      storyFields: state.md.storyFields || state.registry.storyFields,
      ruta: state.md.ruta || state.registry.ruta || (pair?.pyStatus === 'ok' ? pair.pyPath : '')
    });
    parseMd(state.md.raw, undefined, { markClean: false });
    state.registry.acs.clear();
    for (const ac of state.md.acs) state.registry.acs.set(ac.num, ac);
    state.md.dirty = true;
    syncStorySelectorOption();
    await guardarMdActualizado();
    return;
  }

  const name = isObj ? String(payload.name ?? '').trim() : '';
  const description = isObj ? String(payload.description ?? payload.value ?? '').trim() : String(payload ?? '').trim();
  const nextNum = calcularSiguienteAcDisponible(state.report.data, state.md.raw);

  state.md.raw = upsertAcInMd(state.md.raw, {
    num: nextNum,
    name,
    description,
    overwrite: true,
    usTitle: state.md.usTitle || state.registry.usTitle || (pair?.label ? `Documentación de Pruebas: ${pair.label}` : ''),
    storyFields: state.md.storyFields || state.registry.storyFields,
    ruta: state.md.ruta || state.registry.ruta || (pair?.pyStatus === 'ok' ? pair.pyPath : '')
  });
  parseMd(state.md.raw, undefined, { markClean: false });
  state.registry.acs.clear();
  for (const ac of state.md.acs) state.registry.acs.set(ac.num, ac);
  state.md.dirty = true;
  syncStorySelectorOption();
  await guardarMdActualizado();
}

export async function guardarDocCampoEnInforme(campo, rawVal, { name } = {}) {
  const acItemMatch = String(campo || '').match(/^ac-item:(\d+):(\d+[a-z]?)$/i);
  if (acItemMatch) {
    const num = Number(acItemMatch[1]);
    const token = acItemMatch[2].toLowerCase();
    if (!Number.isInteger(num) || num < 1 || !token) return;
    const pair = state.pairs.map.get(state.pairs.activeKey);
    const cleanVal = String(rawVal ?? '').trim();
    state.md.raw = upsertAcTestIndexInMd(state.md.raw, {
      acNum: num,
      token,
      titulo: cleanVal,
      overwrite: true,
      usTitle: state.md.usTitle || state.registry.usTitle || (pair?.label ? `Documentación de Pruebas: ${pair.label}` : ''),
      storyFields: state.md.storyFields || state.registry.storyFields,
      ruta: state.md.ruta || state.registry.ruta || (pair?.pyStatus === 'ok' ? pair.pyPath : '')
    });
    parseMd(state.md.raw, undefined, { markClean: false });
    state.registry.acs.clear();
    for (const ac of state.md.acs) state.registry.acs.set(ac.num, ac);
    const itemId = `ac${num}_${token}`;
    const regTest = state.registry.tests.get(itemId);
    if (regTest) regTest.titulo = cleanVal || regTest.testName;
    state.md.dirty = true;
    await guardarMdActualizado();
    return;
  }

  if (String(campo || '').startsWith('ac:')) {
    const num = Number(campo.slice('ac:'.length));
    if (!Number.isInteger(num) || num < 1) return;
    const pair = state.pairs.map.get(state.pairs.activeKey);
    state.md.raw = upsertAcInMd(state.md.raw, {
      num,
      name: name !== undefined ? String(name).trim() : undefined,
      description: String(rawVal ?? '').trim(),
      overwrite: true,
      usTitle: state.md.usTitle || state.registry.usTitle || (pair?.label ? `Documentación de Pruebas: ${pair.label}` : ''),
      storyFields: state.md.storyFields || state.registry.storyFields,
      ruta: state.md.ruta || state.registry.ruta || (pair?.pyStatus === 'ok' ? pair.pyPath : '')
    });
    parseMd(state.md.raw, undefined, { markClean: false });
    for (const ac of state.md.acs) state.registry.acs.set(ac.num, ac);
    state.md.dirty = true;
    syncStorySelectorOption();
    await guardarMdActualizado();
    return;
  }

  if (String(campo || '').startsWith('story:')) {
    const key = campo.slice('story:'.length);
    if (!['como', 'quiero', 'para'].includes(key)) return;
    const prev = state.md.storyFields || { como: '', quiero: '', para: '' };
    const nextFields = {
      como: prev.como || '',
      quiero: prev.quiero || '',
      para: prev.para || '',
      [key]: String(rawVal ?? '').trim()
    };
    const pair = state.pairs.map.get(state.pairs.activeKey);
    state.md.raw = upsertHistoriaUsuarioEnMd(state.md.raw, {
      ...nextFields,
      usTitle: state.md.usTitle || state.registry.usTitle || (pair?.label ? `Documentación de Pruebas: ${pair.label}` : ''),
      ruta: state.md.ruta || state.registry.ruta || (pair?.pyStatus === 'ok' ? pair.pyPath : '')
    });
    parseMd(state.md.raw, undefined, { markClean: false });
    state.registry.storyFields = { ...state.md.storyFields };
    if (state.md.usStory) state.registry.usStory = state.md.usStory;
    state.md.dirty = true;
    await guardarMdActualizado();
    return;
  }

  const t = state.report.data?.tests?.[state.ui.testIdx];
  const info = mdInfoDe(t);
  if (!info) return showToast('El test no tiene ID tipo ACx_yyy en su nombre.', 'warn');

  const { id, labelId } = info;
  const doc = (state.md.docs[id] ||= {});
  doc[campo] = normalizeDocDisplay(rawVal);

  state.md.raw = upsertDocCampoEnMd(state.md.raw, {
    labelId,
    titulo: doc.titulo || t.name,
    testName: t.name,
    campo,
    valor: rawVal
  });

  state.md.dirty = true;
  if (campo === 'etiquetas') {
    aplicarAlcanceMetricas();
    render();
    refrescarListaTests(true, true);
    drawGlobalCharts();
  } else {
    render();
  }
  await guardarMdActualizado();
}

/* ══════════════════════════════════════════════════════════════════════
 * 6 · Detalle: ajustes de gráficos y persistencia del .md
 * ══════════════════════════════════════════════════════════════════════ */

/**
 * Sincroniza en el .md (sección 5) los parámetros manuales de una métrica.
 * - Solo guarda los parámetros cuyo valor difiera del calculado automáticamente
 *   (o los que ya eran manuales / vienen de arrastre, salvo reset explícito).
 * - Si todos vuelven al valor por defecto (o `payload === null`), elimina la entrada
 *   y borra la sección 5 completa del .md si no quedan otras métricas ajustadas.
 */
export async function actualizarAjusteMetrica(col, payload = null) {
  const R = state.report.data;
  const t = R?.tests?.[state.ui.testIdx];
  const m = t?.metrics?.[col];
  if (!m) return false;

  const validated = validarAjusteMetrica(m, payload);
  if (!validated.ok) return validated.error;

  const { params: cleanParams, reason: cleanReason } = validated;
  const info = mdInfoDe(t);
  if (!info) {
    showToast('El test no tiene ID tipo ACx_yyy en su nombre.', 'warn');
    return false;
  }
  chartEditCols.delete(col);

  const { id, labelId } = info;
  const doc = (state.md.docs[id] ||= {});
  const prevNorm = normalizarAjustes(doc.ajustes);
  const nextNorm = editarAjusteMetrica(
    doc.ajustes,
    R.cols,
    col,
    cleanParams ? { params: cleanParams, reason: cleanReason } : null
  );

  if (nextNorm === prevNorm) {
    drawTestMetricCharts();
    return true;
  }

  state.md.raw = upsertDocCampoEnMd(state.md.raw, {
    labelId,
    titulo: doc.titulo || t.name,
    testName: t.name,
    campo: 'ajustes',
    valor: nextNorm,
    removeIfEmpty: true
  });
  doc.ajustes = nextNorm ? normalizeDocDisplay(nextNorm) : '';

  state.md.dirty = true;
  aplicarAlcanceMetricas();
  render();
  refrescarListaTests(true, true);
  drawGlobalCharts();
  await guardarMdActualizado();
  return true;
}

/** Guarda un cambio originado al arrastrar una línea editable sobre el gráfico. */
async function aplicarAjustePorArrastre(col, key, nextVal) {
  const t = state.report.data?.tests?.[state.ui.testIdx];
  const m = t?.metrics?.[col];
  if (!m) return false;
  const values = { ...(m.custom || {}), [key]: nextVal };
  const keepManualKeys = [...Object.keys(m.custom || {}), key];
  const res = await actualizarAjusteMetrica(col, {
    values,
    reason: m.customReason || '',
    keepManualKeys
  });
  if (typeof res === 'string' && res) {
    showToast(res, 'warn');
    return false;
  }
  return res;
}

export function notificarMdGuardado(res, { silentToast = false } = {}) {
  if (!res) return;

  if (res.createdNow && res.pair) {
    syncActiveProjectStory(res.pair);
  }

  if (res.restored) {
    aplicarAlcanceMetricas();
    render();
    if (state.ui.tab === 'detalle') {
      renderTestMetricsTable();
      drawTestMetricCharts();
      drawGlobalCharts();
    }
  }

  syncStorySelectorOption();
  renderCodeReportPanel({
    skipMdEditor: true,
    preserveMdScroll: !res.restored,
    preserveMdFocusRange: !res.restored
  });

  if (silentToast) return;
  if (res.restoredOnly) {
    showToast(
      res.dirty
        ? `Formato restaurado en ${res.fileName}. Revisa los cambios y guarda nuevamente para confirmar.`
        : `Formato restaurado en ${res.fileName} (sin cambios pendientes por guardar).`,
      'warn'
    );
    return;
  }
  if (res.ok) {
    showToast(
      res.restored
        ? `Estructura mínima y metadatos protegidos restaurados en ${res.fileName}`
        : `Guardado en ${res.fileName}`,
      res.restored ? 'warn' : 'ok'
    );
  } else {
    showToast(`No se pudo guardar ${res.fileName}: ${res.error || 'error de escritura'}`, 'err');
  }
}

/** Escribe el .md actualizado en disco (restaurando estructura protegida si fue borrada). */
export async function guardarMdActualizado({ skipIntegrity = false, silentToast = false } = {}) {
  const res = await writeMdToDisk({ skipIntegrity });
  notificarMdGuardado(res, { silentToast });
}

/* ══════════════════════════════════════════════════════════════════════
 * 8 · Gráficos: datos (dominio) + montaje (componente charts/)
 * ══════════════════════════════════════════════════════════════════════ */

// Instancias de Chart.js vivas, separadas por grupo.
const charts = { global: [], test: [] };

/** Destruye todos los gráficos vivos (al cambiar de par o de informe). */
export function destroyAllCharts() {
  charts.global.forEach(c => c?.destroy());
  charts.global = [];
  charts.test.forEach(c => c?.destroy());
  charts.test = [];
}

/** Color de la serie medida: el azul en los informes y el acento de la página en pantalla. */
const COLOR_SERIE = '#2563eb';

/** Mismos datos de un gráfico con la serie medida en el acento de la página, que cambia con el tema. */
function enPantalla(spec) {
  if (!spec.datasets) return spec;
  const acento = c => (c === COLOR_SERIE ? 'var(--acento)' : c);
  const cambia = c => (Array.isArray(c) ? c.map(acento) : acento(c));
  return {
    ...spec,
    actualLineColor: 'var(--acento)',
    datasets: spec.datasets.map(d => ({
      ...d,
      borderColor: cambia(d.borderColor),
      pointBackgroundColor: cambia(d.pointBackgroundColor),
      pointBorderColor: cambia(d.pointBorderColor)
    }))
  };
}

/** Repinta los gráficos vivos al cambiar de tema, sin cerrar los que se están editando. */
export function redibujarGraficos() {
  for (const c of [...charts.global, ...charts.test]) c?.refreshColors?.();
}

/**
 * Datos del gráfico de evolución de una métrica del test.
 * Se exporta porque el PDF usa exactamente el mismo gráfico que la pantalla.
 */
export function metricChartSpec(t, c, report = state.report.data) {
  const R = report;
  const m = t.metrics[c], n = m.vals.length;
  const labels = t.xs.map(i => String(R.commits[i].hash).slice(0, 5));
  const fill = v => Array(n).fill(v);
  const ptCol = k => t.ok[k] ? COLOR_SERIE : '#dc2626';

  const passMed = m.passMed;
  const passAvg = m.passAvg;
  const okLim = m.ok ?? CFG.DUP_OK;
  const riskLim = m.risk ?? CFG.DUP_RISK;

  const datasets = [{
    label: label(c), data: m.vals, borderColor: COLOR_SERIE, tension: 0.2, borderWidth: 2, order: 0,
    pointRadius: m.vals.map((_, k) => k === n - 1 ? 5 : 2.5),
    pointBackgroundColor: m.vals.map((_, k) => ptCol(k)),
    pointBorderColor: m.vals.map((_, k) => ptCol(k))
  }];

  const refDatasetIndices = { max: null, min: null, target: null, ok: null, risk: null };

  if (m.abs) {
    refDatasetIndices.ok = datasets.length;
    datasets.push({
      label: m.custom?.ok != null ? 'Límite 100 pts (manual)' : 'Límite 100 pts',
      data: fill(okLim),
      borderColor: '#16a34a',
      borderDash: [5, 4],
      borderWidth: m.custom?.ok != null ? 1.8 : 1,
      pointRadius: 0
    });
    refDatasetIndices.risk = datasets.length;
    datasets.push({
      label: m.custom?.risk != null ? 'Límite 0 pts (manual)' : 'Límite 0 pts',
      data: fill(riskLim),
      borderColor: '#f59e0b',
      borderDash: [5, 4],
      borderWidth: m.custom?.risk != null ? 1.8 : 1,
      pointRadius: 0
    });
  } else {
    if (limiteCeroVista(m) !== null) {
      refDatasetIndices.max = datasets.length;
      datasets.push({
        label: m.custom?.max != null ? 'Límite 0 pts (manual)' : 'Límite 0 pts',
        data: fill(limiteCeroVista(m)),
        borderColor: '#dc2626',
        borderDash: [5, 4],
        borderWidth: m.custom?.max != null ? 1.8 : 1.2,
        pointRadius: 0
      });
    }
    if (m.hMax !== null && m.hMax !== limiteCeroVista(m)) {
      datasets.push({
        label: 'Máx. histórico (OK)',
        data: fill(m.hMax),
        borderColor: '#9ca3af',
        borderDash: [2, 4],
        borderWidth: 1,
        pointRadius: 0
      });
    }
    if (m.hMin !== null) {
      refDatasetIndices.min = datasets.length;
      datasets.push({
        label: m.custom?.min != null ? 'Mín. (manual)' : 'Mín. histórico (OK)',
        data: fill(m.hMin),
        borderColor: '#6b7280',
        borderDash: [5, 4],
        borderWidth: m.custom?.min != null ? 1.8 : 1.2,
        pointRadius: 0
      });
    }
    if (m.targetKind === 'manual' && m.target !== null) {
      refDatasetIndices.target = datasets.length;
      datasets.push({
        label: 'Objetivo 100 (manual)',
        data: fill(m.target),
        borderColor: '#059669',
        borderDash: [4, 2],
        borderWidth: 2,
        pointRadius: 0
      });
    } else if (m.minEspecial !== null) {
      refDatasetIndices.target = datasets.length;
      datasets.push({
        label: 'Objetivo 100 (mín. especial)',
        data: fill(m.minEspecial),
        borderColor: '#16a34a',
        borderDash: [4, 2],
        borderWidth: 2,
        pointRadius: 0
      });
    }
  }

  if (passMed !== null) {
    datasets.push({
      label: 'Mediana (exitosos)',
      data: fill(passMed),
      borderColor: '#7c3aed',
      borderDash: [6, 3],
      borderWidth: !m.abs && m.targetKind !== 'manual' && m.refMode === 'mediana' ? 2 : 1.2,
      pointRadius: 0
    });
    datasets.push({
      label: 'Promedio (exitosos)',
      data: fill(passAvg),
      borderColor: '#ea580c',
      borderDash: [2, 3],
      borderWidth: !m.abs && m.targetKind !== 'manual' && m.refMode === 'promedio' ? 2 : 1.2,
      pointRadius: 0
    });
  }

  let subtitle = '';
  if (!n) {
    subtitle = m.abs
      ? `100 pts ≤${fmt(okLim)} · 0 pts ≥${fmt(riskLim)} · Sin ejecuciones`
      : 'Sin ejecuciones registradas';
  } else if (m.abs) {
    const base = `100 pts ≤${fmt(okLim)} · 0 pts ≥${fmt(riskLim)}`;
    subtitle = passMed !== null ? `${base} · Med: ${fmt(passMed)}` : base;
  } else if (m.target !== null) {
    const objLbl = m.targetKind === 'manual'
      ? `Obj. 100: Manual (${fmt(m.target)})`
      : m.targetKind === 'min_especial'
        ? `Obj. 100: Mín. esp. (${fmt(m.target)})`
        : `Obj. 100: ${m.refMode === 'promedio' ? 'Prom.' : 'Med.'} (${fmt(m.target)})`;
    const maxLbl = ` · Lím. 0${m.custom?.max != null ? ' man.' : ''}: ${fmt(limiteCeroVista(m))}`;
    subtitle = `${objLbl}${maxLbl} · Med: ${fmt(passMed)} · Prom: ${fmt(passAvg)}`;
  } else if (passMed !== null) {
    subtitle = `Mediana (OK): ${fmt(passMed)} · Promedio (OK): ${fmt(passAvg)}`;
  }

  const v = t.skipping ? null : m.v;
  const bands = m.abs
    ? absoluteBands({ ok: okLim, risk: riskLim, v: m.v })
    : evolutionBands({ hMin: m.hMin, target: m.target, hMax: limiteCeroVista(m), v });

  return {
    type: 'line',
    labels,
    datasets,
    refDatasetIndices,
    bands,
    actualY: v,
    title: `${labelU(c)}  |  ${m.abs ? `${fmt(m.v)} (${m.score} pts)` : `${m.score} pts`}`,
    subtitle,
    yUnit: unidad(c),
    panZoom: { formatValue: v => fmtU(v, c) },
    xTicksLimit: 7,
    onPointClick: i => {
      const commit = R.commits[t.xs[i]];
      if (commit?.hash) copiarAlPortapapeles(commit.hash, `Commit ${commit.hash.slice(0, 7)} copiado`);
    }
  };
}

/**
 * Datos de los gráficos globales: 'salud' (barras por test) o 'fallos'
 * (líneas por commit). Se exporta porque el PDF usa los mismos gráficos.
 */
export function globalChartSpec(kind, report = state.report.data) {
  const R = report;

  if (kind === 'salud') {
    const tests = R.tests.filter(t => !t.excluded);
    return {
      type: 'bar',
      labels: tests.map(t => t.name.replace(/^test_/, '')),
      values: tests.map(t => t.skipping ? 0 : t.score),
      colors: tests.map(t => rgb(colorTest(t, { solid: true }))),
      title: 'Salud por test (0-100) en el último commit',
      horizontal: true,
      min: 0,
      max: 100
    };
  }

  const P = R.perCommit;
  return {
    type: 'line',
    labels: R.commits.map(c => String(c.hash).slice(0, 5)),
    datasets: [
      { label: 'Tests ejecutados', data: P.map(p => p.n), borderColor: COLOR_SERIE, pointRadius: 1.5 }
    ],
    title: 'Tests ejecutados por commit',
    legend: false,
    xTicksLimit: 10,
    onPointClick: i => {
      const commit = R.commits[i];
      if (commit?.hash) copiarAlPortapapeles(commit.hash, `Commit ${commit.hash.slice(0, 7)} copiado`);
    }
  };
}

/** Salud de cada historia del proyecto (0-100) para el informe por historia de usuario. */
export function projectChartSpec(stories) {
  const salud = R => (R.globalEvaluable ? R.global : null);
  return {
    type: 'bar',
    labels: stories.map(s => s.short),
    values: stories.map(s => salud(s.report) ?? 0),
    colors: stories.map(s => rgb(colorSalud(salud(s.report), { solid: true }))),
    title: 'Salud por historia de usuario (0-100) en su último commit',
    horizontal: true,
    min: 0,
    max: 100
  };
}

/** Monta los dos gráficos globales (salud por test y fallos por commit). */
export function drawGlobalCharts() {
  charts.global.forEach(c => c?.destroy());
  charts.global = [];
  syncDetailTabsAvailability();
  const R = state.report.data;
  const showGlobal = Boolean(R && state.ui.tab === 'detalle' && R.tests.length > 0 && R.commits.length > 0);
  const isTabVisible = !detailTabsCtrl || detailTabsCtrl.value === 'global';
  if (!showGlobal || !isTabVisible || !window.Chart) return;
  for (const [id, kind] of [['gSalud', 'salud'], ['gFallos', 'fallos']]) {
    const spec = enPantalla(globalChartSpec(kind));
    const ch = spec.type === 'bar'
      ? createBarChart($(id), spec)
      : createLineChart($(id), spec);
    if (ch) charts.global.push(ch);
  }
}

/** Monta un gráfico interactivo (<qa-chart> en modo Gráfico / Edición) por métrica del test. */
export function drawTestMetricCharts() {
  charts.test.forEach(c => c?.destroy());
  charts.test = [];
  syncDetailTabsAvailability();
  if (!state.report.data || state.ui.tab !== 'detalle') return;
  const t = state.ui.testIdx >= 0 ? state.report.data.tests[state.ui.testIdx] : null;
  const grid = $('gridM');
  const tableCard = $('metricsTableCard');
  [...grid.children].forEach(el => {
    if (el !== tableCard) el.remove();
  });
  if (!t) {
    $('grafTestName').textContent = '—';
    return;
  }
  $('grafTestName').textContent = `${t.name} (${(t.skipping || t.unexecuted || t.excluded) ? '—' : t.score})`;
  if (detailTabsCtrl && detailTabsCtrl.value !== 'graficos') return;
  if (!window.Chart) return;

  state.report.data.cols.forEach(c => {
    const m = t.metrics[c];
    if (m.ignored) return;

    const chartEl = document.createElement('qa-chart');
    chartEl.setAttribute('editable', '');
    chartEl.setAttribute('theme', 'light');
    grid.appendChild(chartEl);

    const spec = enPantalla(metricChartSpec(t, c));
    const hideBySkip = metricaOculta(t, m);

    const stats = [
      { label: 'Último', value: hideBySkip ? '—' : fmtU(m.v, c) },
      { label: 'Mediana (OK)', value: fmtU(m.passMed, c) },
      { label: 'Promedio (OK)', value: fmtU(m.passAvg, c) }
    ];
    if (!m.abs && m.minEspecial !== null) {
      stats.push({ label: 'Mín. esp.', value: fmtU(m.minEspecial, c) });
    }
    if (!m.abs && m.escalon) {
      stats.push({ label: 'Escalón', value: `+${fmtU(m.escalon.delta, c)} (${commitCorto(state.report.data, t, m.escalon.i)})` });
    }
    if (m.ajustesSalud?.length && !hideBySkip) {
      stats.push({ label: 'Ajuste', value: `${m.scoreSinAjuste} → ${m.score} (${m.ajustesSalud.map(a => `${a.modo}_${a.pct}`).join(', ')})` });
    }

    const params = m.abs
      ? [
          {
            key: 'ok',
            label: 'Límite 100 pts (≤)',
            value: m.ok ?? CFG.DUP_OK,
            defaultValue: m.auto?.ok ?? CFG.DUP_OK,
            displayDefault: fmtU(m.auto?.ok ?? CFG.DUP_OK, c),
            custom: m.custom?.ok != null,
            step: '1',
            min: 0
          },
          {
            key: 'risk',
            label: 'Límite 0 pts (≥)',
            value: m.risk ?? CFG.DUP_RISK,
            defaultValue: m.auto?.risk ?? CFG.DUP_RISK,
            displayDefault: fmtU(m.auto?.risk ?? CFG.DUP_RISK, c),
            custom: m.custom?.risk != null,
            step: '1',
            min: 0
          }
        ]
      : [
          {
            key: 'target',
            label: 'Objetivo (100 pts)',
            value: m.target,
            defaultValue: m.auto?.target ?? null,
            displayDefault: fmtU(m.auto?.target, c),
            custom: m.custom?.target != null,
            step: 'any',
            min: 0
          },
          {
            key: 'max',
            label: 'Límite 0 pts',
            value: limiteCeroVista(m),
            defaultValue: m.auto ? limiteCeroVista(m.auto) : null,
            displayDefault: fmtU(m.auto ? limiteCeroVista(m.auto) : null, c),
            custom: m.custom?.max != null,
            step: 'any',
            min: 0
          },
          {
            key: 'min',
            label: 'Mínimo (banda)',
            value: m.hMin,
            defaultValue: m.auto?.hMin ?? null,
            displayDefault: fmtU(m.auto?.hMin, c),
            custom: m.custom?.min != null,
            step: 'any',
            min: 0
          }
        ];

    let draggableLines = null;
    if (t.xs.length && m.abs) {
      draggableLines = {
        items: [
          {
            key: 'risk',
            label: 'Límite 0 pts',
            value: m.risk ?? CFG.DUP_RISK,
            color: '#f59e0b',
            datasetIndex: spec.refDatasetIndices.risk,
            min: 0,
            minKey: 'ok',
            step: 1
          },
          {
            key: 'ok',
            label: 'Límite 100 pts',
            value: m.ok ?? CFG.DUP_OK,
            color: '#16a34a',
            datasetIndex: spec.refDatasetIndices.ok,
            min: 0,
            maxKey: 'risk',
            step: 1
          }
        ],
        formatValue: v => fmtU(v, c),
        computeBands: vals => absoluteBands({ ok: vals.ok, risk: vals.risk, v: m.v }),
        onCommit: (key, val) => aplicarAjustePorArrastre(c, key, val)
      };
    } else {
      const dragItems = [];
      if (limiteCeroVista(m) !== null) {
        dragItems.push({
          key: 'max',
          label: 'Límite 0 pts',
          value: limiteCeroVista(m),
          color: '#dc2626',
          datasetIndex: spec.refDatasetIndices.max,
          min: 0,
          minKey: 'target'
        });
      }
      if (m.target !== null) {
        dragItems.push({
          key: 'target',
          label: 'Objetivo',
          value: m.target,
          color: '#059669',
          datasetIndex: spec.refDatasetIndices.target,
          min: 0,
          maxKey: 'max'
        });
      }
      if (m.hMin !== null) {
        dragItems.push({
          key: 'min',
          label: 'Mínimo',
          value: m.hMin,
          color: '#6b7280',
          datasetIndex: spec.refDatasetIndices.min,
          min: 0,
          maxKey: 'max'
        });
      }
      if (dragItems.length) {
        draggableLines = {
          items: dragItems,
          formatValue: v => fmtU(v, c),
          computeBands: vals => evolutionBands({
            hMin: vals.min,
            target: vals.target,
            hMax: vals.max,
            v: t.skipping ? null : m.v
          }),
          onCommit: (key, val) => aplicarAjustePorArrastre(c, key, val)
        };
      }
    }

    const ctrl = createEditableLineChart(chartEl, {
      title: labelU(c),
      titleHint: mide(c),
      score: {
        value: hideBySkip ? null : m.score,
        label: t.unexecuted ? 'Sin ejecuciones' : hideBySkip ? 'Omitido' : `${m.abs ? `${fmtU(m.v, c)} · ` : ''}${m.score}/100`,
        title: 'Salud de la métrica en el último commit'
      },
      customBadge: m.isCustom
        ? {
            text: 'Manual',
            title: m.customReason ? `Ajuste manual: ${m.customReason}` : 'Parámetros ajustados manualmente'
          }
        : null,
      mode: chartEditCols.has(c) ? 'edit' : 'chart',
      chart: { ...spec, title: '', draggableLines },
      stats,
      params,
      reason: {
        value: m.customReason || '',
        label: 'Descripción / motivo (opcional)',
        placeholder: '¿Por qué este valor manual? (opcional)'
      },
      hasCustom: m.isCustom,
      onModeChange: nextMode => {
        if (nextMode === 'edit') chartEditCols.add(c);
        else chartEditCols.delete(c);
      },
      onApply: payload => actualizarAjusteMetrica(c, payload),
      onReset: () => actualizarAjusteMetrica(c, null)
    });

    if (ctrl) charts.test.push(ctrl);
  });
}

/* ══════════════════════════════════════════════════════════════════════
 * 10 · Modal de adición de nuevo test (solo sobre ACs ya definidos)
 * ══════════════════════════════════════════════════════════════════════ */

let addTestModalEl = null;

const addDlg = {
  acs: [],
  acNum: null,
  itemToken: '',
  suffix: '',
  rutaImpl: '',
  usMarker: '',
  existingNames: new Set(),
  onConfirm: null
};

function normalizeAddTestSuffix(raw, prefix = '') {
  let clean = String(raw || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .replace(/_+/g, '_');
  const normPrefix = String(prefix || '').toLowerCase();
  if (normPrefix && clean.startsWith(normPrefix)) {
    clean = clean.slice(normPrefix.length).replace(/^_+/, '');
  }
  return clean.slice(0, 60).replace(/_+$/, '');
}

function resolveAddTestTarget() {
  const existingAc = addDlg.acs.find(a => a.num === addDlg.acNum) || addDlg.acs[0] || null;
  if (!existingAc) return { existingAc: null, target: null };

  const available = existingAc.availableItems || [];
  const item = available.find(it => it.token === addDlg.itemToken) || available[0] || null;
  if (!item) return { existingAc, target: null };

  return {
    existingAc,
    target: {
      item,
      acNum: existingAc.num,
      id: item.id,
      labelId: item.labelId,
      serial: item.serial,
      serialStr: item.serialStr,
      letter: item.letter || '',
      token: item.token,
      prefix: `test_${item.id}_`
    }
  };
}

function populateAddTestItemSelect(ac, preferredToken = '') {
  if (!addTestModalEl || !ac) return;
  const itemSel = addTestModalEl.querySelector('#addTestItemSelect');
  if (!itemSel) return;

  const available = ac.availableItems || [];
  itemSel.innerHTML = available
    .map(it => {
      const desc = it.titulo ? ` — ${it.titulo}` : ' — (sin descripción)';
      return `<option value="${escapeHtml(it.token)}">[${escapeHtml(it.token)}]${escapeHtml(desc)}</option>`;
    })
    .join('');

  const validTokens = new Set(available.map(it => it.token));
  addDlg.itemToken = (preferredToken && validTokens.has(preferredToken))
    ? preferredToken
    : (available[0]?.token || '');
  itemSel.value = addDlg.itemToken;
}

function applyAddTestItemSelection() {
  if (!addTestModalEl) return;
  addDlg.suffix = '';
  const suffixInp = addTestModalEl.querySelector('#addTestSuffix');
  if (suffixInp) suffixInp.value = '';
}

function syncAddTestModalUI() {
  if (!addTestModalEl) return;

  const { existingAc, target } = resolveAddTestTarget();
  addDlg.acNum = existingAc ? existingAc.num : null;
  addDlg.itemToken = target ? target.token : '';

  const sel = addTestModalEl.querySelector('#addTestAcSelect');
  const itemSel = addTestModalEl.querySelector('#addTestItemSelect');
  const serialBadge = addTestModalEl.querySelector('#addTestSerialBadge');
  const sigPrefix = addTestModalEl.querySelector('#addTestSigPrefix');
  const sigPreview = addTestModalEl.querySelector('#addTestSigPreview');
  const errBox = addTestModalEl.querySelector('#addTestErr');
  const confirmBtn = addTestModalEl.querySelector('#addTestConfirmBtn');

  if (sel && existingAc) sel.value = String(existingAc.num);
  if (itemSel && target) itemSel.value = target.token;

  const cleanSuffix = normalizeAddTestSuffix(addDlg.suffix, target?.prefix);
  const fullTestName = target && cleanSuffix ? `${target.prefix}${cleanSuffix}` : '';

  if (serialBadge) serialBadge.textContent = target ? target.labelId : '—';
  if (sigPrefix) sigPrefix.textContent = target ? target.prefix : 'test_';
  if (sigPreview) {
    sigPreview.textContent = fullTestName ? `def ${fullTestName}(fases):` : '';
    sigPreview.classList.toggle('hidden', !fullTestName);
  }

  let errorMsg = '';
  const rutaImpl = addDlg.rutaImpl.trim();
  if (!existingAc || !target) {
    errorMsg = 'Primero debes definir un elemento [xxx] sin test en algún criterio de aceptación.';
  } else if (!cleanSuffix || !/^[a-z0-9_]+$/.test(cleanSuffix)) {
    errorMsg = 'Ingresa un nombre válido para el caso de prueba (definirá la firma en el .py).';
  } else if (addDlg.existingNames.has(fullTestName.toLowerCase())) {
    errorMsg = `Ya existe un test con la firma "${fullTestName}".`;
  } else if (!rutaImpl || !rutaImpl.endsWith('.py')) {
    errorMsg = 'No hay un archivo .py válido seleccionado en la barra de rutas del proyecto.';
  }

  if (errBox) {
    const showErr = Boolean(errorMsg) && (!target || Boolean(addDlg.suffix));
    errBox.textContent = showErr ? errorMsg : '';
    errBox.classList.toggle('hidden', !showErr);
  }
  if (confirmBtn) confirmBtn.disabled = Boolean(errorMsg);
}

function ensureAddTestModalEl() {
  if (addTestModalEl) return addTestModalEl;

  addTestModalEl = createModal(null, {
    id: 'addTestModal',
    theme: 'light',
    heading: 'Añadir test',
    initialFocus: '#addTestSuffix',
    onClose: () => {
      addDlg.onConfirm = null;
    }
  });

  addTestModalEl.innerHTML = `
    <form id="addTestForm" class="add-form" novalidate>
      <div class="add-form-grid">
        <div class="add-form-field add-form-wide">
          <label for="addTestAcSelect">Criterio de aceptación</label>
          <select id="addTestAcSelect"></select>
        </div>

        <div class="add-form-field add-form-wide">
          <label for="addTestItemSelect">
            <span>Elemento [xxx] del criterio</span>
            <qa-badge id="addTestSerialBadge" class="ml-auto" theme="light" tone="neutral" pill bordered>AC1-001</qa-badge>
          </label>
          <select id="addTestItemSelect"></select>
        </div>

        <div class="add-form-field add-form-wide">
          <label for="addTestSuffix">Nombre del caso de prueba (firma en .py)</label>
          <div class="add-sig-wrap">
            <span id="addTestSigPrefix" class="add-sig-prefix">test_ac1_001_</span>
            <input type="text" id="addTestSuffix" required autocomplete="off" spellcheck="false">
          </div>
          <div id="addTestSigPreview" class="add-path-file hidden"></div>
        </div>
      </div>

      <div id="addTestErr" class="add-form-err hidden"></div>
    </form>

    <div class="row" slot="footer">
      ${renderButton({ label: 'Cancelar', variant: 'ghost', size: 'sm', dataset: { modalClose: '' } })}
      ${renderButton({ id: 'addTestConfirmBtn', label: 'Crear test', variant: 'primary', size: 'sm', dataset: { addAction: 'confirm' } })}
    </div>
  `;

  document.body.appendChild(addTestModalEl);

  const submitDialog = () => {
    const { existingAc, target } = resolveAddTestTarget();
    if (!existingAc || !target) {
      syncAddTestModalUI();
      return;
    }
    const cleanSuffix = normalizeAddTestSuffix(addDlg.suffix, target.prefix);
    const testName = `${target.prefix}${cleanSuffix}`;
    const rutaImpl = addDlg.rutaImpl.trim().replace(/\\/g, '/').replace(/^\.\//, '');
    const usMarker = addDlg.usMarker.trim().replace(/^@pytest\.mark\./i, '');

    if (!cleanSuffix || !rutaImpl.endsWith('.py') || addDlg.existingNames.has(testName.toLowerCase())) {
      syncAddTestModalUI();
      return;
    }

    const cb = addDlg.onConfirm;
    const payload = {
      id: target.id,
      labelId: target.labelId,
      acNum: target.acNum,
      serial: target.serial,
      serialStr: target.serialStr,
      letter: target.letter,
      token: target.token,
      titulo: target.item?.titulo || '',
      testName,
      rutaImpl,
      usMarker,
      fromExistingItem: true,
      overwriteTitle: false
    };
    addTestModalEl.close('confirm');
    cb?.(payload);
  };

  addTestModalEl.addEventListener('click', e => {
    const btn = e.target.closest('[data-add-action]');
    if (btn?.dataset.addAction === 'confirm') submitDialog();
  });

  addTestModalEl.querySelector('#addTestForm').addEventListener('submit', e => {
    e.preventDefault();
    submitDialog();
  });

  addTestModalEl.querySelector('#addTestAcSelect').addEventListener('change', e => {
    addDlg.acNum = Number(e.target.value) || null;
    const ac = addDlg.acs.find(a => a.num === addDlg.acNum) || null;
    populateAddTestItemSelect(ac);
    applyAddTestItemSelection();
    syncAddTestModalUI();
  });

  addTestModalEl.querySelector('#addTestItemSelect').addEventListener('change', e => {
    addDlg.itemToken = e.target.value || '';
    applyAddTestItemSelection();
    syncAddTestModalUI();
  });

  addTestModalEl.querySelector('#addTestSuffix').addEventListener('input', e => {
    addDlg.suffix = e.target.value;
    syncAddTestModalUI();
  });

  return addTestModalEl;
}

/**
 * Abre el modal para añadir un nuevo test al par activo únicamente sobre
 * un criterio de aceptación y número `[xxx]` previamente definidos sin test.
 * @param {{ usHint?: string }} opts
 * @param {(spec: object) => void} onConfirm
 */
export function openAddTestDialog({ usHint = '' } = {}, onConfirm) {
  if (!state.pairs.activeKey) return;

  const acs = listarCriteriosAceptacion(state.report.data, state.md.raw);
  if (!acs.length) {
    showToast('Primero define al menos un criterio de aceptación en "Historia de Usuario y Criterios".', 'warn');
    seleccionarTest('story');
    return;
  }

  const acsWithPending = acs.filter(a => (a.availableItems || []).length > 0);
  if (!acsWithPending.length) {
    showToast('Primero define un elemento [xxx] sin test en algún criterio de aceptación en "Historia de Usuario y Criterios".', 'warn');
    seleccionarTest('story');
    return;
  }

  ensureAddTestModalEl();
  addDlg.acs = acsWithPending;
  const preferredAc = acsWithPending[acsWithPending.length - 1];
  addDlg.acNum = preferredAc.num;
  addDlg.rutaImpl = defaultPyPathForPair();
  addDlg.usMarker = usHint || inferUsMarker() || '';
  addDlg.existingNames = new Set([
    ...(state.report.data?.tests || []).map(t => t.name.replace(/\[.*\]$/, '').toLowerCase()),
    ...[...state.registry.tests.values()].map(s => String(s.testName || '').toLowerCase())
  ]);
  addDlg.onConfirm = onConfirm;

  const sel = addTestModalEl.querySelector('#addTestAcSelect');
  sel.innerHTML = addDlg.acs
    .map(a => {
      const summary = a.name || a.description || '';
      const pend = (a.availableItems || []).length;
      return `<option value="${a.num}">${escapeHtml(a.label)}${summary ? ' — ' + escapeHtml(summary) : ''} (${pend} sin test)</option>`;
    })
    .join('');

  populateAddTestItemSelect(preferredAc);
  applyAddTestItemSelection();
  syncAddTestModalUI();
  addTestModalEl.show({ focus: '#addTestSuffix' });
}

/* ══════════════════════════════════════════════════════════════════════
 * 11 · Modal de creación de nueva Historia de Usuario (.md + .py)
 * ══════════════════════════════════════════════════════════════════════ */

let createStoryModalEl = null;

const storyDlg = {
  storyNum: '1',
  storyName: '',
  csvDir: 'docs/tests',
  mdDir: 'docs/tests',
  pyDir: 'tests',
  touched: { num: false, name: false, dir: false },
  submitted: false,
  projectRootPath: '',
  canPickDir: false,
  projectDirs: [],
  existingNums: new Map(),
  existingCsvPaths: new Set(),
  existingMdPaths: new Set(),
  existingPyPaths: new Set(),
  onPickDir: null,
  onConfirm: null
};

function validateCreateStoryState() {
  const spec = buildNewStorySpec({
    storyNum: storyDlg.storyNum,
    storyName: storyDlg.storyName,
    csvDir: storyDlg.csvDir,
    mdDir: storyDlg.mdDir,
    pyDir: storyDlg.pyDir,
    projectRootPath: storyDlg.projectRootPath
  });

  let error = '';
  let errorField = '';
  if (!spec.num) {
    error = spec.error;
    errorField = 'num';
  } else if (storyDlg.existingNums.has(spec.num)) {
    error = `Ya existe una historia con el número ${spec.usCode} (${storyDlg.existingNums.get(spec.num)}). Elige otro número.`;
    errorField = 'num';
  } else if (spec.error) {
    error = spec.error;
    errorField = spec.error.startsWith('Ruta ') ? 'dir' : 'name';
  } else if (storyDlg.existingCsvPaths.has(spec.csvRelPath.toLowerCase())) {
    error = `Ya existe el archivo .csv "${spec.csvRelPath}".`;
    errorField = 'name';
  } else if (storyDlg.existingMdPaths.has(spec.mdRelPath.toLowerCase())) {
    error = `Ya existe el archivo .md "${spec.mdRelPath}".`;
    errorField = 'name';
  } else if (storyDlg.existingPyPaths.has(spec.pyRelPath.toLowerCase())) {
    error = `Ya existe el archivo .py "${spec.pyRelPath}".`;
    errorField = 'name';
  }

  return { spec, error, errorField };
}

function syncCreateStoryModalUI() {
  if (!createStoryModalEl) return;

  const { spec, error, errorField } = validateCreateStoryState();
  const codeBadge = createStoryModalEl.querySelector('#createStoryCodeBadge');
  const csvFileLbl = createStoryModalEl.querySelector('#createStoryCsvFile');
  const mdFileLbl = createStoryModalEl.querySelector('#createStoryMdFile');
  const pyFileLbl = createStoryModalEl.querySelector('#createStoryPyFile');
  const errBox = createStoryModalEl.querySelector('#createStoryErr');
  const confirmBtn = createStoryModalEl.querySelector('#createStoryConfirmBtn');

  if (codeBadge) codeBadge.textContent = spec.num ? spec.usCode : 'US-??';
  if (csvFileLbl) {
    csvFileLbl.textContent = spec.csvRelPath || '';
    csvFileLbl.classList.toggle('hidden', !spec.csvRelPath);
  }
  if (mdFileLbl) {
    mdFileLbl.textContent = spec.mdRelPath || '';
    mdFileLbl.classList.toggle('hidden', !spec.mdRelPath);
  }
  if (pyFileLbl) {
    pyFileLbl.textContent = spec.pyRelPath || '';
    pyFileLbl.classList.toggle('hidden', !spec.pyRelPath);
  }

  if (errBox) {
    const showErr = Boolean(error) && (storyDlg.submitted || Boolean(storyDlg.touched[errorField]));
    errBox.textContent = showErr ? error : '';
    errBox.classList.toggle('hidden', !showErr);
  }
  if (confirmBtn) confirmBtn.disabled = Boolean(error);
}

function ensureCreateStoryModalEl() {
  if (createStoryModalEl) return createStoryModalEl;

  createStoryModalEl = createModal(null, {
    id: 'createStoryModal',
    theme: 'light',
    heading: 'Nueva historia de usuario',
    initialFocus: '#createStoryName',
    onClose: () => {
      storyDlg.onConfirm = null;
      storyDlg.onPickDir = null;
    }
  });

  createStoryModalEl.innerHTML = `
    <form id="createStoryForm" class="add-form" novalidate>
      <div class="add-form-grid">
        <div class="add-form-field">
          <label for="createStoryNum">
            <span>Número</span>
            <qa-badge id="createStoryCodeBadge" class="ml-auto" theme="light" tone="info" pill>US-01</qa-badge>
          </label>
          <input type="number" id="createStoryNum" min="1" max="999" step="1" required>
        </div>

        <div class="add-form-field">
          <label for="createStoryName">Nombre de la historia</label>
          <input type="text" id="createStoryName" maxlength="100" required autocomplete="off">
        </div>

        <div class="add-form-field add-form-wide">
          <label for="createStoryCsvDir">Carpeta .csv</label>
          <div class="add-path-row">
            <input type="text" id="createStoryCsvDir" list="createStoryDirsList" placeholder="Raíz del proyecto" autocomplete="off" spellcheck="false">
            ${renderButton({ id: 'btnPickCsvDir', icon: 'carpeta', size: 'sm', title: 'Elegir carpeta', dataset: { storyPick: 'csv' } })}
          </div>
          <div id="createStoryCsvFile" class="add-path-file hidden"></div>
        </div>

        <div class="add-form-field add-form-wide">
          <label for="createStoryMdDir">Carpeta .md</label>
          <div class="add-path-row">
            <input type="text" id="createStoryMdDir" list="createStoryDirsList" placeholder="Raíz del proyecto" autocomplete="off" spellcheck="false">
            ${renderButton({ id: 'btnPickMdDir', icon: 'carpeta', size: 'sm', title: 'Elegir carpeta', dataset: { storyPick: 'md' } })}
          </div>
          <div id="createStoryMdFile" class="add-path-file hidden"></div>
        </div>

        <div class="add-form-field add-form-wide">
          <label for="createStoryPyDir">Carpeta .py</label>
          <div class="add-path-row">
            <input type="text" id="createStoryPyDir" list="createStoryDirsList" placeholder="Raíz del proyecto" autocomplete="off" spellcheck="false">
            ${renderButton({ id: 'btnPickPyDir', icon: 'carpeta', size: 'sm', title: 'Elegir carpeta', dataset: { storyPick: 'py' } })}
          </div>
          <div id="createStoryPyFile" class="add-path-file hidden"></div>
        </div>
      </div>

      <datalist id="createStoryDirsList"></datalist>

      <div id="createStoryErr" class="add-form-err hidden"></div>
    </form>

    <div class="row" slot="footer">
      ${renderButton({ label: 'Cancelar', variant: 'ghost', size: 'sm', dataset: { modalClose: '' } })}
      ${renderButton({ id: 'createStoryConfirmBtn', label: 'Crear historia', variant: 'primary', size: 'sm', dataset: { storyAction: 'confirm' } })}
    </div>
  `;

  document.body.appendChild(createStoryModalEl);

  const submitDialog = () => {
    storyDlg.submitted = true;
    const { spec, error } = validateCreateStoryState();
    if (error || !spec.ok) {
      syncCreateStoryModalUI();
      return;
    }
    const cb = storyDlg.onConfirm;
    createStoryModalEl.close('confirm');
    cb?.(spec);
  };

  createStoryModalEl.addEventListener('click', async e => {
    const pickBtn = e.target.closest('[data-story-pick]');
    if (pickBtn && typeof storyDlg.onPickDir === 'function') {
      const target = pickBtn.dataset.storyPick;
      const curDir = target === 'csv' ? storyDlg.csvDir : target === 'md' ? storyDlg.mdDir : storyDlg.pyDir;
      const res = await storyDlg.onPickDir(curDir);
      if (res?.ok) {
        if (target === 'csv') {
          storyDlg.csvDir = res.relDir;
          createStoryModalEl.querySelector('#createStoryCsvDir').value = res.relDir;
        } else if (target === 'md') {
          storyDlg.mdDir = res.relDir;
          createStoryModalEl.querySelector('#createStoryMdDir').value = res.relDir;
        } else {
          storyDlg.pyDir = res.relDir;
          createStoryModalEl.querySelector('#createStoryPyDir').value = res.relDir;
        }
        storyDlg.touched.dir = true;
        syncCreateStoryModalUI();
      } else if (res?.outside) {
        showToast(res.error || 'La carpeta debe estar dentro del proyecto.', 'warn');
      }
      return;
    }

    const btn = e.target.closest('[data-story-action]');
    if (btn?.dataset.storyAction === 'confirm') submitDialog();
  });

  createStoryModalEl.querySelector('#createStoryForm').addEventListener('submit', e => {
    e.preventDefault();
    submitDialog();
  });

  createStoryModalEl.querySelector('#createStoryNum').addEventListener('input', e => {
    storyDlg.storyNum = e.target.value;
    storyDlg.touched.num = true;
    syncCreateStoryModalUI();
  });

  createStoryModalEl.querySelector('#createStoryName').addEventListener('input', e => {
    storyDlg.storyName = e.target.value;
    storyDlg.touched.name = true;
    syncCreateStoryModalUI();
  });

  createStoryModalEl.querySelector('#createStoryCsvDir').addEventListener('input', e => {
    storyDlg.csvDir = e.target.value;
    storyDlg.touched.dir = true;
    syncCreateStoryModalUI();
  });

  createStoryModalEl.querySelector('#createStoryMdDir').addEventListener('input', e => {
    storyDlg.mdDir = e.target.value;
    storyDlg.touched.dir = true;
    syncCreateStoryModalUI();
  });

  createStoryModalEl.querySelector('#createStoryPyDir').addEventListener('input', e => {
    storyDlg.pyDir = e.target.value;
    storyDlg.touched.dir = true;
    syncCreateStoryModalUI();
  });

  return createStoryModalEl;
}

/**
 * Abre el modal para crear una nueva Historia de Usuario (.md plantilla + .py derivado).
 * @param {{ projectRootPath?: string, canPickDir?: boolean, projectDirs?: string[], onPickDir?: (curDir: string) => Promise<object> }} opts
 * @param {(spec: object) => void} onConfirm
 */
export function openCreateStoryDialog(
  { projectRootPath = '', canPickDir = false, projectDirs = [], onPickDir = null } = {},
  onConfirm
) {
  const defaults = suggestNextStoryDefaults(
    getProjectPairs(),
    getProjectMdFiles(),
    getProjectPyFiles(),
    projectDirs,
    getProjectCsvFiles()
  );

  ensureCreateStoryModalEl();
  storyDlg.storyNum = String(defaults.nextNum);
  storyDlg.storyName = '';
  storyDlg.csvDir = defaults.defaultCsvDir;
  storyDlg.mdDir = defaults.defaultMdDir;
  storyDlg.pyDir = defaults.defaultPyDir;
  storyDlg.touched = { num: false, name: false, dir: false };
  storyDlg.submitted = false;
  storyDlg.projectRootPath = projectRootPath || '';
  storyDlg.canPickDir = Boolean(canPickDir && typeof onPickDir === 'function');
  storyDlg.projectDirs = [...new Set(['', defaults.defaultCsvDir, defaults.defaultMdDir, defaults.defaultPyDir, ...(projectDirs || [])])]
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  storyDlg.existingNums = defaults.existingNums;
  storyDlg.existingCsvPaths = defaults.existingCsvPaths;
  storyDlg.existingMdPaths = defaults.existingMdPaths;
  storyDlg.existingPyPaths = defaults.existingPyPaths;
  storyDlg.onPickDir = onPickDir;
  storyDlg.onConfirm = onConfirm;

  createStoryModalEl.querySelector('#createStoryNum').value = storyDlg.storyNum;
  createStoryModalEl.querySelector('#createStoryName').value = '';
  createStoryModalEl.querySelector('#createStoryCsvDir').value = storyDlg.csvDir;
  createStoryModalEl.querySelector('#createStoryMdDir').value = storyDlg.mdDir;
  createStoryModalEl.querySelector('#createStoryPyDir').value = storyDlg.pyDir;
  createStoryModalEl.querySelector('#createStoryDirsList').innerHTML = storyDlg.projectDirs
    .filter(Boolean)
    .map(d => `<option value="${escapeHtml(d)}"></option>`)
    .join('');

  createStoryModalEl.querySelector('#btnPickCsvDir')?.setVisible(storyDlg.canPickDir);
  createStoryModalEl.querySelector('#btnPickMdDir')?.setVisible(storyDlg.canPickDir);
  createStoryModalEl.querySelector('#btnPickPyDir')?.setVisible(storyDlg.canPickDir);

  syncCreateStoryModalUI();
  createStoryModalEl.show();
}
// src/views.js — las dos pantallas del análisis: "Resumen" y "Detalle".
//
// CAPA: aplicación (src/). Prepara los descriptores de datos del dominio y
// consume components/index.js y features/index.js.
//
//   src/views.js ──► src/{domain,workspace}.js, components/index.js, features/index.js

import {
  state, mdInfoDe, descDe, parseMd, upsertNotaEnMd, upsertDocCampoEnMd, normalizeDocDisplay,
  upsertHistoriaUsuarioEnMd, upsertAcInMd, upsertAcTestIndexInMd, testsPorCriterioAceptacion,
  aplicarAlcanceMetricas, metricaOculta, normalizarEntradas,
  editarAjusteMetrica, normalizarAjustes, agruparColumnasPorSeccion,
  listarCriteriosAceptacion, calcularSiguienteAcDisponible, calcularSiguienteSerieAc, slugifyTestSuffix,
  testStatusIcon, testScoreLabel, testNeedsAttention, splitTitleParentheses,
  defaultPyPathForPair, inferUsMarker,
  planificarEstadoDiagnostico, validarAjusteMetrica,
  buildNewStorySpec, suggestNextStoryDefaults
} from './domain.js';
import {
  getWorkspaceCtrl,
  autoLoadCodeForCurrentTest,
  renderMdEditorForCurrentTest,
  writeMdToDisk
} from './workspace.js';
import {
  $, escapeHtml, fmt, rgb, renderButton, showToast, copiarAlPortapapeles,
  createLineChart, createBarChart, createEditableLineChart,
  absoluteBands, evolutionBands,
  createSectionedTable, createGroupedColumnsTable, createContextMenu,
  createModal, createChecklist
} from '../components/index.js';
import {
  CFG, label, DUP, isProjectRouteConnected, syncActiveProjectStory,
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
  sel.updateOption('story', { label: `📋 Historia de Usuario y Criterios (${acCount})` });
}

function buildTestSelectorOptions(R = state.report.data) {
  if (!R) return [];
  const hasPair = Boolean(state.pairs.activeKey && isProjectRouteConnected());
  const acCount = listarCriteriosAceptacion(R, state.md.raw).length;
  const allLabel = R.tests.length
    ? `📋 Todos los tests (Resumen · ${R.tests.length})`
    : '📋 Todos los tests (0)';
  return [
    { value: 'all', label: allLabel, deletable: false },
    {
      value: 'story',
      label: `📋 Historia de Usuario y Criterios (${acCount})`,
      title: 'Definición de la Historia de Usuario y gestión de Criterios de Aceptación',
      deletable: false
    },
    ...R.tests.map((t, i) => {
      const lbl = t.unexecuted ? 'NUEVO' : (t.skipping ? 'OMIT' : t.score);
      return {
        value: String(i),
        label: `${testStatusIcon(t)} ${t.name} (${lbl})`,
        title: t.name,
        deletable: hasPair
      };
    })
  ];
}

export function showTab(n) {
  state.ui.tab = n;
  $('tabResumen').classList.toggle('hidden', n !== 'resumen');
  $('tabDetalle').classList.toggle('hidden', n !== 'detalle');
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
      label: label(c),
      allInactive: R.tests.length > 0 && R.tests.every(t => metricaOculta(t, t.metrics[c]))
    }))
  }));

  const rows = R.tests.map((t, idx) => {
    const hasDoc = Boolean(mdInfoDe(t)?.data);
    const desc = descDe(t);
    const dm = t.metrics[DUP];

    const badges = [];
    if (t.unexecuted) {
      badges.push({
        text: 'Sin CSV',
        tone: 'neutral',
        title: 'Test creado en .md/.py sin ejecuciones registradas en el CSV todavía'
      });
    }
    if (hasDoc) badges.push({ text: 'Docs', tone: 'neutral' });
    if (desc) badges.push({ text: '📝', tone: 'neutral' });
    if (t.absent && !t.unexecuted) {
      badges.push({
        text: 'Ausente',
        tone: 'neutral',
        title: 'No apareció en el último commit; métricas tomadas de su última ejecución'
      });
    }
    if (!t.unexecuted && dm && !dm.ignored && dm.estado !== 'Ideal') {
      badges.push({
        text: `Dup ${fmt(t.dup)}`,
        tone: dm.estado === 'En riesgo' ? 'warn' : 'danger'
      });
    }

    const cells = {};
    for (const c of R.cols) {
      const m = t.metrics[c];
      if (metricaOculta(t, m)) {
        const why = m.ignored
          ? `No aplica${m.ignoredReason ? ': ' + m.ignoredReason : ''}`
          : '';
        cells[c] = {
          text: '—',
          bg: rgb(CFG.COLOR['Test omitido']),
          title: why,
          inactive: true
        };
      } else {
        cells[c] = {
          text: m.abs ? fmt(m.v) : String(m.score),
          bg: rgb(CFG.COLOR[m.estado]),
          title: m.diag || '',
          inactive: false
        };
      }
    }

    return {
      id: t.name,
      name: t.name,
      badges,
      nameTitle: desc,
      actionButton: {
        label: '</>',
        size: 'xs',
        title: 'Abrir en Análisis detallado',
        dataset: { action: 'open-test', idx }
      },
      expandable: Boolean(desc),
      detailTone: t.skipping ? 'skip' : t.failing ? 'fail' : 'pass',
      detailPrefix: desc ? 'Descripción:' : '',
      detailText: desc || '',
      fixedCells: [
        {
          text: (t.skipping || t.unexecuted) ? '—' : String(t.score),
          bold: true,
          bg: rgb(CFG.COLOR[t.estado])
        }
      ],
      cells
    };
  });

  return {
    fixedColumns: [
      { key: 'test', label: 'Test' },
      { key: 'score', label: 'Salud' }
    ],
    columnGroups,
    rows,
    onAction: (action, dataset) => {
      if (action === 'open-test') abrirTestEnDetalle(+dataset.idx);
    }
  };
}

/** Dibuja la pantalla de resumen (mapa de calor y salud global). */
export function render() {
  const R = state.report.data;
  if (!R) return;
  $('res').classList.remove('hidden');

  renderTestScoreBadge();
  createGroupedColumnsTable($('heat'), heatmapTableSpec(R));
}

/* ══════════════════════════════════════════════════════════════════════
 * 3 · Detalle: navegación entre tests
 * ══════════════════════════════════════════════════════════════════════ */

const DOC_SECTIONS = [
  ['setup', 'Setup'],
  ['pasos', 'Ejecución'],
  ['oraculo', 'Verificación'],
  ['teardown', 'Teardown']
];

const STORY_SECTIONS = [
  ['story:como', 'Como', ''],
  ['story:quiero', 'Quiero', ''],
  ['story:para', 'Para', '']
];

const isPendingStoryText = v => !String(v || '').trim() || /^pendiente de definir\.?$/i.test(String(v).trim());

let diagEditCol = null;
const chartEditCols = new Set();
let metricsTableCtrl = null;
let metricsCtxMenuCtrl = null;
let metricsTableCollapseState = { sections: {}, inactive: {} };

onTabShow('resumen', () => closeMetricsMenu());
onTabShow('detalle', () => (state.report.data ? renderDetalleTab() : undefined));

/** Cierra los editores abiertos del panel (ficha + métricas/gráficos) y reinicia plegado del test. */
export function resetDetalleUiState() {
  diagEditCol = null;
  chartEditCols.clear();
  metricsTableCollapseState = { sections: {}, inactive: {} };
  closeMetricsMenu();
  getWorkspaceCtrl()?.closeSheetEditors({ rerender: false });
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
    closeMetricsMenu();
    sel?.setState({
      options: buildTestSelectorOptions(R),
      value: getTestSelectorValue(R),
      allowAdd: hasPair
    });
    renderTestScoreBadge();
    if (renderNow && state.ui.tab === 'detalle') {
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
    closeMetricsMenu();
    if (state.ui.tab !== 'resumen') {
      showTab('resumen');
    } else {
      renderTestScoreBadge();
    }
    return;
  }
  if (raw === 'story') {
    state.ui.testIdx = -1;
    if (state.ui.tab !== 'detalle') {
      if (!preserveUi) cerrarEditores();
      showTab('detalle');
      return;
    }
    if (!preserveUi) cerrarEditores();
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

  if (state.ui.tab !== 'detalle') {
    if (!preserveUi) cerrarEditores();
    showTab('detalle');
    return;
  }

  if (!preserveUi) cerrarEditores();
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
    el.textContent = `Salud global: ${R.global}/100 · ${R.estadoGlobal}`;
    el.title = `Salud global sin tests omitidos (referencia: ${refTxt})`;
    el.bg = rgb(CFG.COLOR[R.estadoGlobal]);
    el.classList.remove('hidden');
    return;
  }

  const test = t || (state.ui.testIdx >= 0 ? R.tests[state.ui.testIdx] : null);
  if (!test) {
    el.textContent = '';
    el.classList.add('hidden');
    return;
  }
  el.textContent = `${test.estado}${(test.skipping || test.unexecuted) ? '' : ` (${test.score}/100)`}`;
  el.title = 'Puntuación del test en el último commit';
  el.bg = rgb(CFG.COLOR[test.estado]);
  el.classList.remove('hidden');
}

/** Texto de origen automático/manual para el menú contextual de una métrica. */
function metricCtxSubText(m) {
  if (!m) return '';
  if (m.ignoredAuto) {
    return m.ignoredReason
      ? `Inactiva automáticamente (${m.ignoredReason})`
      : 'Inactiva automáticamente';
  }
  if (m.ignored) return 'Inactiva manualmente (.md)';
  if (m.forcedApply) return 'Activa manualmente (! en .md)';
  return '';
}

/** Prepara el descriptor de la tabla de métricas por secciones para `<qa-table>`. */
/** Prepara el descriptor de la tabla de métricas por secciones para `<qa-table>`. */
export function metricsTableSpec(t, R = state.report.data) {
  const colSections = agruparColumnasPorSeccion(R.cols);

  const sections = colSections.map(sec => ({
    id: sec.id,
    title: sec.title,
    rows: sec.cols.map(c => {
      const m = t.metrics[c];
      const hideBySkip = metricaOculta(t, m);
      const bg = hideBySkip ? rgb(CFG.COLOR['Test omitido']) : rgb(CFG.COLOR[m.estado]);
      const okLim = m.ok ?? CFG.DUP_OK;
      const riskLim = m.risk ?? CFG.DUP_RISK;
      const customMark = m.isCustom ? ' ✎' : '';
      const rng = m.abs
        ? `0–${fmt(okLim)}${customMark}`
        : (m.target !== null && m.hMax !== null
            ? `${fmt(m.target)}–${fmt(m.hMax)}${m.minEspecial !== null && m.targetKind === 'min_especial' ? ' ★' : ''}${customMark}`
            : '-');
      const reasonNote = m.customReason ? ` | Motivo: ${m.customReason}` : '';
      const rngTitle = m.abs
        ? `Ideal: 0–${fmt(okLim)} · En riesgo: ≤${fmt(riskLim)}${m.isCustom ? ' (Manual)' : ''}${reasonNote}`
        : (m.target !== null
            ? `Objetivo 100 pts (${m.targetKind === 'manual' ? 'Manual' : m.targetKind === 'min_especial' ? 'Mín. especial' : (m.refMode === 'promedio' ? 'Promedio' : 'Mediana')}): ${fmt(m.target)} | Máx. (OK): ${fmt(m.hMax)} | Mín. (OK): ${fmt(m.hMin)} | Mediana: ${fmt(m.passMed)} | Promedio: ${fmt(m.passAvg)}${reasonNote}`
            : 'Sin commits exitosos');
      const estadoTxt = m.ignored
        ? 'No aplica'
        : hideBySkip ? 'Omitido' : m.estado;
      const diagTxt = (m.ignored ? m.ignoredReason : m.diag) || '';
      const isEditingDiag = diagEditCol === c;

      return {
        id: c,
        inactive: hideBySkip,
        forceVisible: isEditingDiag,
        cells: [
          { text: label(c), bold: true },
          { text: hideBySkip ? '—' : fmt(m.v) },
          { text: rng, title: rngTitle },
          { text: hideBySkip ? '—' : (m.abs ? fmt(m.v) : String(m.score)), bold: true, bg },
          { text: estadoTxt, bg },
          {
            text: diagTxt || '-',
            editor: isEditingDiag
              ? {
                  active: true,
                  label: m.ignored ? 'Motivo por el que no aplica' : 'Diagnóstico de la métrica',
                  value: m.ignoredAuto ? '' : diagTxt,
                  placeholder: m.ignored
                    ? 'Describe por qué esta métrica no aplica...'
                    : 'Escribe el diagnóstico de esta métrica...'
                }
              : null
          }
        ]
      };
    })
  }));

  return {
    density: 'compact',
    columns: [
      { key: 'metric', label: 'Métrica' },
      { key: 'last', label: 'Último' },
      {
        key: 'range',
        label: 'Obj.–Máx.',
        title: 'Objetivo 100 pts – Máximo histórico exitoso (★ = mínimo especial)'
      },
      { key: 'score', label: 'Score' },
      { key: 'state', label: 'Estado' },
      { key: 'diag', label: 'Diagnóstico', align: 'left', wrap: true, minWidth: '210px' }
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
      const lbl = t.unexecuted ? 'NUEVO' : (t.skipping ? 'OMIT' : t.score);
      sel.updateOption(String(i), { label: `${testStatusIcon(t)} ${t.name} (${lbl})` });
    });
  }

  renderCodeReportPanel({ skipMdEditor: true });
  if (state.ui.tab === 'detalle') {
    renderTestMetricsTable();
    drawTestMetricCharts();
    drawGlobalCharts();
  }
}

function ensureMetricsContextMenu() {
  if (metricsCtxMenuCtrl) return metricsCtxMenuCtrl;
  const ctxEl = $('metricCtxMenu');
  if (!ctxEl) return null;

  metricsCtxMenuCtrl = createContextMenu(ctxEl, {
    theme: 'light',
    onClose: () => {
      metricsTableCtrl?.setSelectedRow(null);
    },
    onToggle: async ({ context: rowId, toggleId, checked }) => {
      const activeEditorValue = metricsTableCtrl?.hasActiveEditor()
        ? metricsTableCtrl.getActiveEditorValue()
        : null;
      const ok = (await onMetricTableToggle({
        rowId,
        toggleId,
        checked,
        activeEditorValue
      })) !== false;

      if (metricsCtxMenuCtrl?.open && metricsCtxMenuCtrl.context === rowId) {
        const freshM = state.report.data?.tests?.[state.ui.testIdx]?.metrics?.[rowId];
        if (freshM) metricsCtxMenuCtrl.setSubtitle(metricCtxSubText(freshM));
      }
      return ok;
    },
    onAction: ({ context: rowId, actionId }) => {
      onMetricTableAction({ rowId, actionId });
    }
  });
  return metricsCtxMenuCtrl;
}

function openMetricsContextMenu(col, clientX, clientY, originalEvt) {
  const freshM = state.report.data?.tests?.[state.ui.testIdx]?.metrics?.[col];
  if (!freshM) return;
  const menu = ensureMetricsContextMenu();
  if (!menu) return;

  metricsTableCtrl?.setSelectedRow(col);
  menu.open({
    x: clientX,
    y: clientY,
    context: col,
    title: label(col),
    subtitle: metricCtxSubText(freshM),
    toggles: [{ id: 'aplica', label: '¿Aplica?', checked: !freshM.ignored }],
    actions: [{ id: 'edit-diag', label: '✏️ Editar diagnóstico' }],
    originalEvent: originalEvt
  });
}

export function closeMetricsMenu() {
  metricsCtxMenuCtrl?.close('api');
}

/** Renderiza la tabla de métricas del último commit a la izquierda de los gráficos. */
export function renderTestMetricsTable() {
  const R = state.report.data;
  const t = (R && state.ui.tab === 'detalle' && state.ui.testIdx >= 0)
    ? (R.tests[state.ui.testIdx] || null)
    : null;
  const mount = $('testMetricsTable');
  const card = $('metricsTableCard');
  const noticesEl = $('metricsTableNotices');

  if (!t || !mount) {
    closeMetricsMenu();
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
    if (t.unexecuted) {
      notices.push(
        `<div class="metrics-notice pass"><b>🆕 Test sin ejecuciones en el CSV:</b> todavía no tiene métricas registradas. Ejecútalo desde la Consola pytest para registrar sus resultados.</div>`
      );
    } else if (t.absent) {
      notices.push(
        `<div class="metrics-notice skip"><b>⚠ Ausente en el último commit:</b> este test no figura en el último commit del CSV; las métricas corresponden a su última ejecución registrada.</div>`
      );
    }
    noticesEl.innerHTML = notices.join('');
  }

  ensureMetricsContextMenu();
  metricsTableCtrl = createSectionedTable(mount, {
    ...metricsTableSpec(t, R),
    collapseState: metricsTableCollapseState,
    theme: 'light',
    interactiveRows: true,
    preventContextMenu: true,
    onToggleSection: () => closeMetricsMenu(),
    onToggleInactive: () => closeMetricsMenu(),
    onRowClick: (col, evt) => {
      evt.stopPropagation();
      openMetricsContextMenu(col, evt.clientX, evt.clientY, evt);
    },
    onRowContextMenu: (col, evt) => {
      openMetricsContextMenu(col, evt.clientX, evt.clientY, evt);
    },
    onCellEditSave: (col, _colKey, value) => {
      const m = state.report.data?.tests?.[state.ui.testIdx]?.metrics?.[col];
      if (m) actualizarEstadoDiagnostico(col, !m.ignored, value);
    },
    onCellEditCancel: () => cerrarEditorDiagnostico()
  });

  if (metricsCtxMenuCtrl?.open && metricsCtxMenuCtrl.context != null) {
    metricsTableCtrl?.setSelectedRow(metricsCtxMenuCtrl.context);
  }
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
    ws.setHeader({
      title: '📋 Historia de Usuario:',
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
          placeholder: 'Descripción del caso...',
          deletable: true,
          deleteTitle: (linkedTest || linkedDoc)
            ? `Eliminar [${sub.token}] junto con su caso de prueba asociado (${linkedTest?.name || sub.labelId})`
            : `Eliminar [${sub.token}] de ${ac.label}`
        };
      });
      return {
        id: `ac:${ac.num}`,
        divider: idx === 0 ? `Criterios de Aceptación (${acs.length})` : '',
        title: ac.label,
        meta,
        name: ac.name || '',
        nameEditable: true,
        namePlaceholder: 'Nombre...',
        value: ac.description || '',
        emptyText: 'Pendiente de definir.',
        placeholder: 'Descripción...',
        deletable: true,
        deleteTitle: linked.length > 0
          ? `Eliminar ${ac.label} junto con ${linked.length === 1 ? 'su test asociado' : `sus ${linked.length} tests asociados`}`
          : `Eliminar ${ac.label}`,
        subfields,
        addSubfield: {
          label: `➕ Añadir [${ac.next.serialStr}]`,
          title: `Añadir campo [${ac.next.serialStr}] bajo ${ac.label}`,
          itemTitle: `[${ac.next.serialStr}]`,
          placeholder: 'Descripción del caso...',
          saveLabel: '💾 Guardar'
        }
      };
    });

    ws.setSheetData({
      hasData: hasStoryData,
      emptyText: 'Sin historia de usuario cargada.',
      fields: [...storyFields, ...acFields],
      addField: {
        divider: acFields.length === 0 ? 'Criterios de Aceptación (0)' : '',
        showEmpty: acFields.length === 0,
        label: `➕ Añadir criterio (AC${nextAcNum})`,
        title: 'Añadir un nuevo criterio de aceptación a la historia',
        itemTitle: `AC${nextAcNum}`,
        hasName: true,
        namePlaceholder: 'Nombre...',
        placeholder: 'Descripción...',
        saveLabel: '💾 Guardar criterio',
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
    title: '📋 Documentación:',
    subtitle: docSubtitle,
    tertiary: tertiaryTitle
  });

  const fields = DOC_SECTIONS.map(([key, title]) => ({
    id: key,
    title,
    value: dData?.[key] || '',
    emptyText: 'No especificado',
    placeholder: `${title}...`
  }));

  const notices = [];
  if (t.failing) {
    notices.push({
      kind: 'error',
      title: `❌ Fallando (${t.errRatio} repeticiones)`,
      code: t.errMsg || '',
      text: t.errMsg ? '' : 'Sin mensaje de error en CSV.'
    });
  }

  ws.setSheetData({
    hasData: true,
    fields,
    addField: null,
    notices,
    tableSection: null,
    note: {
      title: '📝 Nota (.md)',
      value: desc,
      tone: t.skipping ? 'skip' : t.failing ? 'fail' : 'pass',
      emptyText: 'Sin descripción registrada en el .md.',
      placeholder: 'Nota del caso de prueba...'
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
 * 5 · Detalle: handlers de edición de la ficha (.md y diagnóstico)
 * ══════════════════════════════════════════════════════════════════════ */

export function abrirEditorDiagnostico(col) {
  diagEditCol = col;
  renderTestMetricsTable();
  metricsTableCtrl?.focusActiveEditor();
}

export function cerrarEditorDiagnostico() {
  diagEditCol = null;
  renderTestMetricsTable();
}

async function onMetricTableToggle({ rowId: col, toggleId, checked: aplica, activeEditorValue }) {
  if (toggleId !== 'aplica') return true;
  const t = state.report.data?.tests?.[state.ui.testIdx];
  const m = t?.metrics?.[col];
  if (!m) return false;

  let texto = '';
  if (diagEditCol === col && activeEditorValue != null) {
    texto = activeEditorValue;
  } else if (aplica) {
    texto = m.ignoredAuto ? (m.diag || '') : (m.ignored ? m.ignoredReason : m.diag);
  } else {
    texto = m.autoCandidate ? '' : (m.ignored ? m.ignoredReason : m.diag);
  }

  return actualizarEstadoDiagnostico(col, aplica, texto);
}

function onMetricTableAction({ rowId: col, actionId }) {
  if (actionId === 'edit-diag') abrirEditorDiagnostico(col);
}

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
  diagEditCol = null;
  render();
  await guardarMdActualizado();
}

export async function actualizarEstadoDiagnostico(col, aplica, texto = '') {
  const R = state.report.data;
  const t = R?.tests?.[state.ui.testIdx];
  const res = t ? planificarEstadoDiagnostico(t, R.cols, col, aplica, texto) : null;
  if (!res) {
    showToast('El test no tiene ID tipo ACx_yyy en su nombre.', 'warn');
    return false;
  }

  metricsTableCtrl?.setEditorBusy(true);

  const { info: { labelId }, doc, plan } = res;
  let cambio = false;
  for (const [campo, nuevo] of Object.entries(plan)) {
    if (nuevo === normalizarEntradas(doc[campo])) continue;
    const valor = nuevo || 'Ninguna.';
    state.md.raw = upsertDocCampoEnMd(state.md.raw, {
      labelId, titulo: doc.titulo || t.name, testName: t.name, campo, valor
    });
    doc[campo] = normalizeDocDisplay(valor);
    cambio = true;
  }

  diagEditCol = null;
  if (!cambio) {
    renderTestMetricsTable();
    return true;
  }

  state.md.dirty = true;
  aplicarAlcanceMetricas();
  render();
  refrescarListaTests(true, true);
  drawGlobalCharts();
  await guardarMdActualizado();
  return true;
}

/* ══════════════════════════════════════════════════════════════════════
 * 6 · Detalle: ajustes de gráficos y persistencia del .md
 * ══════════════════════════════════════════════════════════════════════ */

/**
 * Sincroniza en el .md (sección 7) los parámetros manuales de una métrica.
 * - Solo guarda los parámetros cuyo valor difiera del calculado automáticamente
 *   (o los que ya eran manuales / vienen de arrastre, salvo reset explícito).
 * - Si todos vuelven al valor por defecto (o `payload === null`), elimina la entrada
 *   y borra la sección 7 completa del .md si no quedan otras métricas ajustadas.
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
        ? `🛡 Formato restaurado en ${res.fileName}. Revisa los cambios y guarda nuevamente para confirmar.`
        : `🛡 Formato restaurado en ${res.fileName} (sin cambios pendientes por guardar).`,
      'warn'
    );
    return;
  }
  if (res.ok) {
    showToast(
      res.restored
        ? `🛡 Estructura mínima y metadatos protegidos restaurados en ${res.fileName}`
        : `✔ Guardado en ${res.fileName}`,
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

/**
 * Datos del gráfico de evolución de una métrica del test.
 * Se exporta porque el PDF usa exactamente el mismo gráfico que la pantalla.
 */
export function metricChartSpec(t, c, report = state.report.data) {
  const R = report;
  const m = t.metrics[c], n = m.vals.length;
  const labels = t.xs.map(i => String(R.commits[i].hash).slice(0, 5));
  const fill = v => Array(n).fill(v);
  const ptCol = k => t.states[k] === 'fail' ? '#dc2626' : t.states[k] === 'skip' ? '#9ca3af' : '#2563eb';

  const lastFailIdx = t.states.lastIndexOf('fail');
  const passMed = m.passMed;
  const passAvg = m.passAvg;
  const okLim = m.ok ?? CFG.DUP_OK;
  const riskLim = m.risk ?? CFG.DUP_RISK;

  const datasets = [{
    label: label(c), data: m.vals, borderColor: '#2563eb', tension: 0.2, borderWidth: 2, order: 0,
    pointRadius: m.vals.map((_, k) => k === n - 1 ? 5 : 2.5),
    pointBackgroundColor: m.vals.map((_, k) => ptCol(k)),
    pointBorderColor: m.vals.map((_, k) => ptCol(k))
  }];

  const refDatasetIndices = { max: null, min: null, target: null, ok: null, risk: null };

  if (m.abs) {
    refDatasetIndices.ok = datasets.length;
    datasets.push({
      label: m.custom?.ok != null ? 'Ideal (manual)' : 'Ideal',
      data: fill(okLim),
      borderColor: '#16a34a',
      borderDash: [5, 4],
      borderWidth: m.custom?.ok != null ? 1.8 : 1,
      pointRadius: 0
    });
    refDatasetIndices.risk = datasets.length;
    datasets.push({
      label: m.custom?.risk != null ? 'En riesgo (manual)' : 'En riesgo',
      data: fill(riskLim),
      borderColor: '#f59e0b',
      borderDash: [5, 4],
      borderWidth: m.custom?.risk != null ? 1.8 : 1,
      pointRadius: 0
    });
  } else {
    if (m.hMax !== null) {
      refDatasetIndices.max = datasets.length;
      datasets.push({
        label: m.custom?.max != null ? 'Máx. (manual)' : 'Máx. histórico (OK)',
        data: fill(m.hMax),
        borderColor: '#dc2626',
        borderDash: [5, 4],
        borderWidth: m.custom?.max != null ? 1.8 : 1.2,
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
  if (m.abs) {
    const base = `Ideal ≤${fmt(okLim)} · Riesgo ≤${fmt(riskLim)}`;
    subtitle = passMed !== null ? `${base} · Med: ${fmt(passMed)}` : base;
  } else if (m.target !== null) {
    const objLbl = m.targetKind === 'manual'
      ? `Obj. 100: Manual (${fmt(m.target)})`
      : m.targetKind === 'min_especial'
        ? `Obj. 100: Mín. esp. (${fmt(m.target)})`
        : `Obj. 100: ${m.refMode === 'promedio' ? 'Prom.' : 'Med.'} (${fmt(m.target)})`;
    const maxLbl = m.custom?.max != null ? ` · Máx. man.: ${fmt(m.hMax)}` : '';
    subtitle = `${objLbl}${maxLbl} · Med: ${fmt(passMed)} · Prom: ${fmt(passAvg)}`;
  } else if (passMed !== null) {
    subtitle = `Mediana (OK): ${fmt(passMed)} · Promedio (OK): ${fmt(passAvg)}`;
  }

  const v = t.skipping ? null : m.v;
  const bands = m.abs
    ? absoluteBands({ ok: okLim, risk: riskLim, v: m.v })
    : evolutionBands({ hMin: m.hMin, target: m.target, hMax: m.hMax, v });

  return {
    type: 'line',
    labels,
    datasets,
    refDatasetIndices,
    bands,
    actualY: v,
    lastFailIndex: lastFailIdx >= 0 ? lastFailIdx : null,
    title: `${label(c)}  |  ${m.abs ? fmt(m.v) : m.score} ${m.estado}`,
    subtitle,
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
    return {
      type: 'bar',
      labels: R.tests.map(t => t.name.replace(/^test_/, '')),
      values: R.tests.map(t => t.skipping ? 0 : t.score),
      colors: R.tests.map(t => CFG.SOLID[t.estado] || '#9ca3af'),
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
      { label: 'Tests ejecutados', data: P.map(p => p.n), borderColor: '#9ca3af', pointRadius: 1.5 },
      { label: 'Tests fallando', data: P.map(p => p.f), borderColor: '#dc2626', backgroundColor: '#dc262633', fill: true, pointRadius: 1.5 },
      { label: 'Tests omitidos', data: P.map(p => p.s), borderColor: '#3b82f6', backgroundColor: '#3b82f633', fill: true, pointRadius: 1.5 }
    ],
    title: 'Tests ejecutados, fallando y omitidos por commit',
    legend: true,
    xTicksLimit: 10,
    onPointClick: i => {
      const commit = R.commits[i];
      if (commit?.hash) copiarAlPortapapeles(commit.hash, `Commit ${commit.hash.slice(0, 7)} copiado`);
    }
  };
}

/** Monta los dos gráficos globales (salud por test y fallos por commit). */
export function drawGlobalCharts() {
  charts.global.forEach(c => c?.destroy());
  charts.global = [];
  const R = state.report.data;
  const sec = $('secGraficosGlobal');
  const showGlobal = Boolean(R && state.ui.tab === 'detalle' && R.tests.length > 0 && R.commits.length > 0);
  sec?.classList.toggle('hidden', !showGlobal);
  if (!showGlobal || !window.Chart) return;
  for (const [id, kind] of [['gSalud', 'salud'], ['gFallos', 'fallos']]) {
    const spec = globalChartSpec(kind);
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
  if (!state.report.data || state.ui.tab !== 'detalle') return;
  const t = state.ui.testIdx >= 0 ? state.report.data.tests[state.ui.testIdx] : null;
  const grid = $('gridM');
  const sec = $('secGraficosTest');
  grid.innerHTML = '';
  if (!t) {
    sec?.classList.add('hidden');
    return;
  }
  sec?.classList.remove('hidden');
  $('grafTestName').textContent = `${t.name} (${(t.skipping || t.unexecuted) ? '—' : t.score})`;
  if (t.unexecuted || !t.xs.length) {
    grid.innerHTML = '<p class="note">Este test aún no tiene ejecuciones registradas en el CSV. Ejecútalo desde la Consola pytest para generar su historial de métricas.</p>';
    return;
  }
  if (!window.Chart) return;

  state.report.data.cols.forEach(c => {
    const m = t.metrics[c];
    if (m.ignored) return;

    const chartEl = document.createElement('qa-chart');
    chartEl.setAttribute('editable', '');
    chartEl.setAttribute('theme', 'light');
    grid.appendChild(chartEl);

    const spec = metricChartSpec(t, c);
    const hideBySkip = metricaOculta(t, m);

    const stats = [
      { label: 'Último', value: hideBySkip ? '—' : fmt(m.v) },
      { label: 'Mediana (OK)', value: fmt(m.passMed) },
      { label: 'Promedio (OK)', value: fmt(m.passAvg) }
    ];
    if (!m.abs && m.minEspecial !== null) {
      stats.push({ label: 'Mín. esp.', value: fmt(m.minEspecial) });
    }

    const params = m.abs
      ? [
          {
            key: 'ok',
            label: 'Umbral Ideal (≤)',
            value: m.ok ?? CFG.DUP_OK,
            defaultValue: m.auto?.ok ?? CFG.DUP_OK,
            displayDefault: fmt(m.auto?.ok ?? CFG.DUP_OK),
            custom: m.custom?.ok != null,
            step: '1',
            min: 0
          },
          {
            key: 'risk',
            label: 'Umbral En riesgo (≤)',
            value: m.risk ?? CFG.DUP_RISK,
            defaultValue: m.auto?.risk ?? CFG.DUP_RISK,
            displayDefault: fmt(m.auto?.risk ?? CFG.DUP_RISK),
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
            displayDefault: fmt(m.auto?.target),
            custom: m.custom?.target != null,
            step: 'any',
            min: 0
          },
          {
            key: 'max',
            label: 'Máximo (0 pts)',
            value: m.hMax,
            defaultValue: m.auto?.hMax ?? null,
            displayDefault: fmt(m.auto?.hMax),
            custom: m.custom?.max != null,
            step: 'any',
            min: 0
          },
          {
            key: 'min',
            label: 'Mínimo (banda)',
            value: m.hMin,
            defaultValue: m.auto?.hMin ?? null,
            displayDefault: fmt(m.auto?.hMin),
            custom: m.custom?.min != null,
            step: 'any',
            min: 0
          }
        ];

    let draggableLines = null;
    if (m.abs) {
      draggableLines = {
        items: [
          {
            key: 'risk',
            label: 'En riesgo',
            value: m.risk ?? CFG.DUP_RISK,
            color: '#f59e0b',
            datasetIndex: spec.refDatasetIndices.risk,
            min: 0,
            minKey: 'ok',
            step: 1
          },
          {
            key: 'ok',
            label: 'Ideal',
            value: m.ok ?? CFG.DUP_OK,
            color: '#16a34a',
            datasetIndex: spec.refDatasetIndices.ok,
            min: 0,
            maxKey: 'risk',
            step: 1
          }
        ],
        formatValue: fmt,
        computeBands: vals => absoluteBands({ ok: vals.ok, risk: vals.risk, v: m.v }),
        onCommit: (key, val) => aplicarAjustePorArrastre(c, key, val)
      };
    } else {
      const dragItems = [];
      if (m.hMax !== null) {
        dragItems.push({
          key: 'max',
          label: 'Máximo',
          value: m.hMax,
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
          formatValue: fmt,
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
      title: label(c),
      badge: {
        text: hideBySkip ? 'Omitido' : `${m.abs ? fmt(m.v) : m.score} · ${m.estado}`,
        bg: hideBySkip ? rgb(CFG.COLOR['Test omitido']) : rgb(CFG.COLOR[m.estado])
      },
      customBadge: m.isCustom
        ? {
            text: '✎ Manual',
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
 * 9 · Menú previo de descarga (selección de tests e informes separados)
 * ══════════════════════════════════════════════════════════════════════ */

let exportModalEl = null;
let exportChecklist = null;

const exportDlg = {
  format: 'pdf',
  multiSet: new Set(),
  includeCharts: false,
  includeCode: false,
  separateReports: false,
  onConfirm: null
};

function renderExportModalBody({ resetItems = false } = {}) {
  const R = state.report.data;
  if (!R || !exportModalEl) return;

  const isPdf = exportDlg.format === 'pdf';
  const fmtLbl = isPdf ? 'PDF' : 'MD';
  exportModalEl.setTitle(isPdf ? 'Descargar informe PDF' : 'Descargar informe Markdown');

  const chartsRow = exportModalEl.querySelector('#expPdfChartsWrap');
  const chartsChk = exportModalEl.querySelector('#expPdfChartsChk');
  const codeChk = exportModalEl.querySelector('#expCodeChk');
  const separateChk = exportModalEl.querySelector('#expSeparateChk');
  chartsRow.classList.toggle('hidden', !isPdf);
  if (chartsChk) chartsChk.checked = Boolean(exportDlg.includeCharts);
  if (codeChk) codeChk.checked = Boolean(exportDlg.includeCode);
  if (separateChk) separateChk.checked = Boolean(exportDlg.separateReports);

  const countEl = exportModalEl.querySelector('#expCountTxt');
  const confirmBtn = exportModalEl.querySelector('#expConfirmBtn');
  const selectedIds = [...exportDlg.multiSet].map(String);

  if (resetItems) {
    const items = R.tests.map((t, idx) => {
      const md = mdInfoDe(t);
      return {
        id: String(idx),
        icon: testStatusIcon(t),
        label: t.name,
        title: t.name,
        searchText: `${md?.labelId || ''} ${md?.data?.titulo || ''}`.trim(),
        badges: [{
          label: testScoreLabel(t, { withDenominator: true }),
          bg: rgb(CFG.COLOR[t.estado]),
          size: 'sm',
          pill: true
        }]
      };
    });
    exportChecklist?.setState({ items, selected: selectedIds, query: '' });
  } else {
    exportChecklist?.setSelected(selectedIds);
  }

  const total = R.tests.length;
  const selectedCount = exportDlg.multiSet.size;
  const allSelected = total > 0 && selectedCount === total;
  const separate = Boolean(exportDlg.separateReports);

  if (selectedCount === 0) {
    countEl.textContent = '0 tests seleccionados';
  } else if (separate) {
    countEl.textContent = selectedCount === 1
      ? '1 informe individual'
      : `${selectedCount} informes individuales (${selectedCount} archivos)`;
  } else if (allSelected) {
    countEl.textContent = `Informe completo (${total} de ${total} tests)`;
  } else if (selectedCount === 1) {
    countEl.textContent = '1 test seleccionado';
  } else {
    countEl.textContent = `${selectedCount} de ${total} seleccionados`;
  }

  confirmBtn.disabled = selectedCount === 0;
  if (selectedCount === 0) {
    confirmBtn.textContent = `Descargar ${fmtLbl}`;
  } else if (separate && selectedCount > 1) {
    confirmBtn.textContent = `Descargar ${selectedCount} ${fmtLbl}`;
  } else if (!separate && allSelected) {
    confirmBtn.textContent = `Descargar ${fmtLbl} completo`;
  } else {
    confirmBtn.textContent = `Descargar ${fmtLbl} (${selectedCount})`;
  }
}

function ensureExportModalEl() {
  if (exportModalEl) return exportModalEl;

  exportModalEl = createModal(null, {
    id: 'exportModal',
    theme: 'light',
    heading: 'Descargar informe',
    initialFocus: '#expConfirmBtn',
    onClose: () => {
      exportDlg.onConfirm = null;
    }
  });

  exportModalEl.innerHTML = `
    <div class="exp-lbl">Selecciona los tests a incluir en el informe</div>

    <qa-checklist
      id="expChecklist"
      class="exp-checklist"
      theme="light"
      search-placeholder="Buscar por nombre o AC..."
      empty-text="No hay tests disponibles."
      no-match-text="No hay tests que coincidan con la búsqueda."
    ></qa-checklist>

    <div id="expOptsWrap" class="exp-opts">
      <label id="expPdfChartsWrap" class="chk-label hidden">
        <input type="checkbox" id="expPdfChartsChk"> Incluir gráficos en el PDF
      </label>
      <label id="expCodeWrap" class="chk-label">
        <input type="checkbox" id="expCodeChk"> Incluir código de cada test
      </label>
      <label id="expSeparateWrap" class="chk-label" title="Genera y descarga un archivo individual por cada test seleccionado">
        <input type="checkbox" id="expSeparateChk"> Informes por separado
      </label>
    </div>

    <span id="expCountTxt" class="exp-count" slot="footer-start"></span>
    <div class="row" slot="footer">
      ${renderButton({ label: 'Cancelar', variant: 'ghost', size: 'sm', dataset: { modalClose: '' } })}
      ${renderButton({ id: 'expConfirmBtn', label: 'Descargar', variant: 'primary', size: 'sm', dataset: { expAction: 'confirm' } })}
    </div>
  `;

  document.body.appendChild(exportModalEl);

  exportChecklist = createChecklist(exportModalEl.querySelector('#expChecklist'), {
    theme: 'light',
    actions: [
      { id: 'current', label: 'Actual', title: 'Seleccionar solo el test activo' },
      { id: 'all', label: 'Todos' },
      { id: 'none', label: 'Ninguno' },
      { id: 'fail', label: 'Fallando' },
      { id: 'attention', label: 'Atención' }
    ],
    onChange: ({ selected }) => {
      exportDlg.multiSet = new Set(selected.map(Number).filter(Number.isInteger));
      renderExportModalBody();
    },
    onAction: ({ actionId, visibleIds }) => {
      const R = state.report.data;
      if (!R) return;
      const visible = visibleIds.map(Number).filter(Number.isInteger);
      if (actionId === 'current') {
        exportDlg.multiSet.clear();
        const curIdx = R.tests[state.ui.testIdx] ? state.ui.testIdx : 0;
        exportDlg.multiSet.add(curIdx);
      } else if (actionId === 'all') {
        visible.forEach(i => exportDlg.multiSet.add(i));
      } else if (actionId === 'none') {
        visible.forEach(i => exportDlg.multiSet.delete(i));
      } else if (actionId === 'fail' || actionId === 'attention') {
        exportDlg.multiSet.clear();
        R.tests.forEach((t, i) => {
          const matches = actionId === 'fail' ? t.failing : testNeedsAttention(t);
          if (matches) exportDlg.multiSet.add(i);
        });
      }
      renderExportModalBody();
    }
  });

  exportModalEl.addEventListener('click', e => {
    const actionBtn = e.target.closest('[data-exp-action]');
    if (actionBtn?.dataset.expAction === 'confirm') {
      const cb = exportDlg.onConfirm;
      const indices = [...exportDlg.multiSet].sort((a, b) => a - b);
      const total = state.report.data?.tests?.length || 0;
      const separateReports = Boolean(exportDlg.separateReports);
      const isAll = !separateReports && total > 0 && indices.length === total;
      const mode = isAll ? 'all' : 'multi';
      const includeCharts = Boolean(exportDlg.includeCharts);
      const includeCode = Boolean(exportDlg.includeCode);
      exportModalEl.close('confirm');
      cb?.({ mode, indices: isAll ? null : indices, includeCharts, includeCode, separateReports });
    }
  });

  exportModalEl.addEventListener('change', e => {
    if (e.target.id === 'expPdfChartsChk') {
      exportDlg.includeCharts = e.target.checked;
      return;
    }
    if (e.target.id === 'expCodeChk') {
      exportDlg.includeCode = e.target.checked;
      return;
    }
    if (e.target.id === 'expSeparateChk') {
      exportDlg.separateReports = e.target.checked;
      renderExportModalBody();
    }
  });

  return exportModalEl;
}

/**
 * Abre el diálogo previo a la descarga para elegir tests y opciones:
 *   - Todos los tests marcados con `separateReports: false` → equivale a informe completo (`mode: 'all'`).
 *   - `separateReports: true` → entrega todos los índices marcados para exportarlos 1 a 1.
 * @param {'pdf'|'md'} format
 * @param {(selection: { mode: 'all'|'multi', indices: number[]|null, includeCharts: boolean, includeCode: boolean, separateReports: boolean }) => void} onConfirm
 */
export function openExportDialog(format, onConfirm) {
  const R = state.report.data;
  if (!R?.tests?.length) return;
  closeMetricsMenu();

  ensureExportModalEl();
  exportDlg.format = format === 'md' ? 'md' : 'pdf';
  exportDlg.multiSet = new Set(R.tests.map((_, i) => i));
  exportDlg.onConfirm = onConfirm;

  renderExportModalBody({ resetItems: true });
  exportModalEl.show();
}

/* ══════════════════════════════════════════════════════════════════════
 * 10 · Modal de adición de nuevo test (solo sobre ACs ya definidos)
 * ══════════════════════════════════════════════════════════════════════ */

let addTestModalEl = null;

const addDlg = {
  acs: [],
  acNum: null,
  itemChoice: 'new',
  titulo: '',
  suffix: '',
  suffixManual: false,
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
  if (String(addDlg.itemChoice || '').startsWith('existing:')) {
    const token = addDlg.itemChoice.slice('existing:'.length);
    const item = available.find(it => it.token === token) || null;
    if (item) {
      return {
        existingAc,
        target: {
          isExisting: true,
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
  }

  const nextInfo = calcularSiguienteSerieAc(existingAc.num, state.report.data, state.md.raw);
  return {
    existingAc,
    target: {
      isExisting: false,
      item: null,
      acNum: existingAc.num,
      id: nextInfo.id,
      labelId: nextInfo.labelId,
      serial: nextInfo.serial,
      serialStr: nextInfo.serialStr,
      letter: '',
      token: nextInfo.serialStr,
      prefix: nextInfo.prefix
    }
  };
}

function populateAddTestItemSelect(ac, preferredChoice = null) {
  if (!addTestModalEl || !ac) return;
  const itemSel = addTestModalEl.querySelector('#addTestItemSelect');
  if (!itemSel) return;

  const available = ac.availableItems || [];
  const nextInfo = calcularSiguienteSerieAc(ac.num, state.report.data, state.md.raw);
  const newOptHtml = `<option value="new">➕ Nuevo [${escapeHtml(nextInfo.serialStr)}] (siguiente disponible)</option>`;

  if (available.length) {
    const existingOptsHtml = available
      .map(it => {
        const desc = it.titulo ? ` — ${it.titulo}` : ' — (sin descripción)';
        return `<option value="existing:${escapeHtml(it.token)}">[${escapeHtml(it.token)}]${escapeHtml(desc)}</option>`;
      })
      .join('');
    itemSel.innerHTML =
      `<optgroup label="Existentes en ${escapeHtml(ac.label)} (sin test)">${existingOptsHtml}</optgroup>` +
      `<optgroup label="Crear nuevo">${newOptHtml}</optgroup>`;
  } else {
    itemSel.innerHTML = newOptHtml;
  }

  const validValues = new Set(['new', ...available.map(it => `existing:${it.token}`)]);
  if (preferredChoice && validValues.has(preferredChoice)) {
    addDlg.itemChoice = preferredChoice;
  } else {
    addDlg.itemChoice = available.length ? `existing:${available[0].token}` : 'new';
  }
  itemSel.value = addDlg.itemChoice;
}

function applyAddTestItemSelection() {
  if (!addTestModalEl) return;
  const { target } = resolveAddTestTarget();
  const titleInp = addTestModalEl.querySelector('#addTestTitle');
  const suffixInp = addTestModalEl.querySelector('#addTestSuffix');

  if (target?.isExisting) {
    addDlg.titulo = target.item?.titulo || '';
    addDlg.suffix = addDlg.titulo ? slugifyTestSuffix(addDlg.titulo) : '';
  } else {
    addDlg.titulo = '';
    addDlg.suffix = '';
  }
  addDlg.suffixManual = false;
  if (titleInp) titleInp.value = addDlg.titulo;
  if (suffixInp) suffixInp.value = addDlg.suffix;
}

function syncAddTestModalUI() {
  if (!addTestModalEl) return;

  const { existingAc, target } = resolveAddTestTarget();
  addDlg.acNum = existingAc ? existingAc.num : null;

  const sel = addTestModalEl.querySelector('#addTestAcSelect');
  const itemSel = addTestModalEl.querySelector('#addTestItemSelect');
  const serialBadge = addTestModalEl.querySelector('#addTestSerialBadge');
  const sigPrefix = addTestModalEl.querySelector('#addTestSigPrefix');
  const sigPreview = addTestModalEl.querySelector('#addTestSigPreview');
  const errBox = addTestModalEl.querySelector('#addTestErr');
  const confirmBtn = addTestModalEl.querySelector('#addTestConfirmBtn');

  if (sel && existingAc) sel.value = String(existingAc.num);
  if (itemSel && target) itemSel.value = target.isExisting ? `existing:${target.token}` : 'new';

  const cleanSuffix = normalizeAddTestSuffix(addDlg.suffix, target?.prefix);
  const fullTestName = target && cleanSuffix ? `${target.prefix}${cleanSuffix}` : '';

  if (serialBadge) serialBadge.textContent = target ? target.labelId : '—';
  if (sigPrefix) sigPrefix.textContent = target ? target.prefix : 'test_';
  if (sigPreview) {
    sigPreview.textContent = fullTestName ? `def ${fullTestName}():` : '';
    sigPreview.classList.toggle('hidden', !fullTestName);
  }

  let errorMsg = '';
  const titulo = addDlg.titulo.trim();
  const rutaImpl = addDlg.rutaImpl.trim();
  if (!existingAc || !target) {
    errorMsg = 'Primero debes definir al menos un criterio de aceptación en la sección "Criterios de Aceptación".';
  } else if (!cleanSuffix || !/^[a-z0-9_]+$/.test(cleanSuffix)) {
    errorMsg = 'Ingresa un nombre válido para el caso de prueba (definirá la firma en el .py).';
  } else if (addDlg.existingNames.has(fullTestName.toLowerCase())) {
    errorMsg = `Ya existe un test con la firma "${fullTestName}".`;
  } else if (!rutaImpl || !rutaImpl.endsWith('.py')) {
    errorMsg = 'No hay un archivo .py válido seleccionado en la barra de rutas del proyecto.';
  }

  if (errBox) {
    const showErr = Boolean(errorMsg) && (!existingAc || Boolean(titulo) || Boolean(addDlg.suffix));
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
    heading: '➕ Añadir nuevo test',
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
          <label for="addTestTitle">Descripción del caso (.md)</label>
          <input type="text" id="addTestTitle" placeholder="Descripción para el criterio en el .md (opcional si el [xxx] ya existe)..." autocomplete="off">
        </div>

        <div class="add-form-field add-form-wide">
          <label for="addTestSuffix">Nombre del caso de prueba (firma en .py)</label>
          <div class="add-sig-wrap">
            <span id="addTestSigPrefix" class="add-sig-prefix">test_ac1_001_</span>
            <input type="text" id="addTestSuffix" placeholder="ej. envio_con_enter" required autocomplete="off" spellcheck="false">
          </div>
          <div id="addTestSigPreview" class="add-path-file hidden"></div>
        </div>
      </div>

      <div id="addTestErr" class="add-form-err hidden"></div>
    </form>

    <div class="row" slot="footer">
      ${renderButton({ label: 'Cancelar', variant: 'ghost', size: 'sm', dataset: { modalClose: '' } })}
      ${renderButton({ id: 'addTestConfirmBtn', label: '➕ Crear test', variant: 'primary', size: 'sm', dataset: { addAction: 'confirm' } })}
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
    const rawTitulo = addDlg.titulo.trim();
    const titulo = rawTitulo || (!target.isExisting ? addDlg.suffix.trim() : '');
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
      titulo,
      testName,
      rutaImpl,
      usMarker,
      fromExistingItem: target.isExisting,
      overwriteTitle: Boolean(rawTitulo)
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
    addDlg.itemChoice = e.target.value || 'new';
    applyAddTestItemSelection();
    syncAddTestModalUI();
  });

  addTestModalEl.querySelector('#addTestTitle').addEventListener('input', e => {
    addDlg.titulo = e.target.value;
    if (!addDlg.suffixManual) {
      addDlg.suffix = slugifyTestSuffix(addDlg.titulo);
      addTestModalEl.querySelector('#addTestSuffix').value = addDlg.suffix;
    }
    syncAddTestModalUI();
  });

  addTestModalEl.querySelector('#addTestSuffix').addEventListener('input', e => {
    addDlg.suffix = e.target.value;
    addDlg.suffixManual = Boolean(e.target.value.trim());
    syncAddTestModalUI();
  });

  return addTestModalEl;
}

/**
 * Abre el modal para añadir un nuevo test al par activo sobre un AC existente
 * (ya sea creando un `[xxx]` nuevo o vinculándolo a un `[xxx]` existente sin test).
 * @param {{ usHint?: string }} opts
 * @param {(spec: object) => void} onConfirm
 */
export function openAddTestDialog({ usHint = '' } = {}, onConfirm) {
  if (!state.pairs.activeKey) return;
  closeMetricsMenu();

  const acs = listarCriteriosAceptacion(state.report.data, state.md.raw);
  if (!acs.length) {
    showToast('Primero define al menos un criterio de aceptación en "Historia de Usuario y Criterios".', 'warn');
    seleccionarTest('story');
    return;
  }

  ensureAddTestModalEl();
  addDlg.acs = acs;
  const preferredAc = [...acs].reverse().find(a => (a.availableItems || []).length > 0) || acs[acs.length - 1];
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
      const pendTxt = pend > 0 ? ` (${pend} sin test)` : '';
      return `<option value="${a.num}">${escapeHtml(a.label)}${summary ? ' — ' + escapeHtml(summary) : ''}${pendTxt}</option>`;
    })
    .join('');

  populateAddTestItemSelect(preferredAc);
  applyAddTestItemSelection();
  syncAddTestModalUI();
  addTestModalEl.show({ focus: addDlg.titulo ? '#addTestSuffix' : '#addTestTitle' });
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
    heading: '➕ Nueva historia de usuario',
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
            <span>N° de Historia</span>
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
            ${renderButton({ id: 'btnPickCsvDir', label: '📂', size: 'sm', title: 'Elegir carpeta', dataset: { storyPick: 'csv' } })}
          </div>
          <div id="createStoryCsvFile" class="add-path-file hidden"></div>
        </div>

        <div class="add-form-field add-form-wide">
          <label for="createStoryMdDir">Carpeta .md</label>
          <div class="add-path-row">
            <input type="text" id="createStoryMdDir" list="createStoryDirsList" placeholder="Raíz del proyecto" autocomplete="off" spellcheck="false">
            ${renderButton({ id: 'btnPickMdDir', label: '📂', size: 'sm', title: 'Elegir carpeta', dataset: { storyPick: 'md' } })}
          </div>
          <div id="createStoryMdFile" class="add-path-file hidden"></div>
        </div>

        <div class="add-form-field add-form-wide">
          <label for="createStoryPyDir">Carpeta .py</label>
          <div class="add-path-row">
            <input type="text" id="createStoryPyDir" list="createStoryDirsList" placeholder="Raíz del proyecto" autocomplete="off" spellcheck="false">
            ${renderButton({ id: 'btnPickPyDir', label: '📂', size: 'sm', title: 'Elegir carpeta', dataset: { storyPick: 'py' } })}
          </div>
          <div id="createStoryPyFile" class="add-path-file hidden"></div>
        </div>
      </div>

      <datalist id="createStoryDirsList"></datalist>

      <div id="createStoryErr" class="add-form-err hidden"></div>
    </form>

    <div class="row" slot="footer">
      ${renderButton({ label: 'Cancelar', variant: 'ghost', size: 'sm', dataset: { modalClose: '' } })}
      ${renderButton({ id: 'createStoryConfirmBtn', label: '➕ Crear historia', variant: 'primary', size: 'sm', dataset: { storyAction: 'confirm' } })}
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
  closeMetricsMenu();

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
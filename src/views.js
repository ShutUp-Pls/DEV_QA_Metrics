// src/views.js — las dos pantallas del análisis: "Resumen" y "Detalle".
//
// CAPA: aplicación (src/). Este módulo dibuja la interfaz y es el único que
// conoce el HTML del documento. Contiene:
//
//   1 · Pestañas              — switch Resumen/Detalle y sus callbacks.
//   2 · Resumen               — KPIs y mapa de calor.
//   3 · Detalle: navegación   — filtro, lista de tests y ir al anterior/siguiente.
//   4 · Detalle: panel        — ficha del test seleccionado (estado, métricas, .md).
//   5 · Detalle: menú        — menú contextual de una métrica (¿aplica? / diagnóstico).
//   6 · Detalle: edición .md — nota, documentación funcional y diagnóstico.
//   7 · Gráficos              — montaje de los canvas de Chart.js.
//
// La tabla del mapa de calor y los KPIs exponen `data-action` en lugar de
// `onclick` inline: las acciones se resuelven por delegación desde app.js, así
// el documento nunca necesita JavaScript embebido ni variables en `window`.
//
// Este módulo NO sabe cómo se dibuja un gráfico ni cómo se mezclan los
// componentes: prepara los datos (dominio) y consume js/app.js.
//
//   src/views.js ──► src/{core,domain,editor}.js, js/app.js

import { CFG, state, $, fmt, rgb, label, escapeHtml, DUP } from './core.js';
import {
  mdInfoDe, descDe, parseMd, upsertNotaEnMd, upsertDocCampoEnMd, normalizeDocDisplay,
  aplicarAlcanceMetricas, metricaOculta, normalizarEntradas,
  editarAjusteMetrica, normalizarAjustes, agruparColumnasPorSeccion,
  listarCriteriosAceptacion, calcularSiguienteSerieAc, slugifyTestSuffix,
  testStatusIcon, testScoreLabel, testNeedsAttention, splitTitleParentheses,
  defaultPyPathForPair, collectKnownPyPaths,
  planificarEstadoDiagnostico, validarAjusteMetrica
} from './domain.js';
import {
  autoLoadCodeForCurrentTest, renderEditorForCurrentTest, renderMdEditorForCurrentTest,
  writeMdToDisk
} from './editor.js';
import {
  renderButton, showToast, copiarAlPortapapeles,
  createLineChart, createBarChart, createEditableLineChart,
  absoluteBands, evolutionBands,
  createSectionedTable, createGroupedColumnsTable
} from '../components/index.js';
import { isProjectRouteConnected } from '../features/index.js';
/* ══════════════════════════════════════════════════════════════════════
 * 1 · Pestañas (controladas desde el selector de tests)
 * ══════════════════════════════════════════════════════════════════════ */

const tabCallbacks = {};

/** Registra un callback que se ejecuta al mostrar una pestaña. */
export function onTabShow(name, fn) {
  (tabCallbacks[name] ||= []).push(fn);
}

export function showTab(n) {
  state.ui.tab = n;
  $('tabResumen').classList.toggle('hidden', n !== 'resumen');
  $('tabDetalle').classList.toggle('hidden', n !== 'detalle');
  const sel = $('codeTestSel');
  if (sel && state.report.data) {
    sel.value = n === 'resumen' ? 'all' : String(state.ui.testIdx);
  }
  syncNavButtons();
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
      expanded: Boolean(desc && state.ui.expandedTests.has(t.name)),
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
    collapseState: state.ui.heatmapTableState,
    onToggleRow: (name, expanded) => {
      if (!name) return;
      if (expanded) state.ui.expandedTests.add(name);
      else state.ui.expandedTests.delete(name);
    },
    onAction: (action, dataset) => {
      if (action === 'open-test') abrirTestEnDetalle(+dataset.idx);
    }
  };
}

/** Dibuja la pantalla de resumen (KPIs agrupados + mapa de calor). */
export function render() {
  const R = state.report.data;
  if (!R) return;
  $('res').classList.remove('hidden');

  const renderKpiCard = ({ v, main, sub, copy }) => {
    const btn = copy
      ? renderButton({
          label: '📋',
          size: 'xs',
          className: 'kpi-copy-btn',
          title: `Copiar hash completo del commit (${copy})`,
          dataset: { action: 'copy-commit', hash: copy }
        })
      : '';
    const subLine = sub ? `<div class="kpi-sub">(${escapeHtml(sub)})</div>` : '';
    return `<div class="kpi">
      <b>${v}${btn}</b>
      <div class="kpi-main">${escapeHtml(main)}</div>
      ${subLine}
    </div>`;
  };

  const kpiGroups = [
    {
      cls: 'kpi-group-qa',
      title: 'Proyecto (QA)',
      items: [
        { v: R.tests.length, main: 'Tests analizados', sub: '' },
        { v: R.failing,      main: 'Tests fallando',   sub: 'último commit' },
        { v: R.skipping,     main: 'Tests omitidos',   sub: 'último commit' },
        { v: R.dupTests,     main: 'Con duplicadas',   sub: `>${CFG.DUP_OK}` }
      ]
    },
    {
      cls: 'kpi-group-dev',
      title: 'Desarrollo',
      items: [
        { v: R.commits.length,                 main: 'Commits',       sub: '' },
        { v: R.last?.hash.slice(0, 7) ?? '-',  main: 'Último commit', sub: '', copy: R.last?.hash }
      ]
    }
  ];

  $('kpis').innerHTML = kpiGroups.map(g => `
    <div class="kpi-group ${g.cls}">
      <div class="kpi-group-title">${escapeHtml(g.title)}</div>
      <div class="kpi-group-items">${g.items.map(renderKpiCard).join('')}</div>
    </div>
  `).join('');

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

let ctxMenuEl = null;
let ctxMetricCol = null;
let detailTableCtrl = null;

onTabShow('resumen', () => closeMetricMenu());
onTabShow('detalle', () => (state.report.data ? renderDetalleTab() : undefined));

/** Cierra los editores abiertos del panel (nota, campo del .md, diagnóstico) y reinicia plegado del test. */
function cerrarEditores() {
  state.ui.noteOpen = false;
  state.ui.docField = null;
  state.ui.diag = null;
  state.ui.chartEditCols.clear();
  state.ui.detailTableState = { sections: {}, inactive: {} };
}

/** Deja el editor sin archivo y lo refleja en la pantalla. */
function limpiarEditor(reason) {
  state.editor.activeKey = null;
  state.editor.range = null;
  state.editor.resolution = { ok: false, reason };
  renderEditorForCurrentTest();
}

/** Selecciona el test más problemático, prepara la lista y pre-carga reporte y código. */
export async function iniciarDetalle() {
  closeMetricMenu();
  if (!state.report.data?.tests.length) return;
  const R = state.report.data;
  const worst = R.tests.reduce(
    (a, t, i) =>
      t.failing
        ? ((a < 0 || !R.tests[a].failing) ? i : a)
        : t.skipping
          ? a
          : ((a < 0 || (!R.tests[a].failing && t.score < R.tests[a].score)) ? i : a),
    -1
  );
  state.ui.testIdx = worst >= 0 ? worst : 0;
  refrescarListaTests(true, false, false);

  if (state.ui.tab !== 'detalle' && R.tests.length) {
    cerrarEditores();
    renderCodeReportPanel();
    await autoLoadCodeForCurrentTest(false);
  }
}

/** Abre un test concreto en el panel de detalle (usado desde el mapa de calor). */
/** Abre un test concreto en el panel de detalle (usado desde el mapa de calor). */
export function abrirTestEnDetalle(idx) {
  if (!state.report.data?.tests[idx]) return;
  state.ui.testIdx = idx;
  showTab('detalle');
}

export function refrescarListaTests(keepCurrent = false, preserveUi = false, renderNow = true) {
  const R = state.report.data;
  if (!R) return;

  const sel = $('codeTestSel');
  if (!R.tests.length) {
    closeMetricMenu();
    sel.innerHTML = '<option value="all">📋 Todos los tests (0)</option>';
    syncNavButtons();
    renderTestScoreBadge();
    if (renderNow && state.ui.tab === 'detalle') {
      $('paneReport').innerHTML = '<p class="note">No hay tests cargados.</p>';
      limpiarEditor('No hay tests cargados.');
      try { drawTestMetricCharts(); } catch (e) { console.error('[charts:test]', e); }
    }
    return;
  }

  sel.innerHTML =
    `<option value="all">📋 Todos los tests (Resumen · ${R.tests.length})</option>` +
    R.tests.map((t, i) => {
      const lbl = t.unexecuted ? 'NUEVO' : (t.skipping ? 'OMIT' : t.score);
      return `<option value="${i}">${testStatusIcon(t)} ${escapeHtml(t.name)} (${lbl})</option>`;
    }).join('');

  if (!keepCurrent || !R.tests[state.ui.testIdx]) {
    state.ui.testIdx = 0;
  }

  sel.value = state.ui.tab === 'resumen' ? 'all' : String(state.ui.testIdx);
  syncNavButtons();
  renderTestScoreBadge();

  if (renderNow && state.ui.tab === 'detalle') return seleccionarTest({ preserveUi });
}

export function syncNavButtons() {
  const total = state.report.data?.tests?.length || 0;
  const isAll = state.ui.tab === 'resumen';
  const hasPair = Boolean(state.pairs.activeKey && isProjectRouteConnected());
  const canDelete = hasPair && !isAll && Boolean(state.report.data?.tests?.[state.ui.testIdx]);

  $('btnPrevTest').disabled = total === 0 || isAll;
  $('btnNextTest').disabled = total === 0 || (!isAll && state.ui.testIdx >= total - 1);
  if ($('btnAddTest')) $('btnAddTest').disabled = !hasPair;
  if ($('btnDeleteTest')) $('btnDeleteTest').disabled = !canDelete;
}

export function moverTest(delta) {
  const total = state.report.data?.tests?.length || 0;
  if (!total) return;
  const curPos = state.ui.tab === 'resumen' ? -1 : state.ui.testIdx;
  const nextPos = curPos + delta;
  if (nextPos < -1 || nextPos >= total) return;
  closeMetricMenu();
  $('codeTestSel').value = nextPos === -1 ? 'all' : String(nextPos);
  return seleccionarTest();
}

export async function seleccionarTest({ preserveUi = false } = {}) {
  const raw = $('codeTestSel').value;
  if (raw === 'all') {
    closeMetricMenu();
    if (state.ui.tab !== 'resumen') {
      showTab('resumen');
    } else {
      syncNavButtons();
      renderTestScoreBadge();
    }
    return;
  }

  const val = +raw;
  if (isNaN(val) || !state.report.data?.tests[val]) return;
  state.ui.testIdx = val;

  if (state.ui.tab !== 'detalle') {
    if (!preserveUi) {
      closeMetricMenu();
      cerrarEditores();
    }
    showTab('detalle');
    return;
  }

  if (!preserveUi) {
    closeMetricMenu();
    cerrarEditores();
    state.mdEditor.diff = false;
  }
  syncNavButtons();
  renderCodeReportPanel({ preserveMdScroll: preserveUi });
  if (!preserveUi) $('paneReport').scrollTop = 0;
  drawTestMetricCharts();
  await autoLoadCodeForCurrentTest(false, { preserveView: preserveUi });
}

export async function renderDetalleTab({ preserveUi = false } = {}) {
  const R = state.report.data;
  if (!R) return;

  if (!$('codeTestSel').options.length || $('codeTestSel').options.length !== R.tests.length + 1) {
    refrescarListaTests(true, preserveUi, false);
  }

  if (!R.tests.length) {
    closeMetricMenu();
    renderTestScoreBadge();
    $('paneReport').innerHTML = '<p class="note">No hay tests cargados.</p>';
    limpiarEditor('No hay tests cargados.');
    renderMdEditorForCurrentTest();
    requestAnimationFrame(() => {
      try { drawTestMetricCharts(); } catch (e) { console.error('[charts:test]', e); }
      try { drawGlobalCharts(); } catch (e) { console.error('[charts:global]', e); }
    });
    return;
  }

  if (!R.tests[state.ui.testIdx]) {
    state.ui.testIdx = 0;
  }
  $('codeTestSel').value = String(state.ui.testIdx);
  if (!preserveUi) {
    closeMetricMenu();
    cerrarEditores();
    state.mdEditor.diff = false;
  }
  syncNavButtons();
  renderCodeReportPanel({ preserveMdScroll: preserveUi });
  if (!preserveUi) $('paneReport').scrollTop = 0;

  const codeLoad = autoLoadCodeForCurrentTest(false, { preserveView: preserveUi });
  requestAnimationFrame(() => {
    try { drawTestMetricCharts(); } catch (e) { console.error('[charts:test]', e); }
    try { drawGlobalCharts(); } catch (e) { console.error('[charts:global]', e); }
  });
  return codeLoad;
}

/* ══════════════════════════════════════════════════════════════════════
 * 4 · Detalle: panel del test seleccionado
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

  if (state.ui.tab === 'resumen') {
    const refTxt = R.refMode === 'promedio' ? 'Promedio' : 'Mediana';
    el.textContent = `Salud global: ${R.global}/100 · ${R.estadoGlobal}`;
    el.title = `Salud global sin tests omitidos (referencia: ${refTxt})`;
    el.style.background = rgb(CFG.COLOR[R.estadoGlobal]);
    el.style.color = '#111827';
    el.classList.remove('hidden');
    return;
  }

  const test = t || R.tests[state.ui.testIdx];
  if (!test) {
    el.textContent = '';
    el.classList.add('hidden');
    return;
  }
  el.textContent = `${test.estado}${(test.skipping || test.unexecuted) ? '' : ` (${test.score}/100)`}`;
  el.title = 'Puntuación del test en el último commit';
  el.style.background = rgb(CFG.COLOR[test.estado]);
  el.style.color = '#111827';
  el.classList.remove('hidden');
}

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
      const isEditingDiag = state.ui.diag === c;

      return {
        id: c,
        inactive: hideBySkip,
        forceVisible: isEditingDiag,
        selected: ctxMetricCol === c,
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
    },
    collapseState: state.ui.detailTableState,
    onToggleSection: () => closeMetricMenu(),
    onToggleInactive: () => closeMetricMenu(),
    onRowClick: (col, evt) => {
      evt.stopPropagation();
      openMetricMenu(col, evt.clientX, evt.clientY);
    },
    onRowContextMenu: (col, evt) => {
      openMetricMenu(col, evt.clientX, evt.clientY);
    },
    onCellEditSave: (col, _colKey, value) => {
      const m = state.report.data?.tests?.[state.ui.testIdx]?.metrics?.[col];
      if (m) actualizarEstadoDiagnostico(col, !m.ignored, value);
    },
    onCellEditCancel: () => cerrarEditorDiagnostico()
  };
}

/** Alterna el panel izquierdo entre la ficha estructurada ('vista') y el editor directo ('md'). */
export function setDocViewMode(mode) {
  const next = mode === 'md' ? 'md' : 'vista';
  state.ui.docViewMode = next;
  closeMetricMenu();

  const isMd = next === 'md';
  $('paneLeft')?.classList.toggle('is-md-mode', isMd);
  $('paneReport')?.classList.toggle('hidden', isMd);
  $('paneMdEditor')?.classList.toggle('hidden', !isMd);

  if (isMd) {
    renderMdEditorForCurrentTest({ jump: true });
  } else {
    renderCodeReportPanel({ skipMdEditor: true });
  }
}

/**
 * Refleja en toda la página los cambios hechos directamente sobre `state.md.raw`
 * desde el editor Markdown sin perturbar el cursor ni el foco del textarea.
 */
export function sincronizarVistaDesdeMd() {
  parseMd(state.md.raw, undefined, { markClean: false });
  if (!state.report.data) return;

  aplicarAlcanceMetricas();
  render();

  const sel = $('codeTestSel');
  if (sel && sel.options.length === state.report.data.tests.length + 1) {
    state.report.data.tests.forEach((t, i) => {
      const opt = sel.options[i + 1];
      if (!opt) return;
      const lbl = t.unexecuted ? 'NUEVO' : (t.skipping ? 'OMIT' : t.score);
      opt.textContent = `${testStatusIcon(t)} ${t.name} (${lbl})`;
    });
  }

  renderCodeReportPanel({ skipMdEditor: true });
  if (state.ui.tab === 'detalle') {
    drawTestMetricCharts();
    drawGlobalCharts();
  }
}

/** Dibuja la ficha del test seleccionado y sincroniza el editor .md si corresponde. */
export function renderCodeReportPanel({
  skipMdEditor = false,
  preserveMdScroll = false,
  preserveMdFocusRange = false
} = {}) {
  const t = state.report.data?.tests?.[state.ui.testIdx];
  renderTestScoreBadge(t || null);

  const subEl = $('repSubtitle');
  const tertEl = $('repTertiary');
  if (!t) {
    if (subEl) {
      subEl.textContent = 'Sin caso vinculado en .md';
      subEl.classList.add('empty');
    }
    if (tertEl) {
      tertEl.textContent = '';
      tertEl.classList.add('hidden');
    }
    if (!skipMdEditor) renderMdEditorForCurrentTest();
    return;
  }

  const md = mdInfoDe(t);
  const dData = md?.data;
  const desc = descDe(t);
  const noteCls = !desc ? 'empty' : t.skipping ? 'skip' : t.failing ? 'fail' : 'pass';
  const { main: mainTitle, tertiary: tertiaryTitle } = splitTitleParentheses(dData?.titulo);
  const docSubtitle = md ? `${md.labelId}${mainTitle ? ': ' + mainTitle : ''}` : '';

  if (subEl) {
    subEl.textContent = docSubtitle || 'Sin caso vinculado en .md';
    subEl.classList.toggle('empty', !docSubtitle);
  }
  if (tertEl) {
    tertEl.textContent = tertiaryTitle;
    tertEl.classList.toggle('hidden', !tertiaryTitle);
  }

  const docItemsHtml = DOC_SECTIONS.map(([key, title]) => {
    const val = dData?.[key] || '';
    const isEditing = state.ui.docField === key;
    return `<div class="doc-item">
      <div class="doc-item-hd">
        <b>${title}</b>
        ${renderButton({
          label: isEditing ? 'Cancelar' : '✏️ Editar',
          variant: isEditing ? 'ghost' : 'default',
          size: 'xs',
          dataset: { action: 'toggle-doc', field: key }
        })}
      </div>
      ${isEditing ? `
        <div class="note-editor">
          <textarea id="docEditArea" placeholder="Escribe los puntos de ${title} (una línea por viñeta)...">${escapeHtml(val)}</textarea>
          <div class="row" style="margin-top:.45rem">
            ${renderButton({
              id: 'btnSaveDoc',
              label: '💾 Guardar',
              variant: 'primary',
              size: 'xs',
              dataset: { action: 'save-doc', field: key }
            })}
          </div>
        </div>` : `<div class="doc-item-body${val ? '' : ' empty'}">${val ? escapeHtml(val) : 'No especificado'}</div>`}
    </div>`;
  }).join('');

  detailTableCtrl?.destroy();
  detailTableCtrl = null;

  $('paneReport').innerHTML = `
    <div class="doc-grid">${docItemsHtml}</div>

    ${t.unexecuted
      ? `<div class="note-box pass"><b>🆕 Test sin ejecuciones en el CSV:</b> todavía no tiene métricas registradas. Completa su documentación/código y ejecútalo desde la Consola pytest para registrar sus resultados.</div>`
      : t.absent
        ? `<div class="note-box skip"><b>⚠ Ausente en el último commit:</b> este test no figura en el último commit del CSV; las métricas corresponden a su última ejecución registrada.</div>`
        : ''}

    ${t.failing ? `<div class="rep-err"><b>❌ Fallando (${escapeHtml(t.errRatio)} repeticiones)</b>${t.errMsg ? `<pre>${escapeHtml(t.errMsg)}</pre>` : '<div>Sin mensaje de error en CSV.</div>'}</div>` : ''}

    <div class="rep-sec">
      <div class="rep-sec-hd">
        <span>📊 Métricas del último commit</span>
        <span class="note-inline">Clic en una fila para opciones</span>
      </div>
      <div class="rep-sec-bd compact">
        <qa-table id="metricsTableMount" theme="light" variant="sectioned" density="compact"></qa-table>
      </div>
    </div>

    <div class="rep-sec">
      <div class="rep-sec-hd">
        <span>📝 Nota (.md)</span>
        ${renderButton({
          label: state.ui.noteOpen ? 'Cancelar' : '✏️ Editar',
          variant: state.ui.noteOpen ? 'ghost' : 'default',
          size: 'xs',
          dataset: { action: 'toggle-note' }
        })}
      </div>
      <div class="rep-sec-bd">
        ${state.ui.noteOpen ? `
          <div class="note-editor">
            <textarea id="noteEditArea" placeholder="Escribe la nota del caso de prueba (se guarda en ##### Notas: dentro del .md)...">${escapeHtml(desc)}</textarea>
            <div class="row" style="margin-top:.45rem">
              ${renderButton({
                id: 'btnSaveNote',
                label: '💾 Guardar',
                variant: 'primary',
                size: 'xs',
                dataset: { action: 'save-note' }
              })}
            </div>
          </div>` : `<div class="note-box ${noteCls}">${desc ? escapeHtml(desc) : 'Sin descripción registrada en el .md.'}</div>`}
      </div>
    </div>
  `;

  detailTableCtrl = createSectionedTable($('metricsTableMount'), metricsTableSpec(t, state.report.data));

  if (!skipMdEditor) {
    renderMdEditorForCurrentTest({
      jump: !preserveMdScroll && state.ui.docViewMode === 'md',
      preserveScroll: preserveMdScroll,
      preserveFocusRange: preserveMdFocusRange
    });
  }
}

/* ══════════════════════════════════════════════════════════════════════
 * 5 · Detalle: menú contextual de una métrica
 * ══════════════════════════════════════════════════════════════════════ */

/** Texto de origen automático/manual: visible únicamente en el menú contextual. */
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

function ensureMetricMenuEl() {
  if (ctxMenuEl) return ctxMenuEl;
  ctxMenuEl = document.createElement('div');
  ctxMenuEl.id = 'metricCtxMenu';
  ctxMenuEl.className = 'metric-ctx-menu hidden';
  ctxMenuEl.setAttribute('role', 'menu');
  document.body.appendChild(ctxMenuEl);

  ctxMenuEl.addEventListener('change', async e => {
    if (e.target.id !== 'ctxAplicaChk' || !ctxMetricCol) return;
    const chk = e.target;
    const col = ctxMetricCol;
    const aplica = chk.checked;
    const t = state.report.data?.tests?.[state.ui.testIdx];
    const m = t?.metrics?.[col];
    if (!m) return;

    let texto = '';
    if (state.ui.diag === col && detailTableCtrl?.hasActiveEditor()) {
      texto = detailTableCtrl.getActiveEditorValue();
    } else if (aplica) {
      texto = m.ignoredAuto ? (m.diag || '') : (m.ignored ? m.ignoredReason : m.diag);
    } else {
      texto = m.autoCandidate ? '' : (m.ignored ? m.ignoredReason : m.diag);
    }

    chk.disabled = true;
    const ok = await actualizarEstadoDiagnostico(col, aplica, texto);
    if (!ok) chk.checked = !aplica;
    if (ctxMetricCol === col) {
      chk.disabled = false;
      const fresh = state.report.data?.tests?.[state.ui.testIdx]?.metrics?.[col];
      const subEl = ctxMenuEl.querySelector('.ctx-sub');
      if (subEl && fresh) {
        const subTxt = metricCtxSubText(fresh);
        subEl.textContent = subTxt;
        subEl.classList.toggle('hidden', !subTxt);
      }
    }
  });

  ctxMenuEl.addEventListener('click', e => {
    const btn = e.target.closest('[data-ctx-action="edit-diag"]');
    if (!btn || !ctxMetricCol) return;
    const col = ctxMetricCol;
    closeMetricMenu();
    abrirEditorDiagnostico(col);
  });

  return ctxMenuEl;
}

function openMetricMenu(col, clientX, clientY) {
  const t = state.report.data?.tests?.[state.ui.testIdx];
  const m = t?.metrics?.[col];
  if (!m) return;

  const menu = ensureMetricMenuEl();
  ctxMetricCol = col;
  detailTableCtrl?.setSelectedRow(col);

  const aplica = !m.ignored;
  const subTxt = metricCtxSubText(m);

  menu.innerHTML = `
    <div class="ctx-head">
      <div>${escapeHtml(label(col))}</div>
      <div class="ctx-sub${subTxt ? '' : ' hidden'}">${escapeHtml(subTxt)}</div>
    </div>
    <label class="ctx-item ctx-check">
      <input type="checkbox" id="ctxAplicaChk"${aplica ? ' checked' : ''}>
      <span>¿Aplica?</span>
    </label>
    <div class="ctx-sep"></div>
    <button type="button" class="ctx-item ctx-btn" data-ctx-action="edit-diag">✏️ Editar diagnóstico</button>
  `;

  menu.classList.remove('hidden');
  menu.style.left = '0px';
  menu.style.top = '0px';

  const rect = menu.getBoundingClientRect();
  const pad = 8;
  const left = Math.max(pad, Math.min(clientX, window.innerWidth - rect.width - pad));
  const top = Math.max(pad, Math.min(clientY, window.innerHeight - rect.height - pad));
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
}

export function closeMetricMenu() {
  if (!ctxMetricCol && (!ctxMenuEl || ctxMenuEl.classList.contains('hidden'))) return;
  ctxMetricCol = null;
  ctxMenuEl?.classList.add('hidden');
  detailTableCtrl?.setSelectedRow(null);
}

/* ══════════════════════════════════════════════════════════════════════
 * 6 · Detalle: edición del .md (nota, documentación y diagnóstico)
 * ══════════════════════════════════════════════════════════════════════ */

function abrirEditorDiagnostico(col) {
  state.ui.diag = col;
  state.ui.noteOpen = false;
  state.ui.docField = null;
  renderCodeReportPanel();
  detailTableCtrl?.focusActiveEditor();
}

function cerrarEditorDiagnostico() {
  state.ui.diag = null;
  renderCodeReportPanel();
}

export function toggleEditNote() {
  closeMetricMenu();
  state.ui.noteOpen = !state.ui.noteOpen;
  if (state.ui.noteOpen) { state.ui.docField = null; state.ui.diag = null; }
  renderCodeReportPanel();
  if (state.ui.noteOpen) $('noteEditArea')?.focus();
}

export function toggleEditDocField(campo) {
  closeMetricMenu();
  state.ui.docField = state.ui.docField === campo ? null : campo;
  if (state.ui.docField) { state.ui.noteOpen = false; state.ui.diag = null; }
  renderCodeReportPanel();
  if (state.ui.docField) $('docEditArea')?.focus();
}

export async function guardarNotaEnInforme() {
  const t = state.report.data.tests[state.ui.testIdx];
  const ta = $('noteEditArea');
  const info = mdInfoDe(t);
  if (!info) return showToast('El test no tiene ID tipo ACx_yyy en su nombre.', 'warn');

  const btn = $('btnSaveNote');
  if (btn) btn.disabled = true;

  const { id, labelId } = info;
  const newDesc = ta.value.trim();
  const doc = (state.md.docs[id] ||= {});
  doc.descripcion = newDesc;
  doc.hasNotasBlock = true;

  state.md.raw = upsertNotaEnMd(state.md.raw, {
    labelId,
    titulo: doc.titulo || t.name,
    testName: t.name,
    nota: newDesc
  });

  state.md.dirty = true;
  state.ui.noteOpen = false;
  render();
  await guardarMdActualizado();
}

export async function guardarDocCampoEnInforme(campo) {
  const t = state.report.data.tests[state.ui.testIdx];
  const ta = $('docEditArea');
  const info = mdInfoDe(t);
  if (!info) return showToast('El test no tiene ID tipo ACx_yyy en su nombre.', 'warn');

  const btn = $('btnSaveDoc');
  if (btn) btn.disabled = true;

  const { id, labelId } = info;
  const rawVal = ta.value;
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
  state.ui.docField = null;
  state.ui.diag = null;
  render();
  await guardarMdActualizado();
}

/**
 * Sincroniza en el .md la aplicabilidad y el diagnóstico de una métrica,
 * respetando la detección automática de métricas de BD:
 *   - Si `aplica` es true:
 *       · si coincide con una regla automática → escribe `!col` en sección 5.
 *       · si no → quita `col` de sección 5.
 *       · escribe el texto (si existe) en sección 6 (Diagnóstico).
 *   - Si `aplica` es false:
 *       · si coincide con una regla automática y no hay motivo personalizado → quita `col`
 *         de sección 5 para que rija la detección automática sin ensuciar el .md.
 *       · en caso contrario → escribe `col[: motivo]` en sección 5.
 *       · quita `col` de sección 6.
 */
export async function actualizarEstadoDiagnostico(col, aplica, texto = '') {
  const R = state.report.data;
  const t = R?.tests?.[state.ui.testIdx];
  const res = t ? planificarEstadoDiagnostico(t, R.cols, col, aplica, texto) : null;
  if (!res) {
    showToast('El test no tiene ID tipo ACx_yyy en su nombre.', 'warn');
    return false;
  }

  detailTableCtrl?.setEditorBusy(true);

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

  state.ui.diag = null;
  if (!cambio) {
    renderCodeReportPanel();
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
  state.ui.chartEditCols.delete(col);
  const info = mdInfoDe(t);

  // Fallback en memoria si el test no tiene ID tipo ACx_yyy
  if (!info) {
    const key = `${t.name}::${col}`;
    if (cleanParams) {
      state.ui.sessionAjustes.set(key, { ...cleanParams, reason: cleanReason });
      showToast('Ajuste aplicado en sesión (el test no tiene ID ACx_yyy para guardar en .md).', 'warn');
    } else {
      state.ui.sessionAjustes.delete(key);
      showToast('Parámetros restablecidos al valor por defecto.', 'ok');
    }
    aplicarAlcanceMetricas();
    render();
    refrescarListaTests(true, true);
    drawGlobalCharts();
    return true;
  }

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

/** Escribe el .md actualizado en disco (restaurando estructura protegida si fue borrada). */
export async function guardarMdActualizado({ skipIntegrity = false, silentToast = false } = {}) {
  const res = await writeMdToDisk({ skipIntegrity });

  if (res.createdNow && res.pair) {
    const statusEl = $('pairStatus');
    if (statusEl) {
      statusEl.textContent = '✔ CSV + MD cargados';
      statusEl.className = 'pill pill-ok';
    }
    const opt = $('pairSelect')?.querySelector(`option[value="${CSS.escape(res.pair.key)}"]`);
    if (opt) {
      const sub = res.pair.folder ? ` [${res.pair.folder}]` : '';
      opt.textContent = `${res.pair.label} (CSV + MD)${sub}`;
    }
  }

  if (res.restored) {
    render();
    if (state.ui.tab === 'detalle') {
      drawTestMetricCharts();
      drawGlobalCharts();
    }
  }

  renderCodeReportPanel({ preserveMdScroll: !res.restored, preserveMdFocusRange: !res.restored });

  if (silentToast) return;
  if (res.ok) {
    showToast(
      res.restored
        ? `🛡 Estructura mínima y metadatos protegidos restaurados en ${res.fileName}`
        : `✔ Guardado en ${res.fileName}`,
      res.restored ? 'warn' : 'ok'
    );
  } else if (res.error) {
    showToast(`No se pudo escribir directo (${res.error}), copia descargada: ${res.fileName}`, 'warn');
  } else {
    showToast(`Copia descargada: ${res.fileName}`, 'warn');
  }
}

/* ══════════════════════════════════════════════════════════════════════
 * 7 · Detalle: cableado del panel (delegación de acciones)
 * ══════════════════════════════════════════════════════════════════════ */

/** Registra los escuchas del panel de detalle. */
export function initDetalle() {
  const pane = $('paneReport');

  pane.addEventListener('click', e => {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    const field = btn.dataset.field;
    switch (btn.dataset.action) {
      case 'toggle-note': toggleEditNote(); return;
      case 'save-note':   guardarNotaEnInforme(); return;
      case 'toggle-doc':  toggleEditDocField(field); return;
      case 'save-doc':    guardarDocCampoEnInforme(field); return;
    }
  });

  // Cerrar menú al hacer clic fuera, presionar Esc, hacer scroll o redimensionar
  document.addEventListener('click', e => {
    if (!ctxMetricCol) return;
    if (ctxMenuEl?.contains(e.target)) return;
    closeMetricMenu();
  });
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && ctxMetricCol) closeMetricMenu();
  });
  pane.addEventListener('scroll', () => closeMetricMenu());
  window.addEventListener('resize', () => closeMetricMenu());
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
  if (!state.report.data || state.ui.tab !== 'detalle' || !window.Chart) return;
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
  const t = state.report.data.tests[state.ui.testIdx], grid = $('gridM');
  grid.innerHTML = '';
  if (!t) {
    $('grafTestName').textContent = 'Sin test seleccionado';
    grid.innerHTML = '<p class="note">No hay tests disponibles.</p>';
    return;
  }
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
      mode: state.ui.chartEditCols.has(c) ? 'edit' : 'chart',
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
        if (nextMode === 'edit') state.ui.chartEditCols.add(c);
        else state.ui.chartEditCols.delete(c);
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

const exportDlg = {
  open: false,
  format: 'pdf',
  multiSet: new Set(),
  search: '',
  includeCharts: false,
  includeCode: false,
  separateReports: false,
  onConfirm: null
};

function filteredExportIndices() {
  const R = state.report.data;
  if (!R) return [];
  const q = exportDlg.search.trim().toLowerCase();
  const out = [];
  R.tests.forEach((t, idx) => {
    if (!q) { out.push(idx); return; }
    const md = mdInfoDe(t);
    const hay = `${t.name} ${md?.labelId || ''} ${md?.data?.titulo || ''}`.toLowerCase();
    if (hay.includes(q)) out.push(idx);
  });
  return out;
}

function closeExportDialog() {
  if (!exportDlg.open) return;
  exportDlg.open = false;
  exportDlg.onConfirm = null;
  exportModalEl?.classList.add('hidden');
}

function renderExportModalBody() {
  const R = state.report.data;
  if (!R || !exportModalEl) return;

  const isPdf = exportDlg.format === 'pdf';
  const fmtLbl = isPdf ? 'PDF' : 'MD';
  exportModalEl.querySelector('#expDlgTitle').textContent =
    isPdf ? 'Descargar informe PDF' : 'Descargar informe Markdown';

  const chartsRow = exportModalEl.querySelector('#expPdfChartsWrap');
  const chartsChk = exportModalEl.querySelector('#expPdfChartsChk');
  const codeChk = exportModalEl.querySelector('#expCodeChk');
  const separateChk = exportModalEl.querySelector('#expSeparateChk');
  chartsRow.classList.toggle('hidden', !isPdf);
  if (chartsChk) chartsChk.checked = Boolean(exportDlg.includeCharts);
  if (codeChk) codeChk.checked = Boolean(exportDlg.includeCode);
  if (separateChk) separateChk.checked = Boolean(exportDlg.separateReports);

  const searchInp = exportModalEl.querySelector('#expSearchInput');
  const listEl = exportModalEl.querySelector('#expTestList');
  const countEl = exportModalEl.querySelector('#expCountTxt');
  const confirmBtn = exportModalEl.querySelector('#expConfirmBtn');

  if (searchInp && searchInp.value !== exportDlg.search) {
    searchInp.value = exportDlg.search;
  }

  const visible = filteredExportIndices();
  if (!visible.length) {
    listEl.innerHTML = '<div class="exp-empty">No hay tests que coincidan con la búsqueda.</div>';
  } else {
    listEl.innerHTML = visible.map(idx => {
      const t = R.tests[idx];
      const checked = exportDlg.multiSet.has(idx);
      const scoreTxt = testScoreLabel(t, { withDenominator: true });
      const bg = rgb(CFG.COLOR[t.estado]);
      return `<label class="exp-test-item${checked ? ' is-selected' : ''}">
        <input type="checkbox" name="expTestChoice" value="${idx}"${checked ? ' checked' : ''}>
        <span class="exp-test-icon">${testStatusIcon(t)}</span>
        <span class="exp-test-name" title="${escapeHtml(t.name)}">${escapeHtml(t.name)}</span>
        <span class="pill exp-test-pill" style="background:${bg};color:#111827">${escapeHtml(scoreTxt)}</span>
      </label>`;
    }).join('');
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

  exportModalEl = document.createElement('div');
  exportModalEl.id = 'exportModal';
  exportModalEl.className = 'exp-backdrop hidden';
  exportModalEl.setAttribute('role', 'dialog');
  exportModalEl.setAttribute('aria-modal', 'true');
  exportModalEl.setAttribute('aria-labelledby', 'expDlgTitle');

  exportModalEl.innerHTML = `
    <div class="exp-dialog card">
      <div class="exp-head">
        <h3 id="expDlgTitle" class="exp-title">Descargar informe</h3>
        ${renderButton({ label: '✕', variant: 'ghost', size: 'xs', title: 'Cerrar (Esc)', dataset: { expAction: 'close' } })}
      </div>

      <div class="exp-body">
        <div class="exp-lbl">Selecciona los tests a incluir en el informe</div>

        <div id="expPickBox" class="exp-pick">
          <div class="exp-toolbar">
            <input type="text" id="expSearchInput" class="exp-search" placeholder="Buscar por nombre o AC (ej. ac1_001)...">
            <div class="row">
              ${renderButton({ label: 'Actual', size: 'xs', title: 'Seleccionar solo el test activo', dataset: { expQuick: 'current' } })}
              ${renderButton({ label: 'Todos', size: 'xs', dataset: { expQuick: 'all' } })}
              ${renderButton({ label: 'Ninguno', size: 'xs', dataset: { expQuick: 'none' } })}
              ${renderButton({ label: 'Fallando', size: 'xs', dataset: { expQuick: 'fail' } })}
              ${renderButton({ label: 'Atención', size: 'xs', dataset: { expQuick: 'attention' } })}
            </div>
          </div>
          <div id="expTestList" class="exp-test-list"></div>
        </div>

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
      </div>

      <div class="exp-foot">
        <span id="expCountTxt" class="exp-count"></span>
        <div class="row ml-auto">
          ${renderButton({ label: 'Cancelar', variant: 'ghost', size: 'sm', dataset: { expAction: 'close' } })}
          ${renderButton({ id: 'expConfirmBtn', label: 'Descargar', variant: 'primary', size: 'sm', dataset: { expAction: 'confirm' } })}
        </div>
      </div>
    </div>
  `;

  document.body.appendChild(exportModalEl);

  exportModalEl.addEventListener('click', e => {
    if (e.target === exportModalEl) {
      closeExportDialog();
      return;
    }

    const actionBtn = e.target.closest('[data-exp-action]');
    if (actionBtn) {
      if (actionBtn.dataset.expAction === 'close') {
        closeExportDialog();
      } else if (actionBtn.dataset.expAction === 'confirm') {
        const cb = exportDlg.onConfirm;
        const indices = [...exportDlg.multiSet].sort((a, b) => a - b);
        const total = state.report.data?.tests?.length || 0;
        const separateReports = Boolean(exportDlg.separateReports);
        const isAll = !separateReports && total > 0 && indices.length === total;
        const mode = isAll ? 'all' : 'multi';
        const includeCharts = Boolean(exportDlg.includeCharts);
        const includeCode = Boolean(exportDlg.includeCode);
        closeExportDialog();
        cb?.({ mode, indices: isAll ? null : indices, includeCharts, includeCode, separateReports });
      }
      return;
    }

    const quickBtn = e.target.closest('[data-exp-quick]');
    if (quickBtn && state.report.data) {
      const visible = filteredExportIndices();
      const kind = quickBtn.dataset.expQuick;
      if (kind === 'current') {
        exportDlg.multiSet.clear();
        const curIdx = state.report.data.tests[state.ui.testIdx] ? state.ui.testIdx : 0;
        exportDlg.multiSet.add(curIdx);
      } else if (kind === 'all') {
        visible.forEach(i => exportDlg.multiSet.add(i));
      } else if (kind === 'none') {
        visible.forEach(i => exportDlg.multiSet.delete(i));
      } else if (kind === 'fail' || kind === 'attention') {
        exportDlg.multiSet.clear();
        state.report.data.tests.forEach((t, i) => {
          const matches = kind === 'fail' ? t.failing : testNeedsAttention(t);
          if (matches) exportDlg.multiSet.add(i);
        });
      }
      renderExportModalBody();
    }
  });

  exportModalEl.addEventListener('input', e => {
    if (e.target.id === 'expSearchInput') {
      exportDlg.search = e.target.value;
      renderExportModalBody();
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
      return;
    }
    if (e.target.name !== 'expTestChoice') return;
    const idx = Number(e.target.value);
    if (!Number.isInteger(idx)) return;
    if (e.target.checked) exportDlg.multiSet.add(idx);
    else exportDlg.multiSet.delete(idx);
    renderExportModalBody();
  });

  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && exportDlg.open) {
      e.preventDefault();
      closeExportDialog();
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
  closeMetricMenu();

  ensureExportModalEl();
  exportDlg.open = true;
  exportDlg.format = format === 'md' ? 'md' : 'pdf';
  exportDlg.search = '';
  exportDlg.multiSet = new Set(R.tests.map((_, i) => i));
  exportDlg.onConfirm = onConfirm;

  renderExportModalBody();
  exportModalEl.classList.remove('hidden');
  requestAnimationFrame(() => exportModalEl.querySelector('#expConfirmBtn')?.focus());
}

/* ══════════════════════════════════════════════════════════════════════
 * 10 · Modal de adición de nuevo test (AC existente o nuevo + serie auto)
 * ══════════════════════════════════════════════════════════════════════ */

let addTestModalEl = null;

const addDlg = {
  open: false,
  acs: [],
  acNum: 1,
  isNewAc: false,
  acTitle: '',
  titulo: '',
  suffix: '',
  suffixManual: false,
  rutaImpl: '',
  usMarker: '',
  existingPaths: [],
  existingNames: new Set(),
  onConfirm: null
};

function closeAddTestDialog() {
  if (!addDlg.open) return;
  addDlg.open = false;
  addDlg.onConfirm = null;
  addTestModalEl?.classList.add('hidden');
}

function syncAddTestModalUI() {
  if (!addTestModalEl) return;

  const acNum = Math.max(1, parseInt(addDlg.acNum, 10) || 1);
  const existingAc = addDlg.acs.find(a => a.num === acNum) || null;
  addDlg.isNewAc = !existingAc;

  const nextInfo = calcularSiguienteSerieAc(acNum, state.report.data, state.md.raw);
  const cleanSuffix = addDlg.suffix
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '');
  const fullTestName = cleanSuffix ? `${nextInfo.prefix}${cleanSuffix}` : '';

  const sel = addTestModalEl.querySelector('#addTestAcSelect');
  const numInp = addTestModalEl.querySelector('#addTestAcNum');
  const acTitleWrap = addTestModalEl.querySelector('#addTestAcTitleWrap');
  const acTitleInp = addTestModalEl.querySelector('#addTestAcTitle');
  const acStatePill = addTestModalEl.querySelector('#addTestAcStatePill');
  const serialBadge = addTestModalEl.querySelector('#addTestSerialBadge');
  const sigPrefix = addTestModalEl.querySelector('#addTestSigPrefix');
  const prevBox = addTestModalEl.querySelector('#addTestPreview');
  const errBox = addTestModalEl.querySelector('#addTestErr');
  const confirmBtn = addTestModalEl.querySelector('#addTestConfirmBtn');

  if (sel) sel.value = existingAc ? String(acNum) : '__new__';
  if (numInp && document.activeElement !== numInp) numInp.value = String(acNum);

  acTitleWrap?.classList.toggle('hidden', !addDlg.isNewAc);
  if (acStatePill) {
    acStatePill.textContent = existingAc
      ? `Existente${existingAc.title ? ': ' + existingAc.title : ''}`
      : 'Nuevo AC';
    acStatePill.className = `pill ${existingAc ? 'pill-ok' : 'pill-info'}`;
  }
  if (acTitleInp && document.activeElement !== acTitleInp && existingAc) {
    acTitleInp.value = '';
  }

  if (serialBadge) serialBadge.textContent = nextInfo.labelId;
  if (sigPrefix) sigPrefix.textContent = nextInfo.prefix;

  let errorMsg = '';
  const titulo = addDlg.titulo.trim();
  const rutaImpl = addDlg.rutaImpl.trim();
  if (!titulo) {
    errorMsg = 'Ingresa un título descriptivo para el caso de prueba.';
  } else if (!cleanSuffix || !/^[a-z0-9_]+$/.test(cleanSuffix)) {
    errorMsg = 'Ingresa un sufijo válido para la firma (solo letras, números y guion bajo).';
  } else if (addDlg.existingNames.has(fullTestName.toLowerCase())) {
    errorMsg = `Ya existe un test con la firma "${fullTestName}".`;
  } else if (!rutaImpl || !rutaImpl.endsWith('.py')) {
    errorMsg = 'Indica una ruta de archivo .py válida (ej. tests/test_us01.py).';
  }

  if (prevBox) {
    const acDesc = existingAc
      ? `${existingAc.label}${existingAc.title ? ': ' + existingAc.title : ''}`
      : `AC${acNum}${addDlg.acTitle.trim() ? ': ' + addDlg.acTitle.trim() : ''} (se creará en .md)`;
    prevBox.innerHTML = `
      <div><b>Criterio:</b> ${escapeHtml(acDesc)} · <b>ID asignado:</b> <code>${escapeHtml(nextInfo.labelId)}</code></div>
      <div><b>Firma Python:</b> <code>${escapeHtml(fullTestName || nextInfo.prefix + '...')}</code></div>
      <div><b>Archivo .py:</b> <code>${escapeHtml(rutaImpl || '—')}</code>${addDlg.usMarker.trim() ? ` · <b>Marker:</b> <code>@pytest.mark.${escapeHtml(addDlg.usMarker.trim())}</code>` : ''}</div>
      <div class="add-form-hint">Estos datos y la plantilla mínima del test quedan protegidos al guardar el .md y el .py.</div>
    `;
  }

  if (errBox) {
    const showErr = Boolean(errorMsg) && (Boolean(titulo) || Boolean(addDlg.suffix));
    errBox.textContent = showErr ? errorMsg : '';
    errBox.classList.toggle('hidden', !showErr);
  }
  if (confirmBtn) confirmBtn.disabled = Boolean(errorMsg);
}

function ensureAddTestModalEl() {
  if (addTestModalEl) return addTestModalEl;

  addTestModalEl = document.createElement('div');
  addTestModalEl.id = 'addTestModal';
  addTestModalEl.className = 'exp-backdrop hidden';
  addTestModalEl.setAttribute('role', 'dialog');
  addTestModalEl.setAttribute('aria-modal', 'true');
  addTestModalEl.setAttribute('aria-labelledby', 'addTestDlgTitle');

  addTestModalEl.innerHTML = `
    <div class="exp-dialog card">
      <div class="exp-head">
        <h3 id="addTestDlgTitle" class="exp-title">➕ Añadir nuevo test</h3>
        ${renderButton({ label: '✕', variant: 'ghost', size: 'xs', title: 'Cerrar (Esc)', dataset: { addAction: 'close' } })}
      </div>

      <form id="addTestForm" class="exp-body" novalidate>
        <div class="add-form-grid">
          <div class="add-form-field">
            <label for="addTestAcSelect">Criterio de aceptación</label>
            <select id="addTestAcSelect"></select>
          </div>

          <div class="add-form-field">
            <label for="addTestAcNum">
              <span>N° de AC</span>
              <span id="addTestAcStatePill" class="pill pill-info">Nuevo AC</span>
            </label>
            <input type="number" id="addTestAcNum" min="1" step="1" required>
          </div>

          <div id="addTestAcTitleWrap" class="add-form-field add-form-wide hidden">
            <label for="addTestAcTitle">Título del nuevo criterio de aceptación (opcional)</label>
            <input type="text" id="addTestAcTitle" placeholder="ej: Validación de permisos en sala">
          </div>

          <div class="add-form-field add-form-wide">
            <label for="addTestTitle">
              <span>Título del caso de prueba</span>
              <span id="addTestSerialBadge" class="pill pill-tag ml-auto">AC1-001</span>
            </label>
            <input type="text" id="addTestTitle" placeholder="ej: Rechazar grabación sin permisos (Caso Borde)" required autocomplete="off">
          </div>

          <div class="add-form-field add-form-wide">
            <label for="addTestSuffix">Nombre en la firma del test (serie automática)</label>
            <div class="add-sig-wrap">
              <span id="addTestSigPrefix" class="add-sig-prefix">test_ac1_001_</span>
              <input type="text" id="addTestSuffix" placeholder="rechazar_grabacion_sin_permisos" required autocomplete="off" spellcheck="false">
            </div>
            <div class="add-form-hint">Se genera automáticamente desde el título; puedes ajustarlo en formato <code>snake_case</code>.</div>
          </div>

          <div class="add-form-field">
            <label for="addTestPyPath">Archivo .py de implementación</label>
            <input type="text" id="addTestPyPath" list="addTestPyPathsList" placeholder="ej: tests/test_us01.py" required autocomplete="off" spellcheck="false">
            <datalist id="addTestPyPathsList"></datalist>
          </div>

          <div class="add-form-field">
            <label for="addTestUsMarker">Marker pytest (opcional)</label>
            <input type="text" id="addTestUsMarker" placeholder="ej: us01" autocomplete="off" spellcheck="false">
          </div>
        </div>

        <div id="addTestPreview" class="add-preview-box"></div>
        <div id="addTestErr" class="add-form-err hidden"></div>
      </form>

      <div class="exp-foot">
        <span class="exp-count">Se añadirá plantilla mínima en .md y .py</span>
        <div class="row ml-auto">
          ${renderButton({ label: 'Cancelar', variant: 'ghost', size: 'sm', dataset: { addAction: 'close' } })}
          ${renderButton({ id: 'addTestConfirmBtn', label: '➕ Crear test', variant: 'primary', size: 'sm', dataset: { addAction: 'confirm' } })}
        </div>
      </div>
    </div>
  `;

  document.body.appendChild(addTestModalEl);

  const submitDialog = () => {
    const acNum = Math.max(1, parseInt(addDlg.acNum, 10) || 1);
    const nextInfo = calcularSiguienteSerieAc(acNum, state.report.data, state.md.raw);
    const cleanSuffix = addDlg.suffix
      .toLowerCase()
      .replace(/[^a-z0-9_]+/g, '_')
      .replace(/^_+|_+$/g, '');
    const testName = `${nextInfo.prefix}${cleanSuffix}`;
    const titulo = addDlg.titulo.trim();
    const rutaImpl = addDlg.rutaImpl.trim().replace(/\\/g, '/').replace(/^\.\//, '');
    const usMarker = addDlg.usMarker.trim().replace(/^@pytest\.mark\./i, '');

    if (!titulo || !cleanSuffix || !rutaImpl.endsWith('.py') || addDlg.existingNames.has(testName.toLowerCase())) {
      syncAddTestModalUI();
      return;
    }

    const cb = addDlg.onConfirm;
    const payload = {
      id: nextInfo.id,
      labelId: nextInfo.labelId,
      acNum,
      serial: nextInfo.serial,
      isNewAc: addDlg.isNewAc,
      acTitle: addDlg.isNewAc ? addDlg.acTitle.trim() : '',
      titulo,
      testName,
      rutaImpl,
      usMarker
    };
    closeAddTestDialog();
    cb?.(payload);
  };

  addTestModalEl.addEventListener('click', e => {
    if (e.target === addTestModalEl) return closeAddTestDialog();
    const btn = e.target.closest('[data-add-action]');
    if (!btn) return;
    if (btn.dataset.addAction === 'close') closeAddTestDialog();
    else if (btn.dataset.addAction === 'confirm') submitDialog();
  });

  addTestModalEl.querySelector('#addTestForm').addEventListener('submit', e => {
    e.preventDefault();
    submitDialog();
  });

  addTestModalEl.querySelector('#addTestAcSelect').addEventListener('change', e => {
    const val = e.target.value;
    if (val === '__new__') {
      const maxNum = addDlg.acs.reduce((m, a) => Math.max(m, a.num), 0);
      addDlg.acNum = maxNum + 1;
      addDlg.acTitle = '';
      addTestModalEl.querySelector('#addTestAcNum').value = String(addDlg.acNum);
      addTestModalEl.querySelector('#addTestAcTitle').value = '';
    } else {
      addDlg.acNum = Number(val) || 1;
      addTestModalEl.querySelector('#addTestAcNum').value = String(addDlg.acNum);
    }
    syncAddTestModalUI();
  });

  addTestModalEl.querySelector('#addTestAcNum').addEventListener('input', e => {
    addDlg.acNum = Math.max(1, parseInt(e.target.value, 10) || 1);
    syncAddTestModalUI();
  });

  addTestModalEl.querySelector('#addTestAcTitle').addEventListener('input', e => {
    addDlg.acTitle = e.target.value;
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

  addTestModalEl.querySelector('#addTestPyPath').addEventListener('input', e => {
    addDlg.rutaImpl = e.target.value;
    syncAddTestModalUI();
  });

  addTestModalEl.querySelector('#addTestUsMarker').addEventListener('input', e => {
    addDlg.usMarker = e.target.value;
    syncAddTestModalUI();
  });

  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && addDlg.open) {
      e.preventDefault();
      closeAddTestDialog();
    }
  });

  return addTestModalEl;
}

/**
 * Abre el modal para añadir un nuevo test al par activo (en un AC existente o nuevo).
 * @param {{ usHint?: string }} opts
 * @param {(spec: object) => void} onConfirm
 */
export function openAddTestDialog({ usHint = '' } = {}, onConfirm) {
  if (!state.pairs.activeKey) return;
  closeMetricMenu();

  ensureAddTestModalEl();
  addDlg.open = true;
  addDlg.acs = listarCriteriosAceptacion(state.report.data, state.md.raw);
  addDlg.acNum = addDlg.acs.length ? addDlg.acs[addDlg.acs.length - 1].num : 1;
  addDlg.acTitle = '';
  addDlg.titulo = '';
  addDlg.suffix = '';
  addDlg.suffixManual = false;
  addDlg.rutaImpl = defaultPyPathForPair();
  addDlg.usMarker = usHint || '';
  addDlg.existingPaths = collectKnownPyPaths();
  addDlg.existingNames = new Set([
    ...(state.report.data?.tests || []).map(t => t.name.replace(/\[.*\]$/, '').toLowerCase()),
    ...[...state.registry.tests.values()].map(s => String(s.testName || '').toLowerCase())
  ]);
  addDlg.onConfirm = onConfirm;

  const sel = addTestModalEl.querySelector('#addTestAcSelect');
  sel.innerHTML =
    addDlg.acs.map(a => `<option value="${a.num}">${escapeHtml(a.label)}${a.title ? ' — ' + escapeHtml(a.title) : ''}</option>`).join('') +
    `<option value="__new__">➕ Nuevo criterio de aceptación...</option>`;

  addTestModalEl.querySelector('#addTestAcNum').value = String(addDlg.acNum);
  addTestModalEl.querySelector('#addTestAcTitle').value = '';
  addTestModalEl.querySelector('#addTestTitle').value = '';
  addTestModalEl.querySelector('#addTestSuffix').value = '';
  addTestModalEl.querySelector('#addTestPyPath').value = addDlg.rutaImpl;
  addTestModalEl.querySelector('#addTestUsMarker').value = addDlg.usMarker;
  addTestModalEl.querySelector('#addTestPyPathsList').innerHTML = addDlg.existingPaths
    .map(p => `<option value="${escapeHtml(p)}"></option>`)
    .join('');

  syncAddTestModalUI();
  addTestModalEl.classList.remove('hidden');
  requestAnimationFrame(() => addTestModalEl.querySelector('#addTestTitle')?.focus());
}
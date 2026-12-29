// En src/app.js — bloque de imports y variables de módulo completo
import {
  state, analyze, recalcularPuntuaciones, parseMd, extraerRutaDocumentoMd,
  mdInfoDe, paresValidos, inferUsMarker, resumirHistoriaSinActivar, estadoHistoriaSinActivar, medicionDe,
  informeHistoriaSinActivar, documentacionDeInforme, describirMetodologia,
  upsertDocCampoEnMd, observacionesQaDe, verificarEtiquetas, setEtiquetaSistema, reemplazarEtiquetaSistema, marcaSkipPorEtiquetasDe,
  testScoreLabel, resetMd, resetRegistry,
  syncRegistryFromState, registerTestInRegistry, unregisterTestFromRegistry,
  unregisterAcFromRegistry, acNumDeTest, acNumDeDoc, aplicarAlcanceMetricas,
  addTestCaseToMd, removeTestCaseFromMd, removeAcFromMd, removeAcTestIndexFromMd, removeTestFromCsvText,
  asegurarIntegridadMd, detectarEliminacionesEnMd, restaurarEliminacionesCanceladasEnMd, limpiarSubitemsHuerfanosEnMd
} from './domain.js';
import {
  render, showTab, initDetailTabs, enMedicion, abrirTestEnDetalle, resetDetalleUiState,
  refrescarListaTests, seleccionarTest, drawGlobalCharts, redibujarGraficos,
  destroyAllCharts, openAddTestDialog, openCreateStoryDialog,
  sincronizarVistaDesdeMd, guardarMdActualizado, notificarMdGuardado,
  guardarDocCampoEnInforme, anadirCriterioEnInforme,
  guardarNotaEnInforme, renderCodeReportPanel,
  metricChartSpec, globalChartSpec, projectChartSpec
} from './views.js';
import {
  initWorkspace, resetWorkspace, flushWorkspaceMdSync,
  getWorkspaceScroll, restoreWorkspaceScroll, hasUnsavedWorkspaceChanges,
  autoLoadCodeForCurrentTest, reloadCleanEditorFiles,
  collectTestsCode, addTestToPyFile, removeTestFromPyFile,
  asegurarIntegridadPy, detectarEliminacionesEnPy, restaurarEliminacionesCanceladasEnPy,
  writePyContentToDisk, setTestSkipInPy
} from './workspace.js';
import { initMedicion } from './medicion.js';
import {
  initShell, abrirVista, listarVistas, ponerEstadoVista, apartarLado
} from './shell.js';
import {
  $, createSegmentedSwitch, createSelector, showToast
} from '../components/index.js';
import {
  CFG, setCFG, loadConfig,
  CSV_FORMAT,
  createProjectRoute,
  isProjectRouteConnected,
  getProjectDirHandle,
  getProjectPairs,
  resolveProjectRoute,
  ensureCsvIntegrity,
  createRunner,
  createReport,
  createAdmin,
  createRepoMap,
  ensurePermission,
  locatePythonTest,
  verifyTestStepsInPython,
  QA_OBS_COLUMN,
  prioridadQaInfo
} from '../features/index.js';

const TEXT_CSV_COLS = new Set([
  'git_version', 'fecha_ejecucion', 'nombre_caso_prueba', 'resultado_final',
  'mensaje_error', 'ruta_completa', 'modulo_archivo', 'marcadores', QA_OBS_COLUMN
]);
const csvDynamicTyping = col => !TEXT_CSV_COLS.has(col);

let projectRouteCtrl = null;
let runnerCtrl = null;
let refModeSwitch = null;
let adminCtrl = null;
let mapaCtrl = null;

/** Fase de la consola → [tono del punto, frase completa, texto breve del selector de vistas]. */
const RUNNER_INDICATOR = {
  idle: ['idle', 'Consola sin ejecuciones', 'sin ejecuciones'],
  running: ['run', 'Ejecución en curso', 'en curso'],
  done: ['ok', 'Última ejecución terminada', 'terminada'],
  error: ['err', 'Última ejecución terminada con error', 'con error']
};

/** Estado de la consola en el selector de vistas: nada ejecutado, en curso o terminado. */
function syncRunnerIndicator({ phase = 'idle', exitCode = null } = {}) {
  const [tone, title, breve] = RUNNER_INDICATOR[phase] || RUNNER_INDICATOR.idle;
  const detail = (phase === 'error' && exitCode != null) ? ` (código ${exitCode})` : '';
  ponerEstadoVista('consola', tone, title + detail, { breve });
}

/** Muestra la lista de tests, la salud y la referencia (en el panel lateral de la vista del proyecto). */
function setTopTestsTabEnabled(enabled) {
  $('panelTestControls')?.classList.toggle('hidden', !enabled);
  // Sin historia activa aún se puede descargar el informe del proyecto si hay otras historias
  const hayInforme = enabled || paresValidos(state.pairs.map).length > 0;
  $('btnDescargar').disabled = !hayInforme;
}

/* ══════════════════════════════════════════════════════════════════════
 * 1 · Datos del par activo: carga y recarga
 * ══════════════════════════════════════════════════════════════════════ */

function parseCsvAsync(csvText) {
  return new Promise((resolve, reject) => {
    Papa.parse(csvText, {
      header: true,
      dynamicTyping: csvDynamicTyping,
      skipEmptyLines: true,
      complete: r => resolve(r),
      error: err => reject(err)
    });
  });
}

/**
 * Verificación de etiquetas del sistema tras cargar o generar un .csv: evalúa solo las etiquetas
 * que no están escritas en cada caso, guarda en el .md las que correspondan y vuelve a aplicarlas.
 */
async function verificarEtiquetasDelInforme() {
  const R = state.report.data;
  if (!R || !state.md.raw || state.md.dirty || !isProjectRouteConnected()) return 0;

  try {
    const n = verificarEtiquetas(R);
    if (!n) return 0;
    state.md.dirty = true;
    aplicarAlcanceMetricas();
    await guardarMdActualizado({ silentToast: true });
    if (state.md.dirty) return 0;

    render();
    refrescarListaTests(true, true);
    drawGlobalCharts();
    renderCodeReportPanel({ skipMdEditor: true, preserveMdScroll: true, preserveMdFocusRange: true });
    showToast(`Etiquetas añadidas en ${n} ${n === 1 ? 'test' : 'tests'} tras verificar`, 'ok');
    return n;
  } catch (e) {
    showToast('No se pudieron verificar las etiquetas: ' + e.message, 'warn');
    return 0;
  }
}

/**
 * Recarga CSV, MD y archivos limpios del editor desde disco sin reiniciar
 * pestañas, filtros, test seleccionado, filas expandidas, scroll ni consola.
 */
async function actualizarDatosSinReiniciar() {
  const dirHandle = getProjectDirHandle();
  if (!dirHandle && !state.pairs.activeKey) {
    return showToast('Primero selecciona la carpeta del proyecto.', 'warn');
  }

  projectRouteCtrl?.setRefreshing(true);
  mediciones.clear();

  const prevPairKey = state.pairs.activeKey;

  try {
    if (dirHandle && projectRouteCtrl) {
      const scan = await projectRouteCtrl.rescanFiles({ preserveActiveKey: prevPairKey });
      const freshMap = new Map(scan.pairs.map(p => [p.key, p]));
      const validPairs = paresValidos(freshMap);

      if (!validPairs.length) {
        throw new Error('No se encontraron historias con archivos .csv o .md válidos en la carpeta conectada.');
      }

      state.pairs.map = freshMap;
      state.pairs.activeKey = freshMap.has(scan.activeStoryKey)
        ? scan.activeStoryKey
        : (freshMap.has(prevPairKey) ? prevPairKey : validPairs[0].key);
    }

    const pair = state.pairs.map.get(state.pairs.activeKey);
    if (!pair || (!pair.csvHandle && !pair.mdHandle)) {
      throw new Error('La historia activa no tiene un archivo .csv ni .md válido.');
    }

    if (!state.md.dirty) {
      resetMd(pair);
      if (pair.mdHandle) {
        const mdFile = await pair.mdHandle.getFile();
        parseMd(await mdFile.text(), mdFile.name);
      }
    }

    const newReport = await analizarParCsv(pair);
    // La selección se toma ahora y no al empezar: durante la lectura se puede haber elegido otro test
    const prevSpecialIdx = state.ui.tab === 'detalle' && state.ui.testIdx < 0 ? state.ui.testIdx : null;
    const prevTestName = prevSpecialIdx !== null ? null : (state.report.data?.tests?.[state.ui.testIdx]?.name || null);
    const prevScroll = getWorkspaceScroll();
    state.report.data = newReport;
    syncRegistryFromState(state.report.data, { usMarker: inferUsMarker() });
    $('err').textContent = '';

    const validNames = new Set(newReport.tests.map(t => t.name));
    $('heat')?.pruneExpandedRows(validNames);

    if (prevSpecialIdx !== null) {
      state.ui.testIdx = prevSpecialIdx;
    } else if (!newReport.tests.length) {
      state.ui.testIdx = -1;
    } else {
      const sameIdx = prevTestName ? newReport.tests.findIndex(t => t.name === prevTestName) : -1;
      if (sameIdx >= 0) state.ui.testIdx = sameIdx;
      else if (state.ui.testIdx < 0 || state.ui.testIdx >= newReport.tests.length) state.ui.testIdx = 0;
    }

    await reloadCleanEditorFiles();
    destroyAllCharts();
    render();

    await refrescarListaTests(true, true);
    if (state.ui.tab === 'detalle') {
      drawGlobalCharts();
      requestAnimationFrame(() => restoreWorkspaceScroll(prevScroll));
    }

    await verificarEtiquetasDelInforme();
    syncRunner(false);
    showToast('Datos actualizados', 'ok');
  } catch (e) {
    $('err').textContent = 'Error al actualizar datos: ' + e.message;
    showToast('Error al actualizar: ' + e.message, 'err');
  } finally {
    projectRouteCtrl?.setRefreshing(false);
  }
}

/* ══════════════════════════════════════════════════════════════════════
 * 2 · Proyecto: historias detectadas por formato
 * ══════════════════════════════════════════════════════════════════════ */

/** Carga las historias ya detectadas por la feature project-route. */
async function cargarParesDetectados(pairs = getProjectPairs(), preferredKey = '') {
  $('err').textContent = '';
  mediciones.clear();
  state.pairs.map.clear();
  for (const p of (pairs || [])) {
    state.pairs.map.set(p.key, p);
  }

  const validPairs = paresValidos(state.pairs.map);

  if (!validPairs.length) {
    state.pairs.activeKey = '';
    state.report.data = null;
    resetMd();
    resetRegistry();
    resetDetalleUiState({ resetTab: true });
    resetWorkspace({ clearFiles: true });
    destroyAllCharts();
    setTopTestsTabEnabled(false);
    $('res').classList.add('hidden');
    $('err').textContent = 'No se encontraron historias con archivos .csv o .md con formato QA válido en la carpeta seleccionada.';
    syncRunner(true);
    return;
  }

  const targetKey = (preferredKey && state.pairs.map.has(preferredKey))
    ? preferredKey
    : validPairs[0].key;
  await cargarParActivo(targetKey);
  showToast(`Carpeta cargada: ${validPairs.length} historia(s) detectada(s).`, 'ok');
}

/** Lee el CSV de la historia (si existe); si está en blanco devuelve informe sin filas. */
async function analizarParCsv(pair) {
  if (!pair?.csvHandle) {
    return analyze([]);
  }

  let csvText = await (await pair.csvHandle.getFile()).text();
  if (!csvText.replace(/^\uFEFF/, '').trim()) {
    return analyze([]);
  }
  const check = ensureCsvIntegrity(csvText);
  if (check.restored) {
    csvText = check.content;
    if (await ensurePermission(pair.csvHandle, true)) {
      const w = await pair.csvHandle.createWritable();
      await w.write(csvText);
      await w.close();
      showToast(`Plantilla mínima restaurada en ${pair.csvName} (${check.reason})`, 'warn');
    }
  }

  const parsed = await parseCsvAsync(csvText);
  const fields = (parsed.meta?.fields || []).map(f => f.trim().toLowerCase());
  if (!CSV_FORMAT.matchesSchema(fields)) {
    throw new Error('El CSV no coincide con el esquema de conftest.py (19 columnas, más qa_observacion opcional).');
  }
  return analyze(parsed.data);
}

/* ══════════════════════════════════════════════════════════════════════
 * 3 · Ciclo de vida de conexión del proyecto y cambio de historia/archivos
 * ══════════════════════════════════════════════════════════════════════ */

async function cargarParActivo(key, { preserveView = false, forceReloadMd = true } = {}) {
  const pair = state.pairs.map.get(key);
  if (!pair) return;

  const prevTab = state.ui.tab;
  const prevSpecialIdx = (preserveView && prevTab === 'detalle' && state.ui.testIdx < 0)
    ? state.ui.testIdx
    : null;
  const prevTestName = (preserveView && prevSpecialIdx === null)
    ? (state.report.data?.tests?.[state.ui.testIdx]?.name || null)
    : null;
  const prevScroll = preserveView ? getWorkspaceScroll() : null;

  // La que deja de ser la activa pudo cambiar mientras lo era
  mediciones.delete(state.pairs.activeKey);
  state.pairs.activeKey = key;

  if (!pair.csvHandle && !pair.mdHandle) {
    state.report.data = null;
    resetMd(pair);
    resetRegistry();
    resetDetalleUiState({ resetTab: true });
    resetWorkspace({ clearFiles: true });
    destroyAllCharts();
    setTopTestsTabEnabled(false);
    $('res').classList.add('hidden');
    $('err').textContent = 'La historia seleccionada no tiene un archivo .csv ni .md válido.';
    syncRunner(true);
    return;
  }

  try {
    if (!preserveView) {
      resetDetalleUiState({ resetTab: true });
      resetRegistry();
      resetWorkspace({ clearFiles: true });
    }

    if (forceReloadMd || !state.md.dirty) {
      resetMd(pair);
      if (pair.mdHandle) {
        const mdFile = await pair.mdHandle.getFile();
        parseMd(await mdFile.text(), mdFile.name);
      }
    }

    const report = await analizarParCsv(pair);
    state.report.data = report;
    syncRegistryFromState(state.report.data, { usMarker: inferUsMarker() });
    $('err').textContent = '';

    if (preserveView) {
      const validNames = new Set(report.tests.map(t => t.name));
      $('heat')?.pruneExpandedRows(validNames);
      if (prevSpecialIdx !== null) {
        state.ui.testIdx = prevSpecialIdx;
      } else if (!report.tests.length) {
        state.ui.testIdx = -1;
      } else {
        const sameIdx = prevTestName ? report.tests.findIndex(t => t.name === prevTestName) : -1;
        state.ui.testIdx = sameIdx >= 0
          ? sameIdx
          : (state.ui.testIdx >= 0 && state.ui.testIdx < report.tests.length ? state.ui.testIdx : 0);
      }
    } else {
      state.ui.testIdx = report.tests.length ? 0 : -1;
      $('heat')?.resetViewState();
    }

    destroyAllCharts();
    setTopTestsTabEnabled(true);
    render();
    refrescarListaTests(preserveView, preserveView, false);

    if (preserveView) {
      showTab(prevTab);
      if (prevTab === 'detalle' && prevScroll) {
        requestAnimationFrame(() => restoreWorkspaceScroll(prevScroll));
      }
    } else {
      showTab(report.tests.length && !enMedicion() ? 'resumen' : 'detalle');
    }

    await verificarEtiquetasDelInforme();
    syncRunner(true);
  } catch (e) {
    state.report.data = null;
    destroyAllCharts();
    setTopTestsTabEnabled(false);
    $('res').classList.add('hidden');
    $('err').textContent = 'Error al cargar la historia: ' + e.message;
    showToast('Error al cargar historia: ' + e.message, 'err');
  }
}

async function alConectarProyecto(detail = {}) {
  await cargarParesDetectados(detail.pairs || getProjectPairs(), detail.activeStoryKey || '');
}

function alDesconectarProyecto() {
  state.pairs.map.clear();
  state.pairs.activeKey = '';
  state.report.data = null;
  resetMd();
  resetRegistry();
  resetDetalleUiState({ resetTab: true });
  resetWorkspace({ clearFiles: true });
  destroyAllCharts();
  setTopTestsTabEnabled(false);
  $('res').classList.add('hidden');
  $('err').textContent = '';
  syncRunner(true);
}

async function alCambiarHistoria(detail = {}) {
  if (!detail?.key || !detail?.story) return;
  flushWorkspaceMdSync();
  state.pairs.map.set(detail.key, detail.story);
  await cargarParActivo(detail.key, { preserveView: false, forceReloadMd: true });
}

async function alCambiarArchivoHistoria(detail = {}) {
  const story = detail?.story;
  if (!story?.key) return;
  flushWorkspaceMdSync();
  state.pairs.map.set(story.key, story);

  if (detail.ext === 'py') {
    syncRegistryFromState(state.report.data, { usMarker: inferUsMarker() });
    if (state.ui.tab === 'detalle' && state.report.data) {
      if (state.ui.testIdx >= 0) await autoLoadCodeForCurrentTest(true);
      else renderCodeReportPanel({ skipMdEditor: true });
    }
    return;
  }

  await cargarParActivo(story.key, { preserveView: true, forceReloadMd: detail.ext === 'md' });
}

/** Crea una nueva Historia de Usuario (.csv en blanco + .md plantilla + .py derivado) y la selecciona como activa. */
async function crearNuevaHistoria(spec) {
  if (!projectRouteCtrl || !spec?.ok) return;
  try {
    const res = await projectRouteCtrl.createStoryFiles({
      csvRelPath: spec.csvRelPath,
      csvContent: spec.csvContent,
      mdRelPath: spec.mdRelPath,
      mdContent: spec.mdContent,
      pyRelPath: spec.pyRelPath,
      pyContent: spec.pyContent
    });
    if (!res.ok) {
      showToast(res.error || 'No se pudo crear la historia de usuario.', 'err');
      return;
    }

    state.pairs.map = new Map((res.scan?.pairs || []).map(p => [p.key, p]));
    if (res.story?.key) {
      await cargarParActivo(res.story.key, { preserveView: false, forceReloadMd: true });
    }
    showToast(
      `Historia «${spec.usCode}: ${spec.cleanName}» creada (${spec.csvRelPath}, ${spec.mdRelPath} y ${spec.pyRelPath})`,
      'ok'
    );
  } catch (e) {
    $('err').textContent = 'Error al crear historia: ' + e.message;
    showToast('Error al crear historia: ' + e.message, 'err');
  }
}

/** Elimina los archivos exclusivos de la historia seleccionada (.md, .csv, .py) tras confirmar. */
async function eliminarHistoriaSeleccionada({ key, story, toDelete = [], shared = [] } = {}) {
  if (!projectRouteCtrl || !story || !toDelete.length) return;

  const listDel = toDelete.map(f => `• .${f.ext}: ${f.path}`).join('\n');
  const listShared = shared.length
    ? `\n\nSe conservarán (compartidos con otra historia):\n${shared.map(f => `• .${f.ext}: ${f.path}`).join('\n')}`
    : '';

  const confirmado = confirm(
    `¿Eliminar por completo la historia "${story.label}"?\n\n` +
    `Se borrarán de disco los siguientes archivos:\n${listDel}${listShared}`
  );
  if (!confirmado) return;

  try {
    flushWorkspaceMdSync();
    const res = await projectRouteCtrl.deleteStoryFiles(
      key,
      toDelete.map(f => f.path)
    );

    const freshMap = new Map((res.scan?.pairs || []).map(p => [p.key, p]));
    state.pairs.map = freshMap;

    if (res.nextStory?.key && freshMap.has(res.nextStory.key)) {
      await cargarParActivo(res.nextStory.key, { preserveView: false, forceReloadMd: true });
    } else {
      state.pairs.activeKey = '';
      state.report.data = null;
      resetMd();
      resetRegistry();
      resetDetalleUiState({ resetTab: true });
      resetWorkspace({ clearFiles: true });
      destroyAllCharts();
      setTopTestsTabEnabled(false);
      $('res').classList.add('hidden');
      $('err').textContent = '';
      syncRunner(true);
    }

    if (res.failed?.length) {
      showToast(
        `Eliminados ${res.deleted.length} archivo(s); no se pudo eliminar: ${res.failed.map(f => f.path).join(', ')}`,
        'warn'
      );
    } else {
      showToast(`Historia «${story.label}» eliminada (${res.deleted.join(', ')})`, 'ok');
    }
  } catch (e) {
    $('err').textContent = 'Error al eliminar historia: ' + e.message;
    showToast('Error al eliminar historia: ' + e.message, 'err');
  }
}

/* ══════════════════════════════════════════════════════════════════════
 * 3b · Alta y baja completa de tests (.md, .csv y .py)
 * ══════════════════════════════════════════════════════════════════════ */

/** Añade un nuevo test creando su plantilla mínima en .md y .py y registrándolo como protegido. */
async function anadirNuevoTest(spec) {
  const pair = state.pairs.map.get(state.pairs.activeKey);
  if (!pair) return showToast('No hay una historia activa.', 'warn');

  try {
    // 1) Registrar metadatos protegidos en memoria
    const registered = registerTestInRegistry(spec);

    // 2) Insertar caso con plantilla mínima en .md y guardar a disco
    state.md.raw = addTestCaseToMd(
      state.md.raw,
      {
        ...registered,
        serialStr: spec.serialStr || '',
        letter: spec.letter || '',
        token: spec.token || '',
        titulo: spec.titulo ?? registered.titulo,
        fromExistingItem: Boolean(spec.fromExistingItem)
      },
      {
        globalRuta: state.md.ruta || state.registry.ruta || registered.rutaImpl,
        usTitle: state.md.usTitle || state.registry.usTitle || pair.label,
        storyFields: state.md.storyFields || state.registry.storyFields,
        overwriteTitle: Boolean(spec.overwriteTitle)
      }
    );
    parseMd(state.md.raw, undefined, { markClean: false });
    state.md.dirty = true;
    await guardarMdActualizado({ silentToast: true });

    // 3) Añadir plantilla mínima del test al archivo .py
    const pyRes = await addTestToPyFile(registered);
    if (!pyRes.ok) {
      showToast(`Test añadido al .md, pero falló el .py: ${pyRes.error}`, 'warn');
    }

    // 4) Reconstruir informe (sin tocar el CSV) y abrir el nuevo test en Detalle
    const newReport = await analizarParCsv(pair);
    state.report.data = newReport;
    syncRegistryFromState(state.report.data, { usMarker: registered.usMarker || inferUsMarker() });

    const newIdx = newReport.tests.findIndex(t => t.name === registered.testName);
    if (newIdx >= 0) state.ui.testIdx = newIdx;

    destroyAllCharts();
    render();
    refrescarListaTests(true, false, false);
    showTab('detalle');
    syncRunner(false);

    showToast(
      `Test «${registered.testName}» añadido (${registered.labelId} en .md y ${pyRes.path || registered.rutaImpl})`,
      'ok'
    );
  } catch (e) {
    $('err').textContent = 'Error al añadir test: ' + e.message;
    showToast('Error al añadir test: ' + e.message, 'err');
  }
}

function confirmarEliminacionTest(t, pair, explicitLabelId = '') {
  if (!t) return false;
  const info = mdInfoDe(t);
  const labelId = explicitLabelId || info?.labelId || '';
  const labelTxt = labelId ? `[${labelId}] ` : '';
  return confirm(
    `¿Eliminar por completo el test ${labelTxt}"${t.name}"?\n\n` +
    `Se borrará toda referencia en:\n` +
    `• Documentación (.md): ${pair?.mdName || state.md.fileName || '(sin .md)'}\n` +
    `• Métricas (.csv): ${pair?.csvName || '(sin .csv)'}\n` +
    `• Código (.py): ${pair?.pyStatus === 'ok' && pair?.pyPath ? pair.pyPath : '(sin .py)'}\n\n` +
    `Esta acción guarda los cambios en disco.`
  );
}

function confirmarEliminacionCriterio(acNum, R) {
  const linkedTests = (R?.tests || []).filter(t => acNumDeTest(t) === acNum);
  const linkedDocs = Object.entries(state.md.docs || {}).filter(([id, doc]) => acNumDeDoc(id, doc) === acNum);
  const linkedReg = [...state.registry.tests.entries()]
    .filter(([id, spec]) => spec.acNum === acNum || acNumDeDoc(id) === acNum);

  const listedNames = [...new Set([
    ...linkedTests.map(t => t.name),
    ...linkedDocs.map(([id, doc]) => doc?.firmaImpl || id.toUpperCase().replace('_', '-')),
    ...linkedReg.map(([id, spec]) => spec?.testName || spec?.labelId || id.toUpperCase().replace('_', '-'))
  ])];

  const confirmMsg = listedNames.length
    ? `¿Eliminar el criterio de aceptación AC${acNum} junto con sus ${listedNames.length} ${listedNames.length === 1 ? 'test asociado' : 'tests asociados'}?\n\n` +
      `Se borrarán por completo de .md, .csv y .py:\n` +
      listedNames.map(n => `• ${n}`).join('\n') +
      `\n\nEsta acción guarda los cambios en disco.`
    : `¿Eliminar el criterio de aceptación AC${acNum} de la historia?`;

  return confirm(confirmMsg);
}

function confirmarEliminacionSubcampoAc(acNum, token, R) {
  const itemId = `ac${acNum}_${token}`;
  const labelId = `AC${acNum}-${token}`;
  const linkedTests = (R?.tests || []).filter(t => mdInfoDe(t)?.id === itemId);
  const linkedDoc = state.md.docs?.[itemId] || null;
  const linkedReg = state.registry.tests.get(itemId) || null;
  const listedNames = [...new Set([
    ...linkedTests.map(t => t.name),
    ...(linkedDoc ? [linkedDoc.firmaImpl || labelId] : []),
    ...(linkedReg ? [linkedReg.testName || linkedReg.labelId || labelId] : [])
  ])];

  const confirmMsg = listedNames.length
    ? `¿Eliminar [${token}] de AC${acNum} junto con su caso de prueba asociado?\n\n` +
      `Se borrará por completo de .md, .csv y .py:\n` +
      listedNames.map(n => `• ${n}`).join('\n') +
      `\n\nEsta acción guarda los cambios en disco.`
    : `¿Eliminar el campo [${token}] del criterio AC${acNum}?`;

  return confirm(confirmMsg);
}

/** Guarda la prioridad (campo Etiqueta QA) y la observación QA del test activo en su caso de prueba del .md. */
async function guardarObservacionQa({ priority = '', comment = '' } = {}) {
  const t = state.report.data?.tests?.[state.ui.testIdx];
  const info = t ? mdInfoDe(t) : null;
  if (!t || !info) {
    showToast('El test no tiene ID tipo ACx_yyy en su nombre: no se puede registrar en el .md.', 'warn');
    return false;
  }

  const cleanComment = String(comment || '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map(l => l.trim())
    .filter(Boolean)
    .join('\n');
  const etiqueta = priority ? prioridadQaInfo(priority).value : '';
  const doc = (state.md.docs[info.id] ||= {});
  const base = { labelId: info.labelId, titulo: doc.titulo || t.name, testName: t.name };

  let raw = upsertDocCampoEnMd(state.md.raw, { ...base, campo: 'etiqueta', valor: etiqueta, removeIfEmpty: !etiqueta });
  raw = upsertDocCampoEnMd(raw, { ...base, campo: 'observacion', valor: cleanComment, removeIfEmpty: !cleanComment });
  state.md.raw = raw;
  doc.etiqueta = etiqueta;
  doc.observacion = cleanComment;
  aplicarAlcanceMetricas();
  state.md.dirty = true;

  render();
  refrescarListaTests(true, true);
  drawGlobalCharts();
  await guardarMdActualizado({ silentToast: true });
  if (state.md.dirty) return false;

  renderCodeReportPanel({ skipMdEditor: true, preserveMdScroll: true, preserveMdFocusRange: true });
  return true;
}

/**
 * Cambia una etiqueta del sistema (sección 8 del caso) del test activo:
 * 'on' la afirma, 'off' la niega con `!` (la herramienta no la verifica ni la aplica) y '' la quita.
 */
async function guardarEtiquetaSistema({ id = '', estado = '' } = {}) {
  const t = state.report.data?.tests?.[state.ui.testIdx];
  if (!t || !mdInfoDe(t)?.data) {
    showToast('El test no tiene caso en el .md: no se pueden escribir sus etiquetas.', 'warn');
    return false;
  }
  const wasSkip = marcaSkipPorEtiquetasDe(t);
  if (!setEtiquetaSistema(t, id, estado)) return true;
  const wantSkip = marcaSkipPorEtiquetasDe(t);
  aplicarAlcanceMetricas();
  state.md.dirty = true;

  render();
  refrescarListaTests(true, true);
  drawGlobalCharts();
  await guardarMdActualizado({ silentToast: true });
  if (state.md.dirty) return false;

  // Una etiqueta con `marca_skip` (como omitido) añade o retira @pytest.mark.skip en el código del test
  if (wantSkip !== wasSkip) {
    const res = await setTestSkipInPy(t, wantSkip);
    if (!res.ok) {
      showToast(`No se pudo ${wantSkip ? 'añadir' : 'quitar'} la marca skip en el .py: ${res.error}`, 'err');
    } else if (!res.found) {
      showToast('No se encontró la función del test en el .py: la etiqueta quedó solo en el .md.', 'warn');
    } else if (res.changed) {
      showToast(wantSkip ? 'Marca @pytest.mark.skip añadida al código del test.' : 'Marca skip retirada del código del test.', 'ok');
    }
  }
  syncRunner();
  renderCodeReportPanel({ skipMdEditor: true, preserveMdScroll: true, preserveMdFocusRange: true });
  return true;
}

/**
 * Agrega, edita o quita un ajuste de salud (`<metrica>:sum_N` / `<metrica>:res_N`) en la sección 8 del caso
 * del test activo. `prev` es el ajuste que se edita ('' para agregar) y `next` el nuevo ('' o estado '' lo quita).
 */
async function guardarAjusteSalud({ prev = '', next = '', estado = '' } = {}) {
  const t = state.report.data?.tests?.[state.ui.testIdx];
  if (!t || !mdInfoDe(t)?.data) {
    showToast('El test no tiene caso en el .md: no se pueden escribir sus ajustes de salud.', 'warn');
    return false;
  }
  if (!reemplazarEtiquetaSistema(t, prev, next, estado)) return true;
  aplicarAlcanceMetricas();
  state.md.dirty = true;

  render();
  refrescarListaTests(true, true);
  drawGlobalCharts();
  await guardarMdActualizado({ silentToast: true });
  if (state.md.dirty) return false;
  syncRunner();
  renderCodeReportPanel({ skipMdEditor: true, preserveMdScroll: true, preserveMdFocusRange: true });
  return true;
}

/** Elimina todas las referencias del test seleccionado en .md, .csv y .py. */
async function eliminarTestSeleccionado() {
  const R = state.report.data;
  const pair = state.pairs.map.get(state.pairs.activeKey);
  const t = R?.tests?.[state.ui.testIdx];
  if (!R || !pair || !t) return;

  const info = mdInfoDe(t);
  if (!confirmarEliminacionTest(t, pair)) return;

  try {
    // 1) Quitar del registro protegido ANTES de guardar para evitar que se restaure
    unregisterTestFromRegistry(t);

    // 2) Eliminar bloque del .md y guardar (si existe)
    let mdRemoved = false;
    if (state.md.raw) {
      const mdRes = removeTestCaseFromMd(state.md.raw, {
        labelId: info?.labelId || '',
        testName: t.nodeFunc || t.name
      });
      if (mdRes.removed) {
        mdRemoved = true;
        state.md.raw = mdRes.content;
        parseMd(state.md.raw, undefined, { markClean: false });
        state.md.dirty = true;
        await guardarMdActualizado({ skipIntegrity: true, silentToast: true });
      }
    }

    // 3) Eliminar todas las filas del test en el .csv
    let csvRemoved = 0;
    if (pair.csvHandle) {
      const csvText = await (await pair.csvHandle.getFile()).text();
      const csvRes = removeTestFromCsvText(csvText, t.nodeFunc || t.name);
      csvRemoved = csvRes.removedCount;
      if (csvRemoved > 0 && await ensurePermission(pair.csvHandle, true)) {
        const w = await pair.csvHandle.createWritable();
        await w.write(csvRes.content);
        await w.close();
      }
    }

    // 4) Eliminar la función (y decoradores) del archivo .py
    const pyRes = await removeTestFromPyFile(t);

    // 5) Recargar informe desde disco y reajustar vista
    const newReport = await analizarParCsv(pair);
    state.report.data = newReport;
    $('heat')?.deleteExpandedRow(t.name);

    if (!newReport.tests.length) {
      state.ui.testIdx = -1;
    } else if (state.ui.testIdx >= newReport.tests.length) {
      state.ui.testIdx = newReport.tests.length - 1;
    }

    destroyAllCharts();
    render();
    refrescarListaTests(true, false, false);
    showTab('detalle');
    syncRunner(false);

    const detalles = [
      mdRemoved ? '.md' : null,
      csvRemoved > 0 ? `.csv (${csvRemoved} filas)` : null,
      pyRes.removed ? `.py (${pyRes.path})` : null
    ].filter(Boolean);

    showToast(
      detalles.length
        ? `Test «${t.name}» eliminado de: ${detalles.join(', ')}`
        : `Test «${t.name}» eliminado`,
      'ok'
    );
  } catch (e) {
    $('err').textContent = 'Error al eliminar test: ' + e.message;
    showToast('Error al eliminar test: ' + e.message, 'err');
  }
}

/** Elimina un criterio de aceptación y todos sus tests asociados en .md, .csv y .py. */
async function eliminarCriterioSeleccionado(fieldId) {
  const m = String(fieldId || '').match(/^ac:(\d+)$/);
  if (!m) return;
  const acNum = Number(m[1]);
  const R = state.report.data;
  const pair = state.pairs.map.get(state.pairs.activeKey);
  if (!R && !state.md.raw) return;

  flushWorkspaceMdSync();

  const linkedTests = (R?.tests || []).filter(t => acNumDeTest(t) === acNum);
  const linkedDocs = Object.entries(state.md.docs || {}).filter(([id, doc]) => acNumDeDoc(id, doc) === acNum);

  const listedNames = [...new Set([
    ...linkedTests.map(t => t.name),
    ...linkedDocs.map(([id, doc]) => doc?.firmaImpl || id.toUpperCase().replace('_', '-'))
  ])];

  if (!confirmarEliminacionCriterio(acNum, R)) return;

  try {
    // 1) Retirar criterio y todos sus tests del registro protegido antes de escribir
    unregisterAcFromRegistry(acNum);
    for (const t of linkedTests) {
      unregisterTestFromRegistry(t);
    }

    // 2) Eliminar casos asociados y el criterio del .md y guardar a disco
    let mdCasesRemoved = 0;
    if (state.md.raw) {
      for (const t of linkedTests) {
        const info = mdInfoDe(t);
        const res = removeTestCaseFromMd(state.md.raw, {
          labelId: info?.labelId || '',
          testName: t.nodeFunc || t.name
        });
        if (res.removed) {
          state.md.raw = res.content;
          mdCasesRemoved++;
        }
      }
      for (const [id, doc] of linkedDocs) {
        const labelId = id.toUpperCase().replace('_', '-');
        const res = removeTestCaseFromMd(state.md.raw, {
          labelId,
          testName: doc?.firmaImpl || ''
        });
        if (res.removed) {
          state.md.raw = res.content;
          mdCasesRemoved++;
        }
      }
      state.md.raw = removeAcFromMd(state.md.raw, acNum);
      parseMd(state.md.raw, undefined, { markClean: false });
      for (const ac of state.md.acs) state.registry.acs.set(ac.num, ac);
      state.md.dirty = true;
      await guardarMdActualizado({ skipIntegrity: true, silentToast: true });
    }

    // 3) Eliminar todas las filas de los tests asociados en el .csv
    let csvRemoved = 0;
    if (pair?.csvHandle && linkedTests.length) {
      let csvText = await (await pair.csvHandle.getFile()).text();
      for (const t of linkedTests) {
        const csvRes = removeTestFromCsvText(csvText, t.nodeFunc || t.name);
        csvText = csvRes.content;
        csvRemoved += csvRes.removedCount;
      }
      if (csvRemoved > 0 && await ensurePermission(pair.csvHandle, true)) {
        const w = await pair.csvHandle.createWritable();
        await w.write(csvText);
        await w.close();
      }
    }

    // 4) Eliminar las funciones de los tests asociados en sus archivos .py
    let pyRemovedCount = 0;
    for (const t of linkedTests) {
      const pyRes = await removeTestFromPyFile(t);
      if (pyRes?.removed) pyRemovedCount++;
    }

    // 5) Reanalizar CSV y mantener la vista en Criterios de Aceptación
    if (pair) {
      state.report.data = await analizarParCsv(pair);
    }
    for (const t of linkedTests) {
      $('heat')?.deleteExpandedRow(t.name);
    }
    state.ui.testIdx = -1;

    destroyAllCharts();
    render();
    refrescarListaTests(true, false, false);
    showTab('detalle');
    syncRunner(false);

    if (listedNames.length) {
      const detalles = [
        mdCasesRemoved > 0 ? `.md (${mdCasesRemoved})` : '.md',
        csvRemoved > 0 ? `.csv (${csvRemoved} filas)` : null,
        pyRemovedCount > 0 ? `.py (${pyRemovedCount})` : null
      ].filter(Boolean);
      showToast(
        `Criterio AC${acNum} y ${listedNames.length} ${listedNames.length === 1 ? 'test eliminado' : 'tests eliminados'} (${detalles.join(', ')})`,
        'ok'
      );
    } else {
      showToast(`Criterio AC${acNum} eliminado`, 'ok');
    }
  } catch (e) {
    $('err').textContent = 'Error al eliminar criterio: ' + e.message;
    showToast('Error al eliminar criterio: ' + e.message, 'err');
  }
}

/** Elimina un campo [xxx] de un criterio de aceptación (y su caso de prueba asociado si existe). */
async function eliminarSubcampoAcSeleccionado(fieldId) {
  const m = String(fieldId || '').match(/^ac-item:(\d+):(\d+[a-z]?)$/i);
  if (!m) return;
  const acNum = Number(m[1]);
  const token = m[2].toLowerCase();
  const itemId = `ac${acNum}_${token}`;
  const labelId = `AC${acNum}-${token}`;
  const R = state.report.data;
  const pair = state.pairs.map.get(state.pairs.activeKey);
  if (!R && !state.md.raw) return;

  flushWorkspaceMdSync();

  const linkedTests = (R?.tests || []).filter(t => mdInfoDe(t)?.id === itemId);
  const linkedDoc = state.md.docs?.[itemId] || null;
  const listedNames = [...new Set([
    ...linkedTests.map(t => t.name),
    ...(linkedDoc ? [linkedDoc.firmaImpl || labelId] : [])
  ])];

  if (!confirmarEliminacionSubcampoAc(acNum, token, R)) return;

  try {
    // 1) Retirar el test asociado del registro protegido antes de escribir
    for (const t of linkedTests) {
      unregisterTestFromRegistry(t);
    }
    state.registry.tests.delete(itemId);

    // 2) Eliminar caso asociado (si existe) y entrada [xxx] del .md y guardar a disco
    if (state.md.raw) {
      for (const t of linkedTests) {
        const res = removeTestCaseFromMd(state.md.raw, {
          labelId,
          testName: t.nodeFunc || t.name
        });
        if (res.removed) state.md.raw = res.content;
      }
      if (linkedDoc) {
        const res = removeTestCaseFromMd(state.md.raw, {
          labelId,
          testName: linkedDoc.firmaImpl || ''
        });
        if (res.removed) state.md.raw = res.content;
      }
      const idxRes = removeAcTestIndexFromMd(state.md.raw, { labelId, id: itemId });
      if (idxRes.removed) state.md.raw = idxRes.content;

      parseMd(state.md.raw, undefined, { markClean: false });
      state.registry.acs.clear();
      for (const ac of state.md.acs) state.registry.acs.set(ac.num, ac);
      state.md.dirty = true;
      await guardarMdActualizado({ skipIntegrity: true, silentToast: true });
    }

    // 3) Eliminar filas del test asociado en el .csv
    let csvRemoved = 0;
    if (pair?.csvHandle && linkedTests.length) {
      let csvText = await (await pair.csvHandle.getFile()).text();
      for (const t of linkedTests) {
        const csvRes = removeTestFromCsvText(csvText, t.nodeFunc || t.name);
        csvText = csvRes.content;
        csvRemoved += csvRes.removedCount;
      }
      if (csvRemoved > 0 && await ensurePermission(pair.csvHandle, true)) {
        const w = await pair.csvHandle.createWritable();
        await w.write(csvText);
        await w.close();
      }
    }

    // 4) Eliminar la función del test asociado en su archivo .py
    let pyRemovedCount = 0;
    for (const t of linkedTests) {
      const pyRes = await removeTestFromPyFile(t);
      if (pyRes?.removed) pyRemovedCount++;
    }

    // 5) Reanalizar CSV y mantener la vista en Historia de Usuario y Criterios
    if (pair) {
      state.report.data = await analizarParCsv(pair);
    }
    for (const t of linkedTests) {
      $('heat')?.deleteExpandedRow(t.name);
    }
    state.ui.testIdx = -1;

    destroyAllCharts();
    render();
    refrescarListaTests(true, false, false);
    showTab('detalle');
    syncRunner(false);

    if (listedNames.length) {
      const detalles = [
        '.md',
        csvRemoved > 0 ? `.csv (${csvRemoved} filas)` : null,
        pyRemovedCount > 0 ? `.py (${pyRemovedCount})` : null
      ].filter(Boolean);
      showToast(
        `Campo [${token}] de AC${acNum} y caso asociado eliminados (${detalles.join(', ')})`,
        'ok'
      );
    } else {
      showToast(`Campo [${token}] eliminado de AC${acNum}`, 'ok');
    }
  } catch (e) {
    $('err').textContent = 'Error al eliminar campo: ' + e.message;
    showToast('Error al eliminar campo: ' + e.message, 'err');
  }
}

function buildEditorDeletionToast(confirmed, deletedTests, { csvRemoved = 0, pyRemovedCount = 0 } = {}) {
  const detalles = [
    '.md',
    csvRemoved > 0 ? `.csv (${csvRemoved} filas)` : null,
    pyRemovedCount > 0 ? `.py (${pyRemovedCount})` : null
  ].filter(Boolean);

  if (confirmed.length === 1) {
    const it = confirmed[0];
    if (it.kind === 'ac') {
      return deletedTests.length
        ? `Criterio AC${it.acNum} y ${deletedTests.length} ${deletedTests.length === 1 ? 'test eliminado' : 'tests eliminados'} (${detalles.join(', ')})`
        : `Criterio AC${it.acNum} eliminado`;
    }
    if (it.kind === 'ac-item') {
      return deletedTests.length
        ? `Campo [${it.token}] de AC${it.acNum} y caso asociado eliminados (${detalles.join(', ')})`
        : `Campo [${it.token}] eliminado de AC${it.acNum}`;
    }
    if (it.kind === 'test') {
      return `Test «${it.testName}» eliminado de: ${detalles.join(', ')}`;
    }
  }
  return `${confirmed.length} elementos eliminados (${detalles.join(', ')})`;
}

/**
 * Intercepta `Ctrl+S` en el editor `.md`: si se eliminaron elementos que disponen de
 * botón de eliminación (AC, subcampo [xxx] o bloque de test), activa su evento de borrado.
 */
async function manejarEliminacionesDesdeEditorMd({ content, savedContent, mode = 'full' } = {}) {
  const R = state.report.data;
  const pair = state.pairs.map.get(state.pairs.activeKey);
  if (!R && !savedContent) return { handled: false };

  const canDeleteTests = Boolean(state.pairs.activeKey && isProjectRouteConnected());
  const deletions = detectarEliminacionesEnMd(savedContent, content, {
    canDeleteTests,
    mode
  });
  if (!deletions.length) return { handled: false };

  const confirmed = [];
  const cancelled = [];

  for (const item of deletions) {
    let ok = false;
    if (item.kind === 'ac') {
      ok = confirmarEliminacionCriterio(item.acNum, R);
    } else if (item.kind === 'ac-item') {
      ok = confirmarEliminacionSubcampoAc(item.acNum, item.token, R);
    } else if (item.kind === 'test') {
      ok = confirmarEliminacionTest(item.test, pair, item.labelId);
    }
    if (ok) confirmed.push(item);
    else cancelled.push(item);
  }

  let workingMd = content;
  if (cancelled.length) {
    workingMd = restaurarEliminacionesCanceladasEnMd(savedContent, workingMd, cancelled);
  }

  if (!confirmed.length) {
    state.md.raw = workingMd;
    parseMd(state.md.raw, undefined, { markClean: false });
    state.registry.acs.clear();
    for (const ac of state.md.acs) state.registry.acs.set(ac.num, ac);
    aplicarAlcanceMetricas();
    return { handled: false, content: workingMd, restored: true };
  }

  const prevTestIdx = state.ui.testIdx;
  const prevTestName = prevTestIdx >= 0 ? (R?.tests?.[prevTestIdx]?.name || '') : '';
  const testsToDelete = new Map();
  const docIdsToDelete = new Map();
  const deletedAcNums = [];

  for (const item of confirmed) {
    if (item.kind === 'ac') {
      deletedAcNums.push(item.acNum);
      const linkedTests = (R?.tests || []).filter(t => acNumDeTest(t) === item.acNum);
      for (const t of linkedTests) testsToDelete.set(t.name.toLowerCase(), t);
      for (const [id, spec] of [...state.registry.tests.entries()]) {
        if (spec.acNum === item.acNum || acNumDeDoc(id) === item.acNum) {
          docIdsToDelete.set(id, {
            labelId: spec.labelId || id.toUpperCase().replace('_', '-'),
            testName: spec.testName || ''
          });
        }
      }
      for (const sub of (item.savedAc?.tests || [])) {
        if (!docIdsToDelete.has(sub.id)) {
          docIdsToDelete.set(sub.id, { labelId: sub.labelId, testName: '' });
        }
      }
      unregisterAcFromRegistry(item.acNum);
      for (const t of linkedTests) unregisterTestFromRegistry(t);
    } else if (item.kind === 'ac-item') {
      const itemId = item.id;
      const linkedTests = (R?.tests || []).filter(t => mdInfoDe(t)?.id === itemId);
      for (const t of linkedTests) testsToDelete.set(t.name.toLowerCase(), t);
      const regSpec = state.registry.tests.get(itemId);
      docIdsToDelete.set(itemId, { labelId: item.labelId, testName: regSpec?.testName || '' });
      for (const t of linkedTests) unregisterTestFromRegistry(t);
      state.registry.tests.delete(itemId);
    } else if (item.kind === 'test') {
      const t = item.test;
      if (t) {
        testsToDelete.set(t.name.toLowerCase(), t);
        unregisterTestFromRegistry(t);
      }
      if (item.id) {
        docIdsToDelete.set(item.id, { labelId: item.labelId, testName: t?.nodeFunc || t?.name || '' });
        state.registry.tests.delete(item.id);
      }
    }
  }

  try {
    for (const t of testsToDelete.values()) {
      const info = mdInfoDe(t);
      const res = removeTestCaseFromMd(workingMd, {
        labelId: info?.labelId || '',
        testName: t.nodeFunc || t.name
      });
      if (res.removed) workingMd = res.content;
    }
    for (const { labelId, testName } of docIdsToDelete.values()) {
      const res = removeTestCaseFromMd(workingMd, { labelId, testName });
      if (res.removed) workingMd = res.content;
      const idxRes = removeAcTestIndexFromMd(workingMd, { labelId });
      if (idxRes.removed) workingMd = idxRes.content;
    }
    if (deletedAcNums.length) {
      workingMd = limpiarSubitemsHuerfanosEnMd(savedContent, workingMd, deletedAcNums);
      for (const acNum of deletedAcNums) {
        workingMd = removeAcFromMd(workingMd, acNum);
      }
    }

    const check = asegurarIntegridadMd(workingMd, state.registry);
    workingMd = check.content;
    state.md.raw = workingMd;
    parseMd(state.md.raw, undefined, { markClean: false });
    state.registry.usStory = state.md.usStory;
    state.registry.storyFields = { ...state.md.storyFields };
    state.registry.acs.clear();
    for (const ac of state.md.acs) state.registry.acs.set(ac.num, ac);
    state.md.dirty = true;
    await guardarMdActualizado({ skipIntegrity: true, silentToast: true });

    const deletedTestsList = [...testsToDelete.values()];
    let csvRemoved = 0;
    if (pair?.csvHandle && deletedTestsList.length) {
      let csvText = await (await pair.csvHandle.getFile()).text();
      for (const t of deletedTestsList) {
        const csvRes = removeTestFromCsvText(csvText, t.nodeFunc || t.name);
        csvText = csvRes.content;
        csvRemoved += csvRes.removedCount;
      }
      if (csvRemoved > 0 && await ensurePermission(pair.csvHandle, true)) {
        const w = await pair.csvHandle.createWritable();
        await w.write(csvText);
        await w.close();
      }
    }

    let pyRemovedCount = 0;
    for (const t of deletedTestsList) {
      const pyRes = await removeTestFromPyFile(t);
      if (pyRes?.removed) pyRemovedCount++;
    }

    if (pair) {
      state.report.data = await analizarParCsv(pair);
    }
    for (const t of deletedTestsList) {
      $('heat')?.deleteExpandedRow(t.name);
    }

    const nextTests = state.report.data?.tests || [];
    if (prevTestIdx === -1 || !nextTests.length) {
      state.ui.testIdx = -1;
    } else {
      const sameIdx = prevTestName ? nextTests.findIndex(t => t.name === prevTestName) : -1;
      if (sameIdx >= 0) state.ui.testIdx = sameIdx;
      else if (state.ui.testIdx >= nextTests.length) state.ui.testIdx = nextTests.length - 1;
    }

    destroyAllCharts();
    render();
    refrescarListaTests(true, false, false);
    showTab('detalle');
    syncRunner(false);

    showToast(
      buildEditorDeletionToast(confirmed, deletedTestsList, { csvRemoved, pyRemovedCount }),
      'ok'
    );
    return { handled: true, result: { ok: true, deletedFromEditor: true } };
  } catch (e) {
    $('err').textContent = 'Error al eliminar desde el editor: ' + e.message;
    showToast('Error al eliminar: ' + e.message, 'err');
    return { handled: true, result: { ok: false, error: e.message } };
  }
}

/**
 * Intercepta `Ctrl+S` en el editor `.py`: si se eliminó la definición de un test
 * protegible y eliminable, activa su confirmación y eliminación completa (.md, .csv, .py).
 */
async function manejarEliminacionesDesdeEditorPy({ content, savedContent, path, mode = 'full' } = {}) {
  const R = state.report.data;
  const pair = state.pairs.map.get(state.pairs.activeKey);
  const canDeleteTests = Boolean(R && pair && state.pairs.activeKey && isProjectRouteConnected());
  if (!canDeleteTests) return { handled: false };

  const deletions = detectarEliminacionesEnPy(savedContent, content, path, {
    canDeleteTests,
    mode
  });
  if (!deletions.length) return { handled: false };

  const confirmed = [];
  const cancelled = [];

  for (const item of deletions) {
    if (confirmarEliminacionTest(item.test, pair, item.labelId)) confirmed.push(item);
    else cancelled.push(item);
  }

  let workingPy = content;
  if (cancelled.length) {
    workingPy = restaurarEliminacionesCanceladasEnPy(savedContent, workingPy, cancelled);
  }

  if (!confirmed.length) {
    return { handled: false, content: workingPy, restored: true };
  }

  const prevTestIdx = state.ui.testIdx;
  const prevTestName = prevTestIdx >= 0 ? (R?.tests?.[prevTestIdx]?.name || '') : '';
  const deletedTests = confirmed.map(i => i.test).filter(Boolean);

  try {
    for (const t of deletedTests) {
      unregisterTestFromRegistry(t);
    }

    let mdRemoved = 0;
    if (state.md.raw) {
      let nextMd = state.md.raw;
      for (const t of deletedTests) {
        const info = mdInfoDe(t);
        const mdRes = removeTestCaseFromMd(nextMd, {
          labelId: info?.labelId || '',
          testName: t.nodeFunc || t.name
        });
        if (mdRes.removed) {
          nextMd = mdRes.content;
          mdRemoved++;
        }
      }
      if (mdRemoved > 0) {
        state.md.raw = nextMd;
        parseMd(state.md.raw, undefined, { markClean: false });
        state.registry.acs.clear();
        for (const ac of state.md.acs) state.registry.acs.set(ac.num, ac);
        state.md.dirty = true;
        await guardarMdActualizado({ skipIntegrity: true, silentToast: true });
      }
    }

    let csvRemoved = 0;
    if (pair.csvHandle) {
      let csvText = await (await pair.csvHandle.getFile()).text();
      for (const t of deletedTests) {
        const csvRes = removeTestFromCsvText(csvText, t.nodeFunc || t.name);
        csvText = csvRes.content;
        csvRemoved += csvRes.removedCount;
      }
      if (csvRemoved > 0 && await ensurePermission(pair.csvHandle, true)) {
        const w = await pair.csvHandle.createWritable();
        await w.write(csvText);
        await w.close();
      }
    }

    const pyCheck = asegurarIntegridadPy(workingPy, path);
    workingPy = pyCheck.content;
    const pyWriteRes = await writePyContentToDisk(path, workingPy);
    if (!pyWriteRes?.ok) {
      throw new Error(pyWriteRes?.error || `No se pudo guardar ${path}`);
    }

    const newReport = await analizarParCsv(pair);
    state.report.data = newReport;
    for (const t of deletedTests) {
      $('heat')?.deleteExpandedRow(t.name);
    }

    if (prevTestIdx === -1 || !newReport.tests.length) {
      state.ui.testIdx = -1;
    } else {
      const sameIdx = prevTestName ? newReport.tests.findIndex(t => t.name === prevTestName) : -1;
      if (sameIdx >= 0) state.ui.testIdx = sameIdx;
      else if (state.ui.testIdx >= newReport.tests.length) state.ui.testIdx = newReport.tests.length - 1;
    }

    destroyAllCharts();
    render();
    refrescarListaTests(true, false, false);
    showTab('detalle');
    syncRunner(false);

    const detalles = [
      mdRemoved > 0 ? '.md' : null,
      csvRemoved > 0 ? `.csv (${csvRemoved} filas)` : null,
      `.py (${path})`
    ].filter(Boolean);
    const nombreResumen = deletedTests.length === 1
      ? `Test «${deletedTests[0].name}» eliminado`
      : `${deletedTests.length} tests eliminados`;
    showToast(`${nombreResumen} de: ${detalles.join(', ')}`, 'ok');
    return { handled: true };
  } catch (e) {
    $('err').textContent = 'Error al eliminar test: ' + e.message;
    showToast('Error al eliminar test: ' + e.message, 'err');
    return { handled: true };
  }
}

/* ══════════════════════════════════════════════════════════════════════
 * 4 · Cableado de los eventos de la página
 * ══════════════════════════════════════════════════════════════════════ */

// En src/app.js — bindEvents() e initApp() completos
function bindEvents() {
  // Barra, selector de vistas y tema
  initShell({
    onVista: vista => {
      if (vista === 'admin') adminCtrl?.refresh();
      if (vista === 'consola') runnerCtrl?.setOpen(true, { silent: true });
      if (vista === 'mapa') mapaCtrl?.abrir();
      else mapaCtrl?.apartar();
    },
    onTema: () => redibujarGraficos()
  });
  initDetailTabs();
  initMedicion({
    leerProyecto: leerMediciones,
    getNombre: () => getProjectDirHandle()?.name || '',
    onHistoria: key => projectRouteCtrl?.selectStory(key),
    onTest: name => {
      flushWorkspaceMdSync();
      abrirTestEnDetalle(state.report.data?.tests.findIndex(t => t.name === name) ?? -1);
    }
  });

  // Feature: mapa del repositorio (<qa-repo-map>); su barra ofrece el mismo selector de vistas
  mapaCtrl = createRepoMap('repoMap', {
    getVistas: () => listarVistas(),
    onVista: id => abrirVista(id)
  });

  // Feature: panel de administración (<qa-admin>)
  adminCtrl = createAdmin('adminPanel', {
    theme: 'light',
    onConfigChange: () => {
      if (state.pairs.activeKey) actualizarDatosSinReiniciar();
    }
  });

  // Feature: ruta del proyecto (<qa-project-route>)
  projectRouteCtrl = createProjectRoute('projectRoute', {
    theme: 'light',
    flat: true,
    refreshTrigger: 'btnRefresh',
    onConnect: detail => alConectarProyecto(detail),
    onDisconnect: () => alDesconectarProyecto(),
    onRefresh: () => actualizarDatosSinReiniciar(),
    onStoryChange: detail => alCambiarHistoria(detail),
    onStoryFileChange: detail => alCambiarArchivoHistoria(detail),
    onStoryCreateRequest: async detail => {
      flushWorkspaceMdSync();
      const projectDirs = await projectRouteCtrl.listProjectDirs();
      openCreateStoryDialog(
        {
          projectRootPath: detail?.fullPath || '',
          canPickDir: Boolean(detail?.isServerHandle),
          projectDirs,
          onPickDir: curDir => projectRouteCtrl.pickProjectSubdirectory(curDir)
        },
        spec => crearNuevaHistoria(spec)
      );
    },
    onStoryDeleteRequest: detail => eliminarHistoriaSeleccionada(detail),
    onConfigChange: ({ config }) => {
      if (config) setCFG(config);
    }
  });

  // Feature: consola de ejecución (<qa-runner>), vista propia ligada a la historia activa
  runnerCtrl = createRunner('runnerConsole', {
    theme: 'light',
    describeStory: key => describirHistoriaParaRunner(key),
    onRunSuccess: () => actualizarDatosSinReiniciar(),
    onPhase: detail => syncRunnerIndicator(detail)
  });
  syncRunnerIndicator(runnerCtrl?.getPhase());

  // Feature: espacio de trabajo del test (<qa-workspace>: ficha + editor .md + editor .py)
  initWorkspace({
    onBeforeMdSave: payload => manejarEliminacionesDesdeEditorMd(payload),
    onBeforePySave: payload => manejarEliminacionesDesdeEditorPy(payload),
    onMdSync: () => {
      sincronizarVistaDesdeMd();
      syncRunner(false);
    },
    onMdSaved: res => {
      if (res.source === 'editor') {
        notificarMdGuardado(res);
      }
    },
    onFieldSave: ({ fieldId, value, name }) => guardarDocCampoEnInforme(fieldId, value, { name }),
    onFieldAdd: ({ parentId, value, name }) => anadirCriterioEnInforme({ parentId, name, description: value, value }),
    onFieldDelete: ({ fieldId }) => (
      String(fieldId || '').startsWith('ac-item:')
        ? eliminarSubcampoAcSeleccionado(fieldId)
        : eliminarCriterioSeleccionado(fieldId)
    ),
    onNoteSave: ({ value }) => guardarNotaEnInforme(value),
    onObservationAdd: ({ priority, comment }) => guardarObservacionQa({ priority, comment }),
    onObservationDelete: ({ index }) => {
      const t = state.report.data?.tests?.[state.ui.testIdx];
      const list = t ? observacionesQaDe(t) : [];
      if (!list[index]) return false;
      if (!confirm(`¿Eliminar la etiqueta y la observación QA?\n\n[${list[index].priority || 'Sin etiqueta'}] ${list[index].comment}`)) return false;
      return guardarObservacionQa({ priority: '', comment: '' });
    },
    onSystemTagChange: ({ id, estado }) => guardarEtiquetaSistema({ id, estado }),
    onMetricAdjustChange: ({ prev, next, estado }) => guardarAjusteSalud({ prev, next, estado })
  });

  // Switch de referencia (Mediana / Promedio) — declarado en HTML
  refModeSwitch = createSegmentedSwitch('segRefMode', {
    value: state.ui.refMode,
    onChange: nextMode => {
      state.ui.refMode = nextMode;
      if (!state.report.data) return;
      recalcularPuntuaciones(state.report.data, nextMode);
      render();
      refrescarListaTests(true, true);
      // La salud de las historias en la consola depende también de la referencia
      syncRunner(false);
      runnerCtrl?.refreshStories();
      if (state.ui.tab === 'detalle') drawGlobalCharts();
      showToast(`Puntuación recalculada respecto a: ${nextMode === 'promedio' ? 'Promedio' : 'Mediana'}`, 'ok');
    }
  });

  // Feature: alcance, formato y descarga de informes (<qa-report>)
  createReport('reportExport', {
    theme: 'light',
    trigger: 'btnDescargar',
    getContext: () => reportContext(),
    getProject: () => contextoProyecto(),
    getTestDoc: t => mdInfoDe(t)?.data || null,
    getTestObservations: t => observacionesQaDe(t),
    getTestSteps: (t, codeInfo) => pasosDeInforme(t, codeInfo),
    chartSpecs: { metric: metricChartSpec, global: globalChartSpec, project: projectChartSpec },
    collectCode: tests => collectTestsCode(tests),
    onBeforeOpen: () => {
      flushWorkspaceMdSync();
    },
    onError: msg => {
      $('err').textContent = msg;
    }
  });

  // Selector unificado de vista / test con navegación, alta y baja (<qa-selector>)
  createSelector('testSelector', {
    onChange: async ({ value }) => {
      flushWorkspaceMdSync();
      apartarLado();
      await seleccionarTest(value);
    },
    onAdd: () => {
      if (!state.pairs.activeKey) return;
      flushWorkspaceMdSync();
      openAddTestDialog({ usHint: inferUsMarker() }, spec => anadirNuevoTest(spec));
    },
    onDelete: async () => {
      flushWorkspaceMdSync();
      await eliminarTestSeleccionado();
    }
  });

  // Aviso al salir con cambios sin guardar
  window.addEventListener('beforeunload', e => {
    if (hasUnsavedWorkspaceChanges()) {
      e.preventDefault();
      e.returnValue = '';
    }
  });
}

/* ══════════════════════════════════════════════════════════════════════
 * 5 · Contexto de la feature runner
 * ══════════════════════════════════════════════════════════════════════ */

/** Descriptores de cada test del informe que consumen los selectores de las features runner y report. */
function describirTests(R = state.report.data) {
  return R?.tests?.map(item => {
    const md = mdInfoDe(item);
    return {
      name: item.name,
      score: {
        value: (item.skipping || item.unexecuted || item.excluded) ? null : item.score,
        label: testScoreLabel(item, { withDenominator: true }),
        title: 'Salud del test en el último commit'
      },
      searchExtra: `${md?.labelId || ''} ${md?.data?.titulo || ''}`.trim()
    };
  }) || [];
}

/**
 * Datos de dominio de la historia activa que la aplicación entrega a la feature runner.
 * No depende del test elegido en el selector de tests: la consola elige sus propios tests.
 * Las rutas (`repo`, .csv, .py), la rama y los commits se sincronizan con la historia
 * activa mediante la interacción `projectRoute:syncContext->runner` en `features/interactions.js`.
 */
function runnerContext() {
  const R = state.report.data;
  const pair = state.pairs.map.get(state.pairs.activeKey);
  return {
    storyKey: state.pairs.activeKey || '',
    tests: describirTests(R).map(({ name, searchExtra }) => ({ name, searchExtra })),
    commits: R?.commits?.map(c => ({ hash: c.hash, fecha: c.fecha })) || [],
    usHint: inferUsMarker(),
    health: saludGlobalDe(R),
    pairLabel: pair?.label || ''
  };
}

/** Salud global de un informe (0-100, sin tests omitidos), o null si no hay tests evaluables. */
function saludGlobalDe(R) {
  return R?.globalEvaluable ? R.global : null;
}

/** Lee del disco, sin escribir ni activar nada, el .csv y el .md de una historia. */
async function leerHistoria(pair) {
  let rows = [];
  let esquemaValido = false;
  if (pair.csvHandle) {
    const text = await (await pair.csvHandle.getFile()).text();
    if (text.replace(/^\uFEFF/, '').trim()) {
      const parsed = await parseCsvAsync(text);
      rows = parsed.data || [];
      const fields = (parsed.meta?.fields || []).map(f => f.trim().toLowerCase());
      esquemaValido = CSV_FORMAT.matchesSchema(fields);
    }
  }
  const mdText = pair.mdHandle ? await (await pair.mdHandle.getFile()).text() : '';
  return { rows, esquemaValido, mdText };
}

/**
 * Tests, marcador y salud global de cualquier historia para la consola, que arma lotes de
 * varias historias. La activa sale del informe cargado; las demás se leen de su .csv y .md
 * sin activarlas.
 */
async function describirHistoriaParaRunner(key) {
  if (key === state.pairs.activeKey && state.report.data) {
    return {
      tests: describirTests().map(t => t.name),
      usHint: inferUsMarker(),
      health: saludGlobalDe(state.report.data)
    };
  }
  const pair = state.pairs.map.get(key);
  // La aplicación aún no registró la historia: la consola volverá a preguntar más tarde
  if (!pair) return null;
  const { rows, mdText, health } = await analizarHistoriaSinActivar(pair);
  return { ...resumirHistoriaSinActivar(rows, mdText, pair), health };
}

/**
 * Hasta dónde está medida cada historia no activa: clave → promesa de `medicionDe`, o de null si no se
 * pudo leer. La consola analiza todas las historias para mostrar su salud y esto queda hecho de paso.
 */
const mediciones = new Map();

/** Lee y analiza una historia sin activarla: `{ rows, mdText, health, medicion }`. */
function analizarHistoriaSinActivar(pair) {
  const lectura = (async () => {
    const { rows, esquemaValido, mdText } = await leerHistoria(pair);
    const estado = esquemaValido || !rows.length
      ? estadoHistoriaSinActivar(rows, mdText, pair.mdName)
      : { health: null, medicion: null };
    return { rows, mdText, ...estado };
  })();
  const medicion = lectura.then(r => r.medicion, () => {
    // Si no se pudo leer no se recuerda: se vuelve a intentar la próxima vez que haga falta
    if (mediciones.get(pair.key) === medicion) mediciones.delete(pair.key);
    return null;
  });
  mediciones.set(pair.key, medicion);
  return lectura;
}

/** Historias del proyecto con hasta dónde está medida cada una, para la pestaña «Medido hasta». */
function leerMediciones() {
  return Promise.all(paresValidos(state.pairs.map).map(async pair => {
    const activa = pair.key === state.pairs.activeKey && state.report.data;
    if (!activa && !mediciones.has(pair.key)) analizarHistoriaSinActivar(pair).catch(() => {});
    return {
      key: pair.key,
      label: pair.label || pair.key,
      medicion: activa ? medicionDe(state.report.data) : await mediciones.get(pair.key)
    };
  }));
}

/** Re-sincroniza la consola con el estado actual de la aplicación. */
function syncRunner(resetPairDefaults = false) {
  runnerCtrl?.updateContext(runnerContext(), { resetPairDefaults });
}

/** Pasos documentados de un test con su estado (✓ ? ✕) frente al código, para el informe. */
function pasosDeInforme(t, codeInfo) {
  const doc = mdInfoDe(t)?.data || {};
  const fields = ['setup', 'pasos', 'oraculo', 'teardown'].map(id => ({ id, value: doc[id] || '' }));
  const code = codeInfo?.code || '';
  const range = code ? locatePythonTest(code, [codeInfo.funcName]) : null;
  const { byField } = verifyTestStepsInPython(fields, code, range);
  return Object.fromEntries([...byField].map(([id, entries]) => [
    id,
    entries.map(e => ({ text: e.text, status: e.isStep ? e.status : '' }))
  ]));
}

/** Datos de dominio que la aplicación entrega a la feature report al abrir el diálogo de descarga. */
function reportContext() {
  const R = state.report.data;
  const actual = (state.ui.tab === 'detalle' && state.ui.testIdx >= 0) ? R?.tests?.[state.ui.testIdx] : null;
  return {
    report: informeConEjecuciones(R),
    tests: describirTests(R),
    currentIndex: R?.tests?.indexOf(actual) ?? -1,
    fileBase: state.pairs.activeKey || 'metricas',
    story: documentacionDeInforme(R).story
  };
}

/** Informe con los tests ejecutados en cada commit, que usan la evolución y su gráfico. */
const informeConEjecuciones = R => R && {
  ...R,
  perCommit: R.commits.map((_, i) => ({ n: R.tests.filter(t => t.xs.includes(i)).length }))
};

/**
 * Datos de todas las historias del proyecto para el informe por historia. La activa sale del
 * informe cargado (con sus cambios en memoria); las demás se leen y analizan sin activarlas.
 */
async function contextoProyecto() {
  const pares = paresValidos(state.pairs.map);
  const activeKey = state.pairs.activeKey;
  const leidas = await Promise.all(pares.map(async pair => {
    try {
      if (pair.key === activeKey && state.report.data) {
        return { report: state.report.data, ...documentacionDeInforme(state.report.data) };
      }
      const { rows, esquemaValido, mdText } = await leerHistoria(pair);
      if (rows.length && !esquemaValido) throw new Error('el .csv no tiene el esquema esperado');
      return informeHistoriaSinActivar(rows, mdText, pair.mdName);
    } catch (e) {
      return { error: e?.message || String(e) };
    }
  }));

  const historias = pares.map((pair, i) => ({
    key: pair.key,
    label: pair.label || pair.key,
    csvPath: pair.csvHandle?.fullPath || '',
    ...leidas[i]
  }));
  const stories = historias.filter(h => !h.error).map(h => ({
    ...h,
    report: informeConEjecuciones(h.report),
    short: idHistoria(h.story.title, h.label, h.key)
  }));
  return {
    name: getProjectDirHandle()?.name || '',
    stories,
    errors: historias.filter(h => h.error).map(({ label, error }) => ({ label, error })),
    currentIndex: stories.findIndex(h => h.key === activeKey),
    currentTest: state.report.data?.tests?.[state.ui.testIdx]?.name || '',
    metodologia: describirMetodologia(stories.find(h => h.report.commits.length)?.report.cols)
  };
}

/** Identificador corto de una historia (`US-07`), sacado del primer texto que lo lleve; si no hay, el último. */
function idHistoria(...textos) {
  for (const txt of textos) {
    const m = String(txt || '').match(/us[-_ ]?(\d+)/i);
    if (m) return `US-${m[1].padStart(2, '0')}`;
  }
  return String(textos.at(-1) || '');
}

/* ══════════════════════════════════════════════════════════════════════
 * 6 · Arranque de la aplicación
 * ══════════════════════════════════════════════════════════════════════ */

async function initApp() {
  bindEvents();

  const cfgRes = await loadConfig();
  state.ui.refMode = CFG.REF_MODE;
  refModeSwitch?.setValue(state.ui.refMode, { silent: true });

  await runnerCtrl?.ready();
  syncRunner(false);
  runnerCtrl?.checkServer();

  if (!cfgRes.ok) {
    $('err').textContent = `No se pudo cargar la configuración: ${cfgRes.error?.message || cfgRes.error}. La app necesita server.py (python3 server.py).`;
  }
  await resolveProjectRoute();
}

initApp();
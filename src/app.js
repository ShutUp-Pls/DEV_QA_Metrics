// src/app.js — la aplicación: arranque, flujo del proyecto y coordinación.
//
// Es el módulo de entrada (lo carga qa-metricas.html). No implementa lógica de
// negocio: coordina lo que ya saben hacer los demás módulos.
//
// CAPA: aplicación (src/). Los componentes se usan SIEMPRE a través de su capa
// de composición (js/app.js); nunca se importa de components/, charts/ o runner/.
//
//   1 · Datos       — carga y recarga del CSV/.md del par activo.
//   2 · Proyecto    — pares x-us-yy: detección y selección.
//   3 · Ruta        — ruta explícita del proyecto, bloqueo y config.json.
//   4 · Eventos     — cableado de la página.
//   5 · Arranque    — carga config, hidrata la ruta guardada y arranca.
//
// La consola de pytest NO vive aquí: es un componente autónomo en runner/,
// ya mezclado con UI en js/app.js. Este módulo solo le entrega el contexto de
// dominio y los callbacks de la aplicación.
//
//   src/app.js ──► src/{core,domain,views,editor,export}.js
//                  js/app.js

import {
  CFG, state, $, escapeHtml, SKIP_DIRS, PAIR_RE, loadConfig, rgb
} from './core.js';
import {
  analyze, recalcularPuntuaciones, parseMd, extraerRutaDocumentoMd,
  filtrarInformePorTests, mdInfoDe, paresValidos, inferUsMarker, testStatusIcon,
  testScoreLabel, testNeedsAttention, resetMd, resetRegistry,
  syncRegistryFromState, registerTestInRegistry, unregisterTestFromRegistry,
  addTestCaseToMd, removeTestCaseFromMd, removeTestFromCsvText
} from './domain.js';
import {
  render, showTab, onTabShow, iniciarDetalle,
  refrescarListaTests, seleccionarTest, moverTest, initDetalle, drawGlobalCharts,
  destroyAllCharts, openExportDialog, openAddTestDialog, setDocViewMode,
  sincronizarVistaDesdeMd, guardarMdActualizado
} from './views.js';
import {
  initEditors, getEditorsScroll, restoreEditorsScroll,
  renderEditorForCurrentTest, autoLoadCodeForCurrentTest,
  reloadCleanEditorFiles, collectTestsCode, addTestToPyFile, removeTestFromPyFile,
  renderMdEditorForCurrentTest
} from './editor.js';
import { buildPDF, buildMarkdown } from './export.js';
import {
  createSegmentedSwitch, showToast, copiarAlPortapapeles
} from '../components/index.js';
import {
  createProjectRoute,
  getProjectRouteState,
  createRunner,
  ensurePermission
} from '../features/index.js';

const TEXT_CSV_COLS = new Set([
  'git_version', 'fecha_ejecucion', 'nombre_caso_prueba', 'resultado_final',
  'mensaje_error', 'ruta_completa', 'modulo_archivo', 'marcadores'
]);
const csvDynamicTyping = col => !TEXT_CSV_COLS.has(col);

let projectRouteCtrl = null;
let runnerCtrl = null;
let refModeSwitch = null;
let docViewSwitch = null;
let mdSyncTimer = null;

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

/** Reinicia el estado de los editores. `clearFiles` vacía además la caché de archivos abiertos. */
function resetEditor({ clearFiles = true } = {}) {
  if (clearFiles) state.editor.files.clear();
  state.editor.activeKey = null;
  state.editor.range = null;
  state.editor.resolution = null;
  state.editor.diff = false;
  state.mdEditor.range = null;
  state.mdEditor.diff = false;
}

/** Refleja en la etiqueta el estado de carga del par activo. */
function setPairStatus(pair) {
  $('pairStatus').textContent = pair.mdHandle ? '✔ CSV + MD cargados' : '✔ CSV cargado (sin .md)';
  $('pairStatus').className = `pill ${pair.mdHandle ? 'pill-ok' : 'pill-warn'}`;
}

/**
 * Recarga CSV, MD y archivos limpios del editor desde disco sin reiniciar
 * pestañas, filtros, test seleccionado, filas expandidas, scroll ni consola.
 */
async function actualizarDatosSinReiniciar() {
  const { dirHandle } = getProjectRouteState();
  if (!dirHandle && !state.pairs.activeKey) {
    return showToast('Primero selecciona la carpeta del proyecto.', 'warn');
  }

  projectRouteCtrl?.setRefreshing(true);

  const prevPairKey = state.pairs.activeKey;
  const prevTab = state.ui.tab;
  const prevTestName = state.report.data?.tests?.[state.ui.testIdx]?.name || null;
  const prevExpanded = new Set(state.ui.expandedTests);
  const prevReportScroll = $('paneReport')?.scrollTop || 0;
  const prevEditorScrolls = getEditorsScroll();

  try {
    if (dirHandle) {
      const freshMap = new Map();
      await scanPairsDir(dirHandle, freshMap);
      const validPairs = paresValidos(freshMap);

      if (!validPairs.length) {
        throw new Error('No se encontraron archivos x-us-yy.csv en la carpeta conectada.');
      }

      state.pairs.map = freshMap;
      renderOpcionesPares(validPairs);
      state.pairs.activeKey = freshMap.has(prevPairKey) ? prevPairKey : validPairs[0].key;
      $('pairSelect').value = state.pairs.activeKey;
    }

    const pair = state.pairs.map.get(state.pairs.activeKey);
    if (!pair?.csvHandle) throw new Error('No se encontró el CSV del par activo.');

    if (!state.md.dirty) {
      resetMd(pair);
      if (pair.mdHandle) {
        const mdFile = await pair.mdHandle.getFile();
        parseMd(await mdFile.text(), mdFile.name);
      }
    }

    const newReport = await analizarParCsv(pair);
    state.report.data = newReport;
    syncRegistryFromState(state.report.data, { usMarker: inferUsMarker() });
    $('err').textContent = '';

    const validNames = new Set(newReport.tests.map(t => t.name));
    state.ui.expandedTests = new Set([...prevExpanded].filter(n => validNames.has(n)));

    const sameIdx = prevTestName ? newReport.tests.findIndex(t => t.name === prevTestName) : -1;
    if (sameIdx >= 0) state.ui.testIdx = sameIdx;
    else if (state.ui.testIdx >= newReport.tests.length) state.ui.testIdx = 0;

    setPairStatus(pair);

    await reloadCleanEditorFiles();
    destroyAllCharts();
    render();

    state.ui.tab = prevTab;
    await refrescarListaTests(true, true);
    if (prevTab === 'detalle') {
      drawGlobalCharts();
      requestAnimationFrame(() => {
        if ($('paneReport')) $('paneReport').scrollTop = prevReportScroll;
        restoreEditorsScroll(prevEditorScrolls);
      });
    }

    syncRunner(false);
    showToast('✔ Datos actualizados sin reiniciar la vista', 'ok');
  } catch (e) {
    $('err').textContent = 'Error al actualizar datos: ' + e.message;
    showToast('Error al actualizar: ' + e.message, 'err');
  } finally {
    projectRouteCtrl?.setRefreshing(false);
  }
}

/* ══════════════════════════════════════════════════════════════════════
 * 2 · Proyecto: pares x-us-yy
 * ══════════════════════════════════════════════════════════════════════ */

const BACKUP_DIRS = new Set(['respaldo', 'respaldo_original', 'backup', 'backups']);

/** Recorre la carpeta buscando archivos "x-us-yy.csv" / "x-us-yy.md". */
async function scanPairsDir(dirHandle, map, parent = '', depth = 0) {
  if (depth > 3) return;
  try {
    for await (const [name, handle] of dirHandle.entries()) {
      if (handle.kind === 'file') {
        const m = name.match(PAIR_RE);
        if (!m) continue;
        const key = m[1].toLowerCase(), ext = m[2].toLowerCase();
        const entry = map.get(key) || {
          key, label: m[1], dirHandle, folder: parent,
          csvHandle: null, mdHandle: null, csvName: '', mdName: '',
          csvDepth: Infinity, mdDepth: Infinity
        };
        if (ext === 'csv' && depth < entry.csvDepth) {
          entry.csvHandle = handle;
          entry.csvName = name;
          entry.dirHandle = dirHandle;
          entry.folder = parent;
          entry.csvDepth = depth;
        } else if (ext === 'md' && depth < entry.mdDepth) {
          entry.mdHandle = handle;
          entry.mdName = name;
          entry.mdDepth = depth;
        }
        map.set(key, entry);
      } else if (
        handle.kind === 'directory' &&
        !SKIP_DIRS.has(name) &&
        !BACKUP_DIRS.has(name.toLowerCase()) &&
        !name.startsWith('.')
      ) {
        await scanPairsDir(handle, map, parent ? `${parent}/${name}` : name, depth + 1);
      }
    }
  } catch (_) { /* ignorar carpetas sin permiso */ }
}

/** Rellena el selector de historias con los pares detectados. */
function renderOpcionesPares(validPairs) {
  $('pairSelect').innerHTML = validPairs.map(p => {
    const tag = p.mdHandle ? 'CSV + MD' : 'solo CSV';
    const sub = p.folder ? ` [${p.folder}]` : '';
    return `<option value="${escapeHtml(p.key)}">${escapeHtml(p.label)} (${tag})${escapeHtml(sub)}</option>`;
  }).join('');
  $('pairSelectorWrap').classList.remove('hidden');
}

/** Escanea la carpeta y ofrece el selector de pares. */
async function cargarCarpetaPares(dirHandle) {
  $('err').textContent = '';
  state.pairs.map.clear();
  await scanPairsDir(dirHandle, state.pairs.map);

  const validPairs = paresValidos(state.pairs.map);

  if (!validPairs.length) {
    $('pairSelectorWrap').classList.add('hidden');
    state.pairs.activeKey = '';
    state.report.data = null;
    destroyAllCharts();
    $('res').classList.add('hidden');
    $('err').textContent = 'No se encontraron archivos con formato "x-us-yy.csv" en la carpeta seleccionada.';
    return;
  }

  renderOpcionesPares(validPairs);

  state.pairs.activeKey = validPairs[0].key;
  $('pairSelect').value = state.pairs.activeKey;
  await cargarParActivo(state.pairs.activeKey);
  showToast(`Carpeta cargada: ${validPairs.length} par(es) x-us-yy detectado(s).`, 'ok');
}

/** Lee el CSV del par y devuelve el informe completo (admite CSV sin filas si hay tests en .md). */
async function analizarParCsv(pair) {
  const csvText = await (await pair.csvHandle.getFile()).text();
  const parsed = await parseCsvAsync(csvText);
  const fields = parsed.meta?.fields || [];
  const hasGitCol = fields.includes('git_version')
    || (parsed.data.length > 0 && ('git_version' in parsed.data[0]));
  if (!hasGitCol) {
    throw new Error('El CSV no tiene la columna git_version.');
  }
  const report = analyze(parsed.data);
  if (!report.last && !report.tests.length) {
    throw new Error('El CSV no contiene ningún commit (columna git_version vacía).');
  }
  return report;
}

/** Carga el .md y el .csv del par activo y genera el informe. */
async function cargarParActivo(key) {
  const pair = state.pairs.map.get(key);
  if (!pair || !pair.csvHandle) return;
  state.pairs.activeKey = key;
  resetEditor({ clearFiles: false });
  resetRegistry();
  state.ui.chartEditCols.clear();
  state.ui.sessionAjustes.clear();
  state.ui.heatmapTableState = { sections: {}, inactive: {} };
  state.ui.detailTableState = { sections: {}, inactive: {} };
  $('err').textContent = '';

  resetMd(pair);
  if (pair.mdHandle) {
    const mdFile = await pair.mdHandle.getFile();
    parseMd(await mdFile.text(), mdFile.name);
  }

  try {
    state.report.data = await analizarParCsv(pair);
    syncRegistryFromState(state.report.data, { usMarker: inferUsMarker() });
    state.ui.expandedTests.clear();
    destroyAllCharts();
    setPairStatus(pair);
    render();
    await iniciarDetalle();
    showTab(state.ui.tab);
    syncRunner(true);
  } catch (x) {
    $('err').textContent = 'Error al analizar CSV: ' + x.message;
  }
}

/* ══════════════════════════════════════════════════════════════════════
 * 3 · Integración con la feature de ruta del proyecto (features/index.js)
 * ══════════════════════════════════════════════════════════════════════ */

function alDesconectarProyecto() {
  clearTimeout(mdSyncTimer);
  mdSyncTimer = null;
  state.pairs.map.clear();
  state.pairs.activeKey = '';
  state.md.docs = {};
  state.md.usTitle = '';
  state.md.usStory = '';
  state.md.raw = '';
  state.md.savedRaw = '';
  state.md.fileName = '';
  state.md.dirty = false;
  extraerRutaDocumentoMd('');
  resetRegistry();
  resetEditor();
  state.ui.chartEditCols.clear();
  state.ui.sessionAjustes.clear();
  state.ui.heatmapTableState = { sections: {}, inactive: {} };
  state.ui.detailTableState = { sections: {}, inactive: {} };
  state.report.data = null;
  destroyAllCharts();
  renderEditorForCurrentTest();
  renderMdEditorForCurrentTest();
  $('pairSelectorWrap').classList.add('hidden');
  $('res').classList.add('hidden');
  $('err').textContent = '';
  syncRunner(false);
}

async function alConectarProyecto({ dirHandle }) {
  resetEditor();
  await cargarCarpetaPares(dirHandle);
  if (state.report.data && state.ui.tab === 'detalle') {
    await autoLoadCodeForCurrentTest(true);
  }
  syncRunner(false);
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
    state.md.raw = addTestCaseToMd(state.md.raw, registered, {
      acTitle: spec.acTitle || '',
      globalRuta: state.md.ruta || state.registry.ruta || registered.rutaImpl,
      usTitle: state.md.usTitle || state.registry.usTitle || pair.label,
      usStory: state.md.usStory || state.registry.usStory
    });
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
      `✔ Test "${registered.testName}" añadido (${registered.labelId} en .md y ${pyRes.path || registered.rutaImpl})`,
      'ok'
    );
  } catch (e) {
    $('err').textContent = 'Error al añadir test: ' + e.message;
    showToast('Error al añadir test: ' + e.message, 'err');
  }
}

/** Elimina todas las referencias del test seleccionado en .md, .csv y .py. */
async function eliminarTestSeleccionado() {
  const R = state.report.data;
  const pair = state.pairs.map.get(state.pairs.activeKey);
  const t = R?.tests?.[state.ui.testIdx];
  if (!R || !pair || !t) return;

  const info = mdInfoDe(t);
  const labelTxt = info?.labelId ? `[${info.labelId}] ` : '';
  const confirmado = confirm(
    `¿Eliminar por completo el test ${labelTxt}"${t.name}"?\n\n` +
    `Se borrará toda referencia en:\n` +
    `• Documentación (.md): ${pair.mdName || state.md.fileName || '(sin .md)'}\n` +
    `• Métricas (.csv): ${pair.csvName}\n` +
    `• Código (.py): ${t.filePath || state.md.ruta || 'archivo del test'}\n\n` +
    `Esta acción guarda los cambios en disco.`
  );
  if (!confirmado) return;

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
    state.ui.expandedTests.delete(t.name);

    if (!newReport.tests.length) {
      state.ui.testIdx = 0;
    } else if (state.ui.testIdx >= newReport.tests.length) {
      state.ui.testIdx = newReport.tests.length - 1;
    }

    destroyAllCharts();
    render();
    if (!newReport.tests.length) {
      refrescarListaTests(false, false, false);
      showTab('resumen');
    } else {
      refrescarListaTests(true, false, false);
      showTab('detalle');
    }
    syncRunner(false);

    const detalles = [
      mdRemoved ? '.md' : null,
      csvRemoved > 0 ? `.csv (${csvRemoved} filas)` : null,
      pyRes.removed ? `.py (${pyRes.path})` : null
    ].filter(Boolean);

    showToast(
      detalles.length
        ? `🗑️ Test "${t.name}" eliminado de: ${detalles.join(', ')}`
        : `🗑️ Test "${t.name}" eliminado`,
      'ok'
    );
  } catch (e) {
    $('err').textContent = 'Error al eliminar test: ' + e.message;
    showToast('Error al eliminar test: ' + e.message, 'err');
  }
}

/* ══════════════════════════════════════════════════════════════════════
 * 4 · Cableado de los eventos de la página
 * ══════════════════════════════════════════════════════════════════════ */

function bindEvents() {
  // Sincronización en vivo desde el editor .md hacia toda la página
  const runMdLiveSync = () => {
    sincronizarVistaDesdeMd();
    syncRunner(false);
  };
  const scheduleMdLiveSync = () => {
    clearTimeout(mdSyncTimer);
    mdSyncTimer = setTimeout(() => {
      mdSyncTimer = null;
      runMdLiveSync();
    }, 180);
  };
  const flushMdLiveSync = (force = false) => {
    const hadPending = mdSyncTimer !== null;
    clearTimeout(mdSyncTimer);
    mdSyncTimer = null;
    if (hadPending || force) runMdLiveSync();
  };

  // Feature: ruta del proyecto (<qa-project-route>)
  projectRouteCtrl = createProjectRoute('projectRoute', {
    theme: 'light',
    showRefresh: true,
    onConnect: detail => alConectarProyecto(detail),
    onDisconnect: () => alDesconectarProyecto(),
    onRefresh: () => actualizarDatosSinReiniciar(),
    onConfigChange: ({ config }) => {
      if (config?.RUTAS_DEFECTO) {
        CFG.RUTAS_DEFECTO = { ...CFG.RUTAS_DEFECTO, ...config.RUTAS_DEFECTO };
      }
    }
  });

  // Feature: consola de ejecución (<qa-runner>)
  const syncToggleRunnerBtn = open => {
    const btn = $('btnToggleRunner');
    if (!btn) return;
    btn.setAttribute('aria-expanded', String(Boolean(open)));
    btn.textContent = open ? '⚡ Consola pytest ▴' : '⚡ Consola pytest ▾';
  };

  runnerCtrl = createRunner('runnerConsole', {
    theme: 'light',
    onRunSuccess: () => actualizarDatosSinReiniciar(),
    onToggle: ({ open }) => syncToggleRunnerBtn(open)
  });

  $('btnToggleRunner')?.addEventListener('click', () => {
    runnerCtrl?.toggle();
  });

  $('pairSelect').addEventListener('change', e => cargarParActivo(e.target.value));

  // Switch de referencia (Mediana / Promedio) — declarado en HTML
  refModeSwitch = createSegmentedSwitch('segRefMode', {
    value: state.ui.refMode,
    onChange: nextMode => {
      state.ui.refMode = nextMode;
      if (!state.report.data) return;
      recalcularPuntuaciones(state.report.data, nextMode);
      render();
      refrescarListaTests(true, true);
      if (state.ui.tab === 'detalle') drawGlobalCharts();
      showToast(`Puntuación recalculada respecto a: ${nextMode === 'promedio' ? 'Promedio' : 'Mediana'}`, 'ok');
    }
  });

  // Switch flotante del panel izquierdo (Ficha / Editor .md) — declarado en HTML
  docViewSwitch = createSegmentedSwitch('segDocViewMode', {
    value: state.ui.docViewMode,
    onChange: nextMode => {
      flushMdLiveSync();
      setDocViewMode(nextMode);
    }
  });

  // Inicializar ambos componentes <qa-editor> (código .py y documentación .md)
  initEditors({
    onBeforeMdModeChange: () => flushMdLiveSync(),
    onMdInput: () => scheduleMdLiveSync(),
    onMdBlur: () => flushMdLiveSync(),
    onMdSave: async () => {
      flushMdLiveSync();
      await guardarMdActualizado();
    }
  });

  // Exportación: menú previo de selección y opción 1 a 1
  const esperarDescarga = () => new Promise(resolve => setTimeout(resolve, 150));

  const runExport = (format, btnId, idleLabel, builder, { defer = false } = {}) => {
    const btn = $(btnId);
    const fmtUpper = format.toUpperCase();

    btn.addEventListener('click', () => {
      if (!state.report.data) return;
      flushMdLiveSync();

      openExportDialog(format, ({ mode, indices, includeCharts, includeCode, separateReports }) => {
        const R = state.report.data;
        if (separateReports && !indices?.length) {
          return showToast('Selecciona al menos un test para exportar.', 'warn');
        }
        const scopedAll = separateReports ? null : filtrarInformePorTests(R, indices, mode);
        if (!separateReports && !scopedAll) {
          return showToast('Selecciona al menos un test para exportar.', 'warn');
        }

        btn.disabled = true;
        btn.textContent = separateReports
          ? `Generando ${fmtUpper} (1/${indices.length})...`
          : `Generando ${fmtUpper}...`;

        const exec = async () => {
          try {
            if (separateReports) {
              const selectedTests = indices.map(i => R.tests[i]).filter(Boolean);
              const codeByTest = includeCode ? await collectTestsCode(selectedTests) : null;
              for (let k = 0; k < indices.length; k++) {
                btn.textContent = `Generando ${fmtUpper} (${k + 1}/${indices.length})...`;
                const scoped = filtrarInformePorTests(R, [indices[k]], 'multi');
                if (!scoped) continue;
                await builder(scoped, { includeCharts, includeCode, codeByTest });
                if (k < indices.length - 1) await esperarDescarga();
              }
              if (indices.length > 1) {
                showToast(`✔ ${indices.length} informes ${fmtUpper} descargados por separado.`, 'ok');
              }
            } else {
              const codeByTest = includeCode ? await collectTestsCode(scopedAll.tests) : null;
              await builder(scopedAll, { includeCharts, includeCode, codeByTest });
            }
          } catch (x) {
            $('err').textContent = `Error ${fmtUpper}: ${x.message}`;
          } finally {
            btn.disabled = false;
            btn.textContent = idleLabel;
          }
        };

        if (defer) setTimeout(exec, 30);
        else exec();
      });
    });
  };

  runExport('pdf', 'btnPdf', 'Descargar informe PDF', buildPDF, { defer: true });
  runExport('md', 'btnMd', 'Descargar informe MD', buildMarkdown);

  // KPIs: copiar el hash del commit
  $('kpis').addEventListener('click', e => {
    const btn = e.target.closest('[data-action="copy-commit"]');
    if (!btn) return;
    const hash = btn.dataset.hash;
    copiarAlPortapapeles(hash, `Commit ${String(hash).slice(0, 7)} copiado`);
  });

  // Navegación del selector de vista / test y alta/baja de tests
  $('codeTestSel').addEventListener('change', async () => { flushMdLiveSync(); await seleccionarTest(); syncRunner(false); });
  $('btnPrevTest').addEventListener('click', async () => { flushMdLiveSync(); await moverTest(-1); syncRunner(false); });
  $('btnNextTest').addEventListener('click', async () => { flushMdLiveSync(); await moverTest(1); syncRunner(false); });
  $('btnAddTest').addEventListener('click', () => {
    if (!state.pairs.activeKey) return;
    flushMdLiveSync();
    openAddTestDialog({ usHint: inferUsMarker() }, spec => anadirNuevoTest(spec));
  });
  $('btnDeleteTest').addEventListener('click', async () => {
    flushMdLiveSync();
    await eliminarTestSeleccionado();
  });

  // Resize del panel dividido (CSS Grid)
  const handle = $('splitHandle');
  if (handle) {
    let dragging = false;
    handle.addEventListener('mousedown', () => {
      dragging = true;
      handle.classList.add('dragging');
      document.body.style.cursor = 'col-resize';
      document.body.style.userSelect = 'none';
    });
    window.addEventListener('mousemove', e => {
      if (!dragging) return;
      const wrap = $('splitWrap');
      const rect = wrap.getBoundingClientRect();
      const pct = Math.max(25, Math.min(72, ((e.clientX - rect.left) / rect.width) * 100));
      wrap.style.gridTemplateColumns = `minmax(300px, ${pct.toFixed(1)}%) 8px minmax(320px, 1fr)`;
    });
    window.addEventListener('mouseup', () => {
      if (!dragging) return;
      dragging = false;
      handle.classList.remove('dragging');
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
    });
  }

  // Aviso al salir con cambios sin guardar
  window.addEventListener('beforeunload', e => {
    const hasUnsavedCode = [...state.editor.files.values()].some(f => f.content !== f.savedContent);
    if (hasUnsavedCode || state.md.dirty) {
      e.preventDefault();
      e.returnValue = '';
    }
  });
}

/* ══════════════════════════════════════════════════════════════════════
 * 5 · Contexto de la feature runner
 * ══════════════════════════════════════════════════════════════════════ */

/**
 * Datos de dominio que la aplicación entrega a la feature runner.
 * La ruta del repositorio (`repo`) se sincroniza automáticamente mediante la
 * interacción `projectRoute:syncRepo->runner` en `features/interactions.js`.
 */
function runnerContext() {
  const R = state.report.data;
  const t = R?.tests?.[state.ui.testIdx] || null;
  const pair = state.pairs.map.get(state.pairs.activeKey);
  const presentIdx = t ? new Set(t.xs) : null;
  const missingHashes = (t && R?.commits)
    ? R.commits.filter((_, i) => !presentIdx.has(i)).map(c => c.hash)
    : [];

  const tests = R?.tests?.map(item => {
    const md = mdInfoDe(item);
    return {
      name: item.name,
      scoreText: testScoreLabel(item, { withDenominator: true }),
      estado: item.estado,
      bg: rgb(CFG.COLOR[item.estado]),
      icon: testStatusIcon(item),
      failing: item.failing,
      attention: testNeedsAttention(item),
      searchExtra: `${md?.labelId || ''} ${md?.data?.titulo || ''}`.trim()
    };
  }) || [];

  return {
    tab: state.ui.tab,
    test: t ? { name: t.name, fixHash: t.fixCommit?.hash || null, missingHashes } : null,
    tests,
    commits: R?.commits?.map(c => ({ hash: c.hash, fecha: c.fecha })) || [],
    csvName: pair?.csvName || '',
    usHint: inferUsMarker(t),
    pairLabel: pair?.label || ''
  };
}

/** Re-sincroniza la consola con el estado actual de la aplicación. */
function syncRunner(resetPairDefaults = false) {
  runnerCtrl?.updateContext(runnerContext(), { resetPairDefaults });
}

/* ══════════════════════════════════════════════════════════════════════
 * 6 · Arranque de la aplicación
 * ══════════════════════════════════════════════════════════════════════ */

async function initApp() {
  bindEvents();
  initDetalle();
  onTabShow('resumen', () => syncRunner(false));
  onTabShow('detalle', () => syncRunner(false));

  const cfgRes = await loadConfig();
  state.ui.refMode = CFG.REF_MODE;
  refModeSwitch?.setValue(state.ui.refMode, { silent: true });

  await runnerCtrl?.ready();
  syncRunner(false);

  if (!cfgRes.ok) {
    $('err').textContent = 'No se pudo cargar config.json (ejecuta la app desde un servidor local como http://localhost).';
  }
  await projectRouteCtrl?.hydrateFromConfig();
}

initApp();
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
  CFG, state, $, escapeHtml, SKIP_DIRS, PAIR_RE, IDB, ensurePermission,
  ServerDirHandle, loadConfig, rgb, defaultRouteName, cleanInputPath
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
  initRunner, updateContext,
  createSegmentedSwitch, showToast, copiarAlPortapapeles, descargarBlob
} from '../components/index.js';

const TEXT_CSV_COLS = new Set([
  'git_version', 'fecha_ejecucion', 'nombre_caso_prueba', 'resultado_final',
  'mensaje_error', 'ruta_completa', 'modulo_archivo', 'marcadores'
]);
const csvDynamicTyping = col => !TEXT_CSV_COLS.has(col);

let refModeSwitch = null;
let docViewSwitch = null;
let mdSyncTimer = null;
let lastAppliedPath = '';
let lastAttemptedInput = '';
let skipNextBlur = false;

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
  if (!state.project.dirHandle && !state.pairs.activeKey) {
    return showToast('Primero selecciona la carpeta del proyecto.', 'warn');
  }

  const btn = $('btnRefreshData');
  if (btn) { btn.disabled = true; btn.textContent = '⏳ Actualizando...'; }

  const prevPairKey = state.pairs.activeKey;
  const prevTab = state.ui.tab;
  const prevTestName = state.report.data?.tests?.[state.ui.testIdx]?.name || null;
  const prevExpanded = new Set(state.ui.expandedTests);
  const prevReportScroll = $('paneReport')?.scrollTop || 0;
  const prevEditorScrolls = getEditorsScroll();

  try {
    if (state.project.dirHandle) {
      const freshMap = new Map();
      await scanPairsDir(state.project.dirHandle, freshMap);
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
    if (btn) {
      btn.disabled = !state.project.dirHandle;
      btn.textContent = '🔄 Actualizar datos';
    }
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
 * 3 · Ruta del proyecto: conexión, bloqueo y config.json
 * ══════════════════════════════════════════════════════════════════════ */

function updateRoutesUI() {
  const connected = Boolean(state.project.dirHandle);
  const locked = Boolean(state.project.locked);
  const input = $('projPathInput');
  const bar = $('projPathBar');
  const btnSelect = $('btnRouteProj');
  const btnRefresh = $('btnRefreshData');
  const btnToggle = $('btnToggleRouteLock');

  $('boxProj').classList.toggle('connected', connected);

  if (input && document.activeElement !== input) {
    const displayPath = state.project.fullPath || state.project.dirHandle?.name || '';
    if (displayPath || !connected) {
      input.value = displayPath;
    }
  }

  if (bar) bar.classList.toggle('locked', locked);
  if (input) {
    input.readOnly = locked;
    input.setAttribute('aria-readonly', String(locked));
  }
  if (btnSelect) btnSelect.disabled = locked;
  if (btnRefresh) btnRefresh.disabled = !connected;

  if (btnToggle) {
    const hasCandidate = connected || Boolean(input?.value.trim());
    btnToggle.disabled = !locked && !hasCandidate;
    btnToggle.textContent = locked ? '🔓 Editar Ruta' : '🔒 Establecer Ruta';
    btnToggle.variant = locked ? 'default' : 'primary';
    btnToggle.title = locked
      ? 'Desbloquear para editar o seleccionar otra ruta'
      : 'Establecer ruta por defecto y bloquear edición';
  }
}

function desconectarProyecto({ clearInput = true } = {}) {
  clearTimeout(mdSyncTimer);
  mdSyncTimer = null;
  state.project.dirHandle = null;
  state.project.fullPath = '';
  state.project.pendingHandle = null;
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
  lastAppliedPath = '';
  lastAttemptedInput = '';
  destroyAllCharts();
  renderEditorForCurrentTest();
  renderMdEditorForCurrentTest();
  $('pairSelectorWrap').classList.add('hidden');
  $('defaultsBanner').classList.add('hidden');
  $('res').classList.add('hidden');
  $('err').textContent = '';
  if (clearInput && $('projPathInput')) $('projPathInput').value = '';
  updateRoutesUI();
}

async function conectarHandleProyecto(dirHandle, explicitPath, { silentToast = false } = {}) {
  state.project.dirHandle = dirHandle;
  state.project.fullPath = explicitPath || dirHandle.fullPath || dirHandle.name || '';
  state.project.pendingHandle = null;
  resetEditor();
  lastAppliedPath = state.project.fullPath;
  lastAttemptedInput = state.project.fullPath;
  $('defaultsBanner').classList.add('hidden');
  if ($('projPathInput')) $('projPathInput').value = state.project.fullPath;

  if (!dirHandle.isServerHandle && defaultRouteName() && dirHandle.name === defaultRouteName()) {
    try { await IDB.set('projDir', dirHandle); } catch (_) {}
  }

  updateRoutesUI();
  if (!silentToast) showToast('Proyecto conectado: ' + state.project.fullPath, 'ok');

  await cargarCarpetaPares(state.project.dirHandle);

  if (state.report.data && state.ui.tab === 'detalle') {
    await autoLoadCodeForCurrentTest(true);
  }
  syncRunner(false);
  updateRoutesUI();
}

/** Valida y aplica la ruta escrita o pegada en la entrada de texto. */
async function aplicarRutaDesdeTexto(rawValue) {
  const cleaned = cleanInputPath(rawValue);
  lastAttemptedInput = cleaned;

  if (!cleaned) {
    if (state.project.dirHandle || state.project.fullPath) {
      desconectarProyecto({ clearInput: true });
      showToast('Ruta borrada', 'ok');
    } else {
      updateRoutesUI();
    }
    return true;
  }

  if (cleaned === lastAppliedPath && state.project.dirHandle) {
    return true;
  }

  try {
    const resp = await fetch(`/api/fs/info?path=${encodeURIComponent(cleaned)}`, { cache: 'no-store' });
    const data = await resp.json();
    if (!resp.ok || !data.ok) {
      showToast(data.error || `No se encontró la carpeta: ${cleaned}`, 'err');
      updateRoutesUI();
      return false;
    }
    const handle = new ServerDirHandle(data.path, data.name);
    await conectarHandleProyecto(handle, data.path);
    return true;
  } catch (_) {
    showToast('Para cargar una ruta escrita manualmente, inicia la app con "python3 server.py" o usa 📂 Seleccionar.', 'warn');
    updateRoutesUI();
    return false;
  }
}

async function seleccionarRutaProyecto() {
  if (state.project.locked) return;

  // 1) Intentar selector nativo vía server.py para obtener la ruta absoluta real
  try {
    const initialDir = state.project.fullPath || cleanInputPath($('projPathInput')?.value);
    const resp = await fetch('/api/fs/pick-dir', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ initialDir })
    });
    if (resp.ok) {
      const data = await resp.json();
      if (data.ok) {
        if (data.cancelled || !data.path) return;
        const handle = new ServerDirHandle(data.path);
        await conectarHandleProyecto(handle, data.path);
        return;
      }
      // Si el selector nativo no está disponible, continuar con el fallback del navegador
    }
  } catch (_) { /* servidor local no activo; usar fallback del navegador */ }

  // 2) Respaldo: File System Access API del navegador
  if (!('showDirectoryPicker' in window)) {
    return showToast('Tu navegador no soporta selección de carpetas (usa Chrome/Edge o inicia con python3 server.py).', 'err');
  }
  try {
    const handle = await window.showDirectoryPicker({ mode: 'readwrite' });
    await conectarHandleProyecto(handle, handle.name);
  } catch (e) {
    if (e.name !== 'AbortError') showToast('Error al conectar proyecto: ' + e.message, 'err');
  }
}

/**
 * Guarda la configuración activa: directo sobre el handle conocido, con el selector
 * de archivos o, en último caso, como descarga.
 * @returns {'direct'|'saved'|'aborted'|'download'}
 */
async function persistConfigJson() {
  const jsonText = JSON.stringify(CFG, null, 2) + '\n';

  // 1) Si server.py está activo, guardar directo en config.json sin diálogos
  try {
    const resp = await fetch('/api/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: jsonText
    });
    if (resp.ok) {
      const data = await resp.json();
      if (data.ok) return 'direct';
    }
  } catch (_) { /* servidor local no disponible; usar respaldo del navegador */ }

  const blob = new Blob([jsonText], { type: 'application/json;charset=utf-8' });

  if (state.project.configFileHandle && await ensurePermission(state.project.configFileHandle, true)) {
    const w = await state.project.configFileHandle.createWritable();
    await w.write(jsonText);
    await w.close();
    return 'direct';
  }
  if ('showSaveFilePicker' in window) {
    try {
      const h = await window.showSaveFilePicker({
        suggestedName: 'config.json',
        types: [{ description: 'Configuración JSON', accept: { 'application/json': ['.json'] } }]
      });
      const w = await h.createWritable();
      await w.write(jsonText);
      await w.close();
      state.project.configFileHandle = h;
      await IDB.set('configFile', h);
      return 'saved';
    } catch (e) {
      if (e.name === 'AbortError') return 'aborted';
    }
  }
  descargarBlob(blob, 'config.json');
  return 'download';
}

/** Alterna entre editar la ruta (desbloqueado) y establecerla/guardarla (bloqueado). */
async function toggleBloqueoRuta() {
  if (state.project.locked) {
    state.project.locked = false;
    updateRoutesUI();
    const input = $('projPathInput');
    if (input) {
      input.focus();
      input.select();
    }
    return;
  }

  // Si hay texto editado aún sin aplicar, aplicarlo antes de bloquear
  const inputVal = cleanInputPath($('projPathInput')?.value);
  if (inputVal !== lastAppliedPath) {
    const ok = await aplicarRutaDesdeTexto(inputVal);
    if (!ok) return;
  }

  if (!state.project.dirHandle) {
    return showToast('Primero ingresa o selecciona una ruta de proyecto válida.', 'warn');
  }

  const routeToSave = state.project.fullPath || state.project.dirHandle.name;
  CFG.RUTAS_DEFECTO = { proyecto: routeToSave };

  if (!state.project.dirHandle.isServerHandle) {
    try {
      await IDB.set('projDir', state.project.dirHandle);
      await IDB.del('pairsDir');
    } catch (_) {}
  }

  const res = await persistConfigJson();
  if (res === 'aborted') return showToast('Guardado de config.json cancelado.', 'warn');

  state.project.locked = true;
  state.project.pendingHandle = null;
  $('defaultsBanner').classList.add('hidden');
  updateRoutesUI();
  showToast(
    res === 'download'
      ? '🔒 Ruta establecida (config.json descargado; reemplázalo en la carpeta de la app).'
      : '🔒 Ruta establecida y guardada en config.json.',
    'ok'
  );
}

async function quitarRutasPorDefecto() {
  CFG.RUTAS_DEFECTO = { proyecto: '' };
  try {
    await IDB.del('projDir');
    await IDB.del('pairsDir');
  } catch (_) {}

  const res = await persistConfigJson();
  if (res === 'aborted') showToast('Se limpió la ruta en memoria; recuerda actualizar config.json.', 'warn');

  state.project.locked = false;
  desconectarProyecto({ clearInput: true });
  showToast('Ruta por defecto eliminada.', 'ok');
}

async function reanudarRutasPorDefecto() {
  const pending = state.project.pendingHandle;
  if (!pending) return seleccionarRutaProyecto();

  const granted = await ensurePermission(pending, true);
  if (!granted) {
    return showToast('Permiso no concedido. Puedes reintentar o seleccionar la carpeta manualmente.', 'warn');
  }

  state.project.locked = true;
  await conectarHandleProyecto(pending, pending.name, { silentToast: true });
}

/** Recupera la ruta guardada en config.json (vía server.py o IndexedDB) al iniciar. */
async function hidratarRutasGuardadas() {
  const defName = defaultRouteName();
  let savedProj = null;

  try {
    state.project.configFileHandle = await IDB.get('configFile');
    savedProj = await IDB.get('projDir');
  } catch (_) { /* IndexedDB no disponible */ }

  if (!defName) return;

  // 1) Intentar conectar directamente vía server.py
  try {
    const resp = await fetch(`/api/fs/info?path=${encodeURIComponent(defName)}`, { cache: 'no-store' });
    const data = await resp.json();
    if (resp.ok && data.ok) {
      state.project.locked = true;
      await conectarHandleProyecto(new ServerDirHandle(data.path, data.name), data.path, { silentToast: true });
      return;
    }
    // El servidor respondió pero la carpeta ya no existe: mostrar en la barra editable
    state.project.fullPath = defName;
    state.project.locked = false;
    lastAttemptedInput = defName;
    if ($('projPathInput')) $('projPathInput').value = defName;
    updateRoutesUI();
    showToast(`La ruta guardada no existe: ${defName}`, 'warn');
    return;
  } catch (_) { /* server.py no disponible; usar flujo del navegador */ }

  // 2) Respaldo navegador (IndexedDB + permisos)
  let needPrompt = false;
  if (savedProj && savedProj.name === defName) {
    if (await ensurePermission(savedProj, false)) {
      state.project.locked = true;
      await conectarHandleProyecto(savedProj, savedProj.name, { silentToast: true });
      return;
    }
    state.project.pendingHandle = savedProj;
    needPrompt = true;
  }

  state.project.fullPath = defName;
  state.project.locked = false;
  lastAttemptedInput = defName;
  if ($('projPathInput')) $('projPathInput').value = defName;

  if (needPrompt) {
    $('defaultsBannerTxt').textContent =
      `Ruta por defecto encontrada (${defName}). Haz clic para reactivar los permisos del navegador:`;
    $('btnResumeDefaults').textContent = '🔗 Reanudar ruta por defecto';
    $('btnResumeDefaults').classList.remove('hidden');
    $('defaultsBanner').classList.remove('hidden');
  } else if (!state.project.dirHandle) {
    $('defaultsBannerTxt').textContent =
      `Ruta por defecto declarada (${defName}), pero este navegador aún no tiene permiso sobre ella:`;
    $('btnResumeDefaults').textContent = `📂 Seleccionar "${defName}"`;
    $('btnResumeDefaults').classList.remove('hidden');
    $('defaultsBanner').classList.remove('hidden');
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

  // Barra de ruta del proyecto
  const pathInput = $('projPathInput');
  const btnSelect = $('btnRouteProj');
  const btnToggleLock = $('btnToggleRouteLock');

  // Evitar que el blur del input compita con el clic en Seleccionar o Establecer Ruta
  btnSelect.addEventListener('mousedown', () => { skipNextBlur = true; });
  btnToggleLock.addEventListener('mousedown', () => { skipNextBlur = true; });

  pathInput.addEventListener('input', () => {
    if (state.project.locked) return;
    updateRoutesUI();
  });
  pathInput.addEventListener('keydown', async e => {
    if (state.project.locked) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      skipNextBlur = true;
      await aplicarRutaDesdeTexto(pathInput.value);
      pathInput.blur();
      skipNextBlur = false;
    }
  });
  pathInput.addEventListener('blur', async () => {
    if (skipNextBlur) {
      skipNextBlur = false;
      return;
    }
    if (state.project.locked) return;
    const val = cleanInputPath(pathInput.value);
    if (val === lastAppliedPath || val === lastAttemptedInput) return;
    await aplicarRutaDesdeTexto(val);
  });

  btnSelect.addEventListener('click', () => {
    skipNextBlur = false;
    seleccionarRutaProyecto();
  });
  btnToggleLock.addEventListener('click', () => {
    skipNextBlur = false;
    toggleBloqueoRuta();
  });

  $('pairSelect').addEventListener('change', e => cargarParActivo(e.target.value));
  $('btnBannerClear').addEventListener('click', quitarRutasPorDefecto);
  $('btnResumeDefaults').addEventListener('click', reanudarRutasPorDefecto);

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

  // Botón actualizar datos sin reiniciar UI
  $('btnRefreshData').addEventListener('click', () => actualizarDatosSinReiniciar());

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
 * 5 · Contexto del componente runner
 * ══════════════════════════════════════════════════════════════════════ */

/**
 * Datos que la aplicación entrega al componente runner.
 * Es la única vía por la que la consola conoce el estado de la app.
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
    pairLabel: pair?.label || '',
    repo: state.project.dirHandle?.isServerHandle ? state.project.fullPath : ''
  };
}

/** Re-sincroniza la consola con el estado actual de la aplicación. */
function syncRunner(resetPairDefaults = false) {
  updateContext(runnerContext(), { resetPairDefaults });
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

  await initRunner({
    context: runnerContext(),
    onRunSuccess: () => actualizarDatosSinReiniciar(),
    onTabShow
  });
  if (!cfgRes.ok) {
    $('err').textContent = 'No se pudo cargar config.json (ejecuta la app desde un servidor local como http://localhost).';
  }
  await hidratarRutasGuardadas();
  updateRoutesUI();
}

initApp();

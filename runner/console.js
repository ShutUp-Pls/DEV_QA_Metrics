// runner/console.js — COMPONENTE: consola de ejecución de pytest_history_oev.sh.
//
// Este directorio concentra TODO lo relativo a la herramienta de re-ejecución:
//
//   runner/console.js             ← la consola (este módulo)
//   runner/config.json            ← su configuración (script, rama, venv…)
//   runner/pytest_history_oev.sh  ← el script que se ejecuta
//
// Reglas del componente:
//   · No importa NADA de js/ ni de otros componentes (components/, charts/).
//   · Es agnóstico de datos: no sabe qué es un test ni un commit del informe.
//   · Se usa solo desde fuera, mediante su API pública.
//
// API pública:
//
//   initRunner({ context, ui, onRunSuccess, onTabShow })  → monta la consola
//   updateContext(context, { resetPairDefaults })          → sincroniza el contexto
//
// El contexto (datos) y las piezas de interfaz (ui) los entrega js/, que es el
// único que habla con este componente:
//
//   context = {
//     tab:        'resumen' | 'detalle',
//     test:       { name, fixHash } | null,   // test seleccionado
//     commits:    [{ hash, fecha }],           // commits conocidos
//     csvName:    '1-us-01.csv',
//     usHint:     'us01',                      // marker de historia detectado
//     pairLabel:  '1-us-01',
//     repo:       '/ruta/al/repo'
//   }
//   ui = { createSegmentedSwitch, showToast, copiarAlPortapapeles }
//
// La configuración del runner (script, rama, ejecuciones…) sale de SU propio
// config.json, no del de la aplicación.

/* ══════════════════════════════════════════════════════════════════════
 * 1 · Estado, configuración y preferencias del componente
 * ══════════════════════════════════════════════════════════════════════ */

const PREFS_KEY = 'qa_runner_prefs_v1';
const CONSOLE_BOTTOM_EPS = 4;

const DEFAULT_CONFIG = {
  script: 'runner/pytest_history_oev.sh',
  recoverScript: 'runner/recover_pytest_history.sh',
  repo: '',
  rama: 'main',
  ejecuciones: 5,
  fuente: 'worktree',
  venv: '',
  timeout: 0
};

// Estado propio del componente.
const runnerState = {
  open: false,
  serverAvailable: false,
  recoverAvailable: false,
  running: false,
  eventSource: null,
  config: { ...DEFAULT_CONFIG },
  testMode: 'all',            // 'all' | 'selected'
  selectedTests: new Set(),
  testSearch: '',
  initializedTests: false,
  commitMode: 'selected',     // 'selected' | 'all' | 'missing'
  selectedCommits: new Set(),
  commitSearch: '',
  initializedCommits: false
};

let context = null;
let ui = null;
let onSuccessCb = null;
let consolePinned = true;

const $ = id => document.getElementById(id);
const escapeHtml = s => String(s ?? '').replace(/[&<>"']/g, m => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
}[m]));

const isDetailMode = () => context?.tab === 'detalle';
const getLastCommitHash = () => {
  const commits = context?.commits || [];
  return commits.length ? commits[commits.length - 1].hash : '';
};

function loadPrefs() {
  try { return JSON.parse(localStorage.getItem(PREFS_KEY) || '{}'); }
  catch (_) { return {}; }
}

function savePrefs() {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify({
      branch: $('runBranch')?.value || '',
      execs: $('runExecs')?.value || '',
      fuente: $('runFuente')?.value || 'worktree',
      venv: $('runVenv')?.value || '',
      timeout: $('runTimeout')?.value || '0',
      autoRefresh: Boolean($('runAutoRefresh')?.checked)
    }));
  } catch (_) {}
}

/** Carga la configuración del propio componente (runner/config.json). */
async function loadOwnConfig() {
  try {
    const url = new URL('./config.json', import.meta.url).href;
    const resp = await fetch(url, { cache: 'no-store' });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const data = await resp.json();
    runnerState.config = { ...DEFAULT_CONFIG, ...data };
  } catch (_) {
    runnerState.config = { ...DEFAULT_CONFIG };
  }
  return runnerState.config;
}

/* ══════════════════════════════════════════════════════════════════════
 * 2 · Panel: visibilidad y modo (general / test actual)
 * ══════════════════════════════════════════════════════════════════════ */

function setServerVisual(kind, text) {
  const dot = $('runnerServerDot');
  const badge = $('runnerServerBadge');
  if (dot) dot.className = `runner-dot ${kind}`;
  if (badge) badge.textContent = text;
}

function toggleRunnerPanel(force) {
  const open = typeof force === 'boolean' ? force : !runnerState.open;
  runnerState.open = open;
  $('runnerPanel')?.classList.toggle('hidden', !open);
  const btn = $('btnToggleRunner');
  if (btn) {
    btn.setAttribute('aria-expanded', String(open));
    btn.textContent = open ? '⚡ Consola pytest ▴' : '⚡ Consola pytest ▾';
  }
  if (open) {
    updateContext(context);
    checkRunnerServer();
    if (consolePinned) scrollConsoleToBottom();
  }
}

function applyRunnerModeUI() {
  const detail = isDetailMode();

  const modeBadge = $('runnerModeBadge');
  if (modeBadge) {
    modeBadge.textContent = detail ? 'Modo test actual (Detallado)' : 'Modo general (Resumen)';
    modeBadge.className = `runner-mode-badge ${detail ? 'detail' : 'general'}`;
  }

  // En Detallado el test y la historia ya se eligieron arriba: se oculta el bloque 1
  $('runStepTests')?.classList.toggle('hidden', detail);

  const commitsLbl = $('runStepCommitsLbl');
  if (commitsLbl) {
    commitsLbl.textContent = detail
      ? 'Selección de commits'
      : '2 · ¿En qué commits?';
  }

  $('runAdvUsWrap')?.classList.toggle('hidden', detail);
  $('runAdvCsvWrap')?.classList.toggle('hidden', detail);
}

/* ══════════════════════════════════════════════════════════════════════
 * 3 · Contexto y selectores unificados (tests y commits)
 * ══════════════════════════════════════════════════════════════════════ */

function syncTestSelectionOnContext({ resetPairDefaults = false } = {}) {
  const tests = context?.tests || [];
  const validSet = new Set(tests.map(t => t.name));

  if (!tests.length) {
    runnerState.selectedTests.clear();
    if (resetPairDefaults) {
      runnerState.testMode = 'all';
      runnerState.testSearch = '';
      runnerState.initializedTests = false;
      if ($('runTestSearch')) $('runTestSearch').value = '';
    }
    return;
  }

  if (resetPairDefaults || !runnerState.initializedTests) {
    runnerState.testMode = 'all';
    runnerState.testSearch = '';
    if ($('runTestSearch')) $('runTestSearch').value = '';
    runnerState.selectedTests = new Set(validSet);
    runnerState.initializedTests = true;
    return;
  }

  if (runnerState.testMode === 'all') {
    runnerState.selectedTests = new Set(validSet);
    return;
  }

  runnerState.selectedTests = new Set(
    [...runnerState.selectedTests].filter(name => validSet.has(name))
  );
}

function renderTestPicker() {
  const listEl = $('runTestList');
  const summaryEl = $('runTestSummary');
  const btnAll = $('btnTestsAll');
  if (!listEl) return;

  const tests = context?.tests || [];

  if (btnAll) {
    const active = runnerState.testMode === 'all';
    btnAll.setAttribute('variant', active ? 'primary' : 'default');
    btnAll.setAttribute('aria-pressed', String(active));
  }

  if (!tests.length) {
    listEl.innerHTML = '<div class="runner-picker-empty">Sin tests cargados en el CSV.</div>';
  } else {
    const q = runnerState.testSearch.trim().toLowerCase();
    const visible = tests.filter(t => {
      if (!q) return true;
      return `${t.name} ${t.searchExtra || ''} ${t.estado || ''}`.toLowerCase().includes(q);
    });

    if (!visible.length) {
      listEl.innerHTML = '<div class="runner-picker-empty">No hay tests que coincidan con la búsqueda.</div>';
    } else {
      listEl.innerHTML = visible.map(t => {
        const checked = runnerState.selectedTests.has(t.name);
        return `<label class="runner-picker-item${checked ? ' is-selected' : ''}">
          <input type="checkbox" name="runTestChoice" value="${escapeHtml(t.name)}"${checked ? ' checked' : ''}>
          <span class="runner-test-icon">${escapeHtml(t.icon || '')}</span>
          <span class="runner-test-name" title="${escapeHtml(t.name)}">${escapeHtml(t.name)}</span>
          <span class="pill runner-item-pill" style="background:${escapeHtml(t.bg || '#e5e7eb')};color:#111827">${escapeHtml(t.scoreText || '')}</span>
        </label>`;
      }).join('');
    }
  }

  if (!summaryEl) return;

  if (runnerState.testMode === 'all') {
    summaryEl.textContent = `Toda la historia (${tests.length} tests)`;
    return;
  }

  const count = runnerState.selectedTests.size;
  if (count === 0) {
    summaryEl.textContent = 'Ningún test seleccionado';
  } else if (count === 1) {
    const onlyName = [...runnerState.selectedTests][0];
    summaryEl.textContent = `1 test seleccionado (${onlyName})`;
  } else {
    summaryEl.textContent = `${count} de ${tests.length} tests seleccionados`;
  }
}

function syncCommitSelectionOnContext({ resetPairDefaults = false } = {}) {
  const commits = context?.commits || [];
  const validSet = new Set(commits.map(c => c.hash));
  const lastHash = getLastCommitHash();

  if (!commits.length) {
    runnerState.selectedCommits.clear();
    if (resetPairDefaults) {
      runnerState.commitMode = 'selected';
      runnerState.commitSearch = '';
      runnerState.initializedCommits = false;
      if ($('runCommitSearch')) $('runCommitSearch').value = '';
    }
    return;
  }

  if (resetPairDefaults || !runnerState.initializedCommits) {
    runnerState.commitMode = 'selected';
    runnerState.commitSearch = '';
    if ($('runCommitSearch')) $('runCommitSearch').value = '';
    runnerState.selectedCommits = new Set(lastHash ? [lastHash] : []);
    runnerState.initializedCommits = true;
    return;
  }

  if (runnerState.commitMode === 'all') {
    runnerState.selectedCommits = new Set(validSet);
    return;
  }

  if (runnerState.commitMode === 'missing') {
    const missing = isDetailMode() ? (context?.test?.missingHashes || []) : [];
    runnerState.selectedCommits = new Set(missing.filter(h => validSet.has(h)));
    return;
  }

  const prevSize = runnerState.selectedCommits.size;
  runnerState.selectedCommits = new Set(
    [...runnerState.selectedCommits].filter(h => validSet.has(h))
  );
  if (prevSize > 0 && runnerState.selectedCommits.size === 0 && lastHash) {
    runnerState.selectedCommits.add(lastHash);
  }
}

function renderCommitPicker() {
  const listEl = $('runCommitList');
  const summaryEl = $('runCommitSummary');
  const btnAll = $('btnCommitsAll');
  const btnMissing = $('btnCommitsMissing');
  if (!listEl) return;

  const commits = context?.commits || [];
  const detail = isDetailMode();
  const lastHash = getLastCommitHash();
  const fixHash = detail ? (context?.test?.fixHash || null) : null;
  const missingSet = new Set(detail ? (context?.test?.missingHashes || []) : []);

  if (btnAll) {
    const active = runnerState.commitMode === 'all';
    btnAll.setAttribute('variant', active ? 'primary' : 'default');
    btnAll.setAttribute('aria-pressed', String(active));
  }
  if (btnMissing) {
    const active = runnerState.commitMode === 'missing';
    btnMissing.setAttribute('variant', active ? 'primary' : 'default');
    btnMissing.setAttribute('aria-pressed', String(active));
  }

  if (!commits.length) {
    listEl.innerHTML = '<div class="runner-picker-empty">Sin commits registrados en el CSV.</div>';
  } else {
    const q = runnerState.commitSearch.trim().toLowerCase();
    const rev = [...commits].reverse();
    const visible = rev.filter(c => {
      if (!q) return true;
      const isLast = c.hash === lastHash;
      const isFix = Boolean(fixHash && c.hash === fixHash);
      const isMissing = missingSet.has(c.hash);
      const hay = [
        c.hash,
        c.fecha,
        isLast ? 'ultimo último' : '',
        isFix ? 'fix solucion solución' : '',
        isMissing ? 'faltante' : ''
      ].join(' ').toLowerCase();
      return hay.includes(q);
    });

    if (!visible.length) {
      listEl.innerHTML = '<div class="runner-picker-empty">No hay commits que coincidan con la búsqueda.</div>';
    } else {
      listEl.innerHTML = visible.map(c => {
        const checked = runnerState.selectedCommits.has(c.hash);
        const isLast = c.hash === lastHash;
        const isFix = Boolean(fixHash && c.hash === fixHash);
        const isMissing = missingSet.has(c.hash);
        const tags = [
          isLast ? '<span class="pill pill-info runner-item-pill">último</span>' : '',
          isFix ? '<span class="pill pill-ok runner-item-pill">fix</span>' : '',
          isMissing ? '<span class="pill pill-warn runner-item-pill">faltante</span>' : ''
        ].filter(Boolean).join('');

        return `<label class="runner-picker-item${checked ? ' is-selected' : ''}">
          <input type="checkbox" name="runCommitChoice" value="${escapeHtml(c.hash)}"${checked ? ' checked' : ''}>
          <code class="runner-commit-hash" title="${escapeHtml(c.hash)}">${escapeHtml(c.hash.slice(0, 7))}</code>
          <span class="runner-commit-date">${escapeHtml(String(c.fecha || '').slice(0, 16))}</span>
          <span class="runner-commit-tags">${tags}</span>
        </label>`;
      }).join('');
    }
  }

  if (!summaryEl) return;

  if (runnerState.commitMode === 'all') {
    summaryEl.textContent = detail
      ? 'Todos los commits de la rama · solo este test (--reemplazar y --estricto)'
      : 'Todos los commits de la rama (--reemplazar)';
    return;
  }

  if (runnerState.commitMode === 'missing') {
    if (detail && missingSet.size > 0) {
      summaryEl.textContent = `Solo faltantes · ${missingSet.size} sin registro en CSV + detección automática en rama`;
    } else {
      summaryEl.textContent = 'Solo faltantes · detecta automáticamente commits pendientes en la rama';
    }
    return;
  }

  const count = runnerState.selectedCommits.size;
  if (count === 0) {
    summaryEl.textContent = 'Ningún commit seleccionado';
  } else if (count === 1) {
    const onlyHash = [...runnerState.selectedCommits][0];
    summaryEl.textContent = onlyHash === lastHash
      ? `1 commit seleccionado (${onlyHash.slice(0, 7)} · último)`
      : `1 commit seleccionado (${onlyHash.slice(0, 7)})`;
  } else {
    summaryEl.textContent = `${count} de ${commits.length} commits seleccionados`;
  }
}

/**
 * Recibe el contexto actual desde la aplicación y re-sincroniza la consola.
 * @param {object} ctx Contexto descrito en la cabecera del módulo.
 * @param {object} [opts]
 * @param {boolean} [opts.resetPairDefaults] Sobrescribe --us/--csv y reinicia selecciones.
 */
export function updateContext(ctx, { resetPairDefaults = false } = {}) {
  if (ctx) context = ctx;

  syncTestSelectionOnContext({ resetPairDefaults });
  syncCommitSelectionOnContext({ resetPairDefaults });

  if (resetPairDefaults || !$('runUsInput').value.trim()) {
    $('runUsInput').value = context?.usHint || '';
  }
  if (resetPairDefaults || !$('runCsvInput').value.trim()) {
    $('runCsvInput').value = context?.csvName || '';
  }

  applyRunnerModeUI();
  renderTestPicker();
  renderCommitPicker();
  renderCommandPreview();
}

/* ══════════════════════════════════════════════════════════════════════
 * 4 · Parámetros de la ejecución
 * ══════════════════════════════════════════════════════════════════════ */

/** Parámetros de la ejecución derivados del estado del formulario. */
function buildRunnerPayload() {
  const detail = isDetailMode();
  const t = context?.test || null;

  let tests = '';
  let us = '';
  let csv = '';

  if (detail) {
    tests = t?.name || '';
    us = context?.usHint || '';
    csv = context?.csvName || '';
  } else {
    if (runnerState.testMode === 'selected') {
      const orderedTests = (context?.tests || [])
        .filter(item => runnerState.selectedTests.has(item.name))
        .map(item => item.name);
      tests = orderedTests.join(',');
    }
    us = $('runUseUs').checked ? $('runUsInput').value.trim() : '';
    csv = $('runUseCsv').checked ? $('runCsvInput').value.trim() : '';
  }

  let commits = '';
  if (runnerState.commitMode === 'selected') {
    const orderedCommits = (context?.commits || [])
      .filter(c => runnerState.selectedCommits.has(c.hash))
      .map(c => c.hash.slice(0, 7));
    commits = orderedCommits.join(',');
  }

  const strictTest = detail ? (t?.name || '') : '';
  const replace = runnerState.commitMode === 'all'
    || (runnerState.commitMode === 'selected' && !detail && runnerState.testMode === 'all');

  return {
    us,
    csv,
    tests,
    strictTest,
    commits,
    replace,
    execs: Math.max(1, parseInt($('runExecs').value, 10) || 5),
    branch: $('runBranch').value.trim() || 'main',
    fuente: $('runFuente').value || 'worktree',
    venv: $('runVenv').value.trim(),
    timeout: Math.max(0, parseInt($('runTimeout').value, 10) || 0),
    extra: $('runExtra').value.trim(),
    repo: context?.repo || runnerState.config.repo || ''
  };
}

/** Ruta del script relativa a la carpeta de la app (para que sea copiable tal cual). */
function scriptCommand() {
  const scriptName = runnerState.config.script || DEFAULT_CONFIG.script;
  if (scriptName.startsWith('/')) return scriptName;
  return `./${scriptName.replace(/^\.\//, '')}`;
}

/** Ruta del script de recuperación relativa a la carpeta de la app. */
function recoverScriptCommand() {
  const scriptName = runnerState.config.recoverScript || DEFAULT_CONFIG.recoverScript;
  if (scriptName.startsWith('/')) return scriptName;
  return `./${scriptName.replace(/^\.\//, '')}`;
}

/** Comando de shell equivalente para la recuperación del repositorio. */
function buildRecoverCliPreview({ repo = '', branch = '' } = {}) {
  const parts = [];
  if (repo) parts.push(`REPO=${shellQuote(repo)}`);
  if (branch && branch !== 'main') parts.push(`RAMA=${shellQuote(branch)}`);
  parts.push(recoverScriptCommand());
  return parts.join(' ');
}

/** Comando de shell equivalente a la ejecución (vista previa y "copiar"). */
function buildCliPreview(p = buildRunnerPayload()) {
  const parts = [];
  if (p.repo) parts.push(`REPO=${shellQuote(p.repo)}`);
  if (p.branch && p.branch !== 'main') parts.push(`RAMA=${shellQuote(p.branch)}`);
  if (p.execs !== 5) parts.push(`EJECUCIONES=${p.execs}`);
  if (p.fuente && p.fuente !== 'worktree') parts.push(`FUENTE=${shellQuote(p.fuente)}`);
  if (p.venv) parts.push(`VENV=${shellQuote(p.venv)}`);
  if (p.timeout > 0) parts.push(`TIMEOUT=${p.timeout}`);

  parts.push(scriptCommand());

  if (p.us) parts.push('--us', shellQuote(p.us));
  if (p.csv) parts.push('--csv', shellQuote(p.csv));
  if (p.commits) parts.push('--commit', shellQuote(p.commits));
  if (p.tests) parts.push('--test', shellQuote(p.tests));
  if (p.strictTest) parts.push('--estricto');
  if (p.replace) parts.push('--reemplazar');
  if (p.extra) parts.push('--', p.extra);

  return parts.join(' ');
}

function renderCommandPreview() {
  const el = $('runCmdPreview');
  if (el) el.textContent = buildCliPreview();
}

/* ══════════════════════════════════════════════════════════════════════
 * 5 · Salida de la consola
 * ══════════════════════════════════════════════════════════════════════ */

function setRunningUI(running) {
  runnerState.running = running;
  $('btnRunScript').disabled = running || !runnerState.serverAvailable;
  $('btnRunScript').classList.toggle('hidden', running);
  $('btnStopScript').classList.toggle('hidden', !running);
  $('btnStopScript').disabled = !running;
  const btnRec = $('btnRecoverRepo');
  if (btnRec) {
    btnRec.disabled = running || !runnerState.recoverAvailable;
  }
}

function isConsoleAtBottom(el) {
  return el.scrollHeight - (el.scrollTop + el.clientHeight) <= CONSOLE_BOTTOM_EPS;
}

function updateConsolePinUI() {
  const btn = $('btnPinConsole');
  if (!btn) return;
  btn.classList.toggle('hidden', consolePinned);
}

function scrollConsoleToBottom() {
  const out = $('runConsoleOutput');
  if (!out) return;
  consolePinned = true;
  out.scrollTop = out.scrollHeight;
  updateConsolePinUI();
}

function appendConsole(line) {
  const out = $('runConsoleOutput');
  if (!out) return;
  const prefix = out.childNodes.length ? '\n' : '';
  out.append(document.createTextNode(prefix + line));
  if (consolePinned) {
    out.scrollTop = out.scrollHeight;
  }
}

/* ══════════════════════════════════════════════════════════════════════
 * 6 · Servidor y streaming
 * ══════════════════════════════════════════════════════════════════════ */

async function checkRunnerServer() {
  try {
    const resp = await fetch('/api/runner/status', { cache: 'no-store' });
    if (!resp.ok) throw new Error('no backend');
    const data = await resp.json();
    runnerState.serverAvailable = Boolean(data.ok && data.scriptFound);
    runnerState.recoverAvailable = Boolean(data.ok && data.recoverScriptFound);

    if (data.scriptFound) {
      setServerVisual(data.running ? 'run' : 'ok', data.running ? 'Ejecutando...' : 'Servidor listo');
      if (data.running && !runnerState.eventSource) attachStream(0);
    } else {
      setServerVisual('err', `Script no encontrado (${data.scriptPath})`);
    }
    setRunningUI(Boolean(data.running));
  } catch (_) {
    runnerState.serverAvailable = false;
    runnerState.recoverAvailable = false;
    setServerVisual('warn', 'Solo copiar comando (inicia con: python3 server.py)');
    setRunningUI(false);
  }
}

function attachStream(fromIdx = 0) {
  if (runnerState.eventSource) {
    runnerState.eventSource.close();
    runnerState.eventSource = null;
  }
  const es = new EventSource(`/api/runner/stream?from=${fromIdx}`);
  runnerState.eventSource = es;

  es.addEventListener('log', e => {
    try { appendConsole(JSON.parse(e.data)); }
    catch (_) { appendConsole(e.data); }
  });

  es.addEventListener('done', async e => {
    es.close();
    runnerState.eventSource = null;
    let rc = -1;
    try { rc = JSON.parse(e.data).exitCode; } catch (_) {}

    setRunningUI(false);
    setServerVisual('ok', 'Servidor listo');

    if (rc === 0) {
      appendConsole('\n[✔ Ejecución finalizada con éxito (exit 0)]');
      $('runnerStatusTxt').textContent = 'Finalizado correctamente (exit 0)';
      ui?.showToast?.('✔ Script finalizado correctamente', 'ok');
      if ($('runAutoRefresh')?.checked && typeof onSuccessCb === 'function') {
        await onSuccessCb();
      }
    } else {
      appendConsole(`\n[✖ Ejecución terminada con código ${rc}]`);
      $('runnerStatusTxt').textContent = `Finalizado con código ${rc}`;
      ui?.showToast?.(`El script terminó con código ${rc}`, rc === 130 ? 'warn' : 'err');
    }
  });

  es.onerror = () => {
    if (runnerState.eventSource === es) {
      es.close();
      runnerState.eventSource = null;
      setRunningUI(false);
      setServerVisual('warn', 'Conexión perdida');
      $('runnerStatusTxt').textContent = 'Se perdió la conexión con el servidor.';
    }
  };
}

async function executeRunner() {
  if (!runnerState.serverAvailable) {
    return ui?.showToast?.('Inicia la app con "python3 server.py" para ejecutar directo.', 'warn');
  }

  const detail = isDetailMode();
  const payload = buildRunnerPayload();

  if (detail) {
    if (!payload.tests) return ui?.showToast?.('No hay ningún test seleccionado en Análisis detallado.', 'warn');
    if (!payload.csv) return ui?.showToast?.('No se detectó el CSV activo de la historia.', 'warn');
  } else {
    if (runnerState.testMode === 'selected' && !payload.tests) {
      return ui?.showToast?.('Selecciona al menos un test para ejecutar.', 'warn');
    }
  }
  if (runnerState.commitMode === 'selected' && !payload.commits) {
    return ui?.showToast?.('Selecciona al menos un commit para ejecutar.', 'warn');
  }

  savePrefs();
  $('runConsoleOutput').textContent = `$ ${buildCliPreview(payload)}\n`;
  scrollConsoleToBottom();
  $('runnerStatusTxt').textContent = 'Ejecutando pytest_history_oev.sh...';
  setRunningUI(true);

  try {
    const resp = await fetch('/api/runner/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await resp.json();
    if (!resp.ok || !data.ok) throw new Error(data.error || `HTTP ${resp.status}`);
    setServerVisual('run', 'Ejecutando...');
    attachStream(0);
  } catch (e) {
    setRunningUI(false);
    appendConsole(`[ERROR] ${e.message}`);
    $('runnerStatusTxt').textContent = `Error: ${e.message}`;
    ui?.showToast?.('Error al iniciar script: ' + e.message, 'err');
  }
}

async function executeRecover() {
  if (!runnerState.recoverAvailable) {
    return ui?.showToast?.('Script de recuperación no disponible (inicia con "python3 server.py").', 'warn');
  }

  const okConfirm = confirm(
    '¿Recuperar el repositorio de una ejecución interrumpida?\n\n' +
    'Esto limpiará los archivos temporales del commit actual, volverá a la rama original y aplicará el stash de pytest_history_oev.sh si existe.'
  );
  if (!okConfirm) return;

  const p = buildRunnerPayload();
  const payload = { repo: p.repo, branch: p.branch };

  $('runConsoleOutput').textContent = `$ ${buildRecoverCliPreview(payload)}\n`;
  scrollConsoleToBottom();
  $('runnerStatusTxt').textContent = 'Ejecutando recover_pytest_history.sh...';
  setRunningUI(true);

  try {
    const resp = await fetch('/api/runner/recover', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await resp.json();
    if (!resp.ok || !data.ok) throw new Error(data.error || `HTTP ${resp.status}`);
    setServerVisual('run', 'Recuperando repo...');
    attachStream(0);
  } catch (e) {
    setRunningUI(false);
    appendConsole(`[ERROR] ${e.message}`);
    $('runnerStatusTxt').textContent = `Error: ${e.message}`;
    ui?.showToast?.('Error al recuperar repo: ' + e.message, 'err');
  }
}

async function stopRunner() {
  try {
    const resp = await fetch('/api/runner/stop', { method: 'POST' });
    const data = await resp.json();
    $('runnerStatusTxt').textContent = data.message || 'Deteniendo...';
    ui?.showToast?.(data.message || 'Señal de detención enviada', 'warn');
  } catch (e) {
    ui?.showToast?.('No se pudo detener el proceso: ' + e.message, 'err');
  }
}

/* ══════════════════════════════════════════════════════════════════════
 * 7 · API pública del componente
 * ══════════════════════════════════════════════════════════════════════ */

/**
 * Monta la consola y registra sus escuchas.
 * @param {object} cfg
 * @param {object} [cfg.context]  Contexto inicial (ver cabecera del módulo).
 * @param {object} [cfg.ui]       { createSegmentedSwitch, showToast, copiarAlPortapapeles }.
 * @param {() => Promise<void>|void} [cfg.onRunSuccess] Se llama tras una ejecución con éxito.
 * @param {(name: string, fn: Function) => void} [cfg.onTabShow] Suscripción a cambios de pestaña.
 * @returns {Promise<void>} Resuelve cuando la configuración propia está cargada.
 */
export async function initRunner({ context: ctx, ui: uiApi, onRunSuccess, onTabShow } = {}) {
  ui = uiApi || null;
  onSuccessCb = onRunSuccess || null;

  await loadOwnConfig();

  const prefs = loadPrefs();
  const rcfg = runnerState.config;
  $('runBranch').value = prefs.branch || rcfg.rama || 'main';
  $('runExecs').value = prefs.execs || rcfg.ejecuciones || 5;
  $('runFuente').value = prefs.fuente || rcfg.fuente || 'worktree';
  $('runVenv').value = prefs.venv ?? rcfg.venv ?? '';
  $('runTimeout').value = prefs.timeout ?? rcfg.timeout ?? 0;
  if (typeof prefs.autoRefresh === 'boolean') $('runAutoRefresh').checked = prefs.autoRefresh;

  $('btnToggleRunner')?.addEventListener('click', () => toggleRunnerPanel());
  $('btnCloseRunner')?.addEventListener('click', () => toggleRunnerPanel(false));
  $('btnRecoverRepo')?.addEventListener('click', executeRecover);

  // Toggle de opciones avanzadas
  $('btnToggleAdv')?.addEventListener('click', () => {
    const box = $('runnerAdvBox');
    const hidden = box.classList.toggle('hidden');
    $('btnToggleAdv').setAttribute('aria-expanded', String(!hidden));
    $('btnToggleAdv').textContent = hidden ? '⚙ Opciones avanzadas ▾' : '⚙ Opciones avanzadas ▴';
  });

  // Selector unificado de tests (solo visible en Resumen)
  $('runTestSearch')?.addEventListener('input', e => {
    runnerState.testSearch = e.target.value;
    renderTestPicker();
  });

  $('runTestList')?.addEventListener('change', e => {
    if (e.target.name !== 'runTestChoice') return;
    const name = e.target.value;
    if (!name) return;
    runnerState.testMode = 'selected';
    runnerState.initializedTests = true;
    if (e.target.checked) runnerState.selectedTests.add(name);
    else runnerState.selectedTests.delete(name);
    renderTestPicker();
    renderCommandPreview();
  });

  $('btnTestsAll')?.addEventListener('click', () => {
    runnerState.testMode = 'all';
    runnerState.initializedTests = true;
    runnerState.selectedTests = new Set((context?.tests || []).map(t => t.name));
    renderTestPicker();
    renderCommandPreview();
  });

  $('btnTestsNone')?.addEventListener('click', () => {
    runnerState.testMode = 'selected';
    runnerState.initializedTests = true;
    runnerState.selectedTests.clear();
    renderTestPicker();
    renderCommandPreview();
  });

  $('btnTestsFail')?.addEventListener('click', () => {
    runnerState.testMode = 'selected';
    runnerState.initializedTests = true;
    runnerState.selectedTests = new Set(
      (context?.tests || []).filter(t => t.failing).map(t => t.name)
    );
    renderTestPicker();
    renderCommandPreview();
  });

  $('btnTestsAttention')?.addEventListener('click', () => {
    runnerState.testMode = 'selected';
    runnerState.initializedTests = true;
    runnerState.selectedTests = new Set(
      (context?.tests || []).filter(t => t.attention).map(t => t.name)
    );
    renderTestPicker();
    renderCommandPreview();
  });

  // Selector unificado de commits (búsqueda, checkboxes, Todos y Solo faltantes)
  $('runCommitSearch')?.addEventListener('input', e => {
    runnerState.commitSearch = e.target.value;
    renderCommitPicker();
  });

  $('runCommitList')?.addEventListener('change', e => {
    if (e.target.name !== 'runCommitChoice') return;
    const hash = e.target.value;
    if (!hash) return;
    runnerState.commitMode = 'selected';
    runnerState.initializedCommits = true;
    if (e.target.checked) runnerState.selectedCommits.add(hash);
    else runnerState.selectedCommits.delete(hash);
    renderCommitPicker();
    renderCommandPreview();
  });

  $('btnCommitsAll')?.addEventListener('click', () => {
    runnerState.commitMode = 'all';
    runnerState.initializedCommits = true;
    runnerState.selectedCommits = new Set((context?.commits || []).map(c => c.hash));
    renderCommitPicker();
    renderCommandPreview();
  });

  $('btnCommitsMissing')?.addEventListener('click', () => {
    runnerState.commitMode = 'missing';
    runnerState.initializedCommits = true;
    const validSet = new Set((context?.commits || []).map(c => c.hash));
    const missing = isDetailMode() ? (context?.test?.missingHashes || []) : [];
    runnerState.selectedCommits = new Set(missing.filter(h => validSet.has(h)));
    renderCommitPicker();
    renderCommandPreview();
  });

  const watchIds = [
    'runUseUs', 'runUsInput', 'runUseCsv', 'runCsvInput',
    'runExecs', 'runBranch', 'runFuente', 'runVenv', 'runTimeout',
    'runExtra', 'runAutoRefresh'
  ];
  watchIds.forEach(id => {
    const el = $(id);
    if (!el) return;
    el.addEventListener('change', () => { renderCommandPreview(); savePrefs(); });
    el.addEventListener('input', () => { renderCommandPreview(); });
  });

  $('btnCopyCmd')?.addEventListener('click', () => {
    ui?.copiarAlPortapapeles?.(buildCliPreview(), 'Comando copiado al portapapeles');
  });
  $('btnRunScript')?.addEventListener('click', executeRunner);
  $('btnStopScript')?.addEventListener('click', stopRunner);
  $('btnClearConsole')?.addEventListener('click', () => {
    $('runConsoleOutput').textContent = '';
    scrollConsoleToBottom();
    $('runnerStatusTxt').textContent = 'Consola limpiada';
  });

  $('runConsoleOutput')?.addEventListener('scroll', e => {
    const out = e.currentTarget;
    if (out.clientHeight === 0) return;
    const atBottom = isConsoleAtBottom(out);
    if (atBottom !== consolePinned) {
      consolePinned = atBottom;
      updateConsolePinUI();
    }
  });

  $('btnPinConsole')?.addEventListener('click', scrollConsoleToBottom);

  // El anfitrión avisa de los cambios de pestaña (el componente no conoce las pantallas).
  onTabShow?.('resumen', () => updateContext({ ...(context || {}), tab: 'resumen' }));
  onTabShow?.('detalle', () => updateContext({ ...(context || {}), tab: 'detalle' }));

  updateContext(ctx);
}

/** Cita un argumento para el shell. */
function shellQuote(arg) {
  const s = String(arg);
  return /^[a-zA-Z0-9_./:@=^,+~-]+$/.test(s) ? s : `'${s.replace(/'/g, "'\\''")}'`;
}

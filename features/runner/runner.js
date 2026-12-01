// features/runner/runner.js — FEATURE: consola de ejecución de scripts pytest
// (<qa-runner> / createRunner()).
//
// Reglas:
//   · Bebe solo de ../common.js, ../interactions.js y ../../components/index.js.
//   · Nunca importa de src/, de features/index.js ni de otras features.
//   · Administra el estado global `runner` en ../interactions.js y recibe la ruta
//     del repositorio reactivamente vía `projectRoute:syncRepo->runner`.

import {
  escapeHtml,
  createStyleManager,
  resolveHostElement,
  getThemeAttr,
  setThemeAttr,
  setElementVisible,
  applyStyleAttr,
  syncStyleAttrs,
  applyColorMap,
  showToast,
  copiarAlPortapapeles
} from '../common.js';
import {
  RUNNER_INITIAL_STATE,
  registerFeatureState,
  getFeatureState,
  setFeatureState,
  bindFeatureController,
  unbindFeatureController
} from '../interactions.js';
import '../../components/index.js';

const TAG_NAME = 'qa-runner';
const FEATURE_NAME = 'runner';
const CSS_URL = new URL('./runner.css', import.meta.url).href;
const CONFIG_URL = new URL('./config.json', import.meta.url).href;

const PREFS_KEY = 'qa_runner_prefs_v1';
const CONSOLE_BOTTOM_EPS = 4;

const DEFAULT_CONFIG = Object.freeze({
  script: 'features/runner/pytest_history_oev.sh',
  recoverScript: 'features/runner/recover_pytest_history.sh',
  repo: '',
  rama: 'main',
  ejecuciones: 5,
  fuente: 'worktree',
  venv: '',
  timeout: 0
});

const STYLE_ATTR_MAP = {
  bg: '--rn-bg',
  color: '--rn-color',
  'border-color': '--rn-border',
  'step-bg': '--rn-step-bg',
  'term-bg': '--rn-term-bg',
  'term-color': '--rn-term-color',
  accent: '--rn-pri',
  radius: '--rn-radius'
};

const COLOR_PROP_MAP = {
  bg: '--rn-bg',
  color: '--rn-color',
  border: '--rn-border',
  borderColor: '--rn-border',
  stepBg: '--rn-step-bg',
  inputBg: '--rn-input-bg',
  termBg: '--rn-term-bg',
  termBar: '--rn-term-bar',
  termBorder: '--rn-term-border',
  termColor: '--rn-term-color',
  accent: '--rn-pri',
  radius: '--rn-radius'
};

const controllers = new WeakMap();

registerFeatureState(FEATURE_NAME, RUNNER_INITIAL_STATE);

function shellQuote(arg) {
  const s = String(arg);
  return /^[a-zA-Z0-9_./:@=^,+~-]+$/.test(s) ? s : `'${s.replace(/'/g, "'\\''")}'`;
}

function loadPrefs() {
  try { return JSON.parse(localStorage.getItem(PREFS_KEY) || '{}'); }
  catch (_) { return {}; }
}

export class QaRunner extends HTMLElement {
  static get observedAttributes() {
    return [
      'open', 'theme', 'disabled',
      ...Object.keys(STYLE_ATTR_MAP)
    ];
  }

  constructor() {
    super();

    this._open = false;
    this._reflecting = false;
    this._serverAvailable = false;
    this._recoverAvailable = false;
    this._running = false;
    this._eventSource = null;
    this._consolePinned = true;
    this._configLoaded = false;
    this._readyPromise = null;
    this._config = { ...DEFAULT_CONFIG };
    this._linkedRepo = '';
    this._context = null;

    this._testMode = 'all';         // 'all' | 'selected'
    this._selectedTests = new Set();
    this._testSearch = '';
    this._initializedTests = false;

    this._commitMode = 'selected';  // 'selected' | 'all' | 'missing'
    this._selectedCommits = new Set();
    this._commitSearch = '';
    this._initializedCommits = false;

    const root = this.attachShadow({ mode: 'open' });
    this._styles = createStyleManager(root, CSS_URL);

    const panel = document.createElement('section');
    panel.className = 'rn-panel hidden';
    panel.setAttribute('part', 'panel');
    panel.innerHTML = `
      <div class="rn-head" part="head">
        <div class="rn-title-wrap">
          <span data-ref="serverDot" class="rn-dot warn"></span>
          <b>Ejecutar pytest_history_oev.sh</b>
          <span data-ref="modeBadge" class="rn-mode-badge general">Modo general (Resumen)</span>
          <span data-ref="serverBadge" class="rn-badge">Comprobando servidor...</span>
        </div>
        <div class="rn-row">
          <qa-button data-ref="btnRecover" size="xs" disabled title="Restaurar rama original y stash si una ejecución previa se interrumpió bruscamente">🛠️ Recuperar repo</qa-button>
          <qa-button data-ref="btnClose" variant="ghost" size="xs" title="Ocultar consola">✕ Cerrar</qa-button>
        </div>
      </div>

      <div class="rn-steps" part="steps">
        <div data-ref="stepTests" class="rn-step">
          <div data-ref="stepTestsLbl" class="rn-step-lbl">1 · ¿Qué tests ejecutar?</div>
          <div class="rn-picker">
            <div class="rn-picker-toolbar">
              <input
                type="text"
                data-ref="testSearch"
                class="rn-picker-search"
                placeholder="Buscar por nombre o AC (ej. ac1_001)..."
                autocomplete="off"
              >
              <div class="rn-row">
                <qa-button data-ref="btnTestsAll" variant="primary" size="xs" aria-pressed="true" title="Ejecutar toda la historia (sin filtro --test)">Todos</qa-button>
                <qa-button data-ref="btnTestsNone" size="xs" title="Deseleccionar todos">Ninguno</qa-button>
                <qa-button data-ref="btnTestsFail" size="xs" title="Seleccionar solo tests fallando">Fallando</qa-button>
                <qa-button data-ref="btnTestsAttention" size="xs" title="Seleccionar tests con fallo, salud < 80 o duplicadas">Atención</qa-button>
              </div>
            </div>
            <div data-ref="testList" class="rn-picker-list"></div>
            <div data-ref="testSummary" class="rn-picker-summary">Sin tests cargados</div>
          </div>
        </div>

        <div data-ref="stepCommits" class="rn-step">
          <div data-ref="stepCommitsLbl" class="rn-step-lbl">2 · ¿En qué commits?</div>
          <div class="rn-picker">
            <div class="rn-picker-toolbar">
              <input
                type="text"
                data-ref="commitSearch"
                class="rn-picker-search"
                placeholder="Buscar por hash, fecha o estado (ej. último, fix)..."
                autocomplete="off"
              >
              <div class="rn-row">
                <qa-button data-ref="btnCommitsAll" size="xs" aria-pressed="false" title="Seleccionar todos los commits de la rama (--reemplazar)">Todos</qa-button>
                <qa-button data-ref="btnCommitsMissing" size="xs" aria-pressed="false" title="Detectar y ejecutar solo commits faltantes en el CSV">Solo faltantes</qa-button>
              </div>
            </div>
            <div data-ref="commitList" class="rn-picker-list"></div>
            <div data-ref="commitSummary" class="rn-picker-summary">Sin commits cargados</div>
          </div>
        </div>
      </div>

      <div class="rn-quick" part="quick">
        <label class="rn-inline-field">
          <span>Ejecuciones</span>
          <input type="number" data-ref="execs" min="1" max="50" value="5">
        </label>
        <label class="rn-chk-label">
          <input type="checkbox" data-ref="autoRefresh" checked> Actualizar datos al terminar
        </label>
        <qa-button data-ref="btnToggleAdv" class="rn-ml-auto" variant="ghost" size="xs" aria-expanded="false">⚙ Opciones avanzadas ▾</qa-button>
      </div>

      <div data-ref="advBox" class="rn-adv hidden" part="advanced">
        <div class="rn-adv-grid">
          <div data-ref="advUsWrap" class="rn-adv-item">
            <label class="rn-chk-label"><input type="checkbox" data-ref="useUs" checked> Marker historia (<code>--us</code>)</label>
            <input type="text" data-ref="usInput" placeholder="ej: us01">
          </div>
          <div data-ref="advCsvWrap" class="rn-adv-item">
            <label class="rn-chk-label"><input type="checkbox" data-ref="useCsv" checked> CSV objetivo (<code>--csv</code>)</label>
            <input type="text" data-ref="csvInput" placeholder="ej: 1-us-01.csv">
          </div>
          <div class="rn-adv-item">
            <label>Rama git
              <input type="text" data-ref="branch" value="main">
            </label>
          </div>
          <div class="rn-adv-item">
            <label>Fuente de archivos de test
              <select data-ref="fuente">
                <option value="worktree">worktree (carpeta actual)</option>
                <option value="rama">rama (último commit)</option>
              </select>
            </label>
          </div>
          <div class="rn-adv-item">
            <label>Timeout por ejecución (s)
              <input type="number" data-ref="timeout" min="0" value="0" title="0 = sin límite">
            </label>
          </div>
          <div class="rn-adv-item">
            <label>Entorno virtual (VENV)
              <input type="text" data-ref="venv" placeholder="Vacío = python3 del sistema">
            </label>
          </div>
          <div class="rn-adv-item rn-adv-wide">
            <label>Argumentos extra para pytest (tras <code>--</code>)
              <input type="text" data-ref="extra" placeholder="ej: -v --maxfail=1">
            </label>
          </div>
        </div>
      </div>

      <div class="rn-term" part="terminal">
        <div class="rn-term-bar">
          <span class="rn-prompt">$</span>
          <code data-ref="cmdPreview">./features/runner/pytest_history_oev.sh</code>
          <div class="rn-row">
            <qa-button data-ref="btnCopyCmd" size="xs" title="Copiar comando">📋 Copiar</qa-button>
            <qa-button data-ref="btnRun" variant="primary" size="xs">▶ Ejecutar</qa-button>
            <qa-button data-ref="btnStop" class="hidden" size="xs">⏹ Detener</qa-button>
            <qa-button data-ref="btnClear" size="xs" title="Limpiar salida">🧹</qa-button>
          </div>
        </div>
        <pre data-ref="consoleOutput" class="rn-console">Listo. Elige el alcance arriba y presiona Ejecutar.</pre>
        <div class="rn-term-foot">
          <span data-ref="statusTxt">En espera</span>
          <qa-button data-ref="btnPin" class="hidden" size="xs" title="Volver al final y reactivar seguimiento automático">↓ Seguir últimos mensajes</qa-button>
        </div>
      </div>
    `;

    root.append(panel);
    this._panel = panel;

    const q = ref => panel.querySelector(`[data-ref="${ref}"]`);
    this._serverDot = q('serverDot');
    this._modeBadge = q('modeBadge');
    this._serverBadge = q('serverBadge');
    this._btnRecover = q('btnRecover');
    this._btnClose = q('btnClose');

    this._stepTests = q('stepTests');
    this._stepTestsLbl = q('stepTestsLbl');
    this._testSearchEl = q('testSearch');
    this._btnTestsAll = q('btnTestsAll');
    this._btnTestsNone = q('btnTestsNone');
    this._btnTestsFail = q('btnTestsFail');
    this._btnTestsAttention = q('btnTestsAttention');
    this._testList = q('testList');
    this._testSummary = q('testSummary');

    this._stepCommits = q('stepCommits');
    this._stepCommitsLbl = q('stepCommitsLbl');
    this._commitSearchEl = q('commitSearch');
    this._btnCommitsAll = q('btnCommitsAll');
    this._btnCommitsMissing = q('btnCommitsMissing');
    this._commitList = q('commitList');
    this._commitSummary = q('commitSummary');

    this._execs = q('execs');
    this._autoRefresh = q('autoRefresh');
    this._btnToggleAdv = q('btnToggleAdv');
    this._advBox = q('advBox');
    this._advUsWrap = q('advUsWrap');
    this._useUs = q('useUs');
    this._usInput = q('usInput');
    this._advCsvWrap = q('advCsvWrap');
    this._useCsv = q('useCsv');
    this._csvInput = q('csvInput');
    this._branch = q('branch');
    this._fuente = q('fuente');
    this._timeout = q('timeout');
    this._venv = q('venv');
    this._extra = q('extra');

    this._cmdPreview = q('cmdPreview');
    this._btnCopyCmd = q('btnCopyCmd');
    this._btnRun = q('btnRun');
    this._btnStop = q('btnStop');
    this._btnClear = q('btnClear');
    this._consoleOutput = q('consoleOutput');
    this._statusTxt = q('statusTxt');
    this._btnPin = q('btnPin');

    this._panelButtons = [
      this._btnRecover, this._btnClose,
      this._btnTestsAll, this._btnTestsNone, this._btnTestsFail, this._btnTestsAttention,
      this._btnCommitsAll, this._btnCommitsMissing,
      this._btnToggleAdv
    ];
    this._termButtons = [
      this._btnCopyCmd, this._btnRun, this._btnStop, this._btnClear, this._btnPin
    ];

    this._featureApi = {
      el: this,
      getState: () => this.getState(),
      ready: () => this.ready(),
      open: () => this.setOpen(true),
      close: () => this.setOpen(false),
      toggle: force => this.toggle(force),
      setOpen: (flag, opts) => this.setOpen(flag, opts),
      updateContext: (ctx, opts) => this.updateContext(ctx, opts),
      setRepo: path => this.setRepo(path),
      checkServer: () => this.checkServer(),
      run: () => this.run(),
      recover: () => this.recover(),
      stop: () => this.stop(),
      clearConsole: () => this.clearConsole(),
      copyCommand: () => this.copyCommand(),
      getCommand: () => this.getCommand()
    };

    this._bindEvents();
  }

  connectedCallback() {
    this._syncTheme();
    syncStyleAttrs(this, STYLE_ATTR_MAP);
    this._open = this.hasAttribute('open');
    this._panel.classList.toggle('hidden', !this._open);
    this._syncRunningUI();
    bindFeatureController(FEATURE_NAME, this._featureApi);
    this.ready();
  }

  disconnectedCallback() {
    this._closeStream();
    unbindFeatureController(FEATURE_NAME, this._featureApi);
  }

  attributeChangedCallback(name, oldVal, newVal) {
    if (oldVal === newVal) return;

    if (name === 'theme') {
      this._syncTheme();
      return;
    }
    if (name in STYLE_ATTR_MAP) {
      applyStyleAttr(this, STYLE_ATTR_MAP, name, newVal);
      return;
    }
    if (name === 'open' && !this._reflecting) {
      this.setOpen(this.hasAttribute('open'), { silent: true });
      return;
    }
    if (name === 'disabled') {
      this._syncRunningUI();
    }
  }

  /* ── Propiedades estándar ── */

  get theme() { return getThemeAttr(this); }
  set theme(val) { setThemeAttr(this, val); }

  get open() { return this._open; }
  set open(flag) { this.setOpen(Boolean(flag)); }

  get disabled() { return this.hasAttribute('disabled'); }
  set disabled(flag) {
    this.toggleAttribute('disabled', Boolean(flag));
    this._syncRunningUI();
  }

  /* ── API pública ── */

  getState() {
    return getFeatureState(FEATURE_NAME);
  }

  ready() {
    if (!this._readyPromise) {
      this._readyPromise = this._hydrateConfig();
    }
    return this._readyPromise;
  }

  setColors(colors = {}) {
    applyColorMap(this, COLOR_PROP_MAP, colors);
  }

  setVisible(visible) {
    setElementVisible(this, visible);
  }

  toggle(force) {
    const next = typeof force === 'boolean' ? force : !this._open;
    return this.setOpen(next);
  }

  setOpen(flag, { silent = false } = {}) {
    const next = Boolean(flag);
    const changed = next !== this._open;
    this._open = next;
    this._reflectOpenAttr();
    this._panel.classList.toggle('hidden', !next);

    this._publishState({ open: next });

    if (next) {
      this.updateContext(this._context);
      this.checkServer();
      if (this._consolePinned) this._scrollConsoleToBottom();
    }

    if (changed && !silent) {
      this._emit('runner-toggle', { open: next });
    }
    return next;
  }

  /** Actualiza la ruta del repositorio recibida vía interacción con `projectRoute`. */
  setRepo(repoPath) {
    const next = String(repoPath || '').trim();
    if (this._linkedRepo === next) return;
    this._linkedRepo = next;
    this._publishState({ repo: this._resolveRepo() });
    this._renderCommandPreview();
  }

  /** Recibe el contexto de dominio y sincroniza los selectores y la vista previa. */
  updateContext(ctx, { resetPairDefaults = false } = {}) {
    if (ctx) this._context = ctx;

    this._syncTestSelectionOnContext({ resetPairDefaults });
    this._syncCommitSelectionOnContext({ resetPairDefaults });

    if (resetPairDefaults || !this._usInput.value.trim()) {
      this._usInput.value = this._context?.usHint || '';
    }
    if (resetPairDefaults || !this._csvInput.value.trim()) {
      this._csvInput.value = this._context?.csvName || '';
    }

    this._applyModeUI();
    this._renderTestPicker();
    this._renderCommitPicker();
    this._renderCommandPreview();
  }

  getCommand() {
    return this._buildCliPreview();
  }

  copyCommand() {
    copiarAlPortapapeles(this._buildCliPreview(), 'Comando copiado al portapapeles');
  }

  clearConsole() {
    this._consoleOutput.textContent = '';
    this._scrollConsoleToBottom();
    this._statusTxt.textContent = 'Consola limpiada';
  }

  async checkServer() {
    try {
      const resp = await fetch('/api/runner/status', { cache: 'no-store' });
      if (!resp.ok) throw new Error('no backend');
      const data = await resp.json();
      this._serverAvailable = Boolean(data.ok && data.scriptFound);
      this._recoverAvailable = Boolean(data.ok && data.recoverScriptFound);

      if (data.scriptFound) {
        this._setServerVisual(data.running ? 'run' : 'ok', data.running ? 'Ejecutando...' : 'Servidor listo');
        if (data.running && !this._eventSource) this._attachStream(0);
      } else {
        this._setServerVisual('err', `Script no encontrado (${data.scriptPath})`);
      }

      this._setRunning(Boolean(data.running));
      this._publishState({
        serverAvailable: this._serverAvailable,
        recoverAvailable: this._recoverAvailable,
        status: data.running ? 'running' : (data.scriptFound ? 'ready' : 'error')
      });
    } catch (_) {
      this._serverAvailable = false;
      this._recoverAvailable = false;
      this._setServerVisual('warn', 'Solo copiar comando (inicia con: python3 server.py)');
      this._setRunning(false);
      this._publishState({
        serverAvailable: false,
        recoverAvailable: false,
        status: 'offline'
      });
    }
  }

  async run() {
    if (this.disabled) return;
    if (!this._serverAvailable) {
      showToast('Inicia la app con "python3 server.py" para ejecutar directo.', 'warn');
      return;
    }

    const detail = this._isDetailMode();
    const payload = this._buildPayload();

    if (detail) {
      if (!payload.tests) {
        showToast('No hay ningún test seleccionado en Análisis detallado.', 'warn');
        return;
      }
      if (!payload.csv) {
        showToast('No se detectó el CSV activo de la historia.', 'warn');
        return;
      }
    } else if (this._testMode === 'selected' && !payload.tests) {
      showToast('Selecciona al menos un test para ejecutar.', 'warn');
      return;
    }

    if (this._commitMode === 'selected' && !payload.commits) {
      showToast('Selecciona al menos un commit para ejecutar.', 'warn');
      return;
    }

    this._savePrefs();
    const cmd = this._buildCliPreview(payload);
    this._consoleOutput.textContent = `$ ${cmd}\n`;
    this._scrollConsoleToBottom();
    this._statusTxt.textContent = 'Ejecutando pytest_history_oev.sh...';
    this._setRunning(true);
    this._emit('runner-start', { kind: 'run', command: cmd, payload });

    try {
      const resp = await fetch('/api/runner/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const data = await resp.json();
      if (!resp.ok || !data.ok) throw new Error(data.error || `HTTP ${resp.status}`);
      this._setServerVisual('run', 'Ejecutando...');
      this._attachStream(0);
    } catch (e) {
      this._setRunning(false);
      this._appendConsole(`[ERROR] ${e.message}`);
      this._statusTxt.textContent = `Error: ${e.message}`;
      this._publishState({ status: 'error' });
      this._emit('runner-error', { kind: 'run', error: e.message });
      showToast('Error al iniciar script: ' + e.message, 'err');
    }
  }

  async recover() {
    if (this.disabled) return;
    if (!this._recoverAvailable) {
      showToast('Script de recuperación no disponible (inicia con "python3 server.py").', 'warn');
      return;
    }

    const okConfirm = confirm(
      '¿Recuperar el repositorio de una ejecución interrumpida?\n\n' +
      'Esto limpiará los archivos temporales del commit actual, volverá a la rama original y aplicará el stash de pytest_history_oev.sh si existe.'
    );
    if (!okConfirm) return;

    const p = this._buildPayload();
    const payload = { repo: p.repo, branch: p.branch };
    const cmd = this._buildRecoverCliPreview(payload);

    this._consoleOutput.textContent = `$ ${cmd}\n`;
    this._scrollConsoleToBottom();
    this._statusTxt.textContent = 'Ejecutando recover_pytest_history.sh...';
    this._setRunning(true);
    this._emit('runner-start', { kind: 'recover', command: cmd, payload });

    try {
      const resp = await fetch('/api/runner/recover', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const data = await resp.json();
      if (!resp.ok || !data.ok) throw new Error(data.error || `HTTP ${resp.status}`);
      this._setServerVisual('run', 'Recuperando repo...');
      this._attachStream(0);
    } catch (e) {
      this._setRunning(false);
      this._appendConsole(`[ERROR] ${e.message}`);
      this._statusTxt.textContent = `Error: ${e.message}`;
      this._publishState({ status: 'error' });
      this._emit('runner-error', { kind: 'recover', error: e.message });
      showToast('Error al recuperar repo: ' + e.message, 'err');
    }
  }

  async stop() {
    try {
      const resp = await fetch('/api/runner/stop', { method: 'POST' });
      const data = await resp.json();
      this._statusTxt.textContent = data.message || 'Deteniendo...';
      showToast(data.message || 'Señal de detención enviada', 'warn');
    } catch (e) {
      showToast('No se pudo detener el proceso: ' + e.message, 'err');
    }
  }

  /* ── Internos: configuración y preferencias ── */

  async _hydrateConfig() {
    if (this._configLoaded) return this._config;
    try {
      const resp = await fetch(CONFIG_URL, { cache: 'no-store' });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const data = await resp.json();
      this._config = { ...DEFAULT_CONFIG, ...data };
    } catch (_) {
      this._config = { ...DEFAULT_CONFIG };
    }

    const prefs = loadPrefs();
    const rcfg = this._config;
    this._branch.value = prefs.branch || rcfg.rama || 'main';
    this._execs.value = prefs.execs || rcfg.ejecuciones || 5;
    this._fuente.value = prefs.fuente || rcfg.fuente || 'worktree';
    this._venv.value = prefs.venv ?? rcfg.venv ?? '';
    this._timeout.value = prefs.timeout ?? rcfg.timeout ?? 0;
    if (typeof prefs.autoRefresh === 'boolean') {
      this._autoRefresh.checked = prefs.autoRefresh;
    }

    this._configLoaded = true;
    this._renderCommandPreview();
    return this._config;
  }

  _savePrefs() {
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify({
        branch: this._branch.value || '',
        execs: this._execs.value || '',
        fuente: this._fuente.value || 'worktree',
        venv: this._venv.value || '',
        timeout: this._timeout.value || '0',
        autoRefresh: Boolean(this._autoRefresh.checked)
      }));
    } catch (_) {}
  }

  /* ── Internos: helpers de contexto y selectores ── */

  _isDetailMode() {
    return this._context?.tab === 'detalle';
  }

  _getLastCommitHash() {
    const commits = this._context?.commits || [];
    return commits.length ? commits[commits.length - 1].hash : '';
  }

  _resolveRepo() {
    return this._context?.repo || this._linkedRepo || this._config.repo || '';
  }

  _applyModeUI() {
    const detail = this._isDetailMode();
    this._modeBadge.textContent = detail ? 'Modo test actual (Detallado)' : 'Modo general (Resumen)';
    this._modeBadge.className = `rn-mode-badge ${detail ? 'detail' : 'general'}`;

    this._stepTests.classList.toggle('hidden', detail);
    this._stepCommitsLbl.textContent = detail ? 'Selección de commits' : '2 · ¿En qué commits?';
    this._advUsWrap.classList.toggle('hidden', detail);
    this._advCsvWrap.classList.toggle('hidden', detail);
  }

  _syncTestSelectionOnContext({ resetPairDefaults = false } = {}) {
    const tests = this._context?.tests || [];
    const validSet = new Set(tests.map(t => t.name));

    if (!tests.length) {
      this._selectedTests.clear();
      if (resetPairDefaults) {
        this._testMode = 'all';
        this._testSearch = '';
        this._initializedTests = false;
        this._testSearchEl.value = '';
      }
      return;
    }

    if (resetPairDefaults || !this._initializedTests) {
      this._testMode = 'all';
      this._testSearch = '';
      this._testSearchEl.value = '';
      this._selectedTests = new Set(validSet);
      this._initializedTests = true;
      return;
    }

    if (this._testMode === 'all') {
      this._selectedTests = new Set(validSet);
      return;
    }

    this._selectedTests = new Set(
      [...this._selectedTests].filter(name => validSet.has(name))
    );
  }

  _renderTestPicker() {
    const tests = this._context?.tests || [];
    const allActive = this._testMode === 'all';
    this._btnTestsAll.variant = allActive ? 'primary' : 'default';
    this._btnTestsAll.setAttribute('aria-pressed', String(allActive));

    if (!tests.length) {
      this._testList.innerHTML = '<div class="rn-picker-empty">Sin tests cargados en el CSV.</div>';
    } else {
      const q = this._testSearch.trim().toLowerCase();
      const visible = tests.filter(t => {
        if (!q) return true;
        return `${t.name} ${t.searchExtra || ''} ${t.estado || ''}`.toLowerCase().includes(q);
      });

      if (!visible.length) {
        this._testList.innerHTML = '<div class="rn-picker-empty">No hay tests que coincidan con la búsqueda.</div>';
      } else {
        this._testList.innerHTML = visible.map(t => {
          const checked = this._selectedTests.has(t.name);
          return `<label class="rn-picker-item${checked ? ' is-selected' : ''}">
            <input type="checkbox" name="runTestChoice" value="${escapeHtml(t.name)}"${checked ? ' checked' : ''}>
            <span class="rn-test-icon">${escapeHtml(t.icon || '')}</span>
            <span class="rn-test-name" title="${escapeHtml(t.name)}">${escapeHtml(t.name)}</span>
            <span class="rn-pill" style="background:${escapeHtml(t.bg || '#e5e7eb')};color:#111827">${escapeHtml(t.scoreText || '')}</span>
          </label>`;
        }).join('');
      }
    }

    if (this._testMode === 'all') {
      this._testSummary.textContent = `Toda la historia (${tests.length} tests)`;
      return;
    }

    const count = this._selectedTests.size;
    if (count === 0) {
      this._testSummary.textContent = 'Ningún test seleccionado';
    } else if (count === 1) {
      const onlyName = [...this._selectedTests][0];
      this._testSummary.textContent = `1 test seleccionado (${onlyName})`;
    } else {
      this._testSummary.textContent = `${count} de ${tests.length} tests seleccionados`;
    }
  }

  _syncCommitSelectionOnContext({ resetPairDefaults = false } = {}) {
    const commits = this._context?.commits || [];
    const validSet = new Set(commits.map(c => c.hash));
    const lastHash = this._getLastCommitHash();

    if (!commits.length) {
      this._selectedCommits.clear();
      if (resetPairDefaults) {
        this._commitMode = 'selected';
        this._commitSearch = '';
        this._initializedCommits = false;
        this._commitSearchEl.value = '';
      }
      return;
    }

    if (resetPairDefaults || !this._initializedCommits) {
      this._commitMode = 'selected';
      this._commitSearch = '';
      this._commitSearchEl.value = '';
      this._selectedCommits = new Set(lastHash ? [lastHash] : []);
      this._initializedCommits = true;
      return;
    }

    if (this._commitMode === 'all') {
      this._selectedCommits = new Set(validSet);
      return;
    }

    if (this._commitMode === 'missing') {
      const missing = this._isDetailMode() ? (this._context?.test?.missingHashes || []) : [];
      this._selectedCommits = new Set(missing.filter(h => validSet.has(h)));
      return;
    }

    const prevSize = this._selectedCommits.size;
    this._selectedCommits = new Set(
      [...this._selectedCommits].filter(h => validSet.has(h))
    );
    if (prevSize > 0 && this._selectedCommits.size === 0 && lastHash) {
      this._selectedCommits.add(lastHash);
    }
  }

  _renderCommitPicker() {
    const commits = this._context?.commits || [];
    const detail = this._isDetailMode();
    const lastHash = this._getLastCommitHash();
    const fixHash = detail ? (this._context?.test?.fixHash || null) : null;
    const missingSet = new Set(detail ? (this._context?.test?.missingHashes || []) : []);

    const allActive = this._commitMode === 'all';
    this._btnCommitsAll.variant = allActive ? 'primary' : 'default';
    this._btnCommitsAll.setAttribute('aria-pressed', String(allActive));

    const missActive = this._commitMode === 'missing';
    this._btnCommitsMissing.variant = missActive ? 'primary' : 'default';
    this._btnCommitsMissing.setAttribute('aria-pressed', String(missActive));

    if (!commits.length) {
      this._commitList.innerHTML = '<div class="rn-picker-empty">Sin commits registrados en el CSV.</div>';
    } else {
      const q = this._commitSearch.trim().toLowerCase();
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
        this._commitList.innerHTML = '<div class="rn-picker-empty">No hay commits que coincidan con la búsqueda.</div>';
      } else {
        this._commitList.innerHTML = visible.map(c => {
          const checked = this._selectedCommits.has(c.hash);
          const isLast = c.hash === lastHash;
          const isFix = Boolean(fixHash && c.hash === fixHash);
          const isMissing = missingSet.has(c.hash);
          const tags = [
            isLast ? '<span class="rn-pill rn-pill-info">último</span>' : '',
            isFix ? '<span class="rn-pill rn-pill-ok">fix</span>' : '',
            isMissing ? '<span class="rn-pill rn-pill-warn">faltante</span>' : ''
          ].filter(Boolean).join('');

          return `<label class="rn-picker-item${checked ? ' is-selected' : ''}">
            <input type="checkbox" name="runCommitChoice" value="${escapeHtml(c.hash)}"${checked ? ' checked' : ''}>
            <code class="rn-commit-hash" title="${escapeHtml(c.hash)}">${escapeHtml(c.hash.slice(0, 7))}</code>
            <span class="rn-commit-date">${escapeHtml(String(c.fecha || '').slice(0, 16))}</span>
            <span class="rn-commit-tags">${tags}</span>
          </label>`;
        }).join('');
      }
    }

    if (this._commitMode === 'all') {
      this._commitSummary.textContent = detail
        ? 'Todos los commits de la rama · solo este test (--reemplazar y --estricto)'
        : 'Todos los commits de la rama (--reemplazar)';
      return;
    }

    if (this._commitMode === 'missing') {
      if (detail && missingSet.size > 0) {
        this._commitSummary.textContent = `Solo faltantes · ${missingSet.size} sin registro en CSV + detección automática en rama`;
      } else {
        this._commitSummary.textContent = 'Solo faltantes · detecta automáticamente commits pendientes en la rama';
      }
      return;
    }

    const count = this._selectedCommits.size;
    if (count === 0) {
      this._commitSummary.textContent = 'Ningún commit seleccionado';
    } else if (count === 1) {
      const onlyHash = [...this._selectedCommits][0];
      this._commitSummary.textContent = onlyHash === lastHash
        ? `1 commit seleccionado (${onlyHash.slice(0, 7)} · último)`
        : `1 commit seleccionado (${onlyHash.slice(0, 7)})`;
    } else {
      this._commitSummary.textContent = `${count} de ${commits.length} commits seleccionados`;
    }
  }

  /* ── Internos: parámetros y comando CLI ── */

  _buildPayload() {
    const detail = this._isDetailMode();
    const t = this._context?.test || null;

    let tests = '';
    let us = '';
    let csv = '';

    if (detail) {
      tests = t?.name || '';
      us = this._context?.usHint || '';
      csv = this._context?.csvName || '';
    } else {
      if (this._testMode === 'selected') {
        const orderedTests = (this._context?.tests || [])
          .filter(item => this._selectedTests.has(item.name))
          .map(item => item.name);
        tests = orderedTests.join(',');
      }
      us = this._useUs.checked ? this._usInput.value.trim() : '';
      csv = this._useCsv.checked ? this._csvInput.value.trim() : '';
    }

    let commits = '';
    if (this._commitMode === 'selected') {
      const orderedCommits = (this._context?.commits || [])
        .filter(c => this._selectedCommits.has(c.hash))
        .map(c => c.hash.slice(0, 7));
      commits = orderedCommits.join(',');
    }

    const strictTest = detail ? (t?.name || '') : '';
    const replace = this._commitMode === 'all'
      || (this._commitMode === 'selected' && !detail && this._testMode === 'all');

    return {
      us,
      csv,
      tests,
      strictTest,
      commits,
      replace,
      execs: Math.max(1, parseInt(this._execs.value, 10) || 5),
      branch: this._branch.value.trim() || 'main',
      fuente: this._fuente.value || 'worktree',
      venv: this._venv.value.trim(),
      timeout: Math.max(0, parseInt(this._timeout.value, 10) || 0),
      extra: this._extra.value.trim(),
      repo: this._resolveRepo()
    };
  }

  _scriptCommand() {
    const scriptName = this._config.script || DEFAULT_CONFIG.script;
    if (scriptName.startsWith('/')) return scriptName;
    return `./${scriptName.replace(/^\.\//, '')}`;
  }

  _recoverScriptCommand() {
    const scriptName = this._config.recoverScript || DEFAULT_CONFIG.recoverScript;
    if (scriptName.startsWith('/')) return scriptName;
    return `./${scriptName.replace(/^\.\//, '')}`;
  }

  _buildRecoverCliPreview({ repo = '', branch = '' } = {}) {
    const parts = [];
    if (repo) parts.push(`REPO=${shellQuote(repo)}`);
    if (branch && branch !== 'main') parts.push(`RAMA=${shellQuote(branch)}`);
    parts.push(this._recoverScriptCommand());
    return parts.join(' ');
  }

  _buildCliPreview(p = this._buildPayload()) {
    const parts = [];
    if (p.repo) parts.push(`REPO=${shellQuote(p.repo)}`);
    if (p.branch && p.branch !== 'main') parts.push(`RAMA=${shellQuote(p.branch)}`);
    if (p.execs !== 5) parts.push(`EJECUCIONES=${p.execs}`);
    if (p.fuente && p.fuente !== 'worktree') parts.push(`FUENTE=${shellQuote(p.fuente)}`);
    if (p.venv) parts.push(`VENV=${shellQuote(p.venv)}`);
    if (p.timeout > 0) parts.push(`TIMEOUT=${p.timeout}`);

    parts.push(this._scriptCommand());

    if (p.us) parts.push('--us', shellQuote(p.us));
    if (p.csv) parts.push('--csv', shellQuote(p.csv));
    if (p.commits) parts.push('--commit', shellQuote(p.commits));
    if (p.tests) parts.push('--test', shellQuote(p.tests));
    if (p.strictTest) parts.push('--estricto');
    if (p.replace) parts.push('--reemplazar');
    if (p.extra) parts.push('--', p.extra);

    return parts.join(' ');
  }

  _renderCommandPreview() {
    this._cmdPreview.textContent = this._buildCliPreview();
  }

  /* ── Internos: salida de consola y streaming ── */

  _setServerVisual(kind, text) {
    this._serverDot.className = `rn-dot ${kind}`;
    this._serverBadge.textContent = text;
  }

  _setRunning(running) {
    this._running = Boolean(running);
    this._syncRunningUI();
    this._publishState({
      running: this._running,
      status: this._running ? 'running' : (this._serverAvailable ? 'ready' : 'offline')
    });
  }

  _syncRunningUI() {
    const running = this._running;
    const disabled = this.disabled;
    this._btnRun.disabled = disabled || running || !this._serverAvailable;
    this._btnRun.setVisible(!running);
    this._btnStop.setVisible(running);
    this._btnStop.disabled = disabled || !running;
    this._btnRecover.disabled = disabled || running || !this._recoverAvailable;
  }

  _isConsoleAtBottom(el) {
    return el.scrollHeight - (el.scrollTop + el.clientHeight) <= CONSOLE_BOTTOM_EPS;
  }

  _updateConsolePinUI() {
    this._btnPin.setVisible(!this._consolePinned);
  }

  _scrollConsoleToBottom() {
    this._consolePinned = true;
    this._consoleOutput.scrollTop = this._consoleOutput.scrollHeight;
    this._updateConsolePinUI();
  }

  _appendConsole(line) {
    const prefix = this._consoleOutput.childNodes.length ? '\n' : '';
    this._consoleOutput.append(document.createTextNode(prefix + line));
    if (this._consolePinned) {
      this._consoleOutput.scrollTop = this._consoleOutput.scrollHeight;
    }
  }

  _closeStream() {
    if (this._eventSource) {
      this._eventSource.close();
      this._eventSource = null;
    }
  }

  _attachStream(fromIdx = 0) {
    this._closeStream();
    const es = new EventSource(`/api/runner/stream?from=${fromIdx}`);
    this._eventSource = es;

    es.addEventListener('log', e => {
      try { this._appendConsole(JSON.parse(e.data)); }
      catch (_) { this._appendConsole(e.data); }
    });

    es.addEventListener('done', e => {
      es.close();
      if (this._eventSource === es) this._eventSource = null;
      let rc = -1;
      try { rc = JSON.parse(e.data).exitCode; } catch (_) {}

      this._setRunning(false);
      this._setServerVisual('ok', 'Servidor listo');

      const ok = rc === 0;
      if (ok) {
        this._appendConsole('\n[✔ Ejecución finalizada con éxito (exit 0)]');
        this._statusTxt.textContent = 'Finalizado correctamente (exit 0)';
        showToast('✔ Script finalizado correctamente', 'ok');
      } else {
        this._appendConsole(`\n[✖ Ejecución terminada con código ${rc}]`);
        this._statusTxt.textContent = `Finalizado con código ${rc}`;
        showToast(`El script terminó con código ${rc}`, rc === 130 ? 'warn' : 'err');
      }

      const autoRefresh = Boolean(this._autoRefresh.checked);
      this._emit('runner-done', { exitCode: rc, ok, autoRefresh });
      if (ok && autoRefresh) {
        this._emit('runner-success', { exitCode: rc });
      }
    });

    es.onerror = () => {
      if (this._eventSource === es) {
        es.close();
        this._eventSource = null;
        this._setRunning(false);
        this._setServerVisual('warn', 'Conexión perdida');
        this._statusTxt.textContent = 'Se perdió la conexión con el servidor.';
        this._publishState({ status: 'offline' });
      }
    };
  }

  /* ── Internos: tema, estado global y eventos ── */

  _reflectOpenAttr() {
    this._reflecting = true;
    try {
      this.toggleAttribute('open', this._open);
    } finally {
      this._reflecting = false;
    }
  }

  _publishState(patch) {
    setFeatureState(FEATURE_NAME, patch, { source: TAG_NAME });
  }

  _emit(name, detail = {}) {
    this.dispatchEvent(new CustomEvent(name, { bubbles: true, composed: true, detail }));
  }

  _syncTheme() {
    const t = this.theme;
    this._styles.setTheme(t);
    for (const btn of this._panelButtons) btn.theme = t;
    const termTheme = t === 'default' ? 'default' : 'dark';
    for (const btn of this._termButtons) btn.theme = termTheme;
  }

  _bindEvents() {
    this._btnClose.addEventListener('click', () => this.setOpen(false));
    this._btnRecover.addEventListener('click', () => this.recover());

    this._btnToggleAdv.addEventListener('click', () => {
      const hidden = this._advBox.classList.toggle('hidden');
      this._btnToggleAdv.setAttribute('aria-expanded', String(!hidden));
      this._btnToggleAdv.textContent = hidden ? '⚙ Opciones avanzadas ▾' : '⚙ Opciones avanzadas ▴';
    });

    this._testSearchEl.addEventListener('input', e => {
      this._testSearch = e.target.value;
      this._renderTestPicker();
    });

    this._testList.addEventListener('change', e => {
      if (e.target.name !== 'runTestChoice') return;
      const name = e.target.value;
      if (!name) return;
      this._testMode = 'selected';
      this._initializedTests = true;
      if (e.target.checked) this._selectedTests.add(name);
      else this._selectedTests.delete(name);
      this._renderTestPicker();
      this._renderCommandPreview();
    });

    this._btnTestsAll.addEventListener('click', () => {
      this._testMode = 'all';
      this._initializedTests = true;
      this._selectedTests = new Set((this._context?.tests || []).map(t => t.name));
      this._renderTestPicker();
      this._renderCommandPreview();
    });

    this._btnTestsNone.addEventListener('click', () => {
      this._testMode = 'selected';
      this._initializedTests = true;
      this._selectedTests.clear();
      this._renderTestPicker();
      this._renderCommandPreview();
    });

    this._btnTestsFail.addEventListener('click', () => {
      this._testMode = 'selected';
      this._initializedTests = true;
      this._selectedTests = new Set(
        (this._context?.tests || []).filter(t => t.failing).map(t => t.name)
      );
      this._renderTestPicker();
      this._renderCommandPreview();
    });

    this._btnTestsAttention.addEventListener('click', () => {
      this._testMode = 'selected';
      this._initializedTests = true;
      this._selectedTests = new Set(
        (this._context?.tests || []).filter(t => t.attention).map(t => t.name)
      );
      this._renderTestPicker();
      this._renderCommandPreview();
    });

    this._commitSearchEl.addEventListener('input', e => {
      this._commitSearch = e.target.value;
      this._renderCommitPicker();
    });

    this._commitList.addEventListener('change', e => {
      if (e.target.name !== 'runCommitChoice') return;
      const hash = e.target.value;
      if (!hash) return;
      this._commitMode = 'selected';
      this._initializedCommits = true;
      if (e.target.checked) this._selectedCommits.add(hash);
      else this._selectedCommits.delete(hash);
      this._renderCommitPicker();
      this._renderCommandPreview();
    });

    this._btnCommitsAll.addEventListener('click', () => {
      this._commitMode = 'all';
      this._initializedCommits = true;
      this._selectedCommits = new Set((this._context?.commits || []).map(c => c.hash));
      this._renderCommitPicker();
      this._renderCommandPreview();
    });

    this._btnCommitsMissing.addEventListener('click', () => {
      this._commitMode = 'missing';
      this._initializedCommits = true;
      const validSet = new Set((this._context?.commits || []).map(c => c.hash));
      const missing = this._isDetailMode() ? (this._context?.test?.missingHashes || []) : [];
      this._selectedCommits = new Set(missing.filter(h => validSet.has(h)));
      this._renderCommitPicker();
      this._renderCommandPreview();
    });

    const watchEls = [
      this._useUs, this._usInput, this._useCsv, this._csvInput,
      this._execs, this._branch, this._fuente, this._venv, this._timeout,
      this._extra, this._autoRefresh
    ];
    for (const el of watchEls) {
      el.addEventListener('change', () => { this._renderCommandPreview(); this._savePrefs(); });
      el.addEventListener('input', () => { this._renderCommandPreview(); });
    }

    this._btnCopyCmd.addEventListener('click', () => this.copyCommand());
    this._btnRun.addEventListener('click', () => this.run());
    this._btnStop.addEventListener('click', () => this.stop());
    this._btnClear.addEventListener('click', () => this.clearConsole());

    this._consoleOutput.addEventListener('scroll', () => {
      if (this._consoleOutput.clientHeight === 0) return;
      const atBottom = this._isConsoleAtBottom(this._consoleOutput);
      if (atBottom !== this._consolePinned) {
        this._consolePinned = atBottom;
        this._updateConsolePinUI();
      }
    });

    this._btnPin.addEventListener('click', () => this._scrollConsoleToBottom());
  }
}

if (!customElements.get(TAG_NAME)) {
  customElements.define(TAG_NAME, QaRunner);
}

/** Estado global actual de la feature runner. */
export function getRunnerState() {
  return getFeatureState(FEATURE_NAME);
}

/** Fábrica JS para montar o hidratar `<qa-runner>`. */
export function createRunner(target = null, {
  theme,
  open,
  disabled,
  colors,
  context = null,
  onRunSuccess = null,
  onRunStart = null,
  onRunDone = null,
  onRunError = null,
  onToggle = null
} = {}) {
  const { host, el, mountedInside, notFound } = resolveHostElement(target, TAG_NAME);
  if (notFound) return null;

  if (host) controllers.get(host)?.destroy();

  if (theme !== undefined) el.theme = theme;
  if (open !== undefined) el.setOpen(Boolean(open), { silent: true });
  if (disabled !== undefined) el.disabled = Boolean(disabled);
  if (colors) el.setColors(colors);
  if (context) el.updateContext(context);

  const listeners = [];
  const bind = (ev, fn) => {
    if (typeof fn !== 'function') return;
    el.addEventListener(ev, fn);
    listeners.push([ev, fn]);
  };

  if (onRunSuccess) bind('runner-success', e => onRunSuccess(e.detail));
  if (onRunStart) bind('runner-start', e => onRunStart(e.detail));
  if (onRunDone) bind('runner-done', e => onRunDone(e.detail));
  if (onRunError) bind('runner-error', e => onRunError(e.detail));
  if (onToggle) bind('runner-toggle', e => onToggle(e.detail));

  const ctrl = {
    el,
    ready: () => el.ready(),
    getState: () => el.getState(),
    open: () => el.setOpen(true),
    close: () => el.setOpen(false),
    toggle: force => el.toggle(force),
    setOpen: (flag, opts) => el.setOpen(flag, opts),
    updateContext: (ctx, opts) => el.updateContext(ctx, opts),
    setRepo: path => el.setRepo(path),
    checkServer: () => el.checkServer(),
    run: () => el.run(),
    recover: () => el.recover(),
    stop: () => el.stop(),
    clearConsole: () => el.clearConsole(),
    copyCommand: () => el.copyCommand(),
    getCommand: () => el.getCommand(),
    setTheme: next => { el.theme = next; },
    setColors: map => el.setColors(map),
    setVisible: flag => el.setVisible(flag),
    destroy() {
      for (const [ev, fn] of listeners) el.removeEventListener(ev, fn);
      if (mountedInside) el.remove();
      if (host && controllers.get(host) === ctrl) controllers.delete(host);
    }
  };

  if (host) controllers.set(host, ctrl);
  return ctrl;
}
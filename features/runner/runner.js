import {
  RUNNER_INITIAL_STATE,
  registerFeatureState,
  getFeatureState,
  setFeatureState,
  bindFeatureController,
  unbindFeatureController,
  getProjectRouteFsPath,
  getProjectRouteActiveCsv,
  getProjectRouteActivePy,
  getProjectRouteActiveStory,
  getProjectRoutePairs,
  getProjectRouteCommits,
  getProjectRouteGitBranch
} from '../interactions.js';
import {
  createStyleManager,
  setupFactory,
  getThemeAttr,
  setThemeAttr,
  setElementVisible,
  createChecklist,
  escapeHtml,
  showToast,
  copiarAlPortapapeles
} from '../../components/index.js';

const TAG_NAME = 'qa-runner';
const FEATURE_NAME = 'runner';
const CSS_URL = new URL('./runner.css', import.meta.url).href;
const CONFIG_URL = new URL('./config.json', import.meta.url).href;
const PREFS_KEY = 'qa_runner_prefs_v1';
const CONSOLE_BOTTOM_EPS = 4;
const controllers = new WeakMap();

registerFeatureState(FEATURE_NAME, RUNNER_INITIAL_STATE);

const DEFAULT_CONFIG = Object.freeze({
  script: 'features/runner/pytest_history_oev.sh',
  recoverScript: 'features/runner/recover_pytest_history.sh',
  rama: 'main',
  ejecuciones: 7,
  fuente: 'worktree',
  venv: '',
  timeout: 0
});

function shellQuote(arg) {
  const s = String(arg);
  return /^[a-zA-Z0-9_./:@=^,+~-]+$/.test(s) ? s : `'${s.replace(/'/g, "'\\''")}'`;
}

function hashMatches(a, b) {
  const ha = String(a || '').trim().toLowerCase();
  const hb = String(b || '').trim().toLowerCase();
  if (!ha || !hb) return false;
  return ha === hb || ha.startsWith(hb) || hb.startsWith(ha);
}

function loadPrefs() {
  try { return JSON.parse(localStorage.getItem(PREFS_KEY) || '{}'); }
  catch (_) { return {}; }
}

export class QaRunner extends HTMLElement {
  static get observedAttributes() {
    return ['open', 'theme', 'disabled'];
  }

  constructor() {
    super();

    this._open = false;
    this._reflecting = false;
    this._serverAvailable = false;
    this._recoverAvailable = false;
    this._running = false;
    this._phase = 'idle';           // 'idle' | 'running' | 'done' | 'error'
    this._lastExitCode = null;
    this._eventSource = null;
    this._consolePinned = true;
    this._configLoaded = false;
    this._readyPromise = null;
    this._config = { ...DEFAULT_CONFIG };
    this._linkedRepo = '';
    this._linkedCsvRoute = null;
    this._linkedPyRoute = null;
    this._projectCommits = [];
    this._projectBranch = '';
    this._branchUserEdited = false;
    this._context = null;

    this._testMode = 'all';         // 'all' | 'selected'
    this._selectedTests = new Set();
    this._initializedTests = false;

    this._commitMode = 'selected';  // 'selected' | 'all' | 'missing'
    this._selectedCommits = new Set();
    this._initializedCommits = false;

    // Cola de corridas (vive en server.py): se refleja aquí desde /api/runner/status
    this._queue = [];
    this._queuePaused = false;
    this._currentRun = null;        // { storyKey, label, detail } de la corrida en curso
    this._seenRunId = null;         // última corrida anunciada en la consola
    this._consoleFresh = true;      // la consola solo muestra el mensaje inicial
    this._storySig = '';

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
          <qa-badge data-ref="serverBadge" class="rn-server-badge" pill bordered size="sm" tone="neutral">Comprobando servidor...</qa-badge>
        </div>
        <div class="rn-row">
          <qa-button data-ref="btnRecover" size="xs" disabled title="Restaurar rama original y stash si una ejecución previa se interrumpió bruscamente">🛠️ Recuperar repo</qa-button>
        </div>
      </div>

      <div class="rn-steps" part="steps">
        <div class="rn-step">
          <div class="rn-step-lbl">1 · ¿De qué historia?</div>
          <qa-checklist
            data-ref="storyChecklist"
            part="story-checklist"
            search-placeholder="Buscar historia..."
            empty-text="Sin historias detectadas."
            no-match-text="No hay historias que coincidan con la búsqueda."
            aria-label="Historia de usuario cuyos tests ejecuta la consola"
          ></qa-checklist>
        </div>

        <div class="rn-step">
          <div class="rn-step-lbl">2 · ¿Qué tests de la historia ejecutar?</div>
          <qa-checklist
            data-ref="testsChecklist"
            part="tests-checklist"
            search-placeholder="Buscar por nombre o AC..."
            empty-text="Sin tests cargados en el CSV."
            no-match-text="No hay tests que coincidan con la búsqueda."
          ></qa-checklist>
        </div>

        <div class="rn-step">
          <div class="rn-step-lbl">3 · ¿En qué commits?</div>
          <qa-checklist
            data-ref="commitsChecklist"
            part="commits-checklist"
            search-placeholder="Buscar por hash, fecha, mensaje o estado..."
            empty-text="Sin commits detectados en el repositorio git."
            no-match-text="No hay commits que coincidan con la búsqueda."
          ></qa-checklist>
        </div>
      </div>

      <div class="rn-quick" part="quick">
        <label class="rn-inline-field">
          <span>Ejecuciones</span>
          <input type="number" data-ref="execs" min="1" max="50" value="7">
        </label>
        <label class="rn-chk-label">
          <input type="checkbox" data-ref="autoRefresh" checked> Actualizar datos al terminar
        </label>
        <qa-button data-ref="btnToggleAdv" class="rn-ml-auto" variant="ghost" size="xs" aria-expanded="false">⚙ Opciones avanzadas ▾</qa-button>
      </div>

      <div data-ref="queueBox" class="rn-queue hidden" part="queue">
        <div class="rn-queue-head">
          <span class="rn-step-lbl">Cola de ejecución</span>
          <span data-ref="queueState" class="rn-queue-state"></span>
          <div class="rn-row rn-ml-auto">
            <qa-button data-ref="btnResume" class="hidden" variant="primary" size="xs" title="Lanzar la siguiente corrida de la cola y seguir con el resto">▶ Reanudar cola</qa-button>
            <qa-button data-ref="btnClearQueue" size="xs" title="Quitar todas las corridas pendientes">Vaciar cola</qa-button>
          </div>
        </div>
        <ol data-ref="queueList" class="rn-queue-list"></ol>
      </div>

      <div data-ref="advBox" class="rn-adv hidden" part="advanced">
        <div class="rn-adv-grid">
          <div class="rn-adv-item">
            <label class="rn-chk-label"><input type="checkbox" data-ref="useUs" checked> Marker historia (<code>--us</code>)</label>
            <input type="text" data-ref="usInput">
          </div>
          <div data-ref="advCsvWrap" class="rn-adv-item">
            <label>CSV objetivo (<code>--csv</code>)
              <input type="text" data-ref="csvInput" readonly placeholder="Sin archivo .csv seleccionado en la ruta">
            </label>
          </div>
          <div data-ref="advPyWrap" class="rn-adv-item">
            <label>Archivo de tests (<code>--py</code>)
              <input type="text" data-ref="pyInput" readonly placeholder="Sin archivo .py seleccionado en la ruta">
            </label>
          </div>
          <div class="rn-adv-item">
            <label>Rama git de análisis (commits)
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
              <input type="text" data-ref="extra">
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
            <qa-button data-ref="btnEnqueue" class="hidden" variant="primary" size="xs" title="Ejecutar esta historia con la selección actual cuando termine lo que está en curso">➕ Añadir a la cola</qa-button>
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
    this._serverBadge = q('serverBadge');
    this._btnRecover = q('btnRecover');

    this._testsChecklist = createChecklist(q('testsChecklist'), {
      theme: this.theme,
      summary: 'Sin tests cargados',
      actions: this._getTestActions(),
      onChange: ({ selected }) => {
        this._testMode = 'selected';
        this._initializedTests = true;
        this._selectedTests = new Set(selected);
        this._syncTestChecklistMeta();
        this._refreshMissingCommits();
      },
      onAction: ({ actionId }) => {
        const tests = this._context?.tests || [];
        this._initializedTests = true;
        if (actionId === 'all') {
          this._testMode = 'all';
          this._selectedTests = new Set(tests.map(t => t.name));
        } else if (actionId === 'none') {
          this._testMode = 'selected';
          this._selectedTests.clear();
        }
        this._testsChecklist.setState({
          selected: this._selectedTests,
          actions: this._getTestActions(),
          summary: this._getTestSummary()
        });
        this._refreshMissingCommits();
      }
    });

    this._commitsChecklist = createChecklist(q('commitsChecklist'), {
      theme: this.theme,
      summary: 'Sin commits cargados',
      actions: this._getCommitActions(),
      onChange: ({ selected }) => {
        this._commitMode = 'selected';
        this._initializedCommits = true;
        this._selectedCommits = new Set(selected);
        this._syncCommitChecklistMeta();
        this._renderCommandPreview();
      },
      onAction: ({ actionId }) => {
        const commits = this._resolveCommits();
        this._initializedCommits = true;
        if (actionId === 'all') {
          this._commitMode = 'all';
          this._selectedCommits = new Set(commits.map(c => c.hash));
        } else if (actionId === 'missing') {
          this._commitMode = 'missing';
          this._selectedCommits = new Set(this._getMissingCommitHashes());
        }
        this._commitsChecklist.setState({
          selected: this._selectedCommits,
          actions: this._getCommitActions(),
          summary: this._getCommitSummary()
        });
        this._renderCommandPreview();
      }
    });

    // Selección única: elegir aquí cambia la historia activa de la app (igual que «Proyecto y rutas»).
    // Sigue habilitada durante una corrida para preparar y encolar la siguiente historia.
    this._storyChecklist = createChecklist(q('storyChecklist'), {
      theme: this.theme,
      summary: 'Sin historias detectadas',
      onChange: ({ id, checked }) => {
        const active = getProjectRouteActiveStory()?.key || '';
        if (!checked || id === active) {
          this._storySig = '';
          this._syncStoryPicker();
          return;
        }
        this._storyChecklist.setState({ selected: [id] });
        // Se invalida para que la próxima sincronización refleje la historia que realmente quedó activa
        this._storySig = '';
        // Se vacía antes para que volver a pedir la misma historia también dispare la interacción
        this._publishState({ storyKey: '' });
        this._publishState({ storyKey: id });
      }
    });

    this._execs = q('execs');
    this._autoRefresh = q('autoRefresh');
    this._btnToggleAdv = q('btnToggleAdv');
    this._advBox = q('advBox');
    this._useUs = q('useUs');
    this._usInput = q('usInput');
    this._advCsvWrap = q('advCsvWrap');
    this._csvInput = q('csvInput');
    this._advPyWrap = q('advPyWrap');
    this._pyInput = q('pyInput');
    this._branch = q('branch');
    this._fuente = q('fuente');
    this._timeout = q('timeout');
    this._venv = q('venv');
    this._extra = q('extra');

    this._cmdPreview = q('cmdPreview');
    this._btnCopyCmd = q('btnCopyCmd');
    this._btnRun = q('btnRun');
    this._btnEnqueue = q('btnEnqueue');
    this._btnStop = q('btnStop');
    this._btnClear = q('btnClear');
    this._consoleOutput = q('consoleOutput');
    this._statusTxt = q('statusTxt');
    this._btnPin = q('btnPin');

    this._queueBox = q('queueBox');
    this._queueState = q('queueState');
    this._queueList = q('queueList');
    this._btnResume = q('btnResume');
    this._btnClearQueue = q('btnClearQueue');

    this._panelButtons = [this._btnRecover, this._btnToggleAdv, this._btnResume, this._btnClearQueue];
    this._termButtons = [
      this._btnCopyCmd, this._btnRun, this._btnEnqueue, this._btnStop, this._btnClear, this._btnPin
    ];

    this._bindEvents();
  }

  connectedCallback() {
    this._syncTheme();
    this._open = this.hasAttribute('open');
    this._panel.classList.toggle('hidden', !this._open);
    this._syncRunningUI();
    bindFeatureController(FEATURE_NAME, this);
    this.ready();
  }

  disconnectedCallback() {
    this._closeStream();
    unbindFeatureController(FEATURE_NAME, this);
  }

  attributeChangedCallback(name, oldVal, newVal) {
    if (oldVal === newVal) return;
    if (name === 'theme') return void this._syncTheme();
    if (name === 'open' && !this._reflecting) {
      return void this.setOpen(this.hasAttribute('open'), { silent: true });
    }
    if (name === 'disabled') this._syncRunningUI();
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
    this.setProjectContext({ repo: repoPath });
  }

  /**
   * Sincroniza rutas activas (.csv, .py, repo), rama y lista de commits `.git`
   * desde la única fuente de verdad (`projectRoute` vía `features/interactions.js`).
   */
  setProjectContext({
    repo = this._linkedRepo,
    csvRoute = this._linkedCsvRoute,
    pyRoute = this._linkedPyRoute,
    commits = this._projectCommits,
    gitBranch = this._projectBranch
  } = {}) {
    const nextRepo = String(repo || '').trim();
    const repoChanged = nextRepo !== this._linkedRepo;
    const nextBranch = String(gitBranch || '').trim();

    this._linkedRepo = nextRepo;
    this._linkedCsvRoute = csvRoute ? { ...csvRoute } : null;
    this._linkedPyRoute = pyRoute ? { ...pyRoute } : null;
    this._projectCommits = Array.isArray(commits) ? commits : [];
    this._projectBranch = nextBranch;

    if (repoChanged) {
      this._branchUserEdited = false;
      this._initializedCommits = false;
      this._selectedCommits.clear();
    }

    if (nextBranch && (!this._branchUserEdited || repoChanged)) {
      this._branch.value = nextBranch;
    }

    this._syncStoryPicker();
    this._syncRouteInputs();
    this._syncCommitSelectionOnContext({ resetPairDefaults: repoChanged });
    this._renderCommitPicker();
    this._syncRunningUI();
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

    this._syncStoryPicker();
    this._syncRouteInputs();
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
    if (!this._running) this._setPhase('idle');
  }

  /** Estado de la última ejecución: { phase: 'idle'|'running'|'done'|'error', exitCode }. */
  getPhase() {
    return { phase: this._phase, exitCode: this._lastExitCode };
  }

  async checkServer() {
    try {
      const resp = await fetch('/api/runner/status', { cache: 'no-store' });
      if (!resp.ok) throw new Error('no backend');
      const data = await resp.json();
      this._serverAvailable = Boolean(data.ok && data.scriptFound);
      this._recoverAvailable = Boolean(data.ok && data.recoverScriptFound);

      this._applyQueueStatus(data);

      if (data.scriptFound) {
        this._setServerVisual(data.running ? 'run' : 'ok', data.running ? 'Ejecutando...' : 'Servidor listo');
        // Sin stream abierto: se sigue la siguiente corrida que la consola no ha mostrado
        // (la cola pudo lanzar, e incluso terminar, otras mientras tanto)
        if (!this._eventSource) {
          const next = this._nextUnseenRun(data);
          if (next) {
            this._announceRun(next);
            this._attachStream(0, next.runId);
          } else if (data.running) {
            this._attachStream(0, data.runId);
          }
        }
        if (this._seenRunId == null) this._seenRunId = data.runId;
      } else {
        this._setServerVisual('err', `Script no encontrado (${data.scriptPath})`);
      }

      this._setRunning(Boolean(data.running));
      if (data.running) this._setPhase('running');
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

    const payload = this._buildPayload();
    if (!this._validatePayload(payload)) return;

    this._savePrefs();
    const cmd = this._buildCliPreview(payload);
    payload.meta = this._storyMeta();
    this._consoleOutput.textContent = `${this._runHeader(payload.meta)}$ ${cmd}\n`;
    this._consoleFresh = false;
    this._currentRun = payload.meta;
    this._scrollConsoleToBottom();
    this._statusTxt.textContent = 'Ejecutando pytest_history_oev.sh...';
    this._setRunning(true);
    this._setPhase('running');
    this._emit('runner-start', { kind: 'run', command: cmd, payload });

    try {
      const resp = await fetch('/api/runner/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const data = await resp.json();
      if (!resp.ok || !data.ok) throw new Error(data.error || `HTTP ${resp.status}`);
      this._seenRunId = data.runId;
      this._setServerVisual('run', 'Ejecutando...');
      this._attachStream(0, data.runId);
      this._syncStoryPicker();
    } catch (e) {
      this._currentRun = null;
      this._setRunning(false);
      this._appendConsole(`[ERROR] ${e.message}`);
      this._statusTxt.textContent = `Error: ${e.message}`;
      this._publishState({ status: 'error' });
      this._setPhase('error');
      this._emit('runner-error', { kind: 'run', error: e.message });
      showToast('Error al iniciar script: ' + e.message, 'err');
    }
  }

  /**
   * Añade a la cola la historia activa con la selección actual de tests y commits.
   * Se ejecutará cuando termine la corrida en curso (si no hay ninguna, arranca de inmediato).
   */
  async enqueue() {
    if (this.disabled) return;
    if (!this._serverAvailable) {
      showToast('Inicia la app con "python3 server.py" para usar la cola.', 'warn');
      return;
    }
    const payload = this._buildPayload();
    if (!this._validatePayload(payload)) return;

    this._savePrefs();
    payload.meta = this._storyMeta();
    try {
      const data = await this._queueRequest({ action: 'add', payload });
      if (!data.started) {
        const pos = this._queue.length + 1;
        showToast(`«${payload.meta.label || 'Historia'}» añadida a la cola (#${pos})`, 'ok');
      }
    } catch (e) {
      showToast('No se pudo añadir a la cola: ' + e.message, 'err');
    }
    await this.checkServer();
  }

  /** Quita de la cola la corrida pendiente indicada. */
  async dequeue(id) {
    try { await this._queueRequest({ action: 'remove', id }); }
    catch (e) { showToast('No se pudo quitar de la cola: ' + e.message, 'err'); }
    await this.checkServer();
  }

  /** Quita todas las corridas pendientes de la cola. */
  async clearQueue() {
    if (!this._queue.length) return;
    if (!confirm(`¿Quitar las ${this._queue.length} corridas pendientes de la cola?`)) return;
    try { await this._queueRequest({ action: 'clear' }); }
    catch (e) { showToast('No se pudo vaciar la cola: ' + e.message, 'err'); }
    await this.checkServer();
  }

  /** Quita la pausa de la cola y lanza la siguiente corrida si no hay nada en curso. */
  async resumeQueue() {
    if (this.disabled) return;
    try { await this._queueRequest({ action: 'resume' }); }
    catch (e) { showToast('No se pudo reanudar la cola: ' + e.message, 'err'); }
    await this.checkServer();
  }

  /** Corridas pendientes de la cola: [{ id, storyKey, label, detail, command }]. */
  getQueue() {
    return this._queue.map(item => ({ ...item }));
  }

  async recover() {
    if (this.disabled) return;
    if (!this._recoverAvailable) {
      showToast('Script de recuperación no disponible (inicia con "python3 server.py").', 'warn');
      return;
    }

    const p = this._buildPayload();
    if (!p.repo) {
      showToast('Conecta primero una ruta local del proyecto para recuperar el repositorio.', 'warn');
      return;
    }

    const okConfirm = confirm(
      '¿Recuperar el repositorio de una ejecución interrumpida?\n\n' +
      'Esto limpiará los archivos temporales del commit actual, volverá a la rama original y aplicará el stash de pytest_history_oev.sh si existe.'
    );
    if (!okConfirm) return;

    const payload = { repo: p.repo, branch: p.branch, csv: p.csv };
    const cmd = this._buildRecoverCliPreview(payload);

    this._consoleOutput.textContent = `$ ${cmd}\n`;
    this._scrollConsoleToBottom();
    this._statusTxt.textContent = 'Ejecutando recover_pytest_history.sh...';
    this._setRunning(true);
    this._setPhase('running');
    this._emit('runner-start', { kind: 'recover', command: cmd, payload });

    try {
      const resp = await fetch('/api/runner/recover', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const data = await resp.json();
      if (!resp.ok || !data.ok) throw new Error(data.error || `HTTP ${resp.status}`);
      this._seenRunId = data.runId;
      this._consoleFresh = false;
      this._setServerVisual('run', 'Recuperando repo...');
      this._attachStream(0, data.runId);
    } catch (e) {
      this._setRunning(false);
      this._appendConsole(`[ERROR] ${e.message}`);
      this._statusTxt.textContent = `Error: ${e.message}`;
      this._publishState({ status: 'error' });
      this._setPhase('error');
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
    const activeBranch = this._projectBranch || getProjectRouteGitBranch();
    this._branch.value = activeBranch || rcfg.rama || 'main';
    this._execs.value = prefs.execs || rcfg.ejecuciones || 7;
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
        execs: this._execs.value || '',
        fuente: this._fuente.value || 'worktree',
        venv: this._venv.value || '',
        timeout: this._timeout.value || '0',
        autoRefresh: Boolean(this._autoRefresh.checked)
      }));
    } catch (_) {}
  }

  /* ── Internos: helpers de contexto y selectores ── */

  /**
   * Refleja en el cuadro de historias las de `projectRoute`, la activa (seleccionada)
   * y su estado en la consola: en ejecución o en cola.
   */
  _syncStoryPicker() {
    if (!this._storyChecklist) return;
    const pairs = getProjectRoutePairs();
    const active = getProjectRouteActiveStory();
    const runningKey = this._running ? (this._currentRun?.storyKey || '') : '';
    const queuedAt = new Map();
    this._queue.forEach((item, i) => {
      if (!item.storyKey) return;
      if (!queuedAt.has(item.storyKey)) queuedAt.set(item.storyKey, []);
      queuedAt.get(item.storyKey).push(i + 1);
    });

    const items = pairs.map(s => {
      const badges = [];
      if (s.key === runningKey) badges.push({ label: 'en ejecución', tone: 'info', size: 'xs', pill: true });
      const pos = queuedAt.get(s.key);
      if (pos) {
        badges.push({
          label: `en cola ${pos.map(n => `#${n}`).join(' ')}`,
          tone: 'warn', size: 'xs', pill: true, bordered: true
        });
      }
      return {
        id: s.key,
        label: s.label,
        title: s.label,
        searchText: [s.key, pos ? 'en cola' : '', s.key === runningKey ? 'en ejecución' : ''].join(' '),
        badges
      };
    });

    const disabled = this.disabled || !pairs.length;
    const summary = active
      ? `Seleccionada: ${active.label || active.key}`
      : (pairs.length ? 'Ninguna historia seleccionada' : 'Sin historias detectadas');
    const sig = JSON.stringify([items, active?.key || '', disabled, summary]);
    if (sig === this._storySig) return;
    this._storySig = sig;
    this._storyChecklist.setState({
      items,
      selected: active?.key ? [active.key] : [],
      summary,
      disabled
    });
  }

  /** Historia activa y alcance elegido, para identificar la corrida en la consola y en la cola. */
  _storyMeta() {
    const story = getProjectRouteActiveStory();
    const execs = Math.max(1, parseInt(this._execs.value, 10) || 7);
    return {
      storyKey: story?.key || '',
      label: story?.label || this._context?.pairLabel || '',
      detail: `${this._getTestSummary()} · ${this._getCommitSummary()} · ${execs} ejecuciones`
    };
  }

  _validatePayload(payload) {
    if (!payload.repo) {
      showToast('Conecta primero una ruta local del proyecto en el panel superior.', 'warn');
      return false;
    }
    if (this._testMode === 'selected' && !payload.tests) {
      showToast('Selecciona al menos un test para ejecutar.', 'warn');
      return false;
    }
    if (this._commitMode === 'selected' && !payload.commits) {
      showToast('Selecciona al menos un commit para ejecutar.', 'warn');
      return false;
    }
    return true;
  }

  /* ── Internos: cola de ejecución ── */

  async _queueRequest(body) {
    const resp = await fetch('/api/runner/queue', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    const data = await resp.json();
    if (!resp.ok || !data.ok) throw new Error(data.error || `HTTP ${resp.status}`);
    return data;
  }

  /** Toma de /api/runner/status la cola, su pausa y la corrida en curso. */
  _applyQueueStatus(data) {
    const queue = Array.isArray(data.queue) ? data.queue : [];
    const paused = Boolean(data.queuePaused) && queue.length > 0;
    if (paused && !this._queuePaused) {
      showToast(`Cola en pausa: ${queue.length} corrida(s) pendiente(s). Usa «Reanudar cola» para seguir.`, 'warn');
    }
    this._queue = queue;
    this._queuePaused = paused;
    this._currentRun = data.running ? (data.current || null) : null;
    this._renderQueue();
    this._syncStoryPicker();
  }

  _renderQueue() {
    const queue = this._queue;
    this._queueBox.classList.toggle('hidden', !queue.length);
    if (!queue.length) {
      this._queueList.innerHTML = '';
      return;
    }
    this._queueState.textContent = this._queuePaused
      ? '· En pausa: se detuvo la corrida anterior'
      : (this._running ? '· Se ejecutará al terminar la corrida en curso' : '');
    this._btnResume.classList.toggle('hidden', !this._queuePaused);
    this._btnResume.disabled = this.disabled;
    this._btnClearQueue.disabled = this.disabled;

    const theme = escapeHtml(this.theme || 'default');
    this._queueList.innerHTML = queue.map((item, i) => `
      <li class="rn-queue-item" title="${escapeHtml(item.command || '')}">
        <span class="rn-queue-pos">#${i + 1}</span>
        <span class="rn-queue-label">${escapeHtml(item.label || item.storyKey || 'Historia')}</span>
        <span class="rn-queue-detail">${escapeHtml(item.detail || '')}</span>
        <qa-button size="xs" variant="ghost" theme="${theme}" data-qid="${escapeHtml(item.id)}" title="Quitar de la cola"${this.disabled ? ' disabled' : ''}>✕</qa-button>
      </li>`).join('');
  }

  _runHeader(meta) {
    if (!meta?.label) return '';
    return `▶ ${meta.label}${meta.detail ? ` · ${meta.detail}` : ''}\n`;
  }

  /**
   * Siguiente corrida que la consola no ha mostrado. Al abrir la app solo interesa la que
   * esté en curso; después, todas las posteriores a la última mostrada, en orden.
   */
  _nextUnseenRun(data) {
    const runs = Array.isArray(data.runs) ? data.runs : [];
    if (this._seenRunId == null) {
      return data.running ? runs.find(r => r.runId === data.runId) || null : null;
    }
    return runs
      .filter(r => r.runId > this._seenRunId)
      .sort((a, b) => a.runId - b.runId)[0] || null;
  }

  /** Muestra en la consola una corrida que esta consola no lanzó (siguiente de la cola o ya en curso). */
  _announceRun(run) {
    this._seenRunId = run.runId;
    const meta = run.meta || null;
    const text = `${this._runHeader(meta)}$ ${run.command || ''}`;
    if (this._consoleFresh) {
      this._consoleOutput.textContent = `${text}\n`;
      this._consoleFresh = false;
    } else {
      this._appendConsole(`\n════════ Siguiente corrida de la cola ════════\n${text}`);
    }
    if (this._consolePinned) this._scrollConsoleToBottom();
    this._statusTxt.textContent = meta?.label
      ? `Ejecutando ${meta.label}...`
      : 'Ejecutando pytest_history_oev.sh...';
    this._setPhase('running');
    this._emit('runner-start', { kind: 'queue', command: run.command || '', payload: null, meta });
  }

  _resolveCommits() {
    if (this._projectCommits.length) return this._projectCommits;
    const fromRoute = getProjectRouteCommits();
    if (fromRoute.length) return fromRoute;
    return this._context?.commits || [];
  }

  _getLastCommitHash() {
    const commits = this._resolveCommits();
    return commits.length ? commits[commits.length - 1].hash : '';
  }

  _resolveRepo() {
    return this._linkedRepo || getProjectRouteFsPath();
  }

  _resolveCsvPath() {
    const r = this._linkedCsvRoute || getProjectRouteActiveCsv();
    if (r?.status === 'ok' && r.path) return r.path;
    if (r?.status !== 'missing') return '';
    // La historia aún no tiene .csv: se propone uno y el runner lo crea al ejecutar
    const story = getProjectRouteActiveStory();
    const stem = story?.storyNum
      ? `1-us-${String(story.storyNum).padStart(2, '0')}`
      : String(story?.mdName || '').replace(/\.md$/i, '');
    return stem ? `docs/tests/${stem}.csv` : '';
  }

  _resolvePyPath() {
    const r = this._linkedPyRoute || getProjectRouteActivePy();
    return r?.status === 'ok' && r.path ? r.path : '';
  }

  _syncRouteInputs() {
    if (this._csvInput) this._csvInput.value = this._resolveCsvPath();
    if (this._pyInput) this._pyInput.value = this._resolvePyPath();
  }

  /**
   * Commits de la rama sin registro en el CSV. Con tests concretos seleccionados,
   * un commit falta si alguno de esos tests no tiene fila en él.
   */
  _getMissingCommitHashes() {
    const commits = this._resolveCommits();
    if (!commits.length) return [];
    const missingFrom = present => commits
      .filter(c => !present.some(h => hashMatches(c.hash, h)))
      .map(c => c.hash);

    if (this._testMode === 'selected' && this._selectedTests.size) {
      const missing = new Set();
      for (const t of this._context?.tests || []) {
        if (!this._selectedTests.has(t.name)) continue;
        for (const h of missingFrom(t.presentHashes || [])) missing.add(h);
      }
      return commits.filter(c => missing.has(c.hash)).map(c => c.hash);
    }
    return missingFrom(this._context?.csvCommitHashes || []);
  }

  /** Re-evalúa los commits faltantes tras cambiar la selección de tests. */
  _refreshMissingCommits() {
    if (this._commitMode === 'missing') {
      this._selectedCommits = new Set(this._getMissingCommitHashes());
    }
    this._renderCommitPicker();
    this._renderCommandPreview();
  }

  _syncTestSelectionOnContext({ resetPairDefaults = false } = {}) {
    const tests = this._context?.tests || [];
    const validSet = new Set(tests.map(t => t.name));

    if (!tests.length) {
      this._selectedTests.clear();
      if (resetPairDefaults) {
        this._testMode = 'all';
        this._initializedTests = false;
        this._testsChecklist?.setQuery('');
      }
      return;
    }

    if (resetPairDefaults || !this._initializedTests) {
      this._testMode = 'all';
      this._testsChecklist?.setQuery('');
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

  _getTestActions() {
    const allActive = this._testMode === 'all';
    return [
      {
        id: 'all',
        label: 'Todos',
        active: allActive,
        pressed: allActive,
        title: 'Ejecutar toda la historia (sin filtro --test)'
      },
      { id: 'none', label: 'Ninguno', title: 'Deseleccionar todos' }
    ];
  }

  _getTestSummary() {
    const tests = this._context?.tests || [];
    if (this._testMode === 'all') {
      return `Toda la historia (${tests.length} tests)`;
    }
    const count = this._selectedTests.size;
    if (count === 0) return 'Ningún test seleccionado';
    if (count === 1) return `1 test seleccionado (${[...this._selectedTests][0]})`;
    return `${count} de ${tests.length} tests seleccionados`;
  }

  _syncTestChecklistMeta() {
    this._testsChecklist?.setState({
      actions: this._getTestActions(),
      summary: this._getTestSummary()
    });
  }

  _renderTestPicker() {
    const tests = this._context?.tests || [];
    const items = tests.map(t => ({
      id: t.name,
      label: t.name,
      title: t.name,
      searchText: String(t.searchExtra || ''),
      score: t.score ? { ...t.score, size: 'xs' } : null
    }));
    this._testsChecklist?.setState({
      items,
      selected: this._selectedTests,
      actions: this._getTestActions(),
      summary: this._getTestSummary()
    });
  }

  _syncCommitSelectionOnContext({ resetPairDefaults = false } = {}) {
    const commits = this._resolveCommits();
    const validSet = new Set(commits.map(c => c.hash));
    const lastHash = this._getLastCommitHash();

    if (!commits.length) {
      this._selectedCommits.clear();
      if (resetPairDefaults) {
        this._commitMode = 'selected';
        this._initializedCommits = false;
        this._commitsChecklist?.setQuery('');
      }
      return;
    }

    if (resetPairDefaults || !this._initializedCommits) {
      this._commitMode = 'selected';
      this._commitsChecklist?.setQuery('');
      this._selectedCommits = new Set(lastHash ? [lastHash] : []);
      this._initializedCommits = true;
      return;
    }

    if (this._commitMode === 'all') {
      this._selectedCommits = new Set(validSet);
      return;
    }

    if (this._commitMode === 'missing') {
      this._selectedCommits = new Set(this._getMissingCommitHashes());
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

  _getCommitActions() {
    const allActive = this._commitMode === 'all';
    const missActive = this._commitMode === 'missing';
    return [
      {
        id: 'all',
        label: 'Todos',
        active: allActive,
        pressed: allActive,
        title: 'Seleccionar todos los commits de la rama (--reemplazar)'
      },
      {
        id: 'missing',
        label: 'Solo faltantes',
        active: missActive,
        pressed: missActive,
        title: 'Detectar y ejecutar solo commits faltantes en el CSV'
      }
    ];
  }

  _getCommitSummary() {
    const commits = this._resolveCommits();
    const lastHash = this._getLastCommitHash();
    const missingCount = this._getMissingCommitHashes().length;

    if (this._commitMode === 'all') {
      return `Todos los commits de la rama (${commits.length}, --reemplazar)`;
    }
    if (this._commitMode === 'missing') {
      return missingCount > 0
        ? `Solo faltantes · ${missingCount} de ${commits.length} sin registro en CSV`
        : 'Solo faltantes · todos los commits de la rama ya figuran en el CSV';
    }
    const count = this._selectedCommits.size;
    if (count === 0) return 'Ningún commit seleccionado';
    if (count === 1) {
      const onlyHash = [...this._selectedCommits][0];
      return onlyHash === lastHash
        ? `1 commit seleccionado (${onlyHash.slice(0, 7)} · último)`
        : `1 commit seleccionado (${onlyHash.slice(0, 7)})`;
    }
    return `${count} de ${commits.length} commits seleccionados`;
  }

  _syncCommitChecklistMeta() {
    this._commitsChecklist?.setState({
      actions: this._getCommitActions(),
      summary: this._getCommitSummary()
    });
  }

  _renderCommitPicker() {
    const commits = this._resolveCommits();
    const lastHash = this._getLastCommitHash();
    const missingSet = new Set(this._getMissingCommitHashes());

    const items = [...commits].reverse().map(c => {
      const isLast = c.hash === lastHash;
      const isMissing = missingSet.has(c.hash);
      const badges = [];
      if (isLast) badges.push({ label: 'último', tone: 'info', size: 'xs', pill: true });
      if (isMissing) badges.push({ label: 'faltante', tone: 'warn', size: 'xs', pill: true, bordered: true });

      const titleParts = [c.hash];
      if (c.asunto) titleParts.push(c.asunto);
      if (c.autor) titleParts.push(`(${c.autor})`);

      return {
        id: c.hash,
        label: c.shortHash || c.hash.slice(0, 7),
        title: titleParts.join(' · '),
        strong: true,
        meta: String(c.fecha || '').slice(0, 16),
        searchText: [
          c.hash,
          c.fecha,
          c.autor || '',
          c.asunto || '',
          isLast ? 'ultimo último' : '',
          isMissing ? 'faltante' : ''
        ].join(' '),
        badges
      };
    });

    this._commitsChecklist?.setState({
      items,
      selected: this._selectedCommits,
      actions: this._getCommitActions(),
      summary: this._getCommitSummary()
    });
  }

  /* ── Internos: parámetros y comando CLI ── */

  _buildPayload() {
    const csv = this._resolveCsvPath();
    const py = this._resolvePyPath();
    const specific = this._testMode === 'selected';

    let tests = '';
    if (specific) {
      tests = (this._context?.tests || [])
        .filter(item => this._selectedTests.has(item.name))
        .map(item => item.name)
        .join(',');
    }
    // Con tests concretos y el .py de la historia basta para ubicarlos; -m descartaría
    // los que no llevan marcador
    const us = (this._useUs.checked && !(specific && py)) ? this._usInput.value.trim() : '';

    let commits = '';
    if (this._commitMode === 'selected') {
      const orderedCommits = this._resolveCommits()
        .filter(c => this._selectedCommits.has(c.hash))
        .map(c => c.hash.slice(0, 7));
      commits = orderedCommits.join(',');
    }

    // Tests concretos: solo se tocan sus filas (--estricto), nunca las de otros tests
    const strict = Boolean(tests);
    const replace = this._commitMode === 'all'
      || (this._commitMode === 'selected' && !specific);

    return {
      us,
      csv,
      py,
      tests,
      strict,
      commits,
      replace,
      execs: Math.max(1, parseInt(this._execs.value, 10) || 7),
      branch: this._branch.value.trim() || this._projectBranch || this._config.rama || 'main',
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

  _buildRecoverCliPreview({ repo = '', branch = '', csv = '' } = {}) {
    const parts = [];
    if (repo) parts.push(`REPO=${shellQuote(repo)}`);
    if (branch && branch !== 'main') parts.push(`RAMA=${shellQuote(branch)}`);
    parts.push(this._recoverScriptCommand());
    if (csv) parts.push('--csv', shellQuote(csv));
    return parts.join(' ');
  }

  _buildCliPreview(p = this._buildPayload()) {
    const parts = [];
    if (p.repo) parts.push(`REPO=${shellQuote(p.repo)}`);
    if (p.branch && p.branch !== 'main') parts.push(`RAMA=${shellQuote(p.branch)}`);
    if (p.execs !== 7) parts.push(`EJECUCIONES=${p.execs}`);
    if (p.fuente && p.fuente !== 'worktree') parts.push(`FUENTE=${shellQuote(p.fuente)}`);
    if (p.venv) parts.push(`VENV=${shellQuote(p.venv)}`);
    if (p.timeout > 0) parts.push(`TIMEOUT=${p.timeout}`);

    parts.push(this._scriptCommand());

    if (p.us) parts.push('--us', shellQuote(p.us));
    if (p.csv) parts.push('--csv', shellQuote(p.csv));
    if (p.py) parts.push('--py', shellQuote(p.py));
    if (p.commits) parts.push('--commit', shellQuote(p.commits));
    if (p.tests) parts.push('--test', shellQuote(p.tests));
    if (p.strict) parts.push('--estricto');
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
    const hasRepo = Boolean(this._resolveRepo());

    this._btnRun.disabled = disabled || running || !this._serverAvailable || !hasRepo;
    this._btnRun.title = hasRepo
      ? 'Ejecutar pytest_history_oev.sh sobre el proyecto conectado'
      : 'Conecta primero una ruta local del proyecto (con server.py)';
    this._btnRun.setVisible(!running);

    // Con algo en curso (o una cola pendiente) la selección actual se encola en vez de ejecutarse
    this._btnEnqueue.setVisible(running || this._queue.length > 0);
    this._btnEnqueue.disabled = disabled || !this._serverAvailable || !hasRepo;

    this._btnStop.setVisible(running);
    this._btnStop.disabled = disabled || !running;

    this._btnRecover.disabled = disabled || running || !this._recoverAvailable || !hasRepo;
    this._syncStoryPicker();
    this._renderQueue();
    this._btnRecover.title = hasRepo
      ? 'Restaurar rama original y stash si una ejecución previa se interrumpió bruscamente'
      : 'Conecta primero una ruta local del proyecto para recuperar el repositorio';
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

  _attachStream(fromIdx = 0, runId = null) {
    this._closeStream();
    const runParam = runId != null ? `&run=${encodeURIComponent(runId)}` : '';
    const es = new EventSource(`/api/runner/stream?from=${fromIdx}${runParam}`);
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
      this._setPhase(ok ? 'done' : 'error', rc);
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
      // Si la cola lanzó la siguiente corrida, se anuncia y se sigue su salida
      this.checkServer();
    });

    es.onerror = () => {
      if (this._eventSource === es) {
        es.close();
        this._eventSource = null;
        this._setRunning(false);
        this._setServerVisual('warn', 'Conexión perdida');
        this._statusTxt.textContent = 'Se perdió la conexión con el servidor.';
        this._publishState({ status: 'offline' });
        this._setPhase('error');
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

  _setPhase(phase, exitCode = null) {
    if (phase === this._phase && exitCode === this._lastExitCode) return;
    this._phase = phase;
    this._lastExitCode = exitCode;
    this._emit('runner-phase', { phase, exitCode });
  }

  _publishState(patch) {
    setFeatureState(FEATURE_NAME, patch, { source: TAG_NAME });
  }

  _emit(name, detail = {}) {
    this.dispatchEvent(new CustomEvent(name, { bubbles: true, composed: true, detail }));
  }

  _onDestroy() {
    this._storyChecklist?.destroy?.();
    this._testsChecklist?.destroy?.();
    this._commitsChecklist?.destroy?.();
  }

  _syncTheme() {
    const t = this.theme;
    this._styles.setTheme(t);
    for (const btn of this._panelButtons) btn.theme = t;
    const termTheme = t === 'default' ? 'default' : 'dark';
    for (const btn of this._termButtons) btn.theme = termTheme;
    if (this._storyChecklist) this._storyChecklist.theme = t;
    this._queueList?.querySelectorAll('qa-button').forEach(b => { b.theme = t; });
    if (this._serverBadge) this._serverBadge.theme = t;
    if (this._testsChecklist) this._testsChecklist.theme = t;
    if (this._commitsChecklist) this._commitsChecklist.theme = t;
  }

  _bindEvents() {
    this._btnRecover.addEventListener('click', () => this.recover());

    this._btnToggleAdv.addEventListener('click', () => {
      const hidden = this._advBox.classList.toggle('hidden');
      this._btnToggleAdv.setAttribute('aria-expanded', String(!hidden));
      this._btnToggleAdv.textContent = hidden ? '⚙ Opciones avanzadas ▾' : '⚙ Opciones avanzadas ▴';
    });

    const watchEls = [
      this._useUs, this._usInput,
      this._execs, this._branch, this._fuente, this._venv, this._timeout,
      this._extra, this._autoRefresh
    ];
    for (const el of watchEls) {
      el.addEventListener('change', () => {
        if (el === this._branch) {
          this._branchUserEdited = true;
          this._publishState({ branch: this._branch.value.trim() });
        }
        this._renderCommandPreview();
        this._savePrefs();
      });
      el.addEventListener('input', () => { this._renderCommandPreview(); });
    }

    this._btnCopyCmd.addEventListener('click', () => this.copyCommand());
    this._btnRun.addEventListener('click', () => this.run());
    this._btnEnqueue.addEventListener('click', () => this.enqueue());
    this._btnResume.addEventListener('click', () => this.resumeQueue());
    this._btnClearQueue.addEventListener('click', () => this.clearQueue());
    this._queueList.addEventListener('click', e => {
      const btn = e.target.closest('[data-qid]');
      if (!btn || btn.disabled || this.disabled) return;
      this.dequeue(Number(btn.dataset.qid));
    });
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

// Fábrica createRunner simplificada
export function createRunner(target = null, {
  theme,
  open,
  disabled,
  context = null,
  onRunSuccess = null,
  onRunStart = null,
  onRunDone = null,
  onRunError = null,
  onToggle = null,
  onPhase = null
} = {}) {
  const el = setupFactory(target, TAG_NAME, {
    'runner-success': onRunSuccess ? e => onRunSuccess(e.detail) : null,
    'runner-start': onRunStart ? e => onRunStart(e.detail) : null,
    'runner-done': onRunDone ? e => onRunDone(e.detail) : null,
    'runner-error': onRunError ? e => onRunError(e.detail) : null,
    'runner-toggle': onToggle ? e => onToggle(e.detail) : null,
    'runner-phase': onPhase ? e => onPhase(e.detail) : null
  }, controllers);
  if (!el) return null;

  if (theme !== undefined) el.theme = theme;
  if (open !== undefined) el.setOpen(Boolean(open), { silent: true });
  if (disabled !== undefined) el.disabled = Boolean(disabled);
  if (context) el.updateContext(context);
  return el;
}
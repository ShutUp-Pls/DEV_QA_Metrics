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
import { CFG } from '../common.js';
import { hayComando, leerComandos, resolverCommits } from './comando.js';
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
// Línea de avance de pytest_history_oev.sh: «>> Progreso: hechas/total» (pasadas commit × repetición)
const PROGRESS_RE = /^>> Progreso: (\d+)\/(\d+)\s*$/;
// Lo que tarda la celda de una corrida terminada en completarse y desvanecerse (ver runner.css)
const QUEUE_CELL_EXIT_MS = 1100;
const controllers = new WeakMap();

registerFeatureState(FEATURE_NAME, RUNNER_INITIAL_STATE);

const DEFAULT_CONFIG = Object.freeze({
  rama: 'main',
  ejecuciones: 5,
  fuente: 'worktree',
  venv: '',
  timeout: 0
});

function loadPrefs() {
  try { return JSON.parse(localStorage.getItem(PREFS_KEY) || '{}'); }
  catch (_) { return {}; }
}

/** Ruta de un archivo (.csv / .py) de una historia tal como la describe `projectRoute`. */
function storyFileRoute(story, ext) {
  const raw = String(story?.[`${ext}Path`] || '').replace(/\\/g, '/').replace(/^\/+|^\.\//g, '').trim();
  const ok = story?.[`${ext}Status`] === 'ok' && Boolean(raw);
  return { path: ok ? raw : '', status: story?.[`${ext}Status`] || 'missing' };
}

/**
 * <qa-runner>: consola de pytest_history_oev.sh. Cada historia guarda su propia selección
 * de tests y commits; las historias marcadas forman el lote que se envía a la cola de server.py. Las
 * que piden todos sus tests en los mismos commits van en una sola corrida (`_batchRuns`).
 */
export class QaRunner extends HTMLElement {
  static get observedAttributes() {
    return ['open', 'theme', 'disabled'];
  }

  constructor() {
    super();

    this._open = false;
    this._reflecting = false;
    this._serverAvailable = false;
    this._running = false;
    this._current = null;           // corrida en curso: { runId, meta, command }
    this._progress = null;          // avance de la corrida en curso: { runId, done, total }
    this._finishing = null;         // corrida recién terminada, visible mientras se completa su celda
    this._finishTimer = null;
    this._streamRunId = null;
    this._phase = 'idle';           // 'idle' | 'running' | 'done' | 'error'
    this._lastExitCode = null;
    this._eventSource = null;
    this._consolePinned = true;
    this._configLoaded = false;
    this._cmdId = null;             // selección del comando mostrado; null = hay que volver a pedirlo
    this._cmdSeq = 0;
    this._cmdPending = null;
    this._readyPromise = null;
    this._config = { ...DEFAULT_CONFIG };
    this._linkedRepo = '';
    this._linkedCsvRoute = null;
    this._linkedPyRoute = null;
    this._projectCommits = [];
    this._projectBranch = '';
    this._context = null;
    this._describeStory = null;     // hook (key) => Promise<{ tests: string[], usHint, health }>

    // Selección por historia: key → { tests, usHint, health, allTests, selTests, allCommits, selCommits, describing }
    this._stories = new Map();
    this._pairsRef = null;
    this._batch = new Set();        // historias marcadas para ejecutar
    this._batchInitialized = false;

    // Cola de corridas (vive en server.py): se refleja aquí desde /api/runner/status
    this._queue = [];
    this._queuePaused = false;
    this._seenRunId = null;         // última corrida mostrada en la consola
    this._consoleFresh = true;      // la consola solo muestra el mensaje inicial

    const root = this.attachShadow({ mode: 'open' });
    this._styles = createStyleManager(root, CSS_URL);

    const panel = document.createElement('section');
    panel.className = 'rn-panel hidden';
    panel.setAttribute('part', 'panel');
    panel.innerHTML = `
      <div class="rn-head" part="head">
        <div class="rn-title-wrap">
          <span data-ref="serverDot" class="rn-dot warn"></span>
          <span data-ref="serverBadge">Comprobando el servidor…</span>
          <span class="rn-script">pytest_history_oev.sh</span>
        </div>
      </div>

      <div class="rn-steps" part="steps">
        <div class="rn-step">
          <div class="rn-step-lbl">Historias que se ejecutan</div>
          <qa-checklist
            data-ref="storyChecklist"
            fill
            part="story-checklist"
            activatable
            search-placeholder="Buscar historia"
            empty-text="Sin historias detectadas."
            no-match-text="No hay historias que coincidan con la búsqueda."
            aria-label="Historias de usuario del lote"
          ></qa-checklist>
        </div>

        <div class="rn-step">
          <div class="rn-step-lbl" data-ref="commitsLbl">Commits de la historia</div>
          <qa-checklist
            data-ref="commitsChecklist"
            fill
            part="commits-checklist"
            search-placeholder="Buscar por hash, fecha o mensaje"
            empty-text="Sin commits detectados en el repositorio git."
            no-match-text="No hay commits que coincidan con la búsqueda."
          ></qa-checklist>
        </div>

        <div class="rn-step">
          <div class="rn-step-lbl" data-ref="testsLbl">Tests de la historia</div>
          <qa-checklist
            data-ref="testsChecklist"
            fill
            part="tests-checklist"
            search-placeholder="Buscar por nombre o AC"
            empty-text="Sin tests en la historia."
            no-match-text="No hay tests que coincidan con la búsqueda."
          ></qa-checklist>
        </div>
      </div>

      <div data-ref="queueBox" class="rn-queue hidden" part="queue">
        <div class="rn-queue-head">
          <span class="rn-step-lbl">Cola de ejecución</span>
          <span data-ref="queueState" class="rn-queue-state"></span>
          <div class="rn-row rn-ml-auto">
            <qa-button data-ref="btnResume" class="hidden" variant="primary" size="xs" icon="ejecutar" title="Lanzar la siguiente corrida de la cola y seguir con el resto">Reanudar cola</qa-button>
            <qa-button data-ref="btnClearQueue" size="xs" title="Quitar todas las corridas pendientes">Vaciar cola</qa-button>
          </div>
        </div>
        <div class="rn-qstrip">
          <qa-button data-ref="qPrev" class="rn-qarrow" size="xs" title="Desplazar la cola a la izquierda" icon="izquierda" aria-label="Desplazar la cola a la izquierda"></qa-button>
          <ol data-ref="queueList" class="rn-queue-list"></ol>
          <qa-button data-ref="qNext" class="rn-qarrow" size="xs" title="Desplazar la cola a la derecha" icon="derecha" aria-label="Desplazar la cola a la derecha"></qa-button>
        </div>
      </div>

      <div class="rn-term" part="terminal">
        <div class="rn-term-bar">
          <span class="rn-prompt">$</span>
          <code data-ref="cmdPreview"></code>
          <div class="rn-row">
            <label class="rn-inline-field" title="Máximo por test: el motor deja de repetir un test cuando sus dos mejores tiempos coinciden">
              <span>Ejecuciones por commit</span>
              <input type="number" data-ref="execs" min="1" max="50" value="7">
            </label>
            <qa-button data-ref="btnCopyCmd" size="sm" variant="ghost" icon="copiar" title="Copiar los comandos del lote">Copiar</qa-button>
            <qa-button data-ref="btnPasteCmd" size="sm" variant="ghost" icon="pegar" title="Pegar un comando y marcar arriba lo que pide (también con Ctrl+V)">Pegar</qa-button>
            <qa-button data-ref="btnRun" variant="primary" size="sm" icon="ejecutar">Ejecutar</qa-button>
            <qa-button data-ref="btnStop" class="hidden" size="sm" icon="detener">Detener</qa-button>
            <qa-button data-ref="btnClear" size="sm" variant="ghost" title="Vaciar la salida de la consola">Limpiar</qa-button>
          </div>
        </div>
        <pre data-ref="consoleOutput" class="rn-console">Marca las historias del lote y pulsa Ejecutar, o pega un comando (Ctrl+V) para marcar lo que pide.</pre>
        <div class="rn-term-foot">
          <span data-ref="statusTxt">En espera</span>
          <qa-button data-ref="btnPin" class="hidden" size="xs" icon="fin" title="Volver al final y seguir la salida">Seguir la salida</qa-button>
        </div>
      </div>
    `;

    root.append(panel);
    this._panel = panel;

    const q = ref => panel.querySelector(`[data-ref="${ref}"]`);
    this._serverDot = q('serverDot');
    this._serverBadge = q('serverBadge');
    this._testsLbl = q('testsLbl');
    this._commitsLbl = q('commitsLbl');

    // Historias: el check decide si entra en el lote; la leyenda cambia la historia que se ve
    this._storyChecklist = createChecklist(q('storyChecklist'), {
      theme: this.theme,
      actions: [
        { id: 'all', label: 'Todos', title: 'Incluir todas las historias en el lote' },
        { id: 'none', label: 'Ninguno', title: 'Vaciar el lote' }
      ],
      onChange: ({ selected }) => {
        this._batchInitialized = true;
        this._batch = new Set(selected);
        this._renderStoryPicker();
        this._renderCommandPreview();
      },
      onAction: ({ actionId }) => {
        this._batchInitialized = true;
        this._batch = actionId === 'all'
          ? new Set(getProjectRoutePairs().map(s => s.key))
          : new Set();
        this._renderStoryPicker();
        this._renderCommandPreview();
      },
      onActivate: ({ id }) => {
        if (id && id !== getProjectRouteActiveStory()?.key) this._viewStory(id);
      }
    });

    this._testsChecklist = createChecklist(q('testsChecklist'), {
      theme: this.theme,
      actions: [
        { id: 'all', label: 'Todos', title: 'Ejecutar todos los tests de la historia' },
        { id: 'none', label: 'Ninguno', title: 'Deseleccionar todos' }
      ],
      onChange: ({ selected }) => {
        const st = this._viewedStory();
        if (!st) return;
        st.selTests = new Set(selected);
        st.allTests = Boolean(st.tests?.length) && st.tests.every(n => st.selTests.has(n));
        this._afterSelectionChange();
      },
      onAction: ({ actionId }) => {
        const st = this._viewedStory();
        if (!st) return;
        st.allTests = actionId === 'all';
        st.selTests = new Set(st.allTests ? (st.tests || []) : []);
        this._renderTestPicker();
        this._afterSelectionChange();
      }
    });

    this._commitsChecklist = createChecklist(q('commitsChecklist'), {
      theme: this.theme,
      actions: [
        { id: 'all', label: 'Todos', title: 'Todos los commits de la rama (--reemplazar)' },
        { id: 'none', label: 'Ninguno', title: 'Deseleccionar todos' }
      ],
      onChange: ({ selected }) => {
        const st = this._viewedStory();
        if (!st) return;
        const commits = this._resolveCommits();
        st.selCommits = new Set(selected);
        st.allCommits = commits.length > 0 && commits.every(c => st.selCommits.has(c.hash));
        this._afterSelectionChange();
      },
      onAction: ({ actionId }) => {
        const st = this._viewedStory();
        if (!st) return;
        st.allCommits = actionId === 'all';
        st.selCommits = new Set(st.allCommits ? this._resolveCommits().map(c => c.hash) : []);
        this._renderCommitPicker();
        this._afterSelectionChange();
      }
    });

    this._execs = q('execs');

    this._cmdPreview = q('cmdPreview');
    this._btnCopyCmd = q('btnCopyCmd');
    this._btnPasteCmd = q('btnPasteCmd');
    this._btnRun = q('btnRun');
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
    this._btnQPrev = q('qPrev');
    this._btnQNext = q('qNext');

    this._panelButtons = [this._btnResume, this._btnClearQueue, this._btnQPrev, this._btnQNext];
    this._termButtons = [this._btnCopyCmd, this._btnPasteCmd, this._btnRun, this._btnStop, this._btnClear, this._btnPin];

    this._onPaste = e => this._handlePaste(e);
    this._bindEvents();
  }

  connectedCallback() {
    this._syncTheme();
    this._open = this.hasAttribute('open');
    this._panel.classList.toggle('hidden', !this._open);
    this._syncRunningUI();
    document.addEventListener('paste', this._onPaste);
    bindFeatureController(FEATURE_NAME, this);
    this.ready();
  }

  disconnectedCallback() {
    document.removeEventListener('paste', this._onPaste);
    this._closeStream();
    clearTimeout(this._finishTimer);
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

  /** Hook de la aplicación para conocer los tests de una historia sin activarla. */
  setStoryDescriber(fn) {
    this._describeStory = typeof fn === 'function' ? fn : null;
    this._syncStories();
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

    this._linkedRepo = nextRepo;
    this._linkedCsvRoute = csvRoute ? { ...csvRoute } : null;
    this._linkedPyRoute = pyRoute ? { ...pyRoute } : null;
    this._projectCommits = Array.isArray(commits) ? commits : [];
    this._projectBranch = String(gitBranch || '').trim();

    if (repoChanged) {
      this._stories.clear();
      this._batch.clear();
      this._batchInitialized = false;
      this._pairsRef = null;
    }

    this._syncStories();
    this._syncRunningUI();
  }

  /** Recibe el contexto de dominio de la historia activa (sus tests y marcador). */
  updateContext(ctx) {
    if (ctx) this._context = ctx;
    const key = this._context?.storyKey;
    if (key) {
      const st = this._ensureStory(key);
      st.tests = (this._context.tests || []).map(t => t.name);
      st.testInfo = new Map((this._context.tests || []).map(t => [t.name, t]));
      st.usHint = this._context.usHint || st.usHint || '';
      if ('health' in this._context) st.health = this._context.health ?? null;
      this._pruneTests(st);
    }
    this._syncStories();
  }

  getCommand() {
    return this._cmdPreview.textContent;
  }

  async copyCommand() {
    const text = await this._renderCommandPreview();
    const lines = text.split('\n');
    if (lines.every(l => l.startsWith('#'))) {
      showToast(lines[0].slice(2), 'warn');
      return;
    }
    copiarAlPortapapeles(text, 'Comandos copiados al portapapeles');
  }

  /** Pega el comando del portapapeles: ver `applyCommand`. */
  async pasteCommand() {
    let text;
    try {
      text = await navigator.clipboard.readText();
    } catch (_) {
      showToast('El navegador no deja leer el portapapeles. Pulsa Ctrl+V en esta vista.', 'warn');
      return false;
    }
    return this.applyCommand(text);
  }

  /**
   * Marca arriba lo que pide un comando de pytest_history_oev.sh (o varios, uno por historia): historias,
   * tests, commits y ejecuciones. No ejecuta nada. Si algo no se reconoce, no cambia la selección y dice qué.
   */
  async applyCommand(text) {
    if (this.disabled) return false;
    let found;
    try {
      if (!hayComando(text)) throw new Error('no es un comando de pytest_history_oev.sh');
      found = await this._matchCommands(leerComandos(text));
    } catch (e) {
      const msg = `No se aplicó lo pegado: ${e.message}.`;
      this._statusTxt.textContent = msg;
      showToast(msg, 'warn');
      return false;
    }

    this._batch = new Set(found.map(f => f.key));
    this._batchInitialized = true;
    for (const { st, tests, commits } of found) {
      st.allTests = !tests;
      st.selTests = new Set(tests || st.tests);
      st.allCommits = !commits;
      st.selCommits = new Set(commits || this._resolveCommits().map(c => c.hash));
    }
    const execs = found.find(f => f.cmd.ejecuciones)?.cmd.ejecuciones;
    if (execs) this._execs.value = String(Number(execs));
    this._savePrefs();
    this._renderStoryPicker();
    this._renderTestPicker();
    this._renderCommitPicker();
    this._renderCommandPreview();
    // Los cuadros de tests y commits son los de la historia que se ve: tiene que ser una de las pegadas
    if (!this._batch.has(getProjectRouteActiveStory()?.key)) this._viewStory(found[0].key);

    const changes = [...new Set(found.flatMap(f => this._commandDifferences(f)))];
    const summary = found.length === 1
      ? `${this._storyLabel(found[0].key)}, ${this._storyCounts(found[0].key).text}`
      : `${found.length} historias`;
    const msg = `Comando reconocido: ${summary}.${changes.length ? ` Con diferencias: ${changes.join('; ')}.` : ''}`;
    this._statusTxt.textContent = msg;
    showToast(msg, changes.length ? 'warn' : 'ok');
    return true;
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

  /** Historias marcadas para el lote, en el orden en que se ejecutarán. */
  getBatch() {
    return getProjectRoutePairs().filter(s => this._batch.has(s.key)).map(s => s.key);
  }

  /** Corridas pendientes de la cola: [{ id, storyKeys, label, detail, command }]. */
  getQueue() {
    return this._queue.map(item => ({ ...item }));
  }

  /**
   * Vuelve a leer tests y salud de las historias no activas (la activa llega por
   * `updateContext`). Úsalo cuando cambie algo que afecte a todas, como la referencia.
   */
  refreshStories() {
    const activeKey = this._context?.storyKey;
    for (const key of this._stories.keys()) {
      if (key !== activeKey) this._invalidateStory(key);
    }
    this._syncStories();
  }

  async checkServer() {
    try {
      const resp = await fetch('/api/runner/status', { cache: 'no-store' });
      if (!resp.ok) throw new Error('no backend');
      const data = await resp.json();
      this._serverAvailable = Boolean(data.ok && data.scriptFound);

      this._current = data.running
        ? { runId: data.runId, meta: data.current || {}, command: data.command || '' }
        : null;
      if (data.running && data.progress) this._progress = { runId: data.runId, ...data.progress };
      this._applyQueueStatus(data);
      if (this._cmdId === null) this._renderCommandPreview();

      if (data.scriptFound) {
        this._setServerVisual(data.running ? 'run' : 'ok', data.running ? 'Ejecutando…' : 'Servidor listo');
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
        status: data.running ? 'running' : (data.scriptFound ? 'ready' : 'error')
      });
    } catch (_) {
      this._serverAvailable = false;
      this._setServerVisual('warn', 'Sin conexión (inicia con: python3 server.py)');
      this._setRunning(false);
      this._publishState({
        serverAvailable: false,
        status: 'offline'
      });
    }
  }

  /**
   * Envía el lote a la cola de server.py (ver `_batchRuns`). Si no hay nada en curso, la
   * primera corrida arranca de inmediato; si hay, esperan a que termine.
   */
  async run() {
    if (this.disabled) return;
    if (!this._serverAvailable) {
      showToast('Inicia la app con "python3 server.py" para ejecutar directo.', 'warn');
      return;
    }
    if (!this._resolveRepo()) {
      showToast('Conecta primero una ruta local del proyecto en el panel superior.', 'warn');
      return;
    }

    const keys = this.getBatch();
    if (!keys.length) {
      showToast('Marca al menos una historia en el lote.', 'warn');
      return;
    }
    const invalid = keys.map(k => [k, this._storyProblem(k)]).filter(([, p]) => p);
    if (invalid.length) {
      const [k, problem] = invalid[0];
      showToast(`${this._storyLabel(k)}: ${problem}`, 'warn');
      return;
    }

    this._savePrefs();
    const wasRunning = this._running;
    const runs = this._batchRuns(keys);
    let added = 0;
    try {
      for (const payload of runs) {
        await this._queueRequest({ action: 'add', payload });
        added++;
      }
      if (!wasRunning && this._queuePaused) await this._queueRequest({ action: 'resume' });
    } catch (e) {
      showToast(added < runs.length ? `No se pudo enviar ${runs[added].meta.label}: ${e.message}` : e.message, 'err');
    }

    if (added) {
      const sent = runs.slice(0, added).reduce((n, r) => n + r.meta.storyKeys.length, 0);
      this._batch.clear();
      this._batchInitialized = true;
      this._renderStoryPicker();
      this._renderCommandPreview();
      showToast(
        wasRunning
          ? `${sent} historia(s) en cola: se ejecutarán al terminar la corrida en curso.`
          : `Ejecutando ${sent} historia(s)${added > 1 ? ` en ${added} corridas` : ''}.`,
        'ok'
      );
    }
    await this.checkServer();
  }

  async stop() {
    try {
      const resp = await fetch('/api/runner/stop', { method: 'POST' });
      const data = await resp.json();
      this._statusTxt.textContent = data.message || 'Deteniendo…';
      showToast(data.message || 'Señal de detención enviada', 'warn');
    } catch (e) {
      showToast('No se pudo detener el proceso: ' + e.message, 'err');
    }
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
    this._execs.value = prefs.execs || this._config.ejecuciones || 5;

    this._configLoaded = true;
    this._renderCommandPreview();
    return this._config;
  }

  _savePrefs() {
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify({
        execs: this._execs.value || ''
      }));
    } catch (_) {}
  }

  /* ── Internos: selección por historia ── */

  _ensureStory(key) {
    let st = this._stories.get(key);
    if (!st) {
      st = {
        tests: null,            // nombres de tests (null = aún no se conocen)
        testInfo: new Map(),
        usHint: '',
        health: undefined,      // salud global 0-100; null = sin tests evaluables; undefined = aún no se conoce
        allTests: true,
        selTests: new Set(),
        allCommits: false,
        selCommits: null,       // null = por defecto, el último commit
        describing: null        // promesa de la lectura en curso
      };
      this._stories.set(key, st);
    }
    return st;
  }

  _viewedStory() {
    const key = getProjectRouteActiveStory()?.key;
    return key ? this._ensureStory(key) : null;
  }

  /** Pide a `projectRoute` que la historia que se ve sea esta. */
  _viewStory(key) {
    // Se vacía antes para que volver a pedir la misma historia también dispare la interacción
    this._publishState({ storyKey: '' });
    this._publishState({ storyKey: key });
  }

  _storyLabel(key) {
    const s = getProjectRoutePairs().find(p => p.key === key);
    return s?.label || key || 'Historia';
  }

  _pruneTests(st) {
    if (!st.tests) return;
    if (st.allTests) {
      st.selTests = new Set(st.tests);
      return;
    }
    const valid = new Set(st.tests);
    st.selTests = new Set([...st.selTests].filter(n => valid.has(n)));
  }

  /** Commits seleccionados de una historia (por defecto, el último de la rama). */
  _commitSelection(st) {
    const commits = this._resolveCommits();
    if (st.allCommits) return new Set(commits.map(c => c.hash));
    if (st.selCommits == null) {
      const last = commits.at(-1)?.hash;
      return new Set(last ? [last] : []);
    }
    const valid = new Set(commits.map(c => c.hash));
    return new Set([...st.selCommits].filter(h => valid.has(h)));
  }

  /** Alinea las historias con las de `projectRoute` y pide los tests de las que aún no se conocen. */
  _syncStories() {
    const pairs = getProjectRoutePairs();
    if (pairs !== this._pairsRef) {
      this._pairsRef = pairs;
      const keys = new Set(pairs.map(s => s.key));
      for (const key of [...this._stories.keys()]) {
        if (!keys.has(key)) this._stories.delete(key);
      }
      this._batch = new Set([...this._batch].filter(k => keys.has(k)));
      // Tras un reescaneo, los tests de las historias no activas se vuelven a leer
      const activeKey = this._context?.storyKey;
      for (const key of this._stories.keys()) {
        if (key !== activeKey) this._invalidateStory(key);
      }
    }
    // Al abrir el proyecto, el lote empieza con la historia activa
    if (!this._batchInitialized) {
      const active = getProjectRouteActiveStory()?.key;
      if (active) {
        this._batch.add(active);
        this._batchInitialized = true;
      }
    }
    for (const s of pairs) this._describeIfNeeded(s.key);

    this._renderStoryPicker();
    this._renderTestPicker();
    this._renderCommitPicker();
    this._renderCommandPreview();
  }

  /** Marca para releer los tests y la salud de una historia (su selección se conserva). */
  _invalidateStory(key) {
    const st = this._stories.get(key);
    if (!st) return;
    st.tests = null;
    st.health = undefined;
  }

  /** Lee los tests y la salud de una historia si aún no se conocen; la promesa se cumple al tenerlos. */
  _describeIfNeeded(key) {
    const st = this._ensureStory(key);
    if (st.tests || !this._describeStory) return Promise.resolve();
    st.describing ||= this._readStory(key, st);
    return st.describing;
  }

  async _readStory(key, st) {
    try {
      const info = await this._describeStory(key);
      // La historia activa recibe su contexto completo desde la aplicación; no se pisa
      if (info && this._stories.get(key) === st && !st.tests) {
        st.tests = Array.isArray(info.tests) ? info.tests : [];
        st.usHint = st.usHint || info.usHint || '';
        st.health = info.health ?? null;
        this._pruneTests(st);
      }
    } catch (_) {
      if (this._stories.get(key) === st && !st.tests) {
        st.tests = [];
        st.health = null;
      }
    } finally {
      st.describing = null;
    }
    this._renderStoryPicker();
    if (key === getProjectRouteActiveStory()?.key) this._renderTestPicker();
    this._renderCommandPreview();
  }

  _afterSelectionChange() {
    this._renderStoryPicker();
    this._renderTestSummary();
    this._renderCommitSummary();
    this._renderCommandPreview();
  }

  /** «x/y tests · a/b commits» de una historia. */
  _storyCounts(key) {
    const st = this._ensureStory(key);
    const total = this._resolveCommits().length;
    const commits = `${this._commitSelection(st).size}/${total} commits`;
    if (!st.tests) return { text: `… tests · ${commits}`, tests: null };
    const n = st.tests.length;
    const sel = st.allTests ? n : st.selTests.size;
    return { text: `${sel}/${n} tests · ${commits}`, tests: sel };
  }

  /** Puntos de salud de una historia para su fila (<qa-score>), como en el selector de tests. */
  _storyHealthScore(key) {
    const health = this._ensureStory(key).health;
    if (health === undefined) {
      return { value: null, label: '…', title: 'Calculando la salud de la historia…' };
    }
    return {
      value: health,
      title: health == null
        ? 'Salud global: sin tests evaluables'
        : `Salud global de la historia: ${health}/100 (sin tests omitidos ni excluidos por etiqueta)`
    };
  }

  /* ── Internos: render de los cuadros ── */

  /** Publica la salud ya conocida de cada historia para que otras features la muestren. */
  _publishStoryHealth(pairs = getProjectRoutePairs()) {
    const map = {};
    for (const s of pairs) {
      const h = this._stories.get(s.key)?.health;
      if (h !== undefined) map[s.key] = h;
    }
    const prev = this._publishedHealth || {};
    const keys = Object.keys(map);
    if (keys.length === Object.keys(prev).length && keys.every(k => prev[k] === map[k])) return;
    this._publishedHealth = map;
    this._publishState({ storyHealth: Object.freeze(map) });
  }

  _renderStoryPicker() {
    this._publishStoryHealth();
    if (!this._storyChecklist) return;
    const pairs = getProjectRoutePairs();
    const active = getProjectRouteActiveStory();
    const items = pairs.map(s => ({
      id: s.key,
      label: s.label,
      title: `${s.label} · clic para ver y editar su selección`,
      searchText: s.key,
      badges: [{ label: this._storyCounts(s.key).text, tone: 'neutral', size: 'xs', pill: true, bordered: true }],
      score: this._storyHealthScore(s.key)
    }));
    const inBatch = pairs.filter(s => this._batch.has(s.key)).length;
    this._storyChecklist.setState({
      items,
      selected: this._batch,
      activeId: active?.key || '',
      summary: pairs.length
        ? `${inBatch} de ${pairs.length} historias en el lote`
        : 'Sin historias detectadas',
      disabled: this.disabled || !pairs.length
    });
  }

  _renderTestPicker() {
    const active = getProjectRouteActiveStory();
    const st = active ? this._ensureStory(active.key) : null;
    this._testsLbl.textContent = active ? `Tests de ${active.label}` : 'Tests de la historia';
    const items = (st?.tests || []).map(name => ({
      id: name,
      label: name,
      title: name,
      searchText: String(st.testInfo?.get(name)?.searchExtra || '')
    }));
    this._testsChecklist?.setState({
      items,
      selected: st ? (st.allTests ? new Set(st.tests || []) : st.selTests) : [],
      emptyText: st && !st.tests ? 'Cargando tests de la historia…' : 'Sin tests en la historia.',
      disabled: this.disabled || !st
    });
    this._renderTestSummary();
  }

  _renderTestSummary() {
    const st = this._viewedStory();
    let summary = 'Sin historia seleccionada';
    if (st?.tests) {
      const n = st.tests.length;
      summary = st.allTests
        ? `Todos los tests (${n})`
        : `${st.selTests.size} de ${n} tests seleccionados`;
    }
    this._testsChecklist?.setState({ summary });
  }

  _renderCommitPicker() {
    const active = getProjectRouteActiveStory();
    const st = active ? this._ensureStory(active.key) : null;
    this._commitsLbl.textContent = active ? `Commits de ${active.label}` : 'Commits de la historia';
    const items = [...this._resolveCommits()].reverse().map(c => {
      const titleParts = [c.hash];
      if (c.asunto) titleParts.push(c.asunto);
      if (c.autor) titleParts.push(`(${c.autor})`);
      return {
        id: c.hash,
        label: c.shortHash || c.hash.slice(0, 7),
        title: titleParts.join(' · '),
        strong: true,
        meta: String(c.fecha || '').slice(0, 16),
        searchText: [c.hash, c.fecha, c.autor || '', c.asunto || ''].join(' ')
      };
    });
    this._commitsChecklist?.setState({
      items,
      selected: st ? this._commitSelection(st) : [],
      disabled: this.disabled || !st
    });
    this._renderCommitSummary();
  }

  _renderCommitSummary() {
    const st = this._viewedStory();
    let summary = 'Sin historia seleccionada';
    if (st) {
      const n = this._resolveCommits().length;
      summary = st.allCommits
        ? `Todos los commits (${n}, --reemplazar)`
        : `${this._commitSelection(st).size} de ${n} commits seleccionados`;
    }
    this._commitsChecklist?.setState({ summary });
  }

  /* ── Internos: rutas y parámetros de cada historia ── */

  _resolveCommits() {
    if (this._projectCommits.length) return this._projectCommits;
    const fromRoute = getProjectRouteCommits();
    if (fromRoute.length) return fromRoute;
    return this._context?.commits || [];
  }

  _resolveRepo() {
    return this._linkedRepo || getProjectRouteFsPath();
  }

  _resolveBranch() {
    return this._projectBranch || getProjectRouteGitBranch() || this._config.rama || 'main';
  }

  /** CSV objetivo de una historia; si aún no tiene, se propone uno que el script crea. */
  _resolveStoryCsv(key) {
    const story = getProjectRoutePairs().find(s => s.key === key);
    const isActive = key === getProjectRouteActiveStory()?.key;
    const route = isActive ? (this._linkedCsvRoute || getProjectRouteActiveCsv()) : storyFileRoute(story, 'csv');
    if (route?.status === 'ok' && route.path) return route.path;
    if (route && route.status !== 'missing') return '';
    const stem = story?.storyNum
      ? `1-us-${String(story.storyNum).padStart(2, '0')}`
      : String(story?.mdName || '').replace(/\.md$/i, '');
    return stem ? `docs/tests/${stem}.csv` : '';
  }

  _resolveStoryPy(key) {
    const story = getProjectRoutePairs().find(s => s.key === key);
    const isActive = key === getProjectRouteActiveStory()?.key;
    const route = isActive ? (this._linkedPyRoute || getProjectRouteActivePy()) : storyFileRoute(story, 'py');
    return route?.status === 'ok' && route.path ? route.path : '';
  }

  /** Motivo por el que una historia del lote no se puede ejecutar ('' si está bien). */
  _storyProblem(key) {
    const st = this._ensureStory(key);
    if (!st.tests) return 'todavía se están leyendo sus tests.';
    if (!st.allTests && !st.selTests.size) return 'no tiene ningún test seleccionado.';
    if (!this._commitSelection(st).size) return 'no tiene ningún commit seleccionado.';
    return '';
  }

  _buildStoryPayload(key) {
    const st = this._ensureStory(key);
    const csv = this._resolveStoryCsv(key);
    const py = this._resolveStoryPy(key);
    const specific = !st.allTests;
    const tests = specific ? (st.tests || []).filter(n => st.selTests.has(n)).join(',') : '';
    // Con tests concretos y el .py de la historia basta para ubicarlos; -m descartaría
    // los que no llevan marcador
    const us = (specific && py) ? '' : (st.usHint || '');
    const selected = this._commitSelection(st);
    const commits = st.allCommits
      ? ''
      : this._resolveCommits().filter(c => selected.has(c.hash)).map(c => c.hash.slice(0, 7)).join(',');
    const execs = Math.max(1, parseInt(this._execs.value, 10) || 7);

    return {
      us,
      csv,
      py,
      tests,
      commits,
      replace: st.allCommits || !specific,
      execs,
      branch: this._resolveBranch(),
      fuente: this._config.fuente || 'worktree',
      venv: String(this._config.venv || '').trim(),
      timeout: Math.max(0, parseInt(this._config.timeout, 10) || 0),
      repo: this._resolveRepo(),
      meta: {
        storyKeys: [key],
        label: this._storyLabel(key),
        detail: `${this._storyCounts(key).text} · hasta ${execs} ejecuciones`
      }
    };
  }

  /**
   * Corridas de unas historias, como payloads para server.py. Las que piden todos sus tests en los mismos
   * commits se juntan en una (`--us us01,us02`): pytest arranca una vez por commit para todas. Al juntarlas
   * no viajan --csv ni --py, así que su CSV debe ser el que les da el script por su marcador.
   */
  _batchRuns(keys) {
    const runs = [];
    const joint = new Map();
    for (const key of keys) {
      const st = this._ensureStory(key);
      const payload = this._buildStoryPayload(key);
      const num = /^us0*(\d+)$/i.exec(payload.us)?.[1];
      const ownCsv = num && payload.csv === `docs/tests/1-us-${num.padStart(2, '0')}.csv`;
      const first = st.allTests && ownCsv ? joint.get(payload.commits) : null;
      if (first) {
        first.us += `,${payload.us}`;
        first.csv = first.py = '';
        first.meta.storyKeys.push(key);
        const { storyKeys } = first.meta;
        const tests = storyKeys.reduce((n, k) => n + (this._ensureStory(k).tests?.length || 0), 0);
        first.meta.label = `${storyKeys.length} historias`;
        first.meta.detail = `${tests} tests · ${this._commitSelection(st).size}/${this._resolveCommits().length} commits · hasta ${payload.execs} ejecuciones`;
        continue;
      }
      if (st.allTests && ownCsv) joint.set(payload.commits, payload);
      runs.push(payload);
    }
    return runs;
  }

  /* ── Internos: comando pegado ── */

  /** Ctrl+V en la vista, fuera de un campo de texto: se intenta reconocer como comando. */
  _handlePaste(e) {
    if (this.disabled || !this._open || !this.getClientRects().length) return;
    const el = e.composedPath()[0];
    if (el instanceof Element && (el.matches('input, textarea, select') || el.isContentEditable)) return;
    const text = e.clipboardData?.getData('text') || '';
    if (!text.trim()) return;
    e.preventDefault();
    this.applyCommand(text);
  }

  /**
   * A qué corresponde cada comando: [{ key, st, cmd, tests, commits }], con `tests` y `commits` nulos si son
   * todos. Lanza un error con el motivo si alguno no corresponde a este proyecto.
   */
  async _matchCommands(commands) {
    // Un comando de varias historias (--us us01,us02) son tantos como historias, con lo demás igual
    const cmds = commands.flatMap(cmd => {
      const us = String(cmd.us || '').split(',').map(v => v.trim()).filter(Boolean);
      if (us.length < 2) return [cmd];
      if (cmd.csv || cmd.py || cmd.tests.length) throw new Error('con varias historias en --us no se admiten --csv, --py ni --test');
      return us.map(u => ({ ...cmd, us: u }));
    });
    const repo = this._resolveRepo().replace(/\/+$/, '');
    if (!repo) throw new Error('conecta primero la ruta local del proyecto');
    const all = this._resolveCommits();
    const found = [];
    for (const cmd of cmds) {
      if (cmd.repo && cmd.repo.replace(/\/+$/, '') !== repo) throw new Error(`es de otro proyecto (${cmd.repo})`);
      if (cmd.ejecuciones && !(/^\d+$/.test(cmd.ejecuciones) && Number(cmd.ejecuciones) >= 1)) throw new Error(`«${cmd.ejecuciones}» no es un número de ejecuciones`);
      const key = await this._commandStory(cmd, repo);
      const label = this._storyLabel(key);
      if (found.some(f => f.key === key)) throw new Error(`${label} está en varios comandos, y aquí cada historia tiene una sola selección`);
      const st = this._ensureStory(key);
      await this._describeIfNeeded(key);
      if (!st.tests?.length) throw new Error(`no se encontraron los tests de ${label}`);
      const tests = this._commandTests(cmd, st, label);
      const commits = cmd.commits.length ? resolverCommits(cmd.commits, all, this._resolveBranch()) : null;
      found.push({
        key, st, cmd,
        tests: tests && tests.size < st.tests.length ? tests : null,
        commits: commits && commits.size < all.length ? commits : null
      });
    }
    return found;
  }

  /** Historia de un comando: la de su .csv o su .py; sin ellos, la de su marcador o la que tiene sus tests. */
  async _commandStory(cmd, repo) {
    const keys = getProjectRoutePairs().map(s => s.key);
    const byFile = (path, resolve) => {
      if (!path) return null;
      const rel = (path.startsWith(`${repo}/`) ? path.slice(repo.length + 1) : path).replace(/^\.\//, '');
      const key = keys.find(k => { const own = resolve(k); return own && (own === rel || own.endsWith(`/${rel}`)); });
      if (!key) throw new Error(`ninguna historia usa ${path}`);
      return key;
    };
    const csv = byFile(cmd.csv, k => this._resolveStoryCsv(k));
    const py = byFile(cmd.py, k => this._resolveStoryPy(k));
    if (csv && py && csv !== py) throw new Error('su .csv y su .py son de historias distintas');
    if (csv || py) return csv || py;

    if (!cmd.us && !cmd.tests.length) throw new Error('no dice de qué historia es (--us, --csv o --py)');
    await Promise.all(keys.map(k => this._describeIfNeeded(k)));
    const plain = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const number = s => /^us0*(\d+)$/.exec(plain(s))?.[1];
    const own = keys.filter(k => {
      const st = this._ensureStory(k);
      if (!cmd.us) return cmd.tests.every(t => this._testName(t, st));
      const num = getProjectRoutePairs().find(s => s.key === k)?.storyNum;
      return plain(st.usHint) === plain(cmd.us) || (number(cmd.us) && Number(num) === Number(number(cmd.us)));
    });
    if (own.length === 1) return own[0];
    const what = cmd.us ? `--us ${cmd.us}` : 'esos tests';
    throw new Error(own.length ? `${what} vale para varias historias` : `ninguna historia corresponde a ${what}`);
  }

  /** Test de la historia que nombra `ref` (`test_a`, `Clase::test_a`, `archivo.py::test_a`), o ''. */
  _testName(ref, st) {
    const name = ref.split('::').at(-1).replace(/\[.*\]$/, '');
    return st.tests?.includes(name) ? name : '';
  }

  /** Tests que pide un comando, o null si no los limita. */
  _commandTests(cmd, st, label) {
    const refs = cmd.tests.filter(t => !/\.py$/.test(t));
    if (refs.length < cmd.tests.length || !refs.length) return null;   // un archivo entero son todos los suyos
    const missing = refs.filter(t => !this._testName(t, st));
    if (missing.length) throw new Error(`${missing.length === 1 ? `«${missing[0]}» no es un test` : `${missing.length} tests no son`} de ${label}${missing.length > 1 ? ` («${missing[0]}», …)` : ''}`);
    return new Set(refs.map(t => this._testName(t, st)));
  }

  /** En qué se aparta de lo pegado el comando que lanzará la app, ya aplicada la selección. */
  _commandDifferences({ key, cmd }) {
    const own = this._buildStoryPayload(key);
    const out = [];
    for (const [option, value] of [['rama', own.branch], ['fuente', own.fuente], ['venv', own.venv], ['timeout', own.timeout]]) {
      if (cmd[option] !== undefined && cmd[option] !== String(value)) {
        out.push(`--${option} es ${value === '' ? 'el de config.json (vacío)' : `«${value}»`} y no «${cmd[option]}»`);
      }
    }
    if (cmd.ejecuciones && Number(cmd.ejecuciones) !== own.execs) out.push(`${own.execs} ejecuciones para todas las historias`);
    if (!cmd.commits.length && !cmd.reemplazar) out.push('sin --commit el script corre solo los que faltan en el .csv, y aquí quedan marcados todos');
    else if (own.replace !== cmd.reemplazar) out.push(own.replace ? 'la app añade --reemplazar' : 'la app no usa --reemplazar con esta selección');
    const ignored = [cmd.listar && '--listar', cmd.estricto && '--estricto', cmd.extra.length && `-- ${cmd.extra.join(' ')}`].filter(Boolean);
    if (ignored.length) out.push(`la app no admite ${ignored.join(' ni ')}`);
    return out;
  }

  /* ── Internos: comando mostrado ── */

  /**
   * Comandos del lote (o de la historia que se ve, si está vacío), uno por corrida y línea. Los arma
   * server.py con el mismo payload que ejecuta: lo que se copia es lo que corre la app.
   * Lo que la app no ejecutaría sale como comentario de shell, para que pegarlo no haga nada.
   */
  async _fetchCommands(entries) {
    if (!entries.length) return '# Elige una historia para ver su comando';
    const lines = await Promise.all(entries.map(async ({ problem, payload }) => {
      const { label } = payload.meta;
      if (problem) return `# ${label}: ${problem}`;
      const resp = await fetch('/api/runner/command', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      if (resp.status === 404 || resp.status === 501) throw new Error('reinicia server.py: el que está abierto es anterior');
      const data = await resp.json();
      return data.ok ? data.command : `# ${label}: ${data.error}`;
    }));
    return lines.join('\n');
  }

  /** Actualiza el comando mostrado y devuelve su texto; solo consulta si cambió la selección. */
  _renderCommandPreview() {
    const keys = this.getBatch();
    const active = getProjectRouteActiveStory()?.key;
    const shown = keys.length ? keys : (active ? [active] : []);
    const entries = [
      ...this._batchRuns(shown.filter(k => !this._storyProblem(k))).map(payload => ({ payload })),
      ...shown.filter(k => this._storyProblem(k)).map(k => ({ problem: this._storyProblem(k), payload: this._buildStoryPayload(k) }))
    ];
    const id = JSON.stringify(entries);
    if (id === this._cmdId) return this._cmdPending;
    this._cmdId = id;
    const seq = ++this._cmdSeq;
    this._cmdPending = this._fetchCommands(entries)
      .catch(e => {
        if (seq === this._cmdSeq) this._cmdId = null;   // se reintenta en la próxima consulta de estado
        return `# No se pudo obtener el comando (${e instanceof TypeError ? 'inicia la app con: python3 server.py' : e.message})`;
      })
      .then(text => {
        if (seq === this._cmdSeq) this._cmdPreview.textContent = text;
        return text;
      });
    return this._cmdPending;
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

  /** Toma de /api/runner/status la cola y su pausa. */
  _applyQueueStatus(data) {
    const queue = Array.isArray(data.queue) ? data.queue : [];
    const paused = Boolean(data.queuePaused) && queue.length > 0;
    if (paused && !this._queuePaused) {
      showToast(`Cola en pausa: ${queue.length} corrida(s) pendiente(s). Usa «Reanudar cola» para seguir.`, 'warn');
    }
    this._queue = queue;
    this._queuePaused = paused;
    this._renderQueue();
  }

  /**
   * Celdas de la cola, de izquierda a derecha: la corrida que acaba de terminar (mientras su
   * celda se completa y desaparece), la que está en curso y las pendientes.
   */
  _queueCells() {
    const cells = [];
    const meta = m => ({ label: m?.label || 'Historia', detail: m?.detail || '' });
    if (this._finishing) {
      cells.push({ key: `run-${this._finishing.runId}`, kind: 'finished', pos: 'Terminada', pct: 100,
        ...meta(this._finishing.meta), command: this._finishing.command });
    }
    const cur = this._current;
    if (cur && this._running && (!this._finishing || this._finishing.runId !== cur.runId)) {
      const prog = this._progress?.runId === cur.runId ? this._progress : null;
      cells.push({ key: `run-${cur.runId}`, kind: 'running', pos: 'En curso', pct: this._progressPct(prog),
        ...meta(cur.meta), command: cur.command });
    }
    this._queue.forEach((item, i) => {
      cells.push({ key: `q-${item.id}`, kind: 'pending', pos: `#${i + 1}`, pct: 0, qid: item.id,
        ...meta(item), command: item.command || '' });
    });
    return cells;
  }

  /** Porcentaje 0–100 de un avance { done, total }, o null si aún no se conoce. */
  _progressPct(prog) {
    if (!prog || !(prog.total > 0)) return null;
    return Math.max(0, Math.min(100, Math.round((prog.done / prog.total) * 100)));
  }

  _renderQueue() {
    const cells = this._queueCells();
    const queued = this._queue.length;
    this._queueBox.classList.toggle('hidden', !cells.length);
    this._queueState.textContent = this._queuePaused
      ? 'En pausa: se detuvo la corrida anterior'
      : (queued ? `${queued} pendiente${queued === 1 ? '' : 's'}` : '');
    this._btnResume.classList.toggle('hidden', !this._queuePaused);
    this._btnResume.disabled = this.disabled;
    this._btnClearQueue.classList.toggle('hidden', !queued);
    this._btnClearQueue.disabled = this.disabled;

    // Las celdas se reutilizan por clave para que el relleno avance con transición
    const list = this._queueList;
    const existing = new Map([...list.children].map(el => [el.dataset.cell, el]));
    let prev = null;
    for (const cell of cells) {
      let el = existing.get(cell.key);
      if (el) existing.delete(cell.key);
      else el = this._createQueueCell();
      this._fillQueueCell(el, cell);
      const want = prev ? prev.nextSibling : list.firstChild;
      if (el !== want) list.insertBefore(el, want);
      prev = el;
    }
    for (const el of existing.values()) el.remove();
    this._syncQueueArrows();
  }

  _createQueueCell() {
    const li = document.createElement('li');
    li.className = 'rn-qcell';
    li.innerHTML = `
      <span class="rn-qcell-fill"></span>
      <div class="rn-qcell-body">
        <div class="rn-qcell-top">
          <span class="rn-qcell-pos"></span>
          <span class="rn-qcell-pct"></span>
          <qa-button class="rn-qcell-rm" size="xs" variant="ghost" icon="cerrar" title="Quitar de la cola" aria-label="Quitar de la cola"></qa-button>
        </div>
        <div class="rn-qcell-label"></div>
        <div class="rn-qcell-detail"></div>
      </div>`;
    return li;
  }

  _fillQueueCell(el, cell) {
    el.dataset.cell = cell.key;
    el.className = `rn-qcell is-${cell.kind}`;
    el.title = cell.command || '';
    el.querySelector('.rn-qcell-pos').textContent = cell.pos;
    el.querySelector('.rn-qcell-label').textContent = cell.label;
    el.querySelector('.rn-qcell-detail').textContent = cell.detail;
    const pct = cell.pct;
    el.querySelector('.rn-qcell-pct').textContent = pct == null ? 'preparando…' : `${pct}%`;
    el.querySelector('.rn-qcell-fill').style.width = `${pct || 0}%`;
    const rm = el.querySelector('.rn-qcell-rm');
    rm.theme = this.theme || 'default';
    rm.classList.toggle('hidden', cell.kind !== 'pending');
    rm.disabled = this.disabled;
    if (cell.qid != null) rm.dataset.qid = String(cell.qid);
    else delete rm.dataset.qid;
  }

  /** Flechas de la cola: visibles solo si las celdas desbordan, y activas según el lado. */
  _syncQueueArrows() {
    const list = this._queueList;
    const overflow = list.scrollWidth - list.clientWidth > 1;
    this._btnQPrev.classList.toggle('hidden', !overflow);
    this._btnQNext.classList.toggle('hidden', !overflow);
    if (!overflow) return;
    this._btnQPrev.disabled = list.scrollLeft <= 1;
    this._btnQNext.disabled = list.scrollLeft + list.clientWidth >= list.scrollWidth - 1;
  }

  _scrollQueue(dir) {
    const list = this._queueList;
    list.scrollBy({ left: dir * Math.max(160, list.clientWidth * 0.8), behavior: 'smooth' });
  }

  /** Actualiza el avance de la corrida en curso a partir de una línea del script. */
  _trackProgress(line) {
    const m = PROGRESS_RE.exec(line);
    if (!m || this._streamRunId == null) return;
    this._progress = { runId: this._streamRunId, done: Number(m[1]), total: Number(m[2]) };
    if (this._current?.runId === this._streamRunId) this._renderQueue();
  }

  /** La celda de la corrida que terminó se completa al 100 % y luego desaparece. */
  _finishCurrentCell(runId) {
    const cur = this._current?.runId === runId ? this._current : null;
    this._current = null;
    if (!cur) return;
    clearTimeout(this._finishTimer);
    this._finishing = cur;
    this._renderQueue();
    this._finishTimer = setTimeout(() => {
      this._finishing = null;
      this._renderQueue();
    }, QUEUE_CELL_EXIT_MS);
  }

  _runHeader(meta) {
    if (!meta?.label) return '';
    return `${meta.label}${meta.detail ? ` · ${meta.detail}` : ''}\n`;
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

  /** Muestra en la consola una corrida lanzada por la cola. */
  _announceRun(run) {
    this._seenRunId = run.runId;
    const meta = run.meta || null;
    if (run.running) this._current = { runId: run.runId, meta: meta || {}, command: run.command || '' };
    const text = `${this._runHeader(meta)}$ ${run.command || ''}`;
    if (this._consoleFresh) {
      this._consoleOutput.textContent = `${text}\n`;
      this._consoleFresh = false;
    } else {
      this._appendConsole(`\n────────────────────────────────────────\n${text}`);
    }
    if (this._consolePinned) this._scrollConsoleToBottom();
    this._statusTxt.textContent = meta?.label
      ? `Ejecutando ${meta.label}…`
      : 'Ejecutando pytest_history_oev.sh…';
    this._setPhase('running');
    this._emit('runner-start', { kind: 'run', command: run.command || '', meta });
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

    // Sin nada en curso el lote arranca de inmediato; con algo en curso, espera en la cola
    this._btnRun.textContent = running ? 'Añadir a la cola' : 'Ejecutar';
    this._btnRun.icon = running ? 'mas' : 'ejecutar';
    this._btnRun.disabled = disabled || !this._serverAvailable || !hasRepo;
    this._btnPasteCmd.disabled = disabled;
    this._btnRun.title = !hasRepo
      ? 'Conecta primero una ruta local del proyecto (con server.py)'
      : (running
        ? 'Ejecutar las historias marcadas cuando termine lo que está en curso'
        : 'Ejecutar en orden las historias marcadas');

    this._btnStop.setVisible(running);
    this._btnStop.disabled = disabled || !running;
    this._renderQueue();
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
    this._streamRunId = runId;

    es.addEventListener('log', e => {
      let line;
      try { line = JSON.parse(e.data); }
      catch (_) { line = e.data; }
      this._appendConsole(line);
      this._trackProgress(String(line));
    });

    es.addEventListener('done', e => {
      es.close();
      if (this._eventSource === es) this._eventSource = null;
      let rc = -1;
      try { rc = JSON.parse(e.data).exitCode; } catch (_) {}

      const ranKeys = (this._current?.runId === runId && this._current.meta?.storyKeys) || [];
      for (const key of ranKeys) {
        if (key === this._context?.storyKey || !this._stories.has(key)) continue;
        this._invalidateStory(key);
        this._describeIfNeeded(key);
      }
      this._finishCurrentCell(runId);
      this._setRunning(false);
      this._setServerVisual('ok', 'Servidor listo');

      const ok = rc === 0;
      this._setPhase(ok ? 'done' : 'error', rc);
      if (ok) {
        this._appendConsole('\n[Ejecución terminada sin errores (código 0)]');
        this._statusTxt.textContent = 'Terminada sin errores (código 0)';
        showToast('Ejecución terminada sin errores', 'ok');
      } else {
        this._appendConsole(`\n[Ejecución terminada con código ${rc}]`);
        this._statusTxt.textContent = `Terminada con código ${rc}`;
        showToast(`La ejecución terminó con código ${rc}`, rc === 130 ? 'warn' : 'err');
      }

      // Se decide en el panel de administración («Actualizar los datos al terminar una corrida»)
      const autoRefresh = CFG.ACTUALIZAR_AL_TERMINAR !== false;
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
        this._current = null;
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
    this._queueResize?.disconnect();
    this._storyChecklist?.destroy?.();
    this._testsChecklist?.destroy?.();
    this._commitsChecklist?.destroy?.();
  }

  _syncTheme() {
    const t = this.theme;
    this._styles.setTheme(t);
    for (const btn of this._panelButtons) btn.theme = t;
    for (const btn of this._termButtons) btn.theme = t;
    this._queueList?.querySelectorAll('qa-button').forEach(b => { b.theme = t; });
    if (this._storyChecklist) this._storyChecklist.theme = t;
    if (this._testsChecklist) this._testsChecklist.theme = t;
    if (this._commitsChecklist) this._commitsChecklist.theme = t;
  }

  _bindEvents() {
    this._execs.addEventListener('change', () => {
      this._renderCommandPreview();
      this._savePrefs();
    });
    this._execs.addEventListener('input', () => { this._renderCommandPreview(); });

    this._btnCopyCmd.addEventListener('click', () => this.copyCommand());
    this._btnPasteCmd.addEventListener('click', () => this.pasteCommand());
    this._btnRun.addEventListener('click', () => this.run());
    this._btnStop.addEventListener('click', () => this.stop());
    this._btnClear.addEventListener('click', () => this.clearConsole());
    this._btnResume.addEventListener('click', () => this.resumeQueue());
    this._btnClearQueue.addEventListener('click', () => this.clearQueue());
    this._btnQPrev.addEventListener('click', () => this._scrollQueue(-1));
    this._btnQNext.addEventListener('click', () => this._scrollQueue(1));
    this._queueList.addEventListener('scroll', () => this._syncQueueArrows(), { passive: true });
    if (typeof ResizeObserver === 'function') {
      this._queueResize = new ResizeObserver(() => this._syncQueueArrows());
      this._queueResize.observe(this._queueList);
    }
    this._queueList.addEventListener('click', e => {
      const btn = e.target.closest('[data-qid]');
      if (!btn || btn.disabled || this.disabled) return;
      this.dequeue(Number(btn.dataset.qid));
    });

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
  describeStory = null,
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
  if (describeStory) el.setStoryDescriber(describeStory);
  if (context) el.updateContext(context);
  return el;
}

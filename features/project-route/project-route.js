// features/project-route/project-route.js — FEATURE: búsqueda, validación, carga,
// bloqueo y persistencia de la ruta del proyecto (<qa-project-route>).
//
// Reglas:
//   · Bebe solo de ../common.js, ../interactions.js y ../../components/index.js.
//   · Nunca importa de src/, de features/index.js ni de otras features.
//   · Administra el estado global `projectRoute` en ../interactions.js.

// Imports y constantes de features/project-route/project-route.js
import {
  cleanInputPath,
  ServerDirHandle,
  IDB,
  ensurePermission,
  readConfigJson,
  updateConfigJson
} from '../common.js';
import {
  PROJECT_ROUTE_INITIAL_STATE,
  registerFeatureState,
  getFeatureState,
  setFeatureState,
  bindFeatureController,
  unbindFeatureController
} from '../interactions.js';
import {
  createStyleManager,
  setupFactory,
  getThemeAttr,
  setThemeAttr,
  setElementVisible,
  showToast
} from '../../components/index.js';

const TAG_NAME = 'qa-project-route';
const FEATURE_NAME = 'projectRoute';
const CSS_URL = new URL('./project-route.css', import.meta.url).href;
const controllers = new WeakMap();
let activeController = null;

registerFeatureState(FEATURE_NAME, PROJECT_ROUTE_INITIAL_STATE);

/** Única función del software autorizada a interpretar RUTAS_DEFECTO desde config.json. */
function extractDefaultProjectRoute(cfg = {}) {
  const d = cfg?.RUTAS_DEFECTO || {};
  return String(d.proyecto || d.pares || '').trim();
}

async function verifyDirectoryPath(rawPath) {
  const cleaned = cleanInputPath(rawPath);
  if (!cleaned) {
    return { ok: false, serverAvailable: true, error: 'La ruta está vacía.' };
  }

  try {
    const resp = await fetch(`/api/fs/info?path=${encodeURIComponent(cleaned)}`, { cache: 'no-store' });
    const data = await resp.json();
    if (!resp.ok || !data.ok) {
      return {
        ok: false,
        serverAvailable: true,
        error: data.error || `No se encontró la carpeta: ${cleaned}`
      };
    }
    return {
      ok: true,
      serverAvailable: true,
      path: data.path,
      name: data.name
    };
  } catch (e) {
    return {
      ok: false,
      serverAvailable: false,
      error: e?.message || 'Servidor local no disponible.'
    };
  }
}

async function pickDirectoryNative(initialDir = '') {
  try {
    const resp = await fetch('/api/fs/pick-dir', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ initialDir: cleanInputPath(initialDir) })
    });
    if (!resp.ok) return { available: false, path: '', cancelled: false };
    const data = await resp.json();
    if (!data.ok) return { available: false, path: '', cancelled: false };
    return {
      available: true,
      path: data.path || '',
      cancelled: Boolean(data.cancelled)
    };
  } catch (_) {
    return { available: false, path: '', cancelled: false };
  }
}

export class QaProjectRoute extends HTMLElement {
  static get observedAttributes() {
    return ['theme', 'placeholder', 'show-refresh', 'auto-hydrate', 'disabled'];
  }

  constructor() {
    super();

    this._dirHandle = null;
    this._fullPath = '';
    this._locked = false;
    this._refreshing = false;
    this._pendingHandle = null;
    this._configFileHandle = null;
    this._defaultRoute = '';
    this._lastAppliedPath = '';
    this._lastAttemptedInput = '';
    this._skipNextBlur = false;
    this._hydrated = false;
    this._hydratePromise = null;

    const root = this.attachShadow({ mode: 'open' });
    this._styles = createStyleManager(root, CSS_URL);

    const wrap = document.createElement('div');
    wrap.className = 'pr-root';
    wrap.innerHTML = `
      <div class="pr-banner hidden" data-ref="banner" part="banner">
        <span data-ref="bannerTxt"></span>
        <div class="pr-row pr-ml-auto">
          <qa-button data-ref="btnResume" variant="primary" size="sm">🔗 Reanudar ruta por defecto</qa-button>
          <qa-button data-ref="btnClear" variant="ghost" size="sm">🗑️ Quitar por defecto</qa-button>
        </div>
      </div>

      <section class="pr-panel" part="panel">
        <div class="pr-box" data-ref="box" part="box">
          <div class="pr-bar-row" part="bar-row">
            <div class="pr-path-bar" data-ref="pathBar" part="path-bar">
              <input
                type="text"
                class="pr-path-input"
                data-ref="input"
                part="input"
                placeholder="Ingresa, pega o selecciona la ruta de la carpeta del proyecto..."
                aria-label="Ruta del proyecto"
                autocomplete="off"
                spellcheck="false"
              >
              <qa-button
                class="pr-select-btn"
                data-ref="btnSelect"
                size="sm"
                title="Seleccionar carpeta del proyecto"
              >📂 Seleccionar</qa-button>
            </div>
            <qa-button
              class="hidden"
              data-ref="btnRefresh"
              size="sm"
              disabled
              title="Recargar datos desde disco sin reiniciar la vista"
            >🔄 Actualizar datos</qa-button>
            <qa-button
              data-ref="btnToggleLock"
              variant="primary"
              size="sm"
              disabled
              title="Establecer ruta por defecto y bloquear edición"
            >🔒 Establecer Ruta</qa-button>
          </div>
          <slot></slot>
        </div>
      </section>
    `;

    root.append(wrap);

    const q = ref => wrap.querySelector(`[data-ref="${ref}"]`);
    this._banner = q('banner');
    this._bannerTxt = q('bannerTxt');
    this._btnResume = q('btnResume');
    this._btnClear = q('btnClear');
    this._box = q('box');
    this._pathBar = q('pathBar');
    this._input = q('input');
    this._btnSelect = q('btnSelect');
    this._btnRefresh = q('btnRefresh');
    this._btnToggleLock = q('btnToggleLock');

    this._bindEvents();
  }

  connectedCallback() {
    this._syncTheme();
    this._syncPlaceholder();
    this._syncShowRefresh();
    this._renderUI();
    activeController = this;
    bindFeatureController(FEATURE_NAME, this);
    if (this.hasAttribute('auto-hydrate') && !this._hydrated) {
      this.hydrateFromConfig();
    }
  }

  disconnectedCallback() {
    if (activeController === this) activeController = null;
    unbindFeatureController(FEATURE_NAME, this);
  }

  attributeChangedCallback(name, oldVal, newVal) {
    if (oldVal === newVal) return;
    if (name === 'theme') return void this._syncTheme();
    if (name === 'placeholder') return void this._syncPlaceholder();
    if (name === 'show-refresh') return void this._syncShowRefresh();
    if (name === 'disabled') this._renderUI();
  }

  /* ── Propiedades estándar ── */

  get theme() { return getThemeAttr(this); }
  set theme(val) { setThemeAttr(this, val); }

  get showRefresh() { return this.hasAttribute('show-refresh'); }
  set showRefresh(flag) { this.toggleAttribute('show-refresh', Boolean(flag)); }

  get disabled() { return this.hasAttribute('disabled'); }
  set disabled(flag) {
    this.toggleAttribute('disabled', Boolean(flag));
    this._renderUI();
  }

  get value() { return this._input.value; }
  set value(val) {
    this._input.value = String(val ?? '');
    this._renderUI();
  }

  /* ── API pública del widget ── */

  getState() {
    return getFeatureState(FEATURE_NAME);
  }

  getPath({ fsOnly = false } = {}) {
    if (!this._dirHandle) return '';
    if (fsOnly && !this._dirHandle.isServerHandle) return '';
    return this._fullPath || this._dirHandle.name || '';
  }

  getDirHandle() {
    return this._dirHandle || null;
  }

  async resolveRoute() {
    if (!this._hydrated) {
      await this.hydrateFromConfig();
    }
    return this.getState();
  }

  setVisible(visible) {
    setElementVisible(this, visible);
  }

  setRefreshing(flag) {
    const next = Boolean(flag);
    if (this._refreshing === next) return;
    this._refreshing = next;
    this._publishState({ refreshing: next });
    this._renderUI();
  }

  /** Desconecta el proyecto actual y limpia estado global y banner. */
  disconnect({ clearInput = true, silent = false } = {}) {
    const wasConnected = Boolean(this._dirHandle || this._fullPath);
    this._dirHandle = null;
    this._fullPath = '';
    this._pendingHandle = null;
    this._lastAppliedPath = '';
    this._lastAttemptedInput = '';
    this._refreshing = false;

    this._hideBanner();
    if (clearInput) this._input.value = '';

    this._publishState({
      connected: false,
      path: '',
      name: '',
      dirHandle: null,
      isServerHandle: false,
      locked: this._locked,
      refreshing: false,
      pendingResume: false,
      status: 'idle'
    });
    this._renderUI();

    if (wasConnected && !silent) {
      this._emit('project-disconnect', { cleared: clearInput });
    }
  }

  /** Valida y conecta una ruta escrita o pegada (vía features/common.js). */
  async connectPath(rawValue, { silentToast = false } = {}) {
    const cleaned = cleanInputPath(rawValue);
    this._lastAttemptedInput = cleaned;

    if (!cleaned) {
      if (this._dirHandle || this._fullPath) {
        this.disconnect({ clearInput: true });
        if (!silentToast) showToast('Ruta borrada', 'ok');
      } else {
        this._renderUI();
      }
      return true;
    }

    if (cleaned === this._lastAppliedPath && this._dirHandle) {
      return true;
    }

    const res = await verifyDirectoryPath(cleaned);
    if (!res.ok) {
      if (res.serverAvailable) {
        if (!silentToast) showToast(res.error || `No se encontró la carpeta: ${cleaned}`, 'err');
        this._publishState({ status: 'missing' });
      } else {
        if (!silentToast) {
          showToast(
            'Para cargar una ruta escrita manualmente, inicia la app con "python3 server.py" o usa 📂 Seleccionar.',
            'warn'
          );
        }
        this._publishState({ status: 'error' });
      }
      this._renderUI();
      return false;
    }

    const handle = new ServerDirHandle(res.path, res.name);
    await this._connectHandle(handle, res.path, { silentToast });
    return true;
  }

  /** Abre el selector de carpetas (nativo vía server.py o File System Access API). */
  async selectDirectory() {
    if (this._locked || this.disabled) return false;

    const initialDir = this._fullPath || cleanInputPath(this._input.value);
    const native = await pickDirectoryNative(initialDir);
    if (native.available) {
      if (native.cancelled || !native.path) return false;
      const handle = new ServerDirHandle(native.path);
      await this._connectHandle(handle, native.path);
      return true;
    }

    if (!('showDirectoryPicker' in window)) {
      showToast('Tu navegador no soporta selección de carpetas (usa Chrome/Edge o inicia con python3 server.py).', 'err');
      return false;
    }

    try {
      const handle = await window.showDirectoryPicker({ mode: 'readwrite' });
      await this._connectHandle(handle, handle.name);
      return true;
    } catch (e) {
      if (e.name !== 'AbortError') showToast('Error al conectar proyecto: ' + e.message, 'err');
      return false;
    }
  }

  /** Alterna entre editar la ruta y establecerla/guardarla en config.json. */
  async toggleLock() {
    if (this.disabled) return false;

    if (this._locked) {
      this._locked = false;
      this._publishState({ locked: false });
      this._renderUI();
      this._emit('project-lock-change', { locked: false, path: this._fullPath });
      this._input.focus();
      this._input.select();
      return true;
    }

    const inputVal = cleanInputPath(this._input.value);
    if (inputVal !== this._lastAppliedPath) {
      const ok = await this.connectPath(inputVal);
      if (!ok) return false;
    }

    if (!this._dirHandle) {
      showToast('Primero ingresa o selecciona una ruta de proyecto válida.', 'warn');
      return false;
    }

    const routeToSave = this._fullPath || this._dirHandle.name;

    if (!this._dirHandle.isServerHandle) {
      try {
        await IDB.set('projDir', this._dirHandle);
        await IDB.del('pairsDir');
      } catch (_) {}
    }

    const res = await updateConfigJson(
      cfg => ({
        ...cfg,
        RUTAS_DEFECTO: { ...(cfg.RUTAS_DEFECTO || {}), proyecto: routeToSave }
      }),
      { configFileHandle: this._configFileHandle }
    );
    if (res.handle) this._configFileHandle = res.handle;

    if (res.mode === 'aborted') {
      showToast('Guardado de config.json cancelado.', 'warn');
      return false;
    }

    this._defaultRoute = routeToSave;
    this._locked = true;
    this._pendingHandle = null;
    this._hideBanner();
    this._publishState({ locked: true, pendingResume: false });
    this._renderUI();

    this._emit('project-config-change', { config: res.config, route: routeToSave, mode: res.mode });
    this._emit('project-lock-change', { locked: true, path: routeToSave });

    showToast(
      res.mode === 'download'
        ? '🔒 Ruta establecida (config.json descargado; reemplázalo en la carpeta de la app).'
        : '🔒 Ruta establecida y guardada en config.json.',
      'ok'
    );
    return true;
  }

  /** Elimina la ruta por defecto de config.json e IndexedDB y desconecta. */
  async clearDefaultRoute() {
    try {
      await IDB.del('projDir');
      await IDB.del('pairsDir');
    } catch (_) {}

    const res = await updateConfigJson(
      cfg => ({
        ...cfg,
        RUTAS_DEFECTO: { ...(cfg.RUTAS_DEFECTO || {}), proyecto: '' }
      }),
      { configFileHandle: this._configFileHandle }
    );
    if (res.handle) this._configFileHandle = res.handle;

    if (res.mode === 'aborted') {
      showToast('Se limpió la ruta en memoria; recuerda actualizar config.json.', 'warn');
    }

    this._defaultRoute = '';
    this._locked = false;
    this.disconnect({ clearInput: true });
    this._emit('project-config-change', { config: res.config, route: '', mode: res.mode });
    this._emit('project-lock-change', { locked: false, path: '' });
    showToast('Ruta por defecto eliminada.', 'ok');
  }

  /** Reactiva permisos del navegador sobre el handle guardado en IndexedDB. */
  async resumeDefaultRoute() {
    if (!this._pendingHandle) {
      return this.selectDirectory();
    }

    const granted = await ensurePermission(this._pendingHandle, true);
    if (!granted) {
      showToast('Permiso no concedido. Puedes reintentar o seleccionar la carpeta manualmente.', 'warn');
      return false;
    }

    const handle = this._pendingHandle;
    this._locked = true;
    await this._connectHandle(handle, handle.name, { silentToast: true });
    return true;
  }

  /**
   * Hidrata la ruta por defecto leyendo config.json (exclusivo de esta feature)
   * y conectando vía server.py o IndexedDB. Evita ejecuciones paralelas duplicadas.
   */
  async hydrateFromConfig() {
    if (this._hydratePromise) return this._hydratePromise;
    this._hydratePromise = this._runHydrateFromConfig();
    try {
      return await this._hydratePromise;
    } finally {
      this._hydratePromise = null;
    }
  }

  async _runHydrateFromConfig() {
    this._hydrated = true;

    const cfgRes = await readConfigJson();
    const defName = extractDefaultProjectRoute(cfgRes.data);
    this._defaultRoute = defName;

    let savedProj = null;
    try {
      this._configFileHandle = await IDB.get('configFile');
      savedProj = await IDB.get('projDir');
    } catch (_) { /* IndexedDB no disponible */ }

    if (!defName) {
      this._renderUI();
      return { ok: true, connected: false, configLoaded: cfgRes.ok };
    }

    // 1) Intentar conectar directamente vía server.py
    const verified = await verifyDirectoryPath(defName);
    if (verified.serverAvailable) {
      if (verified.ok) {
        this._locked = true;
        await this._connectHandle(
          new ServerDirHandle(verified.path, verified.name),
          verified.path,
          { silentToast: true }
        );
        return { ok: true, connected: true, configLoaded: cfgRes.ok };
      }

      // El servidor respondió pero la carpeta ya no existe
      this._fullPath = defName;
      this._locked = false;
      this._lastAttemptedInput = defName;
      this._input.value = defName;
      this._publishState({
        connected: false,
        path: defName,
        name: '',
        dirHandle: null,
        isServerHandle: false,
        locked: false,
        pendingResume: false,
        status: 'missing'
      });
      this._renderUI();
      showToast(`La ruta guardada no existe: ${defName}`, 'warn');
      return { ok: false, connected: false, configLoaded: cfgRes.ok };
    }

    // 2) Respaldo navegador (IndexedDB + permisos)
    let needPrompt = false;
    if (savedProj && savedProj.name === defName) {
      if (await ensurePermission(savedProj, false)) {
        this._locked = true;
        await this._connectHandle(savedProj, savedProj.name, { silentToast: true });
        return { ok: true, connected: true, configLoaded: cfgRes.ok };
      }
      this._pendingHandle = savedProj;
      needPrompt = true;
    }

    this._fullPath = defName;
    this._locked = false;
    this._lastAttemptedInput = defName;
    this._input.value = defName;

    if (needPrompt) {
      this._showBanner(
        `Ruta por defecto encontrada (${defName}). Haz clic para reactivar los permisos del navegador:`,
        '🔗 Reanudar ruta por defecto'
      );
    } else if (!this._dirHandle) {
      this._showBanner(
        `Ruta por defecto declarada (${defName}), pero este navegador aún no tiene permiso sobre ella:`,
        `📂 Seleccionar "${defName}"`
      );
    }

    this._publishState({
      connected: false,
      path: defName,
      name: '',
      dirHandle: null,
      isServerHandle: false,
      locked: false,
      pendingResume: true,
      status: 'pending'
    });
    this._renderUI();
    return { ok: true, connected: false, pendingResume: true, configLoaded: cfgRes.ok };
  }

  /* ── Internos ── */

  async _connectHandle(dirHandle, explicitPath, { silentToast = false } = {}) {
    const fullPath = explicitPath || dirHandle.fullPath || dirHandle.name || '';
    this._dirHandle = dirHandle;
    this._fullPath = fullPath;
    this._pendingHandle = null;
    this._lastAppliedPath = fullPath;
    this._lastAttemptedInput = fullPath;

    this._hideBanner();
    this._input.value = fullPath;

    if (!dirHandle.isServerHandle && this._defaultRoute && dirHandle.name === this._defaultRoute) {
      try { await IDB.set('projDir', dirHandle); } catch (_) {}
    }

    const nextState = {
      connected: true,
      path: fullPath,
      name: dirHandle.name || '',
      dirHandle,
      isServerHandle: Boolean(dirHandle.isServerHandle),
      locked: this._locked,
      refreshing: false,
      pendingResume: false,
      status: 'connected'
    };

    this._publishState(nextState);
    this._renderUI();

    if (!silentToast) showToast('Proyecto conectado: ' + fullPath, 'ok');

    this._emit('project-connect', {
      dirHandle,
      fullPath,
      name: dirHandle.name || '',
      isServerHandle: Boolean(dirHandle.isServerHandle),
      locked: this._locked,
      silent: silentToast
    });
  }

  _publishState(patch) {
    setFeatureState(FEATURE_NAME, patch, { source: TAG_NAME });
  }

  _emit(name, detail = {}) {
    this.dispatchEvent(new CustomEvent(name, { bubbles: true, composed: true, detail }));
  }

  _showBanner(text, resumeLabel) {
    this._bannerTxt.textContent = text;
    this._btnResume.textContent = resumeLabel;
    this._btnResume.setVisible(true);
    this._banner.classList.remove('hidden');
  }

  _hideBanner() {
    this._banner.classList.add('hidden');
  }

  _syncTheme() {
    const t = this.theme;
    this._styles.setTheme(t);
    this._btnResume.theme = t;
    this._btnClear.theme = t;
    this._btnSelect.theme = t;
    this._btnRefresh.theme = t;
    this._btnToggleLock.theme = t;
  }

  _syncPlaceholder() {
    const ph = this.getAttribute('placeholder');
    this._input.placeholder = ph || 'Ingresa, pega o selecciona la ruta de la carpeta del proyecto...';
  }

  _syncShowRefresh() {
    this._btnRefresh.setVisible(this.showRefresh);
  }

  _renderUI() {
    const connected = Boolean(this._dirHandle);
    const locked = Boolean(this._locked);
    const disabled = this.disabled;

    this._box.classList.toggle('connected', connected);

    if (this.shadowRoot.activeElement !== this._input) {
      const displayPath = this._fullPath || this._dirHandle?.name || '';
      if (displayPath || !connected) {
        this._input.value = displayPath;
      }
    }

    this._pathBar.classList.toggle('locked', locked);
    this._input.readOnly = locked || disabled;
    this._input.disabled = disabled;
    this._input.setAttribute('aria-readonly', String(locked));

    this._btnSelect.disabled = locked || disabled;

    this._btnRefresh.disabled = !connected || this._refreshing || disabled;
    this._btnRefresh.textContent = this._refreshing ? '⏳ Actualizando...' : '🔄 Actualizar datos';

    const hasCandidate = connected || Boolean(this._input.value.trim());
    this._btnToggleLock.disabled = disabled || (!locked && !hasCandidate);
    this._btnToggleLock.textContent = locked ? '🔓 Editar Ruta' : '🔒 Establecer Ruta';
    this._btnToggleLock.variant = locked ? 'default' : 'primary';
    this._btnToggleLock.title = locked
      ? 'Desbloquear para editar o seleccionar otra ruta'
      : 'Establecer ruta por defecto y bloquear edición';
  }

  _bindEvents() {
    this._btnSelect.addEventListener('mousedown', () => { this._skipNextBlur = true; });
    this._btnToggleLock.addEventListener('mousedown', () => { this._skipNextBlur = true; });

    this._input.addEventListener('input', () => {
      if (this._locked || this.disabled) return;
      this._renderUI();
    });

    this._input.addEventListener('keydown', async e => {
      if (this._locked || this.disabled) return;
      if (e.key === 'Enter') {
        e.preventDefault();
        this._skipNextBlur = true;
        await this.connectPath(this._input.value);
        this._input.blur();
        this._skipNextBlur = false;
      }
    });

    this._input.addEventListener('blur', async () => {
      if (this._skipNextBlur) {
        this._skipNextBlur = false;
        return;
      }
      if (this._locked || this.disabled) return;
      const val = cleanInputPath(this._input.value);
      if (val === this._lastAppliedPath || val === this._lastAttemptedInput) return;
      await this.connectPath(val);
    });

    this._btnSelect.addEventListener('click', () => {
      this._skipNextBlur = false;
      this.selectDirectory();
    });

    this._btnToggleLock.addEventListener('click', () => {
      this._skipNextBlur = false;
      this.toggleLock();
    });

    this._btnRefresh.addEventListener('click', () => {
      if (!this._dirHandle || this._refreshing || this.disabled) return;
      this._emit('project-refresh', {
        dirHandle: this._dirHandle,
        fullPath: this._fullPath
      });
    });

    this._btnResume.addEventListener('click', () => this.resumeDefaultRoute());
    this._btnClear.addEventListener('click', () => this.clearDefaultRoute());
  }
}

if (!customElements.get(TAG_NAME)) {
  customElements.define(TAG_NAME, QaProjectRoute);
}

/** Estado global actual de la feature de ruta del proyecto. */
export function getProjectRouteState() {
  return getFeatureState(FEATURE_NAME);
}

/** Devuelve la ruta del proyecto actualmente conectada (o '' si no hay proyecto). */
export function getProjectPath({ fsOnly = false } = {}) {
  const st = getFeatureState(FEATURE_NAME);
  if (!st?.connected || !st?.dirHandle) return '';
  if (fsOnly && !st.isServerHandle) return '';
  return String(st.path || '').trim();
}

/** Devuelve el handle de directorio del proyecto actualmente conectado (o null). */
export function getProjectDirHandle() {
  const st = getFeatureState(FEATURE_NAME);
  return st?.connected && st?.dirHandle ? st.dirHandle : null;
}

/**
 * Punto único para obtener la ruta del proyecto consultando config.json
 * (exclusivamente desde esta feature) si aún no se ha hidratado.
 */
export async function resolveProjectRoute() {
  if (activeController) {
    return activeController.resolveRoute();
  }
  const cur = getFeatureState(FEATURE_NAME);
  if (cur?.connected && cur?.dirHandle) return cur;

  const cfgRes = await readConfigJson();
  const defRoute = extractDefaultProjectRoute(cfgRes.data);
  if (!defRoute) return cur;

  const verified = await verifyDirectoryPath(defRoute);
  if (!verified.ok) {
    return setFeatureState(FEATURE_NAME, {
      connected: false,
      path: defRoute,
      name: '',
      dirHandle: null,
      isServerHandle: false,
      status: verified.serverAvailable ? 'missing' : 'pending'
    });
  }

  const dirHandle = new ServerDirHandle(verified.path, verified.name);
  return setFeatureState(FEATURE_NAME, {
    connected: true,
    path: verified.path,
    name: verified.name || dirHandle.name,
    dirHandle,
    isServerHandle: true,
    locked: true,
    refreshing: false,
    pendingResume: false,
    status: 'connected'
  });
}

// Fábrica createProjectRoute simplificada
export function createProjectRoute(target = null, {
  theme,
  placeholder,
  showRefresh,
  disabled,
  onConnect = null,
  onDisconnect = null,
  onRefresh = null,
  onLockChange = null,
  onConfigChange = null
} = {}) {
  const el = setupFactory(target, TAG_NAME, {
    'project-connect': onConnect ? e => onConnect(e.detail) : null,
    'project-disconnect': onDisconnect ? e => onDisconnect(e.detail) : null,
    'project-refresh': onRefresh ? e => onRefresh(e.detail) : null,
    'project-lock-change': onLockChange ? e => onLockChange(e.detail) : null,
    'project-config-change': onConfigChange ? e => onConfigChange(e.detail) : null
  }, controllers);
  if (!el) return null;

  if (theme !== undefined) el.theme = theme;
  if (placeholder !== undefined) el.setAttribute('placeholder', String(placeholder));
  if (showRefresh !== undefined) el.showRefresh = Boolean(showRefresh);
  if (disabled !== undefined) el.disabled = Boolean(disabled);
  return el;
}
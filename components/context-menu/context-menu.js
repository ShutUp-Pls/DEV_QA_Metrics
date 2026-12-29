// components/context-menu/context-menu.js — COMPONENTE NIVEL 1: menú contextual flotante (<qa-context-menu>).
// Hereda <qa-button> (Nivel 0).

import {
  escapeHtml,
  iconSvg,
  createStyleManager,
  setupFactory,
  getThemeAttr,
  setThemeAttr,
  setElementVisible
} from '../common.js';
import { renderButton } from '../button/button.js';

const TAG_NAME = 'qa-context-menu';
const CSS_URL = new URL('./context-menu.css', import.meta.url).href;
const controllers = new WeakMap();
let activeMenu = null;

const normalizeToggles = (list = []) => (Array.isArray(list) ? list : [])
  .filter(Boolean)
  .map(t => ({
    id: String(t.id ?? ''),
    label: String(t.label ?? t.id ?? ''),
    checked: Boolean(t.checked),
    disabled: Boolean(t.disabled),
    title: String(t.title ?? '')
  }));

const normalizeActions = (list = []) => (Array.isArray(list) ? list : [])
  .filter(Boolean)
  .map(a => (
    a.separator
      ? { separator: true }
      : {
          separator: false,
          id: String(a.id ?? ''),
          label: String(a.label ?? a.id ?? ''),
          variant: a.variant || 'ghost',
          disabled: Boolean(a.disabled),
          title: String(a.title ?? ''),
          detail: String(a.detail ?? ''),
          current: Boolean(a.current),
          className: String(a.className ?? ''),
          keepOpen: Boolean(a.keepOpen)
        }
  ));

export class QaContextMenu extends HTMLElement {
  static get observedAttributes() {
    return ['open', 'theme', 'aria-label'];
  }

  constructor() {
    super();

    this._open = false;
    this._reflecting = false;
    this._globalBound = false;
    this._context = null;
    this._lastOpenEvt = null;
    this._pos = { x: 0, y: 0 };
    this._state = {
      title: '',
      subtitle: '',
      toggles: [],
      actions: []
    };
    this._callbacks = {
      onOpen: null,
      onClose: null,
      onToggle: null,
      onAction: null
    };

    const root = this.attachShadow({ mode: 'open' });
    this._styles = createStyleManager(root, CSS_URL);

    const menu = document.createElement('div');
    menu.className = 'ctx-menu';
    menu.setAttribute('role', 'menu');
    menu.setAttribute('part', 'menu');
    root.append(menu);
    this._menu = menu;

    this._onDocOutside = e => {
      if (!this._open || e === this._lastOpenEvt) return;
      const path = e.composedPath ? e.composedPath() : [];
      if (path.includes(this._menu)) return;
      this.close('outside');
    };
    this._onDocKeyDown = e => {
      if (e.key === 'Escape' && this._open) {
        e.preventDefault();
        this.close('escape');
      }
    };
    this._onWinViewportChange = () => {
      if (this._open) this.close('viewport');
    };

    this._bindInternalEvents();
  }

  connectedCallback() {
    this._syncTheme();
    this._syncAriaLabel();
    if (this._open) {
      this._bindGlobalListeners();
      this.setPosition(this._pos.x, this._pos.y);
    } else if (this.hasAttribute('open')) {
      this.open({ x: this._pos.x, y: this._pos.y });
    }
  }

  disconnectedCallback() {
    this.close('disconnect', { silent: true });
  }

  attributeChangedCallback(name, oldVal, newVal) {
    if (oldVal === newVal) return;
    if (name === 'theme') return void this._syncTheme();
    if (name === 'aria-label') return void this._syncAriaLabel();
    if (name === 'open' && !this._reflecting) {
      if (this.hasAttribute('open')) this.open({ x: this._pos.x, y: this._pos.y });
      else this.close('attribute', { silent: true });
    }
  }

  /* ── Propiedades reflejadas ── */

  get open() { return this._open; }
  set open(flag) {
    if (flag) this.open({ x: this._pos.x, y: this._pos.y });
    else this.close('api');
  }

  get theme() { return getThemeAttr(this); }
  set theme(val) { setThemeAttr(this, val); }

  get context() { return this._context; }

  /* ── API pública ── */

  configure(cfg = {}) {
    if (cfg.theme !== undefined) this.theme = cfg.theme;
    if (cfg.ariaLabel !== undefined) {
      if (cfg.ariaLabel) this.setAttribute('aria-label', String(cfg.ariaLabel));
      else this.removeAttribute('aria-label');
    }

    for (const k of Object.keys(this._callbacks)) {
      if (cfg[k] !== undefined) this._callbacks[k] = cfg[k];
    }

    const patch = {};
    for (const k of ['title', 'subtitle', 'toggles', 'actions']) {
      if (cfg[k] !== undefined) patch[k] = cfg[k];
    }
    if (cfg.context !== undefined) this._context = cfg.context;
    if (Object.keys(patch).length) this.update(patch);
    return this;
  }

  open({
    x = 0,
    y = 0,
    title,
    subtitle,
    toggles,
    actions,
    context,
    originalEvent = null
  } = {}) {
    if (activeMenu && activeMenu !== this) {
      activeMenu.close('other-menu');
    }

    if (title !== undefined) this._state.title = String(title ?? '');
    if (subtitle !== undefined) this._state.subtitle = String(subtitle ?? '');
    if (toggles !== undefined) this._state.toggles = normalizeToggles(toggles);
    if (actions !== undefined) this._state.actions = normalizeActions(actions);
    if (context !== undefined) this._context = context;

    this._lastOpenEvt = originalEvent || null;
    this._pos = { x: Number(x) || 0, y: Number(y) || 0 };
    this._render();

    this._open = true;
    activeMenu = this;
    this._reflectOpenAttr();

    if (this.isConnected) {
      this._bindGlobalListeners();
      this.setPosition(this._pos.x, this._pos.y);
    }

    const detail = { context: this._context, x: this._pos.x, y: this._pos.y };
    this._callbacks.onOpen?.(detail);
    this._emit('context-menu-open', detail);
    return this;
  }

  close(reason = 'api', { silent = false } = {}) {
    if (!this._open && !this.hasAttribute('open')) return false;

    const prevContext = this._context;
    this._open = false;
    this._context = null;
    this._lastOpenEvt = null;
    if (activeMenu === this) activeMenu = null;

    this._unbindGlobalListeners();
    this._reflectOpenAttr();

    if (!silent) {
      const detail = { reason, context: prevContext };
      this._callbacks.onClose?.(detail);
      this._emit('context-menu-close', detail);
    }
    return true;
  }

  setPosition(x, y) {
    this._pos = { x: Number(x) || 0, y: Number(y) || 0 };
    if (!this._open || !this.isConnected) return this;

    this._menu.style.left = '0px';
    this._menu.style.top = '0px';

    const rect = this._menu.getBoundingClientRect();
    const pad = 8;
    const left = Math.max(pad, Math.min(this._pos.x, window.innerWidth - rect.width - pad));
    const top = Math.max(pad, Math.min(this._pos.y, window.innerHeight - rect.height - pad));
    this._menu.style.left = `${left}px`;
    this._menu.style.top = `${top}px`;
    return this;
  }

  setTitle(text) {
    this._state.title = String(text ?? '');
    this._syncHeaderDom();
    return this;
  }

  setSubtitle(text) {
    this._state.subtitle = String(text ?? '');
    this._syncHeaderDom();
    return this;
  }

  setToggleState(toggleId, checked, { disabled } = {}) {
    const id = String(toggleId ?? '');
    const item = this._state.toggles.find(t => t.id === id);
    if (!item) return false;
    item.checked = Boolean(checked);
    if (disabled !== undefined) item.disabled = Boolean(disabled);

    const chk = this._menu.querySelector(`input[data-ctx-toggle="${CSS.escape(id)}"]`);
    if (chk) {
      chk.checked = item.checked;
      chk.disabled = item.disabled;
      chk.closest('.ctx-item')?.classList.toggle('is-disabled', item.disabled);
    }
    return true;
  }

  update(patch = {}) {
    if ('title' in patch) this._state.title = String(patch.title ?? '');
    if ('subtitle' in patch) this._state.subtitle = String(patch.subtitle ?? '');
    if ('toggles' in patch) this._state.toggles = normalizeToggles(patch.toggles);
    if ('actions' in patch) this._state.actions = normalizeActions(patch.actions);

    if (this._open) {
      this._render();
      this.setPosition(this._pos.x, this._pos.y);
    }
    return this;
  }

  setVisible(visible) { setElementVisible(this, visible); }

  /* ── Internos ── */

  _onDestroy() {
    this.close('destroy', { silent: true });
  }

  _reflectOpenAttr() {
    this._reflecting = true;
    try {
      this.toggleAttribute('open', this._open);
    } finally {
      this._reflecting = false;
    }
  }

  _syncTheme() {
    const t = this.theme;
    this._styles.setTheme(t);
    this._menu.querySelectorAll('qa-button').forEach(b => { b.theme = t; });
  }

  _syncAriaLabel() {
    const lbl = this.getAttribute('aria-label');
    if (lbl) this._menu.setAttribute('aria-label', lbl);
    else this._menu.removeAttribute('aria-label');
  }

  _syncHeaderDom() {
    const headEl = this._menu.querySelector('[data-ref="head"]');
    const titleEl = this._menu.querySelector('[data-ref="title"]');
    const subEl = this._menu.querySelector('[data-ref="subtitle"]');
    if (!headEl) return;

    const title = this._state.title;
    const sub = this._state.subtitle;
    if (titleEl) titleEl.textContent = title;
    if (subEl) {
      subEl.textContent = sub;
      subEl.classList.toggle('hidden', !sub);
    }
    headEl.classList.toggle('hidden', !title && !sub);
    if (this._open) this.setPosition(this._pos.x, this._pos.y);
  }

  _render() {
    const { title, subtitle, toggles, actions } = this._state;
    const theme = this.theme;

    const headHtml = `
      <div class="ctx-head${!title && !subtitle ? ' hidden' : ''}" data-ref="head" part="head">
        <div data-ref="title">${escapeHtml(title)}</div>
        <div class="ctx-sub${subtitle ? '' : ' hidden'}" data-ref="subtitle">${escapeHtml(subtitle)}</div>
      </div>
    `;

    const togglesHtml = toggles.map(t => `
      <label class="ctx-item ctx-check${t.disabled ? ' is-disabled' : ''}"${t.title ? ` title="${escapeHtml(t.title)}"` : ''}>
        <input type="checkbox" data-ctx-toggle="${escapeHtml(t.id)}"${t.checked ? ' checked' : ''}${t.disabled ? ' disabled' : ''}>
        <span>${escapeHtml(t.label)}</span>
      </label>
    `).join('');

    const actionsHtml = actions.map(a => (
      a.separator
        ? '<div class="ctx-sep" role="separator"></div>'
        : `<div class="ctx-fila${a.current ? ' is-current' : ''}">${renderButton({
            label: a.label,
            variant: a.variant || 'ghost',
            size: 'xs',
            theme,
            fullWidth: true,
            disabled: a.disabled,
            title: a.title,
            className: ['ctx-action', a.className].filter(Boolean).join(' '),
            dataset: { ctxAction: a.id }
          })}${a.detail || a.current
            ? `<span class="ctx-detail">${escapeHtml(a.detail)}${a.current ? iconSvg('hecho', 14) : ''}</span>`
            : ''}</div>`
    )).join('');

    const sepHtml = togglesHtml && actionsHtml ? '<div class="ctx-sep" role="separator"></div>' : '';

    this._menu.innerHTML = `${headHtml}${togglesHtml}${sepHtml}${actionsHtml}`;
  }

  _bindGlobalListeners() {
    if (this._globalBound) return;
    this._globalBound = true;
    document.addEventListener('click', this._onDocOutside);
    document.addEventListener('contextmenu', this._onDocOutside);
    document.addEventListener('keydown', this._onDocKeyDown);
    window.addEventListener('resize', this._onWinViewportChange);
    window.addEventListener('scroll', this._onWinViewportChange, { passive: true });
  }

  _unbindGlobalListeners() {
    if (!this._globalBound) return;
    this._globalBound = false;
    document.removeEventListener('click', this._onDocOutside);
    document.removeEventListener('contextmenu', this._onDocOutside);
    document.removeEventListener('keydown', this._onDocKeyDown);
    window.removeEventListener('resize', this._onWinViewportChange);
    window.removeEventListener('scroll', this._onWinViewportChange);
  }

  _emit(name, detail = {}) {
    this.dispatchEvent(new CustomEvent(name, { bubbles: true, composed: true, detail }));
  }

  _bindInternalEvents() {
    this._menu.addEventListener('change', async e => {
      const chk = e.target.closest('input[data-ctx-toggle]');
      if (!chk || !this._open) return;

      const context = this._context;
      const toggleId = chk.dataset.ctxToggle;
      const checked = chk.checked;
      const toggleItem = this._state.toggles.find(t => t.id === toggleId);

      chk.disabled = true;
      this._emit('context-menu-toggle', { context, toggleId, checked });

      let ok = true;
      try {
        if (typeof this._callbacks.onToggle === 'function') {
          ok = (await this._callbacks.onToggle({ context, toggleId, checked, menu: this })) !== false;
        }
      } catch (_) {
        ok = false;
      } finally {
        const finalChecked = ok ? checked : !checked;
        if (toggleItem) toggleItem.checked = finalChecked;
        if (chk.isConnected) {
          chk.checked = finalChecked;
          chk.disabled = Boolean(toggleItem?.disabled);
        }
      }
    });

    this._menu.addEventListener('click', e => {
      const btn = e.target.closest('[data-ctx-action]');
      if (!btn || !this._open || btn.disabled) return;
      const context = this._context;
      const actionId = btn.dataset.ctxAction;
      const actionItem = this._state.actions.find(a => !a.separator && a.id === actionId);
      if (!actionItem?.keepOpen) {
        this.close('action');
      }
      this._callbacks.onAction?.({ context, actionId, menu: this });
      this._emit('context-menu-action', { context, actionId });
    });
  }
}

if (!customElements.get(TAG_NAME)) {
  customElements.define(TAG_NAME, QaContextMenu);
}

export function createContextMenu(target = null, {
  id = '',
  theme,
  ariaLabel,
  title,
  subtitle,
  toggles,
  actions,
  context,
  onOpen = null,
  onClose = null,
  onToggle = null,
  onAction = null
} = {}) {
  const el = setupFactory(target, TAG_NAME, {}, controllers);
  if (!el) return null;

  if (id) el.id = id;
  el.configure({
    theme,
    ariaLabel,
    title,
    subtitle,
    toggles,
    actions,
    context,
    onOpen,
    onClose,
    onToggle,
    onAction
  });
  return el;
}

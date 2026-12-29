// components/modal/modal.js — COMPONENTE NIVEL 1: diálogo modal reutilizable (<qa-modal>).
// Hereda <qa-button> (Nivel 0).

import {
  createStyleManager,
  setupFactory,
  getThemeAttr,
  setThemeAttr
} from '../common.js';
import '../button/button.js';

const TAG_NAME = 'qa-modal';
const CSS_URL = new URL('./modal.css', import.meta.url).href;
const controllers = new WeakMap();
const openStack = [];
let globalKeyBound = false;

function onGlobalKeyDown(e) {
  if (e.key !== 'Escape' || !openStack.length) return;
  const top = openStack[openStack.length - 1];
  if (!top?.isConnected) {
    popModal(top);
    return;
  }
  if (top.closeOnEscape) {
    e.preventDefault();
    top.close('escape');
  }
}

function pushModal(modal) {
  const idx = openStack.indexOf(modal);
  if (idx >= 0) openStack.splice(idx, 1);
  openStack.push(modal);
  if (!globalKeyBound) {
    document.addEventListener('keydown', onGlobalKeyDown);
    globalKeyBound = true;
  }
}

function popModal(modal) {
  const idx = openStack.indexOf(modal);
  if (idx >= 0) openStack.splice(idx, 1);
  if (!openStack.length && globalKeyBound) {
    document.removeEventListener('keydown', onGlobalKeyDown);
    globalKeyBound = false;
  }
}

function slotHasContent(slot) {
  return slot.assignedNodes({ flatten: true }).some(
    n => n.nodeType === Node.ELEMENT_NODE || (n.nodeType === Node.TEXT_NODE && n.textContent.trim() !== '')
  );
}

export class QaModal extends HTMLElement {
  static get observedAttributes() {
    return [
      'open', 'heading', 'theme', 'size',
      'hide-close', 'no-backdrop-close', 'no-escape-close',
      'close-title', 'initial-focus'
    ];
  }

  constructor() {
    super();

    this._open = false;
    this._reflecting = false;
    this._prevFocus = null;
    this._pointerDownOnBackdrop = false;

    const root = this.attachShadow({ mode: 'open' });
    this._styles = createStyleManager(root, CSS_URL);

    const backdrop = document.createElement('div');
    backdrop.className = 'mo-backdrop';
    backdrop.setAttribute('part', 'backdrop');
    backdrop.innerHTML = `
      <div class="mo-dialog" data-ref="dialog" part="dialog" role="dialog" aria-modal="true" aria-labelledby="moTitle" tabindex="-1">
        <div class="mo-head" data-ref="head" part="head">
          <h3 id="moTitle" class="mo-title" part="title">
            <slot name="title"><span data-ref="titleText"></span></slot>
          </h3>
          <qa-button
            data-ref="closeBtn"
            part="close"
            variant="ghost"
            size="xs"
            icon="cerrar"
            title="Cerrar (Esc)"
            aria-label="Cerrar"
          ></qa-button>
        </div>

        <div class="mo-body" data-ref="body" part="body">
          <slot></slot>
        </div>

        <div class="mo-foot hidden" data-ref="foot" part="foot">
          <div class="mo-foot-start hidden" data-ref="footStart" part="footer-start">
            <slot name="footer-start"></slot>
          </div>
          <div class="mo-foot-actions" data-ref="footActions" part="footer-actions">
            <slot name="footer"></slot>
          </div>
        </div>
      </div>
    `;

    root.append(backdrop);

    const q = ref => backdrop.querySelector(`[data-ref="${ref}"]`);
    this._backdrop = backdrop;
    this._dialog = q('dialog');
    this._titleText = q('titleText');
    this._closeBtn = q('closeBtn');
    this._foot = q('foot');
    this._footStart = q('footStart');
    this._footStartSlot = backdrop.querySelector('slot[name="footer-start"]');
    this._footSlot = backdrop.querySelector('slot[name="footer"]');

    this._bindInternalEvents();
  }

  connectedCallback() {
    this._syncTheme();
    this._syncTitle();
    this._syncCloseBtn();
    this._syncFooterVisibility();
    if (this.hasAttribute('open') && !this._open) {
      this.setOpen(true, { silent: true });
    }
  }

  disconnectedCallback() {
    popModal(this);
  }

  attributeChangedCallback(name, oldVal, newVal) {
    if (oldVal === newVal) return;
    if (name === 'theme') return void this._syncTheme();
    if (name === 'heading') return void this._syncTitle();
    if (name === 'hide-close' || name === 'close-title') return void this._syncCloseBtn();
    if (name === 'open' && !this._reflecting) {
      return void this.setOpen(this.hasAttribute('open'), { silent: true });
    }
  }

  /* ── Propiedades reflejadas ── */

  get open() { return this._open; }
  set open(flag) { this.setOpen(Boolean(flag)); }

  get heading() { return this.getAttribute('heading') || ''; }
  set heading(val) {
    if (val != null && val !== '') this.setAttribute('heading', String(val));
    else this.removeAttribute('heading');
  }

  get theme() { return getThemeAttr(this); }
  set theme(val) { setThemeAttr(this, val); }

  get size() { return this.getAttribute('size') || 'md'; }
  set size(val) {
    if (val && val !== 'md') this.setAttribute('size', val);
    else this.removeAttribute('size');
  }

  get hideClose() { return this.hasAttribute('hide-close'); }
  set hideClose(flag) { this.toggleAttribute('hide-close', Boolean(flag)); }

  get closeOnBackdrop() { return !this.hasAttribute('no-backdrop-close'); }
  set closeOnBackdrop(flag) { this.toggleAttribute('no-backdrop-close', !flag); }

  get closeOnEscape() { return !this.hasAttribute('no-escape-close'); }
  set closeOnEscape(flag) { this.toggleAttribute('no-escape-close', !flag); }

  get initialFocus() { return this.getAttribute('initial-focus') || ''; }
  set initialFocus(val) {
    if (val) this.setAttribute('initial-focus', String(val));
    else this.removeAttribute('initial-focus');
  }

  /* ── API pública ── */

  setTitle(text) {
    this.heading = text ?? '';
    return this;
  }

  show({ focus = null } = {}) {
    return this.setOpen(true, { focus });
  }

  close(reason = 'api') {
    return this.setOpen(false, { reason });
  }

  toggle(force) {
    const next = typeof force === 'boolean' ? force : !this._open;
    return this.setOpen(next);
  }

  setOpen(flag, { silent = false, reason = 'api', focus = null } = {}) {
    const next = Boolean(flag);
    if (next === this._open) return false;

    this._open = next;
    this._reflectOpenAttr();

    if (next) {
      this._prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      pushModal(this);
      this._syncFooterVisibility();
      if (!silent) this._emit('modal-open', {});
      requestAnimationFrame(() => {
        if (this._open) this.focusInitial(focus);
      });
    } else {
      popModal(this);
      if (!silent) this._emit('modal-close', { reason });
      const prev = this._prevFocus;
      this._prevFocus = null;
      if (
        prev?.isConnected &&
        (!document.activeElement || document.activeElement === document.body || this.contains(document.activeElement))
      ) {
        prev.focus?.();
      }
    }
    return true;
  }

  focusInitial(target = null) {
    if (target instanceof HTMLElement) {
      target.focus();
      return;
    }
    const sel = typeof target === 'string' && target ? target : this.initialFocus;
    if (sel) {
      const el = this.querySelector(sel);
      if (el && typeof el.focus === 'function') {
        el.focus();
        return;
      }
    }
    const autoEl = this.querySelector('[autofocus]');
    if (autoEl && typeof autoEl.focus === 'function') {
      autoEl.focus();
      return;
    }
    this._dialog.focus();
  }

  /* ── Internos ── */

  _onDestroy() {
    popModal(this);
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
    this._closeBtn.theme = t;
  }

  _syncTitle() {
    this._titleText.textContent = this.heading;
  }

  _syncCloseBtn() {
    this._closeBtn.setVisible(!this.hideClose);
    const title = this.getAttribute('close-title') || 'Cerrar (Esc)';
    this._closeBtn.title = title;
  }

  _syncFooterVisibility() {
    const hasStart = slotHasContent(this._footStartSlot);
    const hasEnd = slotHasContent(this._footSlot);
    this._footStart.classList.toggle('hidden', !hasStart);
    this._foot.classList.toggle('hidden', !hasStart && !hasEnd);
  }

  _emit(name, detail = {}) {
    this.dispatchEvent(new CustomEvent(name, { bubbles: true, composed: true, detail }));
  }

  _bindInternalEvents() {
    this._closeBtn.addEventListener('click', () => this.close('close-button'));

    this._backdrop.addEventListener('pointerdown', e => {
      this._pointerDownOnBackdrop = e.target === this._backdrop;
    });
    this._backdrop.addEventListener('click', e => {
      const fromBackdrop = this._pointerDownOnBackdrop && e.target === this._backdrop;
      this._pointerDownOnBackdrop = false;
      if (fromBackdrop && this.closeOnBackdrop) {
        this.close('backdrop');
      }
    });

    this._footStartSlot.addEventListener('slotchange', () => this._syncFooterVisibility());
    this._footSlot.addEventListener('slotchange', () => this._syncFooterVisibility());

    this.addEventListener('click', e => {
      const trigger = e.target.closest?.('[data-modal-close]');
      if (trigger && this.contains(trigger) && !trigger.disabled) {
        this.close('action');
      }
    });
  }
}

if (!customElements.get(TAG_NAME)) {
  customElements.define(TAG_NAME, QaModal);
}

export function createModal(target = null, {
  id = '',
  heading,
  title,
  theme,
  size,
  open,
  hideClose,
  closeOnBackdrop,
  closeOnEscape,
  closeTitle,
  initialFocus,
  onOpen = null,
  onClose = null
} = {}) {
  const el = setupFactory(target, TAG_NAME, {
    'modal-open': onOpen ? e => onOpen(e.detail) : null,
    'modal-close': onClose ? e => onClose(e.detail) : null
  }, controllers);
  if (!el) return null;

  if (id) el.id = id;
  if (heading !== undefined) el.heading = heading;
  else if (title !== undefined) el.heading = title;
  if (theme !== undefined) el.theme = theme;
  if (size !== undefined) el.size = size;
  if (hideClose !== undefined) el.hideClose = Boolean(hideClose);
  if (closeOnBackdrop !== undefined) el.closeOnBackdrop = Boolean(closeOnBackdrop);
  if (closeOnEscape !== undefined) el.closeOnEscape = Boolean(closeOnEscape);
  if (closeTitle !== undefined) el.setAttribute('close-title', String(closeTitle));
  if (initialFocus !== undefined) el.initialFocus = initialFocus;
  if (open !== undefined) el.setOpen(Boolean(open), { silent: true });
  return el;
}

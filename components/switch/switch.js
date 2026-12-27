// components/switch/switch.js — COMPONENTE NIVEL 0: switch segmentado (<qa-switch>).

import {
  createStyleManager,
  setupFactory,
  getThemeAttr,
  setThemeAttr,
  setElementVisible
} from '../common.js';

const TAG_NAME = 'qa-switch';
const CSS_URL = new URL('./switch.css', import.meta.url).href;
const controllers = new WeakMap();

const normalizeOptions = (list = []) => (Array.isArray(list) ? list : []).map(o => ({
  value: String(o?.value ?? ''),
  label: String(o?.label ?? o?.value ?? ''),
  title: String(o?.title ?? ''),
  disabled: Boolean(o?.disabled)
}));

export class QaSwitch extends HTMLElement {
  static get observedAttributes() {
    return ['value', 'aria-label', 'disabled', 'theme'];
  }

  constructor() {
    super();
    this._options = [];
    this._value = '';
    this._usingJsOptions = false;
    this._reflecting = false;

    const root = this.attachShadow({ mode: 'open' });
    this._styles = createStyleManager(root, CSS_URL);

    const track = document.createElement('div');
    track.className = 'seg';
    track.setAttribute('part', 'track');
    track.setAttribute('role', 'radiogroup');
    root.append(track);
    this._track = track;

    track.addEventListener('click', e => this._onClick(e));
    track.addEventListener('keydown', e => this._onKeyDown(e));
  }

  connectedCallback() {
    this._styles.setTheme(this.theme);
    this._syncAriaLabel();
    if (!this._usingJsOptions) this._syncFromLightDom();
    else this._render();
  }

  attributeChangedCallback(name, oldVal, newVal) {
    if (oldVal === newVal) return;
    if (name === 'theme') return void this._styles.setTheme(newVal);
    if (name === 'aria-label') return void this._syncAriaLabel();
    if (name === 'disabled') return void this._syncDom();
    if (name === 'value' && !this._reflecting) {
      const next = newVal ?? '';
      if (!this._options.length) this._value = next;
      else this.setValue(next, { silent: true });
    }
  }

  get value() { return this._value; }
  set value(v) { this.setValue(String(v ?? ''), { silent: true }); }

  get disabled() { return this.hasAttribute('disabled'); }
  set disabled(flag) { this.setDisabled(flag); }

  get theme() { return getThemeAttr(this); }
  set theme(val) { setThemeAttr(this, val); }

  get size() { return this.getAttribute('size') || 'md'; }
  set size(val) {
    if (val && val !== 'md') this.setAttribute('size', val);
    else this.removeAttribute('size');
  }

  get fullWidth() { return this.hasAttribute('full-width'); }
  set fullWidth(flag) { this.toggleAttribute('full-width', Boolean(flag)); }

  setOptions(list = []) {
    this._usingJsOptions = true;
    this._options = normalizeOptions(list);
    this._resolveInitialValue();
    this._render();
  }

  setValue(next, { silent = false } = {}) {
    const val = String(next ?? '');
    if (!this._options.length) {
      this._value = val;
      this._reflectValueAttr();
      return false;
    }
    if (!this._options.some(o => o.value === val && (silent || (!this.disabled && !o.disabled)))) {
      return false;
    }
    if (val === this._value) {
      this._syncDom();
      return false;
    }
    const prev = this._value;
    this._value = val;
    this._reflectValueAttr();
    this._syncDom();
    if (!silent) {
      this.dispatchEvent(new CustomEvent('change', {
        bubbles: true,
        composed: true,
        detail: { value: this._value, prev }
      }));
    }
    return true;
  }

  setOptionDisabled(val, disabled) {
    const opt = this._options.find(o => o.value === String(val));
    if (!opt) return;
    opt.disabled = Boolean(disabled);
    const btn = this._track.querySelector(`.seg-btn[data-seg-value="${CSS.escape(opt.value)}"]`);
    if (btn) btn.disabled = this.disabled || opt.disabled;
  }

  setDisabled(disabled) {
    this.toggleAttribute('disabled', Boolean(disabled));
    this._syncDom();
  }

  setVisible(visible) { setElementVisible(this, visible); }

  _syncAriaLabel() {
    const lbl = this.getAttribute('aria-label');
    if (lbl) this._track.setAttribute('aria-label', lbl);
    else this._track.removeAttribute('aria-label');
  }

  _syncFromLightDom() {
    const optEls = [...this.querySelectorAll('option')];
    let selectedVal = '';
    this._options = optEls.map(o => {
      const label = (o.textContent || '').trim();
      const value = o.hasAttribute('value') ? o.getAttribute('value') : label;
      if (o.hasAttribute('selected') && !selectedVal) selectedVal = value;
      return { value, label: label || value, title: o.getAttribute('title') || '', disabled: o.hasAttribute('disabled') };
    });
    this._resolveInitialValue(selectedVal);
    this._render();
  }

  _resolveInitialValue(selectedFromDom = '') {
    if (!this._options.length) { this._value = ''; return; }
    const candidate = this._value || this.getAttribute('value') || selectedFromDom;
    this._value = candidate && this._options.some(o => o.value === candidate)
      ? candidate
      : this._options[0].value;
    this._reflectValueAttr();
  }

  _reflectValueAttr() {
    this._reflecting = true;
    try {
      if (this._value) {
        if (this.getAttribute('value') !== this._value) this.setAttribute('value', this._value);
      } else if (this.hasAttribute('value')) {
        this.removeAttribute('value');
      }
    } finally {
      this._reflecting = false;
    }
  }

  _render() {
    this._track.textContent = '';
    for (const opt of this._options) {
      const btn = document.createElement('button');
      const active = opt.value === this._value;
      btn.type = 'button';
      btn.className = active ? 'seg-btn active' : 'seg-btn';
      btn.setAttribute('part', active ? 'button active' : 'button');
      btn.setAttribute('role', 'radio');
      btn.setAttribute('aria-checked', String(active));
      btn.tabIndex = active ? 0 : -1;
      btn.dataset.segValue = opt.value;
      btn.textContent = opt.label;
      if (opt.title) btn.title = opt.title;
      btn.disabled = this.disabled || opt.disabled;
      this._track.appendChild(btn);
    }
  }

  _syncDom() {
    const allDisabled = this.disabled;
    this._track.querySelectorAll('.seg-btn').forEach(btn => {
      const opt = this._options.find(o => o.value === btn.dataset.segValue);
      const active = btn.dataset.segValue === this._value;
      btn.classList.toggle('active', active);
      btn.setAttribute('part', active ? 'button active' : 'button');
      btn.setAttribute('aria-checked', String(active));
      btn.tabIndex = active ? 0 : -1;
      btn.disabled = allDisabled || Boolean(opt?.disabled);
    });
  }

  _onClick(e) {
    const btn = e.target.closest('.seg-btn');
    if (!btn || btn.disabled || this.disabled) return;
    const clickedVal = btn.dataset.segValue;
    if (clickedVal !== this._value) return void this.setValue(clickedVal);

    const enabled = this._options.filter(o => !o.disabled);
    if (enabled.length < 2) return;
    const nextOpt = enabled[(enabled.findIndex(o => o.value === this._value) + 1) % enabled.length];
    if (nextOpt) this.setValue(nextOpt.value);
  }

  _onKeyDown(e) {
    if (this.disabled) return;
    const enabled = [...this._track.querySelectorAll('.seg-btn:not(:disabled)')];
    if (!enabled.length) return;
    const idx = enabled.findIndex(b => b.dataset.segValue === this._value);
    let nextIdx = -1;

    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') nextIdx = (idx + 1) % enabled.length;
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') nextIdx = (idx - 1 + enabled.length) % enabled.length;
    else if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = enabled.length - 1;
    else return;

    e.preventDefault();
    this.setValue(enabled[nextIdx].dataset.segValue);
    enabled[nextIdx].focus();
  }
}

if (!customElements.get(TAG_NAME)) {
  customElements.define(TAG_NAME, QaSwitch);
}

export function createSegmentedSwitch(target = null, {
  options, value, ariaLabel, fullWidth, theme, size, disabled, onChange = null
} = {}) {
  const sw = setupFactory(target, TAG_NAME, {
    change: onChange ? e => onChange(e.detail.value, e.detail.prev) : null
  }, controllers);
  if (!sw) return null;

  if (Array.isArray(options) && options.length) sw.setOptions(options);
  if (ariaLabel) sw.setAttribute('aria-label', ariaLabel);
  if (fullWidth !== undefined) sw.fullWidth = Boolean(fullWidth);
  if (theme !== undefined) sw.theme = theme;
  if (size) sw.size = size;
  if (disabled !== undefined) sw.disabled = Boolean(disabled);
  if (value !== undefined) sw.setValue(value, { silent: true });
  return sw;
}
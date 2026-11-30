// components/switch/switch.js — COMPONENTE NIVEL 0: switch segmentado (<qa-switch>).
//
// No hereda de otros componentes; solo consume el nexo común (../common.js).
// Por defecto (theme="default" u omitido) usa ./switch.css (placeholder).
// Con cualquier otro theme (ej. "light", "dark") carga components/themes.css.

import {
  createStyleManager,
  resolveHostElement,
  getThemeAttr,
  setThemeAttr,
  setElementVisible,
  applyStyleAttr,
  syncStyleAttrs,
  applyColorMap
} from '../common.js';

const TAG_NAME = 'qa-switch';
const CSS_URL = new URL('./switch.css', import.meta.url).href;

const STYLE_ATTR_MAP = {
  bg: '--sw-bg',
  color: '--sw-color',
  'active-bg': '--sw-active-bg',
  'active-color': '--sw-active-color',
  'hover-bg': '--sw-hover-bg',
  'hover-color': '--sw-hover-color',
  'border-color': '--sw-border',
  radius: '--sw-radius'
};

const COLOR_PROP_MAP = {
  bg: '--sw-bg',
  color: '--sw-color',
  activeBg: '--sw-active-bg',
  activeColor: '--sw-active-color',
  hoverBg: '--sw-hover-bg',
  hoverColor: '--sw-hover-color',
  border: '--sw-border',
  borderColor: '--sw-border',
  radius: '--sw-radius'
};

function parseOptionsAttr(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return [];
  if (s.startsWith('[')) {
    try {
      const arr = JSON.parse(s);
      if (Array.isArray(arr)) {
        return arr.map(o => (typeof o === 'string'
          ? { value: o, label: o, title: '', disabled: false }
          : {
              value: String(o.value ?? o.label ?? ''),
              label: String(o.label ?? o.value ?? ''),
              title: String(o.title ?? ''),
              disabled: Boolean(o.disabled)
            }
        )).filter(o => o.value !== '');
      }
    } catch (_) {
      return [];
    }
  }
  return s.split('|').map(part => {
    const idx = part.indexOf(':');
    const value = (idx >= 0 ? part.slice(0, idx) : part).trim();
    const label = (idx >= 0 ? part.slice(idx + 1) : part).trim();
    return { value, label: label || value, title: '', disabled: false };
  }).filter(o => o.value !== '');
}

function normalizeOptions(list = []) {
  return list.map(o => ({
    value: String(o.value ?? ''),
    label: String(o.label ?? o.value ?? ''),
    title: String(o.title ?? ''),
    disabled: Boolean(o.disabled)
  }));
}

export class QaSwitch extends HTMLElement {
  static get observedAttributes() {
    return [
      'value', 'options', 'aria-label', 'disabled', 'theme',
      ...Object.keys(STYLE_ATTR_MAP)
    ];
  }

  constructor() {
    super();
    this._options = [];
    this._value = '';
    this._usingJsOptions = false;
    this._reflecting = false;
    this._observer = null;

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
    syncStyleAttrs(this, STYLE_ATTR_MAP);
    this._syncAriaLabel();

    if (!this._usingJsOptions) {
      if (this.hasAttribute('options')) {
        this._options = parseOptionsAttr(this.getAttribute('options'));
        this._resolveInitialValue();
        this._render();
      } else {
        this._syncFromLightDom();
      }
    } else {
      this._render();
    }

    this._observer?.disconnect();
    this._observer = new MutationObserver(mutations => {
      if (this._usingJsOptions || this.hasAttribute('options')) return;
      const affectsLightDom = mutations.some(m => m.type !== 'attributes' || m.target !== this);
      if (affectsLightDom) this._syncFromLightDom();
    });
    this._observer.observe(this, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['value', 'disabled', 'title', 'selected']
    });
  }

  disconnectedCallback() {
    this._observer?.disconnect();
    this._observer = null;
  }

  attributeChangedCallback(name, oldVal, newVal) {
    if (oldVal === newVal) return;

    if (name === 'theme') {
      this._styles.setTheme(newVal);
      return;
    }

    if (name in STYLE_ATTR_MAP) {
      applyStyleAttr(this, STYLE_ATTR_MAP, name, newVal);
      return;
    }

    if (name === 'aria-label') {
      this._syncAriaLabel();
      return;
    }

    if (name === 'disabled') {
      this._syncDom();
      return;
    }

    if (name === 'options') {
      this._usingJsOptions = false;
      this._options = parseOptionsAttr(newVal);
      this._resolveInitialValue();
      this._render();
      return;
    }

    if (name === 'value' && !this._reflecting) {
      const next = newVal ?? '';
      if (!this._options.length) this._value = next;
      else this.setValue(next, { silent: true });
    }
  }

  /* ── Propiedades estándar ── */

  get value() { return this._value; }
  set value(v) { this.setValue(String(v ?? ''), { silent: true }); }

  get options() { return this._options.map(o => ({ ...o })); }
  set options(list) { this.setOptions(list); }

  get disabled() { return this.hasAttribute('disabled'); }
  set disabled(flag) { this.setDisabled(flag); }

  get theme() { return getThemeAttr(this); }
  set theme(val) { setThemeAttr(this, val); }

  get size() { return this.getAttribute('size') || 'md'; }
  set size(val) {
    if (val) this.setAttribute('size', val);
    else this.removeAttribute('size');
  }

  get fullWidth() { return this.hasAttribute('full-width'); }
  set fullWidth(flag) { this.toggleAttribute('full-width', Boolean(flag)); }

  /* ── API pública del elemento ── */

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

  setColors(colors = {}) {
    applyColorMap(this, COLOR_PROP_MAP, colors);
  }

  /* ── Internos ── */

  _syncAriaLabel() {
    const lbl = this.getAttribute('aria-label');
    if (lbl) this._track.setAttribute('aria-label', lbl);
    else this._track.removeAttribute('aria-label');
  }

  _syncFromLightDom() {
    const optEls = [...this.querySelectorAll('option')];
    if (!optEls.length) {
      this._options = [];
      this._render();
      return;
    }

    let selectedVal = '';
    this._options = optEls.map(o => {
      const label = (o.textContent || '').trim();
      const value = o.hasAttribute('value') ? o.getAttribute('value') : label;
      if (o.hasAttribute('selected') && !selectedVal) selectedVal = value;
      return {
        value,
        label: label || value,
        title: o.getAttribute('title') || '',
        disabled: o.hasAttribute('disabled')
      };
    });

    this._resolveInitialValue(selectedVal);
    this._render();
  }

  _resolveInitialValue(selectedFromDom = '') {
    if (!this._options.length) {
      this._value = '';
      return;
    }
    const candidate = this._value || this.getAttribute('value') || selectedFromDom;
    if (candidate && this._options.some(o => o.value === candidate)) {
      this._value = candidate;
    } else {
      this._value = this._options[0].value;
    }
    this._reflectValueAttr();
  }

  _reflectValueAttr() {
    this._reflecting = true;
    try {
      if (this._value) {
        if (this.getAttribute('value') !== this._value) {
          this.setAttribute('value', this._value);
        }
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
      const val = btn.dataset.segValue;
      const opt = this._options.find(o => o.value === val);
      const active = val === this._value;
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

    if (clickedVal !== this._value) {
      this.setValue(clickedVal);
      return;
    }

    const enabled = this._options.filter(o => !o.disabled);
    if (enabled.length < 2) return;
    const idx = enabled.findIndex(o => o.value === this._value);
    const nextOpt = enabled[(idx + 1) % enabled.length];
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
    const targetBtn = enabled[nextIdx];
    this.setValue(targetBtn.dataset.segValue);
    targetBtn.focus();
  }
}

if (!customElements.get(TAG_NAME)) {
  customElements.define(TAG_NAME, QaSwitch);
}

export function createSegmentedSwitch(target = null, {
  options,
  value,
  ariaLabel,
  fullWidth,
  theme,
  size,
  disabled,
  colors,
  onChange = null
} = {}) {
  const { el: sw, mountedInside, notFound } = resolveHostElement(target, TAG_NAME);
  if (notFound) return null;

  if (Array.isArray(options) && options.length) sw.setOptions(options);
  if (ariaLabel) sw.setAttribute('aria-label', ariaLabel);
  if (fullWidth !== undefined) sw.fullWidth = Boolean(fullWidth);
  if (theme !== undefined) sw.theme = theme;
  if (size) sw.size = size;
  if (disabled !== undefined) sw.disabled = Boolean(disabled);
  if (colors) sw.setColors(colors);
  if (value !== undefined) sw.setValue(value, { silent: true });

  const handleChange = e => {
    if (typeof onChange === 'function') onChange(e.detail.value, e.detail.prev);
  };
  if (typeof onChange === 'function') sw.addEventListener('change', handleChange);

  return {
    el: sw,
    getValue: () => sw.value,
    setValue: (next, opts) => sw.setValue(next, opts),
    setOptions: list => sw.setOptions(list),
    setOptionDisabled: (val, flag) => sw.setOptionDisabled(val, flag),
    setDisabled: flag => sw.setDisabled(flag),
    setTheme: next => { sw.theme = next; },
    setColors: map => sw.setColors(map),
    setVisible: visible => sw.setVisible(visible),
    destroy() {
      sw.removeEventListener('change', handleChange);
      if (mountedInside) sw.remove();
    }
  };
}
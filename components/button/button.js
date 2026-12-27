// components/button/button.js — COMPONENTE NIVEL 0: botón unificado (<qa-button>).

import {
  escapeHtml,
  createStyleManager,
  getThemeAttr,
  setThemeAttr,
  setElementVisible
} from '../common.js';

const TAG_NAME = 'qa-button';
const CSS_URL = new URL('./button.css', import.meta.url).href;
const ARIA_FORWARD_ATTRS = ['aria-label', 'aria-expanded', 'aria-pressed', 'aria-controls'];

export class QaButton extends HTMLElement {
  static get observedAttributes() {
    return ['variant', 'size', 'type', 'theme', 'disabled', 'active', 'pill', 'full-width', ...ARIA_FORWARD_ATTRS];
  }

  constructor() {
    super();
    const root = this.attachShadow({ mode: 'open', delegatesFocus: true });
    this._styles = createStyleManager(root, CSS_URL);

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'qa-btn';
    btn.setAttribute('part', 'button');
    btn.innerHTML = '<slot></slot>';
    root.append(btn);
    this._btn = btn;

    this.addEventListener('click', e => {
      if (this.disabled) {
        e.preventDefault();
        e.stopImmediatePropagation();
      }
    }, true);

    btn.addEventListener('click', () => {
      if (this.disabled) return;
      if (this.type === 'submit') this.closest('form')?.requestSubmit();
      else if (this.type === 'reset') this.closest('form')?.reset();
    });
  }

  connectedCallback() {
    this._styles.setTheme(this.theme);
    this._btn.type = this.type;
    this._btn.disabled = this.disabled;
    for (const attr of ARIA_FORWARD_ATTRS) {
      if (this.hasAttribute(attr)) this._btn.setAttribute(attr, this.getAttribute(attr));
    }
  }

  attributeChangedCallback(name, oldVal, newVal) {
    if (oldVal === newVal) return;
    if (name === 'theme') return void this._styles.setTheme(newVal);
    if (name === 'disabled') return void (this._btn.disabled = this.hasAttribute('disabled'));
    if (name === 'type') return void (this._btn.type = this.type);
    if (ARIA_FORWARD_ATTRS.includes(name)) {
      if (newVal == null) this._btn.removeAttribute(name);
      else this._btn.setAttribute(name, newVal);
    }
  }

  get variant() { return this.getAttribute('variant') || 'default'; }
  set variant(val) {
    if (val && val !== 'default') this.setAttribute('variant', val);
    else this.removeAttribute('variant');
  }

  get size() { return this.getAttribute('size') || 'md'; }
  set size(val) {
    if (val && val !== 'md') this.setAttribute('size', val);
    else this.removeAttribute('size');
  }

  get type() {
    const t = this.getAttribute('type');
    return t === 'submit' || t === 'reset' ? t : 'button';
  }
  set type(val) { this.setAttribute('type', val === 'submit' || val === 'reset' ? val : 'button'); }

  get theme() { return getThemeAttr(this); }
  set theme(val) { setThemeAttr(this, val); }

  get disabled() { return this.hasAttribute('disabled'); }
  set disabled(flag) {
    this.toggleAttribute('disabled', Boolean(flag));
    this._btn.disabled = Boolean(flag);
  }

  get active() { return this.hasAttribute('active'); }
  set active(flag) { this.toggleAttribute('active', Boolean(flag)); }

  get pill() { return this.hasAttribute('pill'); }
  set pill(flag) { this.toggleAttribute('pill', Boolean(flag)); }

  get fullWidth() { return this.hasAttribute('full-width'); }
  set fullWidth(flag) { this.toggleAttribute('full-width', Boolean(flag)); }

  focus(options) { this._btn.focus(options); }
  blur() { this._btn.blur(); }
  setVisible(visible) { setElementVisible(this, visible); }
}

if (!customElements.get(TAG_NAME)) {
  customElements.define(TAG_NAME, QaButton);
}

export function renderButton({
  label = '',
  variant = 'default',
  size = 'md',
  type = 'button',
  theme = 'light',
  id = '',
  title = '',
  disabled = false,
  active = false,
  pill = false,
  fullWidth = false,
  className = '',
  ariaLabel = '',
  ariaExpanded = null,
  ariaPressed = null,
  ariaControls = '',
  dataset = {}
} = {}) {
  const attrs = [];
  if (id) attrs.push(`id="${escapeHtml(id)}"`);
  if (className) attrs.push(`class="${escapeHtml(className)}"`);
  if (theme && theme !== 'default') attrs.push(`theme="${escapeHtml(theme)}"`);
  if (variant && variant !== 'default') attrs.push(`variant="${escapeHtml(variant)}"`);
  if (size && size !== 'md') attrs.push(`size="${escapeHtml(size)}"`);
  if (type && type !== 'button') attrs.push(`type="${escapeHtml(type)}"`);
  if (title) attrs.push(`title="${escapeHtml(title)}"`);
  if (disabled) attrs.push('disabled');
  if (active) attrs.push('active');
  if (pill) attrs.push('pill');
  if (fullWidth) attrs.push('full-width');
  if (ariaLabel) attrs.push(`aria-label="${escapeHtml(ariaLabel)}"`);
  if (ariaExpanded != null) attrs.push(`aria-expanded="${escapeHtml(ariaExpanded)}"`);
  if (ariaPressed != null) attrs.push(`aria-pressed="${escapeHtml(ariaPressed)}"`);
  if (ariaControls) attrs.push(`aria-controls="${escapeHtml(ariaControls)}"`);

  for (const [k, v] of Object.entries(dataset || {})) {
    if (v == null) continue;
    const attrName = 'data-' + k.replace(/[A-Z]/g, m => '-' + m.toLowerCase());
    attrs.push(`${attrName}="${escapeHtml(v)}"`);
  }

  return `<qa-button${attrs.length ? ' ' + attrs.join(' ') : ''}>${escapeHtml(label)}</qa-button>`;
}
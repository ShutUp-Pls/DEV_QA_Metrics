// components/button/button.js — COMPONENTE NIVEL 0: botón unificado (<qa-button>).

import {
  escapeHtml,
  iconSvg,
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
    return ['variant', 'size', 'type', 'theme', 'disabled', 'active', 'pill', 'full-width', 'icon', 'icon-end', ...ARIA_FORWARD_ATTRS];
  }

  constructor() {
    super();
    const root = this.attachShadow({ mode: 'open', delegatesFocus: true });
    this._styles = createStyleManager(root, CSS_URL);

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'qa-btn';
    btn.setAttribute('part', 'button');
    btn.innerHTML = '<span class="qa-btn-ic" hidden></span><slot></slot><span class="qa-btn-ic" hidden></span>';
    root.append(btn);
    this._btn = btn;
    [this._icStart, this._icEnd] = btn.querySelectorAll('.qa-btn-ic');
    btn.querySelector('slot').addEventListener('slotchange', () => this._syncSolo());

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
    if (name === 'icon') return void this._setIcon(this._icStart, newVal);
    if (name === 'icon-end') return void this._setIcon(this._icEnd, newVal);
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

  /** Icono (de `ICONS` en ../common.js) delante del texto; sin texto, el botón queda cuadrado. */
  get icon() { return this.getAttribute('icon') || ''; }
  set icon(name) {
    if (name) this.setAttribute('icon', name);
    else this.removeAttribute('icon');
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

  _setIcon(el, name) {
    el.innerHTML = iconSvg(name);
    el.hidden = !el.firstChild;
    this._syncSolo();
  }

  /** Con icono y sin texto, el botón queda cuadrado. */
  _syncSolo() {
    this._btn.classList.toggle('solo', Boolean(this.icon) && !this.textContent.trim());
  }
}

if (!customElements.get(TAG_NAME)) {
  customElements.define(TAG_NAME, QaButton);
}

export function renderButton({
  label = '',
  icon = '',
  iconEnd = '',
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
  if (icon) attrs.push(`icon="${escapeHtml(icon)}"`);
  if (iconEnd) attrs.push(`icon-end="${escapeHtml(iconEnd)}"`);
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
// components/button/button.js — COMPONENTE NIVEL 0: botón unificado (<qa-button>).
//
// No hereda de otros componentes; solo consume el nexo común (../common.js).
// Por defecto (theme="default" u omitido) usa ./button.css (placeholder).
// Con cualquier otro theme (ej. "light", "dark") carga components/themes.css.

import {
  escapeHtml,
  createStyleManager,
  resolveHostElement,
  getThemeAttr,
  setThemeAttr,
  setElementVisible,
  applyStyleAttr,
  syncStyleAttrs,
  applyColorMap
} from '../common.js';

const TAG_NAME = 'qa-button';
const CSS_URL = new URL('./button.css', import.meta.url).href;

const STYLE_ATTR_MAP = {
  bg: '--btn-bg',
  color: '--btn-color',
  'hover-bg': '--btn-hover-bg',
  'hover-color': '--btn-hover-color',
  'border-color': '--btn-border',
  radius: '--btn-radius'
};

const COLOR_PROP_MAP = {
  bg: '--btn-bg',
  color: '--btn-color',
  hoverBg: '--btn-hover-bg',
  hoverColor: '--btn-hover-color',
  border: '--btn-border',
  borderColor: '--btn-border',
  radius: '--btn-radius',
  pad: '--btn-pad',
  fontSize: '--btn-font-size'
};

const ARIA_FORWARD_ATTRS = ['aria-label', 'aria-expanded', 'aria-pressed', 'aria-controls'];

export class QaButton extends HTMLElement {
  static get observedAttributes() {
    return [
      'variant', 'size', 'type', 'theme', 'disabled', 'active', 'pill', 'full-width',
      ...ARIA_FORWARD_ATTRS,
      ...Object.keys(STYLE_ATTR_MAP)
    ];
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

    // Bloquea cualquier clic en el host cuando el botón está deshabilitado
    this.addEventListener('click', e => {
      if (this.disabled) {
        e.preventDefault();
        e.stopImmediatePropagation();
      }
    }, true);

    btn.addEventListener('click', () => {
      if (this.disabled) return;
      const t = this.type;
      if (t === 'submit') this.closest('form')?.requestSubmit();
      else if (t === 'reset') this.closest('form')?.reset();
    });
  }

  connectedCallback() {
    this._styles.setTheme(this.theme);
    syncStyleAttrs(this, STYLE_ATTR_MAP);
    this._syncButtonAttrs();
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
    if (name === 'disabled') {
      this._btn.disabled = this.hasAttribute('disabled');
      return;
    }
    if (name === 'type') {
      this._btn.type = this.type;
      return;
    }
    if (ARIA_FORWARD_ATTRS.includes(name)) {
      this._syncAriaAttr(name, newVal);
    }
  }

  /* ── Propiedades estándar ── */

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
  set type(val) {
    this.setAttribute('type', val === 'submit' || val === 'reset' ? val : 'button');
  }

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

  /* ── API pública ── */

  focus(options) { this._btn.focus(options); }
  blur() { this._btn.blur(); }
  setColors(colors = {}) { applyColorMap(this, COLOR_PROP_MAP, colors); }
  setVisible(visible) { setElementVisible(this, visible); }

  /* ── Internos ── */

  _syncAriaAttr(name, val) {
    if (val == null) this._btn.removeAttribute(name);
    else this._btn.setAttribute(name, val);
  }

  _syncButtonAttrs() {
    this._btn.type = this.type;
    this._btn.disabled = this.disabled;
    for (const attr of ARIA_FORWARD_ATTRS) {
      if (this.hasAttribute(attr)) this._syncAriaAttr(attr, this.getAttribute(attr));
    }
  }
}

if (!customElements.get(TAG_NAME)) {
  customElements.define(TAG_NAME, QaButton);
}

/** Fábrica JS para montar o hidratar un `<qa-button>`. */
export function createButton(target = null, {
  label,
  variant,
  size,
  type,
  theme,
  title,
  disabled,
  active,
  pill,
  fullWidth,
  colors,
  className,
  dataset = {},
  onClick = null
} = {}) {
  const { el: btn, mountedInside, notFound } = resolveHostElement(target, TAG_NAME);
  if (notFound) return null;

  if (label !== undefined) btn.textContent = String(label);
  if (variant !== undefined) btn.variant = variant;
  if (size !== undefined) btn.size = size;
  if (type !== undefined) btn.type = type;
  if (theme !== undefined) btn.theme = theme;
  if (title !== undefined) btn.title = String(title);
  if (disabled !== undefined) btn.disabled = Boolean(disabled);
  if (active !== undefined) btn.active = Boolean(active);
  if (pill !== undefined) btn.pill = Boolean(pill);
  if (fullWidth !== undefined) btn.fullWidth = Boolean(fullWidth);
  if (className) btn.classList.add(...String(className).split(/\s+/).filter(Boolean));
  if (colors) btn.setColors(colors);

  for (const [k, v] of Object.entries(dataset || {})) {
    if (v !== undefined && v !== null) btn.dataset[k] = String(v);
  }

  const handleClick = e => {
    if (btn.disabled) return;
    onClick?.(e);
  };
  if (typeof onClick === 'function') btn.addEventListener('click', handleClick);

  return {
    el: btn,
    setLabel: text => { btn.textContent = String(text ?? ''); },
    setVariant: v => { btn.variant = v; },
    setSize: s => { btn.size = s; },
    setDisabled: flag => { btn.disabled = Boolean(flag); },
    setActive: flag => { btn.active = Boolean(flag); },
    setTheme: next => { btn.theme = next; },
    setColors: map => btn.setColors(map),
    setVisible: flag => btn.setVisible(flag),
    focus: opts => btn.focus(opts),
    destroy() {
      if (typeof onClick === 'function') btn.removeEventListener('click', handleClick);
      if (mountedInside) btn.remove();
    }
  };
}

/** Devuelve el HTML declarativo de un `<qa-button>`. */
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
  if (ariaExpanded !== null && ariaExpanded !== undefined) attrs.push(`aria-expanded="${escapeHtml(ariaExpanded)}"`);
  if (ariaPressed !== null && ariaPressed !== undefined) attrs.push(`aria-pressed="${escapeHtml(ariaPressed)}"`);

  for (const [k, v] of Object.entries(dataset || {})) {
    if (v === undefined || v === null) continue;
    const attrName = 'data-' + k.replace(/[A-Z]/g, m => '-' + m.toLowerCase());
    attrs.push(`${attrName}="${escapeHtml(v)}"`);
  }

  return `<qa-button${attrs.length ? ' ' + attrs.join(' ') : ''}>${escapeHtml(label)}</qa-button>`;
}
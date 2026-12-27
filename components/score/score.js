// components/score/score.js — COMPONENTE NIVEL 0: etiqueta de puntaje con color continuo (<qa-score>).
// Agnóstica: solo conoce un valor numérico, su rango (min/max), un color opcional y un texto.

import {
  escapeHtml,
  createStyleManager,
  getThemeAttr,
  setThemeAttr,
  setElementVisible,
  scoreColor,
  readableTextColor
} from '../common.js';

const TAG_NAME = 'qa-score';
const CSS_URL = new URL('./score.css', import.meta.url).href;

const parseNum = raw => {
  if (raw == null) return null;
  const s = String(raw).trim();
  if (!s) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
};

const fmtNum = n => String(Math.round(n * 10) / 10);

export class QaScore extends HTMLElement {
  static get observedAttributes() {
    return ['value', 'min', 'max', 'label', 'color', 'solid', 'theme'];
  }

  constructor() {
    super();
    const root = this.attachShadow({ mode: 'open' });
    this._styles = createStyleManager(root, CSS_URL);

    const el = document.createElement('span');
    el.className = 'qa-score';
    el.setAttribute('part', 'score');
    root.append(el);
    this._el = el;
  }

  connectedCallback() {
    this._styles.setTheme(this.theme);
    this._render();
  }

  attributeChangedCallback(name, oldVal, newVal) {
    if (oldVal === newVal) return;
    if (name === 'theme') this._styles.setTheme(newVal);
    this._render();
  }

  /* ── Propiedades reflejadas ── */

  get value() { return parseNum(this.getAttribute('value')); }
  set value(v) {
    const n = parseNum(v);
    if (n == null) this.removeAttribute('value');
    else this.setAttribute('value', String(n));
  }

  get min() { return parseNum(this.getAttribute('min')) ?? 0; }
  set min(v) {
    const n = parseNum(v);
    if (n == null || n === 0) this.removeAttribute('min');
    else this.setAttribute('min', String(n));
  }

  get max() { return parseNum(this.getAttribute('max')) ?? 100; }
  set max(v) {
    const n = parseNum(v);
    if (n == null || n === 100) this.removeAttribute('max');
    else this.setAttribute('max', String(n));
  }

  get label() { return this.getAttribute('label') ?? ''; }
  set label(v) {
    if (v == null || v === '') this.removeAttribute('label');
    else this.setAttribute('label', String(v));
  }

  get color() { return this.getAttribute('color') || ''; }
  set color(v) {
    if (v) this.setAttribute('color', String(v));
    else this.removeAttribute('color');
  }

  get solid() { return this.hasAttribute('solid'); }
  set solid(flag) { this.toggleAttribute('solid', Boolean(flag)); }

  get theme() { return getThemeAttr(this); }
  set theme(val) { setThemeAttr(this, val); }

  /** Texto mostrado: el `label` indicado o "valor/max" por defecto. */
  get text() {
    if (this.hasAttribute('label')) return this.label;
    const v = this.value;
    return v == null ? '—' : `${fmtNum(v)}/${fmtNum(this.max)}`;
  }

  setVisible(visible) { setElementVisible(this, visible); }

  /* ── Internos ── */

  _render() {
    const custom = this.color;
    const rgbArr = scoreColor(this.value, { min: this.min, max: this.max, solid: this.solid });
    this.style.setProperty('--_sc-bg', custom || `rgb(${rgbArr.join(',')})`);
    if (custom) this.style.removeProperty('--_sc-col');
    else this.style.setProperty('--_sc-col', readableTextColor(rgbArr));
    this._el.textContent = this.text;
  }
}

if (!customElements.get(TAG_NAME)) {
  customElements.define(TAG_NAME, QaScore);
}

export function renderScore({
  value = null,
  min = null,
  max = null,
  label = null,
  color = '',
  solid = false,
  size = 'md',
  theme = 'light',
  pill = false,
  id = '',
  title = '',
  className = '',
  part = '',
  dataset = {}
} = {}) {
  const attrs = [];
  if (id) attrs.push(`id="${escapeHtml(id)}"`);
  if (className) attrs.push(`class="${escapeHtml(className)}"`);
  if (part) attrs.push(`part="${escapeHtml(part)}"`);
  if (theme && theme !== 'default') attrs.push(`theme="${escapeHtml(theme)}"`);
  if (size && size !== 'md') attrs.push(`size="${escapeHtml(size)}"`);
  const v = parseNum(value);
  if (v != null) attrs.push(`value="${v}"`);
  const mn = parseNum(min);
  if (mn != null && mn !== 0) attrs.push(`min="${mn}"`);
  const mx = parseNum(max);
  if (mx != null && mx !== 100) attrs.push(`max="${mx}"`);
  if (label != null && label !== '') attrs.push(`label="${escapeHtml(label)}"`);
  if (color) attrs.push(`color="${escapeHtml(color)}"`);
  if (solid) attrs.push('solid');
  if (pill) attrs.push('pill');
  if (title) attrs.push(`title="${escapeHtml(title)}"`);

  for (const [k, val] of Object.entries(dataset || {})) {
    if (val == null) continue;
    const attrName = 'data-' + k.replace(/[A-Z]/g, m => '-' + m.toLowerCase());
    attrs.push(`${attrName}="${escapeHtml(val)}"`);
  }

  return `<qa-score${attrs.length ? ' ' + attrs.join(' ') : ''}></qa-score>`;
}

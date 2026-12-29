// components/badge/badge.js — COMPONENTE NIVEL 0: etiqueta y pill semántica (<qa-badge>).

import {
  escapeHtml,
  iconSvg,
  createStyleManager,
  getThemeAttr,
  setThemeAttr,
  setElementVisible
} from '../common.js';

const TAG_NAME = 'qa-badge';
const CSS_URL = new URL('./badge.css', import.meta.url).href;
const VALID_TONES = new Set(['neutral', 'info', 'ok', 'warn', 'danger']);

export class QaBadge extends HTMLElement {
  static get observedAttributes() {
    return ['tone', 'size', 'theme', 'pill', 'bordered', 'bg', 'color', 'icon'];
  }

  constructor() {
    super();
    const root = this.attachShadow({ mode: 'open' });
    this._styles = createStyleManager(root, CSS_URL);

    const badge = document.createElement('span');
    badge.className = 'qa-badge';
    badge.setAttribute('part', 'badge');
    badge.innerHTML = '<span class="qa-badge-ic" hidden></span><slot></slot>';
    root.append(badge);
    this._badge = badge;
    this._ic = badge.querySelector('.qa-badge-ic');
  }

  connectedCallback() {
    this._styles.setTheme(this.theme);
    this._syncCustomColors();
  }

  attributeChangedCallback(name, oldVal, newVal) {
    if (oldVal === newVal) return;
    if (name === 'theme') return void this._styles.setTheme(newVal);
    if (name === 'icon') {
      this._ic.innerHTML = iconSvg(newVal, 12);
      this._ic.hidden = !this._ic.firstChild;
      return;
    }
    if (name === 'bg' || name === 'color') this._syncCustomColors();
  }

  get tone() {
    const t = this.getAttribute('tone');
    return VALID_TONES.has(t) ? t : 'neutral';
  }
  set tone(val) {
    const next = String(val || '').trim();
    if (VALID_TONES.has(next) && next !== 'neutral') this.setAttribute('tone', next);
    else this.removeAttribute('tone');
  }

  get size() { return this.getAttribute('size') || 'md'; }
  set size(val) {
    if (val && val !== 'md') this.setAttribute('size', val);
    else this.removeAttribute('size');
  }

  get theme() { return getThemeAttr(this); }
  set theme(val) { setThemeAttr(this, val); }

  get pill() { return this.hasAttribute('pill'); }
  set pill(flag) { this.toggleAttribute('pill', Boolean(flag)); }

  get bordered() { return this.hasAttribute('bordered'); }
  set bordered(flag) { this.toggleAttribute('bordered', Boolean(flag)); }

  get bg() { return this.getAttribute('bg') || ''; }
  set bg(val) {
    if (val) this.setAttribute('bg', String(val));
    else this.removeAttribute('bg');
  }

  get color() { return this.getAttribute('color') || ''; }
  set color(val) {
    if (val) this.setAttribute('color', String(val));
    else this.removeAttribute('color');
  }

  setVisible(visible) { setElementVisible(this, visible); }

  _syncCustomColors() {
    const bg = this.getAttribute('bg');
    const col = this.getAttribute('color');
    if (bg) this.style.setProperty('--_bdg-custom-bg', bg);
    else this.style.removeProperty('--_bdg-custom-bg');
    if (col) this.style.setProperty('--_bdg-custom-col', col);
    else this.style.removeProperty('--_bdg-custom-col');
  }
}

if (!customElements.get(TAG_NAME)) {
  customElements.define(TAG_NAME, QaBadge);
}

export function renderBadge({
  label = '',
  tone = 'neutral',
  size = 'md',
  theme = 'light',
  pill = false,
  bordered = false,
  bg = '',
  color = '',
  icon = '',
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
  if (tone && tone !== 'neutral' && VALID_TONES.has(tone)) attrs.push(`tone="${escapeHtml(tone)}"`);
  if (size && size !== 'md') attrs.push(`size="${escapeHtml(size)}"`);
  if (pill) attrs.push('pill');
  if (bordered) attrs.push('bordered');
  if (bg) attrs.push(`bg="${escapeHtml(bg)}"`);
  if (color) attrs.push(`color="${escapeHtml(color)}"`);
  if (icon) attrs.push(`icon="${escapeHtml(icon)}"`);
  if (title) attrs.push(`title="${escapeHtml(title)}"`);

  for (const [k, v] of Object.entries(dataset || {})) {
    if (v == null) continue;
    const attrName = 'data-' + k.replace(/[A-Z]/g, m => '-' + m.toLowerCase());
    attrs.push(`${attrName}="${escapeHtml(v)}"`);
  }

  return `<qa-badge${attrs.length ? ' ' + attrs.join(' ') : ''}>${escapeHtml(label)}</qa-badge>`;
}

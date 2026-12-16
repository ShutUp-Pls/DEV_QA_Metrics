// components/tabs/tabs.js — COMPONENTE NIVEL 0: contenedor de pestañas agnóstico (<qa-tabs>).
// Solo importa de ../common.js. Proyecta paneles del Light DOM marcados con `data-tab`.

import {
  createStyleManager,
  setupFactory,
  getThemeAttr,
  setThemeAttr,
  setElementVisible
} from '../common.js';

const TAG_NAME = 'qa-tabs';
const CSS_URL = new URL('./tabs.css', import.meta.url).href;
const controllers = new WeakMap();

function slotHasContent(slot) {
  return slot.assignedNodes({ flatten: true }).some(
    n => n.nodeType === Node.ELEMENT_NODE || (n.nodeType === Node.TEXT_NODE && n.textContent.trim() !== '')
  );
}

export class QaTabs extends HTMLElement {
  static get observedAttributes() {
    return ['value', 'theme', 'size', 'stable-size', 'full-width', 'flat', 'disabled', 'aria-label'];
  }

  constructor() {
    super();

    this._tabs = [];
    this._value = '';
    this._reflecting = false;

    const root = this.attachShadow({ mode: 'open' });
    this._styles = createStyleManager(root, CSS_URL);

    const shell = document.createElement('div');
    shell.className = 'tabs-shell';
    shell.setAttribute('part', 'shell');
    shell.innerHTML = `
      <div class="tabs-header" part="header">
        <div class="tabs-bar" data-ref="bar" part="tablist" role="tablist"></div>
        <div class="tabs-header-end hidden" data-ref="headerEnd" part="header-end">
          <slot name="header-end"></slot>
        </div>
      </div>
      <div class="tabs-body" data-ref="body" part="body">
        <slot></slot>
      </div>
    `;
    root.append(shell);

    this._bar = shell.querySelector('[data-ref="bar"]');
    this._headerEnd = shell.querySelector('[data-ref="headerEnd"]');
    this._headerEndSlot = shell.querySelector('slot[name="header-end"]');
    this._bodySlot = shell.querySelector('.tabs-body > slot');

    this._bar.addEventListener('click', e => this._onTabClick(e));
    this._bar.addEventListener('keydown', e => this._onKeyDown(e));
    this._bodySlot.addEventListener('slotchange', () => this.refresh());
    this._headerEndSlot.addEventListener('slotchange', () => this._syncHeaderEndVisibility());
  }

  connectedCallback() {
    this._styles.setTheme(this.theme);
    this._syncAriaLabel();
    this._syncHeaderEndVisibility();
    this.refresh();
  }

  attributeChangedCallback(name, oldVal, newVal) {
    if (oldVal === newVal) return;
    if (name === 'theme') return void this._styles.setTheme(newVal);
    if (name === 'aria-label') return void this._syncAriaLabel();
    if (name === 'disabled') return void this._syncButtons();
    if (name === 'value' && !this._reflecting) {
      const next = newVal ?? '';
      if (!this._tabs.length) this._value = next;
      else this.setValue(next, { silent: true });
    }
  }

  /* ── Propiedades reflejadas ── */

  get value() { return this._value; }
  set value(v) { this.setValue(String(v ?? ''), { silent: true }); }

  get theme() { return getThemeAttr(this); }
  set theme(val) { setThemeAttr(this, val); }

  get size() { return this.getAttribute('size') || 'md'; }
  set size(val) {
    if (val && val !== 'md') this.setAttribute('size', val);
    else this.removeAttribute('size');
  }

  get stableSize() { return this.hasAttribute('stable-size'); }
  set stableSize(flag) { this.toggleAttribute('stable-size', Boolean(flag)); }

  get fullWidth() { return this.hasAttribute('full-width'); }
  set fullWidth(flag) { this.toggleAttribute('full-width', Boolean(flag)); }

  get flat() { return this.hasAttribute('flat'); }
  set flat(flag) { this.toggleAttribute('flat', Boolean(flag)); }

  get disabled() { return this.hasAttribute('disabled'); }
  set disabled(flag) {
    this.toggleAttribute('disabled', Boolean(flag));
    this._syncButtons();
  }

  /* ── API pública ── */

  getValue() { return this._value; }

  getTabs() {
    return this._tabs.map(t => ({
      id: t.id,
      label: t.label,
      title: t.title,
      disabled: t.disabled,
      hidden: t.hidden,
      indicator: t.indicator,
      active: t.id === this._value
    }));
  }

  refresh() {
    const elements = this._bodySlot.assignedElements({ flatten: true });
    const seen = new Set();
    const tabs = [];

    for (const el of elements) {
      if (!el.hasAttribute('data-tab')) continue;
      const id = String(el.getAttribute('data-tab') || '').trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);

      el.setAttribute('role', 'tabpanel');
      tabs.push({
        id,
        label: el.getAttribute('data-label') || id,
        title: el.getAttribute('data-title') || '',
        disabled: el.hasAttribute('data-disabled'),
        hidden: el.hasAttribute('data-tab-hidden'),
        indicator: el.getAttribute('data-tab-indicator') || '',
        indicatorTitle: el.getAttribute('data-tab-indicator-title') || '',
        panel: el
      });
    }

    this._tabs = tabs;
    this._resolveActiveValue();
    this._renderButtons();
    this._syncPanels();
    return this;
  }

  setValue(nextId, { silent = false } = {}) {
    const id = String(nextId ?? '').trim();
    if (!this._tabs.length) {
      this._value = id;
      this._reflectValueAttr();
      return false;
    }

    const target = this._tabs.find(t => t.id === id);
    if (!target || target.hidden) return false;
    if (!silent && (this.disabled || target.disabled)) return false;

    const prev = this._value;
    if (id === prev) {
      this._syncButtons();
      this._syncPanels();
      return false;
    }

    this._value = id;
    this._reflectValueAttr();
    this._syncButtons();
    this._syncPanels();

    if (!silent) {
      this._emitChange(id, prev, target.panel);
    }
    return true;
  }

  setTabLabel(id, label) {
    const tab = this._tabs.find(t => t.id === String(id ?? ''));
    if (!tab) return false;
    const text = String(label ?? tab.id);
    tab.label = text;
    tab.panel.setAttribute('data-label', text);
    const btn = this._bar.querySelector(`.tab-btn[data-tab-id="${CSS.escape(tab.id)}"]`);
    if (btn) this._fillButton(btn, tab);
    return true;
  }

  /**
   * Indicador de estado junto a la etiqueta de una pestaña.
   * `state`: '' (sin indicador) | 'idle' | 'run' | 'ok' | 'warn' | 'err'.
   */
  setTabIndicator(id, state = '', title = '') {
    const tab = this._tabs.find(t => t.id === String(id ?? ''));
    if (!tab) return false;
    tab.indicator = String(state || '');
    tab.indicatorTitle = String(title || '');
    if (tab.indicator) tab.panel.setAttribute('data-tab-indicator', tab.indicator);
    else tab.panel.removeAttribute('data-tab-indicator');
    if (tab.indicatorTitle) tab.panel.setAttribute('data-tab-indicator-title', tab.indicatorTitle);
    else tab.panel.removeAttribute('data-tab-indicator-title');
    const btn = this._bar.querySelector(`.tab-btn[data-tab-id="${CSS.escape(tab.id)}"]`);
    if (btn) this._fillButton(btn, tab);
    return true;
  }

  setTabDisabled(id, disabled, { fallback = true, silent = true } = {}) {
    const tab = this._tabs.find(t => t.id === String(id ?? ''));
    if (!tab) return false;
    const flag = Boolean(disabled);
    tab.disabled = flag;
    tab.panel.toggleAttribute('data-disabled', flag);

    if (flag && fallback && this._value === tab.id) {
      const alt = this._findFallbackTab(tab.id);
      if (alt) this.setValue(alt.id, { silent });
    }
    this._syncButtons();
    this._syncPanels();
    return true;
  }

  setTabHidden(id, hidden, { fallback = true, silent = true } = {}) {
    const tab = this._tabs.find(t => t.id === String(id ?? ''));
    if (!tab) return false;
    const flag = Boolean(hidden);
    tab.hidden = flag;
    tab.panel.toggleAttribute('data-tab-hidden', flag);

    if (flag && fallback && this._value === tab.id) {
      const alt = this._findFallbackTab(tab.id);
      if (alt) this.setValue(alt.id, { silent });
      else {
        this._value = '';
        this._reflectValueAttr();
      }
    }
    this._renderButtons();
    this._syncPanels();
    return true;
  }

  setVisible(visible) { setElementVisible(this, visible); }

  /* ── Internos ── */

  _findFallbackTab(excludeId = '') {
    return this._tabs.find(t => t.id !== excludeId && !t.hidden && !t.disabled)
      || this._tabs.find(t => t.id !== excludeId && !t.hidden)
      || null;
  }

  _resolveActiveValue() {
    if (!this._tabs.length) {
      this._value = '';
      this._reflectValueAttr();
      return;
    }

    const candidate = this._value || this.getAttribute('value') || '';
    const match = this._tabs.find(t => t.id === candidate && !t.hidden && !t.disabled);
    if (match) {
      this._value = match.id;
    } else {
      const fallback = this._findFallbackTab('');
      this._value = fallback ? fallback.id : '';
    }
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

  _syncAriaLabel() {
    const lbl = this.getAttribute('aria-label');
    if (lbl) this._bar.setAttribute('aria-label', lbl);
    else this._bar.removeAttribute('aria-label');
  }

  _syncHeaderEndVisibility() {
    this._headerEnd.classList.toggle('hidden', !slotHasContent(this._headerEndSlot));
  }

  _fillButton(btn, tab) {
    btn.textContent = tab.label;
    if (!tab.indicator) return;
    const ind = document.createElement('span');
    ind.className = `tab-ind ${tab.indicator}`;
    ind.setAttribute('part', `indicator indicator-${tab.indicator}`);
    if (tab.indicatorTitle) {
      ind.title = tab.indicatorTitle;
      ind.setAttribute('role', 'img');
      ind.setAttribute('aria-label', tab.indicatorTitle);
    } else {
      ind.setAttribute('aria-hidden', 'true');
    }
    btn.appendChild(ind);
  }

  _renderButtons() {
    this._bar.textContent = '';
    const allDisabled = this.disabled;

    for (const tab of this._tabs) {
      if (tab.hidden) continue;
      const active = tab.id === this._value;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = active ? 'tab-btn active' : 'tab-btn';
      btn.setAttribute('part', active ? 'tab active' : 'tab');
      btn.setAttribute('role', 'tab');
      btn.setAttribute('aria-selected', String(active));
      btn.tabIndex = active ? 0 : -1;
      btn.dataset.tabId = tab.id;
      this._fillButton(btn, tab);
      if (tab.title) btn.title = tab.title;
      btn.disabled = allDisabled || tab.disabled;
      this._bar.appendChild(btn);
    }
  }

  _syncButtons() {
    const allDisabled = this.disabled;
    this._bar.querySelectorAll('.tab-btn').forEach(btn => {
      const tab = this._tabs.find(t => t.id === btn.dataset.tabId);
      const active = btn.dataset.tabId === this._value;
      btn.classList.toggle('active', active);
      btn.setAttribute('part', active ? 'tab active' : 'tab');
      btn.setAttribute('aria-selected', String(active));
      btn.tabIndex = active ? 0 : -1;
      btn.disabled = allDisabled || Boolean(tab?.disabled);
    });
  }

  _syncPanels() {
    for (const tab of this._tabs) {
      const active = !tab.hidden && tab.id === this._value;
      tab.panel.toggleAttribute('data-tab-active', active);
      tab.panel.inert = !active;
      if (active) tab.panel.removeAttribute('aria-hidden');
      else tab.panel.setAttribute('aria-hidden', 'true');
    }
  }

  _emitChange(value, prev, panel) {
    this.dispatchEvent(new CustomEvent('tab-change', {
      bubbles: true,
      composed: true,
      detail: { value, prev, panel }
    }));
  }

  _onTabClick(e) {
    const btn = e.target.closest('.tab-btn');
    if (!btn || btn.disabled || this.disabled) return;
    this.setValue(btn.dataset.tabId);
  }

  _onKeyDown(e) {
    if (this.disabled) return;
    const enabled = [...this._bar.querySelectorAll('.tab-btn:not(:disabled)')];
    if (!enabled.length) return;
    const idx = enabled.findIndex(b => b.dataset.tabId === this._value);
    let nextIdx = -1;

    if (e.key === 'ArrowRight') nextIdx = (idx + 1) % enabled.length;
    else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + enabled.length) % enabled.length;
    else if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = enabled.length - 1;
    else return;

    e.preventDefault();
    const targetBtn = enabled[nextIdx];
    this.setValue(targetBtn.dataset.tabId);
    targetBtn.focus();
  }
}

if (!customElements.get(TAG_NAME)) {
  customElements.define(TAG_NAME, QaTabs);
}

export function createTabs(target = null, {
  value,
  theme,
  size,
  stableSize,
  fullWidth,
  flat,
  disabled,
  ariaLabel,
  onChange = null
} = {}) {
  const el = setupFactory(target, TAG_NAME, {
    'tab-change': onChange ? e => onChange(e.detail) : null
  }, controllers);
  if (!el) return null;

  if (theme !== undefined) el.theme = theme;
  if (size !== undefined) el.size = size;
  if (stableSize !== undefined) el.stableSize = Boolean(stableSize);
  if (fullWidth !== undefined) el.fullWidth = Boolean(fullWidth);
  if (flat !== undefined) el.flat = Boolean(flat);
  if (disabled !== undefined) el.disabled = Boolean(disabled);
  if (ariaLabel !== undefined) {
    if (ariaLabel) el.setAttribute('aria-label', String(ariaLabel));
    else el.removeAttribute('aria-label');
  }
  if (value !== undefined) el.setValue(value, { silent: true });
  return el;
}

// components/checklist/checklist.js — COMPONENTE NIVEL 1: lista seleccionable con buscador,
// acciones rápidas, badges, puntajes y resumen (<qa-checklist>). Hereda <qa-button>, <qa-badge> y <qa-score> (Nivel 0).

import {
  escapeHtml,
  createStyleManager,
  setupFactory,
  getThemeAttr,
  setThemeAttr,
  setElementVisible
} from '../common.js';
import { renderButton } from '../button/button.js';
import { renderBadge } from '../badge/badge.js';
import { renderScore } from '../score/score.js';

const TAG_NAME = 'qa-checklist';
const CSS_URL = new URL('./checklist.css', import.meta.url).href;
const controllers = new WeakMap();

const normalizeItems = (list = []) => (Array.isArray(list) ? list : [])
  .filter(Boolean)
  .map(item => ({
    id: String(item.id ?? ''),
    label: String(item.label ?? item.id ?? ''),
    title: String(item.title ?? item.label ?? item.id ?? ''),
    icon: String(item.icon ?? ''),
    meta: String(item.meta ?? ''),
    strong: Boolean(item.strong),
    searchText: String(item.searchText ?? ''),
    disabled: Boolean(item.disabled),
    score: item.score && typeof item.score === 'object' ? { ...item.score } : null,
    badges: Array.isArray(item.badges)
      ? item.badges.filter(b => b && b.label != null && String(b.label) !== '')
      : []
  }));

const normalizeActions = (list = []) => (Array.isArray(list) ? list : [])
  .filter(Boolean)
  .map(a => ({
    id: String(a.id ?? ''),
    label: String(a.label ?? a.id ?? ''),
    title: String(a.title ?? ''),
    variant: a.variant || '',
    active: Boolean(a.active),
    pressed: a.pressed !== undefined ? Boolean(a.pressed) : null,
    disabled: Boolean(a.disabled)
  }));

export class QaChecklist extends HTMLElement {
  static get observedAttributes() {
    return ['theme', 'search-placeholder', 'empty-text', 'no-match-text', 'aria-label', 'disabled', 'hide-search'];
  }

  constructor() {
    super();

    this._selected = new Set();
    this._state = {
      items: [],
      actions: [],
      query: '',
      summary: '',
      searchPlaceholder: 'Buscar...',
      emptyText: 'Sin elementos.',
      noMatchText: 'No hay elementos que coincidan con la búsqueda.',
      ariaLabel: '',
      hideSearch: false
    };

    const root = this.attachShadow({ mode: 'open' });
    this._styles = createStyleManager(root, CSS_URL);

    const wrap = document.createElement('div');
    wrap.className = 'cl-root';
    wrap.setAttribute('part', 'root');
    wrap.innerHTML = `
      <div class="cl-toolbar" data-ref="toolbar" part="toolbar">
        <input type="text" class="cl-search" data-ref="search" part="search" placeholder="Buscar..." autocomplete="off">
        <div class="cl-actions" data-ref="actions" part="actions"></div>
      </div>
      <div class="cl-list" data-ref="list" part="list"></div>
      <div class="cl-summary hidden" data-ref="summary" part="summary"></div>
    `;
    root.append(wrap);

    const q = ref => wrap.querySelector(`[data-ref="${ref}"]`);
    this._toolbar = q('toolbar');
    this._searchEl = q('search');
    this._actionsEl = q('actions');
    this._listEl = q('list');
    this._summaryEl = q('summary');

    this._bindInternalEvents();
  }

  connectedCallback() {
    this._syncTheme();
    this._syncFromAttributes();
    this._renderToolbar();
    this._renderList({ resetScroll: true });
    this._renderSummary();
  }

  attributeChangedCallback(name, oldVal, newVal) {
    if (oldVal === newVal) return;
    if (name === 'theme') return void this._syncTheme();
    if (name === 'disabled') {
      this._syncDisabled();
      return;
    }
    if (name === 'search-placeholder') {
      this._state.searchPlaceholder = newVal || 'Buscar...';
      this._searchEl.placeholder = this._state.searchPlaceholder;
      return;
    }
    if (name === 'empty-text') {
      this._state.emptyText = newVal || 'Sin elementos.';
      if (this.isConnected && !this._state.items.length) this._renderList();
      return;
    }
    if (name === 'no-match-text') {
      this._state.noMatchText = newVal || 'No hay elementos que coincidan con la búsqueda.';
      if (this.isConnected && this._state.items.length) this._renderList();
      return;
    }
    if (name === 'aria-label') {
      this._state.ariaLabel = newVal || '';
      this._syncAriaLabel();
      return;
    }
    if (name === 'hide-search') {
      this._state.hideSearch = this.hasAttribute('hide-search');
      this._syncToolbarVisibility();
    }
  }

  /* ── Propiedades reflejadas ── */

  get theme() { return getThemeAttr(this); }
  set theme(val) { setThemeAttr(this, val); }

  get disabled() { return this.hasAttribute('disabled'); }
  set disabled(flag) {
    this.toggleAttribute('disabled', Boolean(flag));
    this._syncDisabled();
  }

  get query() { return this._state.query; }
  set query(val) { this.setQuery(val); }

  get selected() { return this.getSelected(); }
  set selected(ids) { this.setSelected(ids); }

  /* ── API pública ── */

  setState(patch = {}) {
    if (!patch || typeof patch !== 'object') return this;
    const st = this._state;
    let needsList = false;
    let resetScroll = false;
    let needsActions = false;
    let selectionChanged = false;

    if ('items' in patch) {
      st.items = normalizeItems(patch.items);
      needsList = true;
    }
    if ('actions' in patch) {
      st.actions = normalizeActions(patch.actions);
      needsActions = true;
    }
    if ('selected' in patch) {
      this._selected = new Set([...(patch.selected || [])].map(String));
      selectionChanged = true;
    }
    if ('query' in patch) {
      const nextQ = String(patch.query ?? '');
      if (nextQ !== st.query) {
        st.query = nextQ;
        needsList = true;
        resetScroll = true;
      }
      if (this._searchEl.value !== st.query) this._searchEl.value = st.query;
    }
    if ('summary' in patch) {
      st.summary = String(patch.summary ?? '');
    }
    if ('searchPlaceholder' in patch) {
      st.searchPlaceholder = String(patch.searchPlaceholder || 'Buscar...');
      this._searchEl.placeholder = st.searchPlaceholder;
    }
    if ('emptyText' in patch) {
      st.emptyText = String(patch.emptyText ?? '');
      if (!st.items.length) needsList = true;
    }
    if ('noMatchText' in patch) {
      st.noMatchText = String(patch.noMatchText ?? '');
      if (st.items.length) needsList = true;
    }
    if ('ariaLabel' in patch) {
      st.ariaLabel = String(patch.ariaLabel ?? '');
      this._syncAriaLabel();
    }
    if ('hideSearch' in patch) {
      st.hideSearch = Boolean(patch.hideSearch);
      this._syncToolbarVisibility();
    }
    if ('disabled' in patch) {
      this.toggleAttribute('disabled', Boolean(patch.disabled));
    }

    if (needsActions) this._renderActions();
    this._syncToolbarVisibility();

    if (needsList) this._renderList({ resetScroll });
    else if (selectionChanged) this._syncSelectionDom();

    if ('summary' in patch) this._renderSummary();
    if ('disabled' in patch) this._syncDisabled();
    return this;
  }

  setItems(items = []) {
    return this.setState({ items });
  }

  setActions(actions = []) {
    return this.setState({ actions });
  }

  setSummary(summary = '') {
    return this.setState({ summary });
  }

  setSelected(ids = []) {
    return this.setState({ selected: ids });
  }

  getSelected() {
    return [...this._selected];
  }

  setQuery(q = '') {
    return this.setState({ query: q });
  }

  getQuery() {
    return this._state.query;
  }

  getVisibleItems() {
    const q = this._state.query.trim().toLowerCase();
    if (!q) return this._state.items;
    return this._state.items.filter(item =>
      `${item.label} ${item.meta} ${item.searchText}`.toLowerCase().includes(q)
    );
  }

  getVisibleIds() {
    return this.getVisibleItems().map(item => item.id);
  }

  focusSearch() {
    if (!this._state.hideSearch && !this.disabled) this._searchEl.focus();
  }

  setVisible(visible) { setElementVisible(this, visible); }

  /* ── Internos ── */

  _syncFromAttributes() {
    const st = this._state;
    if (this.hasAttribute('search-placeholder')) {
      st.searchPlaceholder = this.getAttribute('search-placeholder') || st.searchPlaceholder;
    }
    if (this.hasAttribute('empty-text')) {
      st.emptyText = this.getAttribute('empty-text') || st.emptyText;
    }
    if (this.hasAttribute('no-match-text')) {
      st.noMatchText = this.getAttribute('no-match-text') || st.noMatchText;
    }
    if (this.hasAttribute('aria-label')) {
      st.ariaLabel = this.getAttribute('aria-label') || '';
    }
    if (this.hasAttribute('hide-search')) {
      st.hideSearch = true;
    }
    this._searchEl.placeholder = st.searchPlaceholder;
    this._searchEl.value = st.query;
    this._syncAriaLabel();
  }

  _syncTheme() {
    const t = this.theme;
    this._styles.setTheme(t);
    this._actionsEl.querySelectorAll('qa-button').forEach(b => { b.theme = t; });
    this._listEl.querySelectorAll('qa-badge, qa-score').forEach(b => { b.theme = t; });
  }

  _syncAriaLabel() {
    if (this._state.ariaLabel) {
      this._searchEl.setAttribute('aria-label', this._state.ariaLabel);
    } else {
      this._searchEl.setAttribute('aria-label', this._state.searchPlaceholder || 'Buscar');
    }
  }

  _syncToolbarVisibility() {
    const hideSearch = this._state.hideSearch;
    const hasActions = this._state.actions.length > 0;
    this._searchEl.classList.toggle('hidden', hideSearch);
    this._actionsEl.classList.toggle('hidden', !hasActions);
    this._toolbar.classList.toggle('hidden', hideSearch && !hasActions);
  }

  _syncDisabled() {
    const allDisabled = this.disabled;
    this._searchEl.disabled = allDisabled;
    this._actionsEl.querySelectorAll('qa-button').forEach((btn, idx) => {
      btn.disabled = allDisabled || Boolean(this._state.actions[idx]?.disabled);
    });
    const byId = new Map(this._state.items.map(i => [i.id, i]));
    this._listEl.querySelectorAll('input[data-cl-check]').forEach(chk => {
      const itemDisabled = allDisabled || Boolean(byId.get(chk.value)?.disabled);
      chk.disabled = itemDisabled;
      chk.closest('.cl-item')?.classList.toggle('is-disabled', itemDisabled);
    });
  }

  _renderToolbar() {
    this._searchEl.placeholder = this._state.searchPlaceholder;
    this._searchEl.value = this._state.query;
    this._renderActions();
    this._syncToolbarVisibility();
  }

  _renderActions() {
    const theme = this.theme;
    const allDisabled = this.disabled;
    this._actionsEl.innerHTML = this._state.actions.map(a => renderButton({
      label: a.label,
      variant: a.variant || (a.active ? 'primary' : 'default'),
      size: 'xs',
      theme,
      active: a.active,
      disabled: allDisabled || a.disabled,
      title: a.title,
      ariaPressed: a.pressed != null ? String(a.pressed) : null,
      dataset: { clAction: a.id }
    })).join('');
  }

  _renderList({ resetScroll = false } = {}) {
    const prevScroll = resetScroll ? 0 : this._listEl.scrollTop;
    const allItems = this._state.items;
    const theme = this.theme;
    const allDisabled = this.disabled;

    if (!allItems.length) {
      this._listEl.innerHTML = `<div class="cl-empty">${escapeHtml(this._state.emptyText)}</div>`;
      return;
    }

    const visible = this.getVisibleItems();
    if (!visible.length) {
      this._listEl.innerHTML = `<div class="cl-empty">${escapeHtml(this._state.noMatchText)}</div>`;
      return;
    }

    this._listEl.innerHTML = visible.map(item => {
      const checked = this._selected.has(item.id);
      const isDisabled = allDisabled || item.disabled;
      const iconHtml = item.icon
        ? `<span class="cl-item-icon">${escapeHtml(item.icon)}</span>`
        : '';
      const metaHtml = item.meta
        ? `<span class="cl-item-meta">${escapeHtml(item.meta)}</span>`
        : '';
      const scoreHtml = item.score
        ? renderScore({
            value: item.score.value,
            min: item.score.min,
            max: item.score.max,
            label: item.score.label,
            color: item.score.color || '',
            size: item.score.size || 'sm',
            theme,
            pill: item.score.pill !== false,
            title: item.score.title || ''
          })
        : '';
      const badgesHtml = (item.badges.length || scoreHtml)
        ? `<span class="cl-item-badges">${item.badges.map(b => renderBadge({
            label: String(b.label),
            tone: b.tone || 'neutral',
            size: b.size || 'xs',
            theme,
            pill: b.pill !== false,
            bordered: Boolean(b.bordered),
            bg: b.bg || '',
            color: b.color || '',
            title: b.title || ''
          })).join('')}${scoreHtml}</span>`
        : '';

      return `<label class="cl-item${checked ? ' is-selected' : ''}${isDisabled ? ' is-disabled' : ''}">
        <input type="checkbox" data-cl-check value="${escapeHtml(item.id)}"${checked ? ' checked' : ''}${isDisabled ? ' disabled' : ''}>
        ${iconHtml}
        <span class="cl-item-label${item.strong ? ' is-strong' : ''}" title="${escapeHtml(item.title)}">${escapeHtml(item.label)}</span>
        ${metaHtml}
        ${badgesHtml}
      </label>`;
    }).join('');

    this._listEl.scrollTop = prevScroll;
  }

  _syncSelectionDom() {
    this._listEl.querySelectorAll('input[data-cl-check]').forEach(chk => {
      const checked = this._selected.has(chk.value);
      chk.checked = checked;
      chk.closest('.cl-item')?.classList.toggle('is-selected', checked);
    });
  }

  _renderSummary() {
    const txt = this._state.summary;
    this._summaryEl.textContent = txt;
    this._summaryEl.classList.toggle('hidden', !txt);
  }

  _emit(name, detail = {}) {
    this.dispatchEvent(new CustomEvent(name, { bubbles: true, composed: true, detail }));
  }

  _bindInternalEvents() {
    this._searchEl.addEventListener('input', e => {
      this._state.query = e.target.value;
      this._renderList({ resetScroll: true });
      this._emit('checklist-search', {
        query: this._state.query,
        visibleIds: this.getVisibleIds()
      });
    });

    this._actionsEl.addEventListener('click', e => {
      const btn = e.target.closest('[data-cl-action]');
      if (!btn || btn.disabled || this.disabled) return;
      this._emit('checklist-action', {
        actionId: btn.dataset.clAction,
        visibleIds: this.getVisibleIds(),
        selected: this.getSelected(),
        query: this._state.query
      });
    });

    this._listEl.addEventListener('change', e => {
      const chk = e.target.closest('input[data-cl-check]');
      if (!chk || chk.disabled || this.disabled) return;
      const id = chk.value;
      if (chk.checked) this._selected.add(id);
      else this._selected.delete(id);
      chk.closest('.cl-item')?.classList.toggle('is-selected', chk.checked);
      this._emit('checklist-change', {
        id,
        checked: chk.checked,
        selected: this.getSelected(),
        selectedSet: new Set(this._selected)
      });
    });
  }
}

if (!customElements.get(TAG_NAME)) {
  customElements.define(TAG_NAME, QaChecklist);
}

export function createChecklist(target = null, cfg = {}) {
  const {
    onChange = null,
    onAction = null,
    onSearch = null,
    theme,
    disabled,
    ...initialState
  } = cfg;

  const el = setupFactory(target, TAG_NAME, {
    'checklist-change': onChange ? e => onChange(e.detail) : null,
    'checklist-action': onAction ? e => onAction(e.detail) : null,
    'checklist-search': onSearch ? e => onSearch(e.detail) : null
  }, controllers);
  if (!el) return null;

  if (theme !== undefined) el.theme = theme;
  if (disabled !== undefined) el.disabled = Boolean(disabled);
  if (Object.keys(initialState).length) el.setState(initialState);
  return el;
}

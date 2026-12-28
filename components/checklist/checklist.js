// components/checklist/checklist.js — COMPONENTE NIVEL 1: lista seleccionable con buscador,
// acciones rápidas, badges, puntajes y resumen (<qa-checklist>). Hereda <qa-button>, <qa-badge> y <qa-score> (Nivel 0).
// Con `activatable`, un clic en la fila desde la leyenda hacia la derecha activa el elemento
// (evento checklist-activate) sin marcarlo; solo el check y el espacio a su izquierda lo marcan.
// Un elemento con `numbers` lleva a la derecha uno o varios campos numéricos propios (evento checklist-number).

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

const intOrNull = v => (Number.isInteger(v) ? v : null);

/** Campo numérico de un elemento, identificado por `key`: `value` nulo lo deja vacío y muestra `placeholder`. */
const normalizeNumber = n => (n && typeof n === 'object'
  ? {
      key: String(n.key ?? ''),
      value: intOrNull(n.value),
      min: intOrNull(n.min),
      max: intOrNull(n.max),
      label: String(n.label ?? ''),
      placeholder: String(n.placeholder ?? ''),
      title: String(n.title ?? '')
    }
  : null);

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
    inline: Boolean(item.inline),
    numbers: (Array.isArray(item.numbers) ? item.numbers : []).map(normalizeNumber).filter(Boolean),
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
    return ['theme', 'search-placeholder', 'empty-text', 'no-match-text', 'aria-label', 'disabled', 'hide-search', 'sortable', 'columns', 'activatable'];
  }

  constructor() {
    super();

    this._selected = new Set();
    this._dragId = null;
    this._state = {
      items: [],
      actions: [],
      query: '',
      summary: '',
      activeId: '',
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
    if ((name === 'sortable' || name === 'columns' || name === 'activatable') && this.isConnected) this._renderList();
  }

  /* ── Propiedades reflejadas ── */

  get theme() { return getThemeAttr(this); }
  set theme(val) { setThemeAttr(this, val); }

  get disabled() { return this.hasAttribute('disabled'); }
  set disabled(flag) {
    this.toggleAttribute('disabled', Boolean(flag));
    this._syncDisabled();
  }

  get activatable() { return this.hasAttribute('activatable'); }
  set activatable(flag) { this.toggleAttribute('activatable', Boolean(flag)); }

  get sortable() { return this.hasAttribute('sortable'); }
  set sortable(flag) { this.toggleAttribute('sortable', Boolean(flag)); }

  /** Máximo de elementos por fila al reordenar (1 = solo vertical). */
  get columns() { return Math.max(1, Number(this.getAttribute('columns')) || 1); }
  set columns(n) {
    if (Number(n) > 1) this.setAttribute('columns', String(n));
    else this.removeAttribute('columns');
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
    if ('activeId' in patch) {
      const nextActive = String(patch.activeId ?? '');
      if (nextActive !== st.activeId) {
        st.activeId = nextActive;
        if (!needsList) this._syncActiveDom();
      }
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
      const row = chk.closest('.cl-item');
      row?.classList.toggle('is-disabled', itemDisabled);
      row?.querySelectorAll('input[data-cl-number]').forEach(num => { num.disabled = itemDisabled; });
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
    const drag = this._canSort();
    const activatable = this.activatable;
    const gripTitle = this.columns > 1
      ? 'Arrastra para reordenar; suelta a un lado de otra para ponerlas en columnas'
      : 'Arrastra para reordenar';
    const gripHtml = drag
      ? `<span class="cl-grip" aria-hidden="true" title="${gripTitle}">⠿</span>`
      : '';

    if (!allItems.length) {
      this._listEl.innerHTML = `<div class="cl-empty">${escapeHtml(this._state.emptyText)}</div>`;
      return;
    }

    const visible = this.getVisibleItems();
    if (!visible.length) {
      this._listEl.innerHTML = `<div class="cl-empty">${escapeHtml(this._state.noMatchText)}</div>`;
      return;
    }

    const html = visible.map(item => {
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

      const numbersHtml = item.numbers.length
        ? `<span class="cl-item-numbers">${item.numbers.map(num => `<span class="cl-item-number" title="${escapeHtml(num.title)}">${escapeHtml(num.label)}<input type="number" step="1" data-cl-number="${escapeHtml(item.id)}" data-cl-key="${escapeHtml(num.key)}" value="${num.value ?? ''}"${num.min != null ? ` min="${num.min}"` : ''}${num.max != null ? ` max="${num.max}"` : ''} placeholder="${escapeHtml(num.placeholder)}" aria-label="${escapeHtml(`${item.label}: ${num.title || num.label}`)}"${isDisabled ? ' disabled' : ''}></span>`).join('')}</span>`
        : '';

      const isActive = activatable && item.id === this._state.activeId;
      return `<label class="cl-item${activatable ? ' is-activatable' : ''}${checked ? ' is-selected' : ''}${isActive ? ' is-active' : ''}${isDisabled ? ' is-disabled' : ''}"${drag ? ' draggable="true"' : ''} data-cl-id="${escapeHtml(item.id)}">
        ${gripHtml}<input type="checkbox" data-cl-check value="${escapeHtml(item.id)}"${checked ? ' checked' : ''}${isDisabled ? ' disabled' : ''}>
        ${iconHtml}
        <span class="cl-item-label${item.strong ? ' is-strong' : ''}" title="${escapeHtml(item.title)}">${escapeHtml(item.label)}</span>
        ${metaHtml}
        ${badgesHtml}
        ${numbersHtml}
      </label>`;
    });

    this._listEl.innerHTML = this._toRows(visible).map(row => {
      const cells = row.map(item => html[visible.indexOf(item)]).join('');
      return row.length > 1 ? `<div class="cl-row">${cells}</div>` : cells;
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

  _syncActiveDom() {
    const activeId = this.activatable ? this._state.activeId : '';
    this._listEl.querySelectorAll('.cl-item[data-cl-id]').forEach(el => {
      el.classList.toggle('is-active', Boolean(activeId) && el.dataset.clId === activeId);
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

  /** El arrastre solo está disponible con `sortable`, sin filtro de búsqueda y sin deshabilitar. */
  _canSort() {
    return this.sortable && !this.disabled && !this._state.query.trim();
  }

  /** Agrupa en filas: un elemento `inline` comparte fila con el anterior. */
  _toRows(items) {
    const rows = [];
    for (const item of items) {
      if (this.columns > 1 && item.inline && rows.length) rows[rows.length - 1].push(item);
      else rows.push([item]);
    }
    return rows;
  }

  /** `zone`: 'before' | 'after' (otra fila) o 'left' | 'right' (misma fila). */
  _moveItem(fromId, toId, zone) {
    const moved = this._state.items.find(i => i.id === fromId);
    if (!moved || fromId === toId) return;
    const rows = this._toRows(this._state.items)
      .map(row => row.filter(i => i !== moved))
      .filter(row => row.length);
    const at = rows.findIndex(row => row.some(i => i.id === toId));
    if (at < 0) return;

    const row = rows[at];
    const side = zone === 'left' || zone === 'right';
    if (side && row.length < this.columns) {
      const idx = row.findIndex(i => i.id === toId);
      row.splice(zone === 'right' ? idx + 1 : idx, 0, moved);
    } else {
      rows.splice(zone === 'after' || zone === 'right' ? at + 1 : at, 0, [moved]);
    }

    this._state.items = rows.flatMap(r => r.map((item, i) => Object.assign(item, { inline: i > 0 })));
    this._dragId = null;
    this._renderList();
    this._emit('checklist-reorder', {
      ids: this._state.items.map(i => i.id),
      inline: this._state.items.filter(i => i.inline).map(i => i.id),
      movedId: fromId
    });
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

    // En un elemento activable, todo lo que queda a la derecha del check lo activa sin marcarlo;
    // el check y el espacio a su izquierda (incluido el asa de arrastre) siguen marcando.
    this._listEl.addEventListener('click', e => {
      if (!this.activatable) return;
      const item = e.target.closest?.('.cl-item[data-cl-id]');
      if (!item || e.target.matches?.('input[data-cl-check], input[data-cl-number]')) return;
      const chk = item.querySelector('input[data-cl-check]');
      if (chk && e.clientX <= chk.getBoundingClientRect().right) return;
      e.preventDefault();
      if (this.disabled || item.classList.contains('is-disabled')) return;
      const id = item.dataset.clId;
      this._state.activeId = id;
      this._syncActiveDom();
      this._emit('checklist-activate', { id, selected: this.getSelected() });
    });

    // Campo numérico: avisa mientras se escribe si el valor es válido y, al terminar, lo ajusta a su rango
    const readNumber = (input, commit) => {
      const field = this._state.items.find(i => i.id === input.dataset.clNumber)
        ?.numbers.find(n => n.key === input.dataset.clKey);
      if (!field) return;
      const { min, max } = field;
      let value = input.value.trim() === '' && !input.validity.badInput ? null : Math.round(Number(input.value));
      if (value !== null) {
        const inRange = input.value.trim() !== '' && Number.isFinite(value)
          && value >= (min ?? -Infinity) && value <= (max ?? Infinity);
        if (!inRange) {
          if (!commit) return;
          value = input.value.trim() === '' || !Number.isFinite(value)
            ? field.value
            : Math.min(max ?? Infinity, Math.max(min ?? -Infinity, value));
        }
      }
      if (commit) input.value = value ?? '';
      if (value === field.value) return;
      field.value = value;
      this._emit('checklist-number', { id: input.dataset.clNumber, key: field.key, value });
    };
    this._listEl.addEventListener('input', e => {
      if (e.target.matches?.('input[data-cl-number]')) readNumber(e.target, false);
    });
    // Dentro de una fila arrastrable, el ratón debe poder situar el cursor y seleccionar el número
    this._listEl.addEventListener('focusin', e => {
      if (e.target.matches?.('input[data-cl-number]')) e.target.closest('.cl-item').draggable = false;
    });
    this._listEl.addEventListener('focusout', e => {
      if (e.target.matches?.('input[data-cl-number]')) e.target.closest('.cl-item').draggable = this._canSort();
    });

    this._listEl.addEventListener('change', e => {
      if (e.target.matches?.('input[data-cl-number]')) return void readNumber(e.target, true);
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

    const dropClasses = ['drop-before', 'drop-after', 'drop-left', 'drop-right'];
    const clearDrop = () => {
      this._listEl
        .querySelectorAll('.cl-item')
        .forEach(el => el.classList.remove(...dropClasses));
    };
    const dropTarget = e => {
      const el = e.target.closest?.('.cl-item[data-cl-id]');
      if (!el || !this._dragId || el.dataset.clId === this._dragId) return null;
      const r = el.getBoundingClientRect();
      const rx = (e.clientX - r.left) / r.width;
      const row = el.closest('.cl-row');
      const full = row && row.children.length >= this.columns
        && ![...row.children].some(x => x.dataset.clId === this._dragId);
      if (this.columns > 1 && !full && (rx < 0.25 || rx > 0.75)) {
        return { el, zone: rx < 0.25 ? 'left' : 'right' };
      }
      return { el, zone: e.clientY > r.top + r.height / 2 ? 'after' : 'before' };
    };

    this._listEl.addEventListener('dragstart', e => {
      const el = e.target.closest?.('.cl-item[data-cl-id]');
      if (!el || !this._canSort()) return void e.preventDefault();
      this._dragId = el.dataset.clId;
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', this._dragId);
      el.classList.add('is-dragging');
    });
    this._listEl.addEventListener('dragover', e => {
      const t = dropTarget(e);
      if (!t) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      clearDrop();
      t.el.classList.add(`drop-${t.zone}`);
    });
    this._listEl.addEventListener('drop', e => {
      const t = dropTarget(e);
      if (!t) return;
      e.preventDefault();
      this._moveItem(this._dragId, t.el.dataset.clId, t.zone);
    });
    this._listEl.addEventListener('dragend', () => {
      this._dragId = null;
      clearDrop();
      this._listEl.querySelector('.is-dragging')?.classList.remove('is-dragging');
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
    onReorder = null,
    onActivate = null,
    onNumber = null,
    theme,
    disabled,
    sortable,
    activatable,
    ...initialState
  } = cfg;

  const el = setupFactory(target, TAG_NAME, {
    'checklist-change': onChange ? e => onChange(e.detail) : null,
    'checklist-action': onAction ? e => onAction(e.detail) : null,
    'checklist-search': onSearch ? e => onSearch(e.detail) : null,
    'checklist-reorder': onReorder ? e => onReorder(e.detail) : null,
    'checklist-activate': onActivate ? e => onActivate(e.detail) : null,
    'checklist-number': onNumber ? e => onNumber(e.detail) : null
  }, controllers);
  if (!el) return null;

  if (theme !== undefined) el.theme = theme;
  if (disabled !== undefined) el.disabled = Boolean(disabled);
  if (sortable !== undefined) el.sortable = Boolean(sortable);
  if (activatable !== undefined) el.activatable = Boolean(activatable);
  if (Object.keys(initialState).length) el.setState(initialState);
  return el;
}

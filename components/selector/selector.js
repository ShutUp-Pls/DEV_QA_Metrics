// components/selector/selector.js — COMPONENTE NIVEL 1: selector desplegable con navegación,
// opción de adición, eliminación y puntaje por opción (<qa-selector>). Con `variant="list"` muestra
// la lista siempre abierta bajo su barra de acciones. Hereda <qa-button> y <qa-score> (Nivel 0).

import {
  escapeHtml,
  iconSvg,
  createStyleManager,
  setupFactory,
  getThemeAttr,
  setThemeAttr,
  setElementVisible
} from '../common.js';
import '../button/button.js';
import { renderScore } from '../score/score.js';

const TAG_NAME = 'qa-selector';
const CSS_URL = new URL('./selector.css', import.meta.url).href;
const controllers = new WeakMap();
let uidSeq = 0;

const normalizeScore = s => (s && typeof s === 'object' ? { ...s } : null);

const normalizeOptions = (list = []) => (Array.isArray(list) ? list : []).map(o => ({
  value: String(o?.value ?? ''),
  label: String(o?.label ?? o?.value ?? ''),
  title: String(o?.title ?? ''),
  deletable: Boolean(o?.deletable),
  disabled: Boolean(o?.disabled),
  score: normalizeScore(o?.score)
}));

export class QaSelector extends HTMLElement {
  static get observedAttributes() {
    return [
      'theme', 'size', 'variant', 'disabled', 'full-width', 'aria-label',
      'empty-label', 'allow-add', 'add-label', 'heading',
      'prev-title', 'next-title', 'delete-title',
      'hide-nav', 'hide-delete'
    ];
  }

  constructor() {
    super();

    this._uid = ++uidSeq;
    this._open = false;
    this._state = {
      options: [],
      value: '',
      emptyLabel: 'Sin elementos',
      allowAdd: false,
      addLabel: 'Añadir',
      addValue: '__add__',
      showNav: true,
      showDelete: true,
      prevTitle: 'Anterior',
      nextTitle: 'Siguiente',
      deleteTitle: 'Eliminar seleccionado',
      ariaLabel: 'Seleccionar elemento'
    };

    const root = this.attachShadow({ mode: 'open' });
    this._styles = createStyleManager(root, CSS_URL);

    const wrap = document.createElement('div');
    wrap.className = 'sel-root';
    wrap.setAttribute('part', 'root');
    wrap.innerHTML = `
      <div class="sel-heading" data-ref="heading" part="heading"></div>
      <qa-button data-ref="prev" part="prev" icon="izquierda" disabled></qa-button>
      <div class="sel-combo" data-ref="combo" part="combo">
        <button type="button" class="sel-trigger" data-ref="trigger" part="trigger" aria-haspopup="listbox" aria-expanded="false">
          <span class="sel-trigger-label" data-ref="triggerLabel"></span>
          <span class="sel-trigger-score" data-ref="triggerScore"></span>
          <span class="sel-caret" aria-hidden="true">${iconSvg('abajo', 14)}</span>
        </button>
        <div class="sel-list hidden" data-ref="list" part="list" role="listbox" tabindex="-1"></div>
      </div>
      <qa-button data-ref="next" part="next" icon="derecha" disabled></qa-button>
      <qa-button data-ref="del" part="delete" icon="papelera" disabled></qa-button>
      <qa-button data-ref="add" part="add" icon="mas" hidden></qa-button>
    `;
    root.append(wrap);

    const q = ref => wrap.querySelector(`[data-ref="${ref}"]`);
    this._btnPrev = q('prev');
    this._trigger = q('trigger');
    this._triggerLabel = q('triggerLabel');
    this._triggerScore = q('triggerScore');
    this._list = q('list');
    this._btnNext = q('next');
    this._btnDelete = q('del');
    this._btnAdd = q('add');
    this._heading = q('heading');

    this._list.id = `sel${this._uid}-list`;
    this._trigger.setAttribute('aria-controls', this._list.id);

    this._onDocPointer = e => {
      if (this._open && !e.composedPath().includes(this)) this.closeList();
    };
    this._onViewport = e => {
      if (!this._open) return;
      if (e?.type === 'scroll' && e.composedPath?.().includes(this._list)) return;
      this._positionList();
    };

    this._bindInternalEvents();
  }

  connectedCallback() {
    this._syncTheme();
    this._syncSize();
    this._syncFromAttributes();
    this._syncControls();
  }

  disconnectedCallback() {
    this.closeList();
  }

  attributeChangedCallback(name, oldVal, newVal) {
    if (oldVal === newVal) return;
    if (name === 'theme') return void this._syncTheme();
    if (name === 'size') return void this._syncSize();
    if (name === 'variant') return void this._syncControls();
    if (name === 'disabled') return void this._syncControls();
    if (name === 'aria-label') {
      this._state.ariaLabel = newVal || 'Seleccionar elemento';
      return void this._syncAriaLabel();
    }
    if (name === 'empty-label') {
      this._state.emptyLabel = newVal ?? '';
      return void this._syncControls();
    }
    if (name === 'allow-add') {
      this._state.allowAdd = this.hasAttribute('allow-add');
      return void this._syncControls();
    }
    if (name === 'add-label') {
      this._state.addLabel = newVal || 'Añadir';
      this._syncButtonMeta();
      return void this._syncControls();
    }
    if (name === 'heading') return void (this._heading.textContent = newVal || '');
    if (name === 'prev-title') {
      this._state.prevTitle = newVal || 'Anterior';
      return void this._syncButtonMeta();
    }
    if (name === 'next-title') {
      this._state.nextTitle = newVal || 'Siguiente';
      return void this._syncButtonMeta();
    }
    if (name === 'delete-title') {
      this._state.deleteTitle = newVal || 'Eliminar seleccionado';
      return void this._syncButtonMeta();
    }
    if (name === 'hide-nav') {
      this._state.showNav = !this.hasAttribute('hide-nav');
      return void this._syncControls();
    }
    if (name === 'hide-delete') {
      this._state.showDelete = !this.hasAttribute('hide-delete');
      return void this._syncControls();
    }
  }

  /* ── Propiedades reflejadas ── */

  get theme() { return getThemeAttr(this); }
  set theme(val) { setThemeAttr(this, val); }

  get size() { return this.getAttribute('size') || 'md'; }
  set size(val) {
    if (val && val !== 'md') this.setAttribute('size', val);
    else this.removeAttribute('size');
  }

  get variant() { return this.getAttribute('variant') || 'default'; }
  set variant(val) {
    const next = String(val || '').trim();
    if (next && next !== 'default') this.setAttribute('variant', next);
    else this.removeAttribute('variant');
  }

  get disabled() { return this.hasAttribute('disabled'); }
  set disabled(flag) {
    this.toggleAttribute('disabled', Boolean(flag));
    this._syncControls();
  }

  get fullWidth() { return this.hasAttribute('full-width'); }
  set fullWidth(flag) { this.toggleAttribute('full-width', Boolean(flag)); }

  get value() { return this._state.value; }
  set value(v) { this.setValue(v, { silent: true }); }

  get options() { return this._state.options.map(o => ({ ...o })); }
  set options(list) { this.setOptions(list); }

  get isOpen() { return this._open; }

  /** Variante con la lista siempre visible en lugar del desplegable. */
  get isList() { return this.variant === 'list'; }

  /* ── API pública ── */

  setState(patch = {}) {
    if (!patch || typeof patch !== 'object') return this;
    const st = this._state;

    if ('options' in patch) st.options = normalizeOptions(patch.options);
    if ('emptyLabel' in patch) st.emptyLabel = String(patch.emptyLabel ?? '');
    if ('allowAdd' in patch) st.allowAdd = Boolean(patch.allowAdd);
    if ('addLabel' in patch) st.addLabel = String(patch.addLabel || 'Añadir');
    if ('addValue' in patch) st.addValue = String(patch.addValue || '__add__');
    if ('showNav' in patch) st.showNav = Boolean(patch.showNav);
    if ('showDelete' in patch) st.showDelete = Boolean(patch.showDelete);
    if ('prevTitle' in patch) st.prevTitle = String(patch.prevTitle || '');
    if ('nextTitle' in patch) st.nextTitle = String(patch.nextTitle || '');
    if ('deleteTitle' in patch) st.deleteTitle = String(patch.deleteTitle || '');
    if ('ariaLabel' in patch) st.ariaLabel = String(patch.ariaLabel || '');

    if (!st.options.length) {
      st.value = '';
    } else {
      const candidate = 'value' in patch ? String(patch.value ?? '') : st.value;
      st.value = st.options.some(o => o.value === candidate)
        ? candidate
        : (st.options.find(o => !o.disabled) || st.options[0]).value;
    }

    if ('variant' in patch) this.variant = patch.variant;
    if ('disabled' in patch) this.toggleAttribute('disabled', Boolean(patch.disabled));

    this._syncAriaLabel();
    this._syncButtonMeta();
    this._syncControls();
    return this;
  }

  setOptions(options = [], nextValue = undefined) {
    const patch = { options };
    if (nextValue !== undefined) patch.value = nextValue;
    return this.setState(patch);
  }

  setValue(next, { silent = false } = {}) {
    const val = String(next ?? '');
    const idx = this._state.options.findIndex(o => o.value === val);
    if (idx < 0) return false;
    const opt = this._state.options[idx];
    if (!silent && (this.disabled || opt.disabled)) return false;

    const prev = this._state.value;
    this._state.value = val;
    this._syncControls();

    if (!silent && val !== prev) {
      this._emit('selector-change', {
        value: val,
        prev,
        index: idx,
        option: { ...opt }
      });
    }
    return val !== prev;
  }

  updateOption(value, patch = {}) {
    const val = String(value ?? '');
    const idx = this._state.options.findIndex(o => o.value === val);
    if (idx < 0) return false;

    const opt = this._state.options[idx];
    if ('label' in patch) opt.label = String(patch.label ?? '');
    if ('title' in patch) opt.title = String(patch.title ?? '');
    if ('deletable' in patch) opt.deletable = Boolean(patch.deletable);
    if ('disabled' in patch) opt.disabled = Boolean(patch.disabled);
    if ('score' in patch) opt.score = normalizeScore(patch.score);
    this._syncControls();
    return true;
  }

  move(delta) {
    if (this.disabled) return false;
    const nav = this._navigableIndices();
    if (!nav.length) return false;
    const curIdx = this.getSelectedIndex();
    const pos = nav.indexOf(curIdx);
    const nextPos = pos + (delta < 0 ? -1 : 1);
    if (pos < 0 || nextPos < 0 || nextPos >= nav.length) return false;
    return this.setValue(this._state.options[nav[nextPos]].value);
  }

  getSelectedIndex() {
    return this._state.options.findIndex(o => o.value === this._state.value);
  }

  getSelectedOption() {
    const idx = this.getSelectedIndex();
    return idx >= 0 ? { ...this._state.options[idx] } : null;
  }

  openList() {
    if (this._open || this.isList || this._trigger.disabled) return;
    this._open = true;
    this._renderList();
    this._list.classList.remove('hidden');
    this._trigger.setAttribute('aria-expanded', 'true');
    this._positionList();
    this._activateSelected();
    this._list.focus({ preventScroll: true });
    document.addEventListener('pointerdown', this._onDocPointer, true);
    window.addEventListener('resize', this._onViewport);
    window.addEventListener('scroll', this._onViewport, true);
  }

  closeList({ focusTrigger = false } = {}) {
    if (!this._open) return;
    this._open = false;
    this._list.classList.add('hidden');
    this._list.removeAttribute('aria-activedescendant');
    this._trigger.setAttribute('aria-expanded', 'false');
    document.removeEventListener('pointerdown', this._onDocPointer, true);
    window.removeEventListener('resize', this._onViewport);
    window.removeEventListener('scroll', this._onViewport, true);
    if (focusTrigger) this._trigger.focus();
  }

  focus(options) { this._trigger.focus(options); }
  setVisible(visible) { setElementVisible(this, visible); }

  /* ── Internos ── */

  _onDestroy() {
    this.closeList();
  }

  _navigableIndices() {
    const out = [];
    this._state.options.forEach((o, i) => {
      if (!o.disabled) out.push(i);
    });
    return out;
  }

  _syncFromAttributes() {
    const st = this._state;
    if (this.hasAttribute('aria-label')) st.ariaLabel = this.getAttribute('aria-label') || st.ariaLabel;
    if (this.hasAttribute('empty-label')) st.emptyLabel = this.getAttribute('empty-label') ?? '';
    if (this.hasAttribute('allow-add')) st.allowAdd = true;
    if (this.hasAttribute('add-label')) st.addLabel = this.getAttribute('add-label') || st.addLabel;
    if (this.hasAttribute('prev-title')) st.prevTitle = this.getAttribute('prev-title') || '';
    if (this.hasAttribute('next-title')) st.nextTitle = this.getAttribute('next-title') || '';
    if (this.hasAttribute('delete-title')) st.deleteTitle = this.getAttribute('delete-title') || '';
    if (this.hasAttribute('hide-nav')) st.showNav = false;
    if (this.hasAttribute('hide-delete')) st.showDelete = false;
    this._syncAriaLabel();
    this._syncButtonMeta();
  }

  _syncTheme() {
    const t = this.theme;
    this._styles.setTheme(t);
    this._btnPrev.theme = t;
    this._btnNext.theme = t;
    this._btnDelete.theme = t;
    this._btnAdd.theme = t;
    this.shadowRoot.querySelectorAll('qa-score').forEach(s => { s.theme = t; });
  }

  _syncSize() {
    const s = this.size;
    this._btnPrev.size = s;
    this._btnNext.size = s;
    this._btnDelete.size = s;
    this._btnAdd.size = s;
  }

  _syncAriaLabel() {
    const lbl = this._state.ariaLabel;
    for (const el of [this._trigger, this._list]) {
      if (lbl) el.setAttribute('aria-label', lbl);
      else el.removeAttribute('aria-label');
    }
  }

  _syncButtonMeta() {
    const st = this._state;
    const syncBtn = (btn, title) => {
      btn.title = title;
      if (title) btn.setAttribute('aria-label', title);
      else btn.removeAttribute('aria-label');
    };
    syncBtn(this._btnPrev, st.prevTitle);
    syncBtn(this._btnNext, st.nextTitle);
    syncBtn(this._btnDelete, st.deleteTitle);
    syncBtn(this._btnAdd, st.addLabel);
  }

  _scoreHtml(score) {
    return renderScore({
      value: score.value,
      min: score.min,
      max: score.max,
      label: score.label,
      color: score.color || '',
      size: score.size || 'xs',
      theme: this.theme,
      pill: score.pill !== false,
      title: score.title || '',
      className: 'sel-score'
    });
  }

  _renderList() {
    const st = this._state;
    const parts = [];

    if (!st.options.length) {
      parts.push(`<div class="sel-empty">${escapeHtml(st.emptyLabel || 'Sin elementos')}</div>`);
    }

    st.options.forEach((opt, i) => {
      const selected = opt.value === st.value;
      const cls = ['sel-opt', selected ? 'is-selected' : '', opt.disabled ? 'is-disabled' : ''].filter(Boolean).join(' ');
      parts.push(
        `<div class="${cls}" role="option" id="${this._list.id}-o${i}" data-sel-idx="${i}" aria-selected="${selected}"` +
        `${opt.disabled ? ' aria-disabled="true"' : ''}${opt.title ? ` title="${escapeHtml(opt.title)}"` : ''}>` +
          `<span class="sel-opt-label">${escapeHtml(opt.label)}</span>` +
          (opt.score ? this._scoreHtml(opt.score) : '') +
        `</div>`
      );
    });

    if (st.allowAdd && !this.isList) {
      parts.push(
        `<div class="sel-opt sel-opt-add" role="option" id="${this._list.id}-add" data-sel-idx="add" aria-selected="false">` +
          `${iconSvg('mas', 14)}<span class="sel-opt-label">${escapeHtml(st.addLabel)}</span>` +
        `</div>`
      );
    }

    this._list.innerHTML = parts.join('');
  }

  _refreshList() {
    if (this.isList) return void this._refreshFixedList();
    if (!this._open) return;
    const prevScroll = this._list.scrollTop;
    this._renderList();
    this._positionList();
    this._list.scrollTop = prevScroll;
    this._activateSelected();
  }

  /** Lista siempre visible: conserva el desplazamiento y solo se mueve si la selección quedó fuera de la vista. */
  _refreshFixedList() {
    const list = this._list;
    const prevScroll = list.scrollTop;
    this._renderList();
    list.scrollTop = prevScroll;
    list.classList.toggle('is-disabled', this.disabled);
    if (this._shownValue === this._state.value) {
      list.querySelector('.sel-opt.is-selected')?.classList.add('is-active');
      return;
    }
    this._shownValue = this._state.value;
    this._activateSelected();
  }

  _navItems() {
    return [...this._list.querySelectorAll('.sel-opt:not(.is-disabled)')];
  }

  _activateSelected() {
    const items = this._navItems();
    this._setActive(items.find(el => el.classList.contains('is-selected')) || items[0] || null);
  }

  _setActive(el) {
    this._list.querySelectorAll('.sel-opt.is-active').forEach(x => x.classList.remove('is-active'));
    if (!el) {
      this._list.removeAttribute('aria-activedescendant');
      return;
    }
    el.classList.add('is-active');
    this._list.setAttribute('aria-activedescendant', el.id);
    const top = el.offsetTop;
    const bottom = top + el.offsetHeight;
    if (top < this._list.scrollTop) this._list.scrollTop = top;
    else if (bottom > this._list.scrollTop + this._list.clientHeight) {
      this._list.scrollTop = bottom - this._list.clientHeight;
    }
  }

  _positionList() {
    const list = this._list;
    const r = this._trigger.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const pad = 8;
    const prevScroll = list.scrollTop;

    list.style.minWidth = `${Math.round(r.width)}px`;
    list.style.maxWidth = `${Math.max(Math.round(r.width), Math.min(560, vw - pad * 2))}px`;
    list.style.maxHeight = 'none';
    const natural = list.scrollHeight + 2;

    const spaceBelow = vh - r.bottom - pad;
    const spaceAbove = r.top - pad;
    const below = spaceBelow >= Math.min(natural, 240) || spaceBelow >= spaceAbove;
    const maxH = Math.max(120, Math.min(360, below ? spaceBelow : spaceAbove));
    list.style.maxHeight = `${maxH}px`;

    const h = Math.min(natural, maxH);
    const top = below ? r.bottom + 4 : Math.max(pad, r.top - 4 - h);
    const left = Math.max(pad, Math.min(r.left, vw - list.offsetWidth - pad));
    list.style.top = `${Math.round(top)}px`;
    list.style.left = `${Math.round(left)}px`;
    list.scrollTop = prevScroll;
  }

  _pick(el) {
    if (!el || el.classList.contains('is-disabled')) return;
    const idx = el.dataset.selIdx;
    if (this.isList && this.disabled) return;
    this.closeList({ focusTrigger: true });
    if (idx === 'add') {
      this._emit('selector-add', {
        currentValue: this._state.value,
        currentOption: this.getSelectedOption()
      });
      return;
    }
    const opt = this._state.options[Number(idx)];
    if (opt) this.setValue(opt.value);
  }

  _syncControls() {
    const st = this._state;
    const isDisabled = this.disabled;
    const curIdx = this.getSelectedIndex();
    const curOpt = curIdx >= 0 ? st.options[curIdx] : null;
    const nav = this._navigableIndices();
    const navPos = nav.indexOf(curIdx);

    this._triggerLabel.textContent = curOpt ? curOpt.label : (st.emptyLabel || 'Sin elementos');
    this._triggerLabel.classList.toggle('is-placeholder', !curOpt);
    this._triggerScore.innerHTML = curOpt?.score ? this._scoreHtml(curOpt.score) : '';
    this._trigger.title = curOpt?.title || curOpt?.label || '';
    this._trigger.disabled = isDisabled || (!st.options.length && !st.allowAdd);
    const isList = this.isList;
    this._list.classList.toggle('hidden', !isList && !this._open);
    this._list.tabIndex = isList ? 0 : -1;
    if (this._trigger.disabled) this.closeList();
    if (isList || !this._trigger.disabled) this._refreshList();

    const isPlain = this.variant === 'plain';
    const showNav = !isPlain && st.showNav;
    const showDelete = !isPlain && st.showDelete;

    this._btnPrev.setVisible(showNav);
    this._btnNext.setVisible(showNav);
    this._btnDelete.setVisible(showDelete);
    this._btnAdd.setVisible(isList && st.allowAdd);
    this._btnAdd.disabled = isDisabled;

    this._btnPrev.disabled = isDisabled || !nav.length || navPos <= 0;
    this._btnNext.disabled = isDisabled || !nav.length || navPos < 0 || navPos >= nav.length - 1;
    this._btnDelete.disabled = isDisabled || !curOpt || !curOpt.deletable;
  }

  _emit(name, detail = {}) {
    this.dispatchEvent(new CustomEvent(name, { bubbles: true, composed: true, detail }));
  }

  _bindInternalEvents() {
    this._trigger.addEventListener('click', () => {
      if (this._open) this.closeList();
      else this.openList();
    });

    this._trigger.addEventListener('keydown', e => {
      if (['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(e.key)) {
        e.preventDefault();
        this.openList();
      }
    });

    this._list.addEventListener('click', e => {
      const el = e.target.closest('.sel-opt');
      if (el) this._pick(el);
    });

    this._list.addEventListener('pointermove', e => {
      const el = e.target.closest('.sel-opt:not(.is-disabled)');
      if (el && !el.classList.contains('is-active')) this._setActive(el);
    });

    this._list.addEventListener('keydown', e => {
      const items = this._navItems();
      const cur = items.indexOf(this._list.querySelector('.sel-opt.is-active'));
      let next = -1;
      switch (e.key) {
        case 'ArrowDown': next = Math.min(items.length - 1, cur + 1); break;
        case 'ArrowUp': next = Math.max(0, cur - 1); break;
        case 'Home': next = 0; break;
        case 'End': next = items.length - 1; break;
        case 'Enter':
        case ' ':
          e.preventDefault();
          this._pick(items[cur]);
          return;
        case 'Escape':
          e.preventDefault();
          this.closeList({ focusTrigger: true });
          return;
        case 'Tab':
          this.closeList();
          return;
        default:
          return;
      }
      e.preventDefault();
      if (items[next]) this._setActive(items[next]);
    });

    this._btnAdd.addEventListener('click', () => this._emit('selector-add', {
      currentValue: this._state.value,
      currentOption: this.getSelectedOption()
    }));
    this._btnPrev.addEventListener('click', () => this.move(-1));
    this._btnNext.addEventListener('click', () => this.move(1));
    this._btnDelete.addEventListener('click', () => {
      if (this.disabled) return;
      const idx = this.getSelectedIndex();
      const opt = idx >= 0 ? this._state.options[idx] : null;
      if (!opt || !opt.deletable) return;
      this._emit('selector-delete', {
        value: opt.value,
        index: idx,
        option: { ...opt }
      });
    });
  }
}

if (!customElements.get(TAG_NAME)) {
  customElements.define(TAG_NAME, QaSelector);
}

export function createSelector(target = null, cfg = {}) {
  const {
    onChange = null,
    onAdd = null,
    onDelete = null,
    theme,
    size,
    variant,
    disabled,
    fullWidth,
    ...initialState
  } = cfg;

  const el = setupFactory(target, TAG_NAME, {
    'selector-change': onChange ? e => onChange(e.detail) : null,
    'selector-add': onAdd ? e => onAdd(e.detail) : null,
    'selector-delete': onDelete ? e => onDelete(e.detail) : null
  }, controllers);
  if (!el) return null;

  if (theme !== undefined) el.theme = theme;
  if (size !== undefined) el.size = size;
  if (variant !== undefined) el.variant = variant;
  if (disabled !== undefined) el.disabled = Boolean(disabled);
  if (fullWidth !== undefined) el.fullWidth = Boolean(fullWidth);
  if (Object.keys(initialState).length) el.setState(initialState);
  return el;
}

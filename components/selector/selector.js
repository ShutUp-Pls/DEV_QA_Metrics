// components/selector/selector.js — COMPONENTE NIVEL 1: selector con navegación,
// opción de adición y eliminación (<qa-selector>). Hereda <qa-button> (Nivel 0).

import {
  createStyleManager,
  setupFactory,
  getThemeAttr,
  setThemeAttr,
  setElementVisible
} from '../common.js';
import '../button/button.js';

const TAG_NAME = 'qa-selector';
const CSS_URL = new URL('./selector.css', import.meta.url).href;
const controllers = new WeakMap();

const normalizeOptions = (list = []) => (Array.isArray(list) ? list : []).map(o => ({
  value: String(o?.value ?? ''),
  label: String(o?.label ?? o?.value ?? ''),
  title: String(o?.title ?? ''),
  deletable: Boolean(o?.deletable),
  disabled: Boolean(o?.disabled),
  bg: String(o?.bg ?? ''),
  color: String(o?.color ?? '')
}));

const applyOptionStyle = (el, opt) => {
  el.style.backgroundColor = opt.bg || '';
  el.style.color = opt.color || '';
};

export class QaSelector extends HTMLElement {
  static get observedAttributes() {
    return [
      'theme', 'size', 'variant', 'disabled', 'full-width', 'aria-label',
      'empty-label', 'allow-add', 'add-label',
      'prev-label', 'next-label', 'delete-label',
      'prev-title', 'next-title', 'delete-title',
      'hide-nav', 'hide-delete'
    ];
  }

  constructor() {
    super();

    this._state = {
      options: [],
      value: '',
      emptyLabel: '— Sin elementos —',
      allowAdd: false,
      addLabel: '➕ Añadir...',
      addValue: '__add__',
      showNav: true,
      showDelete: true,
      prevLabel: '◀',
      nextLabel: '▶',
      deleteLabel: '🗑️',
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
      <qa-button data-ref="prev" part="prev" disabled>◀</qa-button>
      <select class="sel-select" data-ref="select" part="select"></select>
      <qa-button data-ref="next" part="next" disabled>▶</qa-button>
      <qa-button data-ref="del" part="delete" variant="danger" disabled>🗑️</qa-button>
    `;
    root.append(wrap);

    const q = ref => wrap.querySelector(`[data-ref="${ref}"]`);
    this._btnPrev = q('prev');
    this._select = q('select');
    this._btnNext = q('next');
    this._btnDelete = q('del');

    this._bindInternalEvents();
  }

  connectedCallback() {
    this._syncTheme();
    this._syncSize();
    this._syncFromAttributes();
    this._renderOptions();
    this._syncControls();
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
      this._renderOptions();
      return void this._syncControls();
    }
    if (name === 'allow-add') {
      this._state.allowAdd = this.hasAttribute('allow-add');
      this._renderOptions();
      return void this._syncControls();
    }
    if (name === 'add-label') {
      this._state.addLabel = newVal || '➕ Añadir...';
      this._renderOptions();
      return void this._syncControls();
    }
    if (name === 'prev-label') {
      this._state.prevLabel = newVal || '◀';
      return void this._syncButtonMeta();
    }
    if (name === 'next-label') {
      this._state.nextLabel = newVal || '▶';
      return void this._syncButtonMeta();
    }
    if (name === 'delete-label') {
      this._state.deleteLabel = newVal || '🗑️';
      return void this._syncButtonMeta();
    }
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

  /* ── API pública ── */

  setState(patch = {}) {
    if (!patch || typeof patch !== 'object') return this;
    const st = this._state;
    let needsRender = false;

    if ('options' in patch) {
      st.options = normalizeOptions(patch.options);
      needsRender = true;
    }
    if ('emptyLabel' in patch) { st.emptyLabel = String(patch.emptyLabel ?? ''); needsRender = true; }
    if ('allowAdd' in patch) { st.allowAdd = Boolean(patch.allowAdd); needsRender = true; }
    if ('addLabel' in patch) { st.addLabel = String(patch.addLabel || '➕ Añadir...'); needsRender = true; }
    if ('addValue' in patch) { st.addValue = String(patch.addValue || '__add__'); needsRender = true; }
    if ('showNav' in patch) st.showNav = Boolean(patch.showNav);
    if ('showDelete' in patch) st.showDelete = Boolean(patch.showDelete);
    if ('prevLabel' in patch) st.prevLabel = String(patch.prevLabel || '◀');
    if ('nextLabel' in patch) st.nextLabel = String(patch.nextLabel || '▶');
    if ('deleteLabel' in patch) st.deleteLabel = String(patch.deleteLabel || '🗑️');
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

    if ('variant' in patch) {
      this.variant = patch.variant;
    }
    if ('disabled' in patch) {
      this.toggleAttribute('disabled', Boolean(patch.disabled));
    }

    if (needsRender) this._renderOptions();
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
    if ('bg' in patch) opt.bg = String(patch.bg ?? '');
    if ('color' in patch) opt.color = String(patch.color ?? '');

    const optEl = this._select.options[idx];
    if (optEl && optEl.value === val) {
      optEl.textContent = opt.label;
      optEl.disabled = opt.disabled;
      applyOptionStyle(optEl, opt);
    }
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

  focus(options) { this._select.focus(options); }
  setVisible(visible) { setElementVisible(this, visible); }

  /* ── Internos ── */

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
    if (this.hasAttribute('prev-label')) st.prevLabel = this.getAttribute('prev-label') || st.prevLabel;
    if (this.hasAttribute('next-label')) st.nextLabel = this.getAttribute('next-label') || st.nextLabel;
    if (this.hasAttribute('delete-label')) st.deleteLabel = this.getAttribute('delete-label') || st.deleteLabel;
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
  }

  _syncSize() {
    const s = this.size;
    this._btnPrev.size = s;
    this._btnNext.size = s;
    this._btnDelete.size = s;
  }

  _syncAriaLabel() {
    if (this._state.ariaLabel) this._select.setAttribute('aria-label', this._state.ariaLabel);
    else this._select.removeAttribute('aria-label');
  }

  _syncButtonMeta() {
    const st = this._state;
    const syncBtn = (btn, label, title) => {
      btn.textContent = label;
      btn.title = title;
      if (title) btn.setAttribute('aria-label', title);
      else btn.removeAttribute('aria-label');
    };
    syncBtn(this._btnPrev, st.prevLabel, st.prevTitle);
    syncBtn(this._btnNext, st.nextLabel, st.nextTitle);
    syncBtn(this._btnDelete, st.deleteLabel, st.deleteTitle);
  }

  _renderOptions() {
    const st = this._state;
    this._select.textContent = '';

    if (!st.options.length) {
      if (st.emptyLabel || st.allowAdd) {
        const emptyOpt = document.createElement('option');
        emptyOpt.value = '';
        emptyOpt.textContent = st.emptyLabel || '— Sin elementos —';
        this._select.appendChild(emptyOpt);
      }
    } else {
      for (const opt of st.options) {
        const el = document.createElement('option');
        el.value = opt.value;
        el.textContent = opt.label;
        el.disabled = opt.disabled;
        applyOptionStyle(el, opt);
        this._select.appendChild(el);
      }
    }

    if (st.allowAdd) {
      const addOpt = document.createElement('option');
      addOpt.value = st.addValue;
      addOpt.textContent = st.addLabel;
      this._select.appendChild(addOpt);
    }
  }

  _syncControls() {
    const st = this._state;
    const isDisabled = this.disabled;
    const curIdx = this.getSelectedIndex();
    const curOpt = curIdx >= 0 ? st.options[curIdx] : null;
    const nav = this._navigableIndices();
    const navPos = nav.indexOf(curIdx);

    this._select.value = curOpt ? curOpt.value : '';
    this._select.title = curOpt?.title || curOpt?.label || '';
    this._select.disabled = isDisabled || (!st.options.length && !st.allowAdd);

    const isPlain = this.variant === 'plain';
    const showNav = !isPlain && st.showNav;
    const showDelete = !isPlain && st.showDelete;

    this._btnPrev.setVisible(showNav);
    this._btnNext.setVisible(showNav);
    this._btnDelete.setVisible(showDelete);

    this._btnPrev.disabled = isDisabled || !nav.length || navPos <= 0;
    this._btnNext.disabled = isDisabled || !nav.length || navPos < 0 || navPos >= nav.length - 1;
    this._btnDelete.disabled = isDisabled || !curOpt || !curOpt.deletable;
  }

  _emit(name, detail = {}) {
    this.dispatchEvent(new CustomEvent(name, { bubbles: true, composed: true, detail }));
  }

  _bindInternalEvents() {
    this._select.addEventListener('change', () => {
      const chosen = this._select.value;
      if (this._state.allowAdd && chosen === this._state.addValue) {
        this._select.value = this._state.value || '';
        this._emit('selector-add', {
          currentValue: this._state.value,
          currentOption: this.getSelectedOption()
        });
        return;
      }
      if (!chosen && !this._state.options.length) return;
      this.setValue(chosen);
    });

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

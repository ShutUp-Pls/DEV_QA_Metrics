// components/sheet/sheet.js — COMPONENTE NIVEL 2: ficha estructurada y editable (<qa-sheet>).
// Hereda <qa-button> (Nivel 0) y <qa-table> (Nivel 1). 100% agnóstico del estado de la app.

import {
  escapeHtml,
  createStyleManager,
  setupFactory,
  getThemeAttr,
  setThemeAttr,
  setElementVisible
} from '../common.js';
import { renderButton } from '../button/button.js';
import { createSectionedTable } from '../table/table.js';

const TAG_NAME = 'qa-sheet';
const CSS_URL = new URL('./sheet.css', import.meta.url).href;
const controllers = new WeakMap();

export class QaSheet extends HTMLElement {
  static get observedAttributes() {
    return ['theme', 'empty-text'];
  }

  constructor() {
    super();

    this._data = {
      hasData: false,
      emptyText: 'Sin datos para mostrar.',
      fields: [],
      notices: [],
      tableSection: null,
      note: null
    };
    this._editingField = null;
    this._editingNote = false;
    this._ctxRowId = null;
    this._lastOpenEvt = null;
    this._tableCtrl = null;
    this._tableCollapseState = { sections: {}, inactive: {} };
    this._callbacks = {
      onFieldSave: null,
      onFieldToggle: null,
      onNoteSave: null,
      onNoteToggle: null,
      onTableToggle: null,
      onTableAction: null,
      onTableEditSave: null,
      onTableEditCancel: null,
      onTableSectionToggle: null,
      onTableInactiveToggle: null
    };

    const root = this.attachShadow({ mode: 'open' });
    this._styles = createStyleManager(root, CSS_URL);

    const scroll = document.createElement('div');
    scroll.className = 'sh-scroll';
    scroll.setAttribute('part', 'scroll');

    const ctxMenu = document.createElement('div');
    ctxMenu.className = 'sh-ctx-menu hidden';
    ctxMenu.setAttribute('role', 'menu');
    ctxMenu.setAttribute('part', 'context-menu');

    root.append(scroll, ctxMenu);
    this._scroll = scroll;
    this._ctxMenu = ctxMenu;

    this._onDocClick = e => {
      if (!this._ctxRowId || e === this._lastOpenEvt) return;
      const path = e.composedPath ? e.composedPath() : [];
      if (path.includes(this._ctxMenu)) return;
      this.closeMenu();
    };
    this._onDocKeyDown = e => {
      if (e.key === 'Escape' && this._ctxRowId) this.closeMenu();
    };
    this._onWinResize = () => this.closeMenu();

    this._bindInternalEvents();
  }

  connectedCallback() {
    this._styles.setTheme(this.theme);
    if (this.hasAttribute('empty-text') && !this._data.emptyText) {
      this._data.emptyText = this.getAttribute('empty-text') || '';
    }
    document.addEventListener('click', this._onDocClick);
    document.addEventListener('keydown', this._onDocKeyDown);
    window.addEventListener('resize', this._onWinResize);
    this._render();
  }

  disconnectedCallback() {
    this.closeMenu();
    this._destroyTable();
    document.removeEventListener('click', this._onDocClick);
    document.removeEventListener('keydown', this._onDocKeyDown);
    window.removeEventListener('resize', this._onWinResize);
  }

  attributeChangedCallback(name, oldVal, newVal) {
    if (oldVal === newVal) return;
    if (name === 'theme') return void this._syncTheme();
    if (name === 'empty-text') {
      this._data.emptyText = newVal || '';
      if (!this._data.hasData) this._render();
    }
  }

  /* ── Propiedades reflejadas ── */

  get theme() { return getThemeAttr(this); }
  set theme(val) { setThemeAttr(this, val); }

  /* ── API pública ── */

  configure(cfg = {}) {
    if (cfg.theme !== undefined) this.theme = cfg.theme;

    for (const k of Object.keys(this._callbacks)) {
      if (cfg[k] !== undefined) this._callbacks[k] = cfg[k];
    }

    const dataPatch = {};
    for (const k of ['hasData', 'emptyText', 'fields', 'notices', 'tableSection', 'note']) {
      if (cfg[k] !== undefined) dataPatch[k] = cfg[k];
    }
    if (Object.keys(dataPatch).length) {
      this.setData(dataPatch, { resetEditors: Boolean(cfg.resetEditors) });
    }
    return this;
  }

  setData(patch = {}, { resetEditors = false, resetTable = false } = {}) {
    this._data = {
      ...this._data,
      ...patch
    };
    if (resetTable || (resetEditors && patch.hasData === false)) {
      this.resetTableState();
    }
    if (resetEditors) {
      this._editingField = null;
      this._editingNote = false;
      this.closeMenu();
    } else if (this._editingField && !this._data.fields?.some(f => f.id === this._editingField)) {
      this._editingField = null;
    }
    this._render();
    return this;
  }

  resetTableState() {
    this._tableCollapseState = { sections: {}, inactive: {} };
  }

  closeEditors({ rerender = true, resetTable = false } = {}) {
    const hadOpen = Boolean(this._editingField || this._editingNote);
    this._editingField = null;
    this._editingNote = false;
    if (resetTable) this.resetTableState();
    this.closeMenu();
    if (hadOpen && rerender) this._render();
  }

  closeInlineEditors({ rerender = false } = {}) {
    const hadOpen = Boolean(this._editingField || this._editingNote);
    this._editingField = null;
    this._editingNote = false;
    if (hadOpen && rerender) this._render();
  }

  closeMenu() {
    if (!this._ctxRowId && this._ctxMenu.classList.contains('hidden')) return;
    this._ctxRowId = null;
    this._ctxMenu.classList.add('hidden');
    this._tableCtrl?.setSelectedRow(null);
  }

  getScrollTop() { return this._scroll.scrollTop || 0; }
  setScrollTop(top) { this._scroll.scrollTop = Math.max(0, Number(top) || 0); }

  hasActiveTableEditor() { return Boolean(this._tableCtrl?.hasActiveEditor()); }
  getTableEditorValue() { return this._tableCtrl?.getActiveEditorValue() ?? ''; }
  focusTableEditor() { this._tableCtrl?.focusActiveEditor(); }
  setTableEditorBusy(busy) { this._tableCtrl?.setEditorBusy(busy); }
  setTableSelectedRow(rowId) { this._tableCtrl?.setSelectedRow(rowId); }

  setVisible(visible) { setElementVisible(this, visible); }

  /* ── Internos ── */

  _onDestroy() {
    this.closeMenu();
    this._destroyTable();
  }

  _destroyTable() {
    if (this._tableCtrl) {
      this._tableCtrl.destroy();
      this._tableCtrl = null;
    }
  }

  _syncTheme() {
    const t = this.theme;
    this._styles.setTheme(t);
    this._scroll.querySelectorAll('qa-button').forEach(b => { b.theme = t; });
    if (this._tableCtrl) this._tableCtrl.theme = t;
  }

  _emit(name, detail = {}) {
    this.dispatchEvent(new CustomEvent(name, { bubbles: true, composed: true, detail }));
  }

  _renderNoticesHtml(notices = []) {
    return (notices || []).map(n => {
      if (!n) return '';
      if (n.kind === 'error') {
        const body = n.code
          ? `<pre>${escapeHtml(n.code)}</pre>`
          : (n.text ? `<div>${escapeHtml(n.text)}</div>` : '');
        return `<div class="sh-err"><b>${escapeHtml(n.title || 'Error')}</b>${body}</div>`;
      }
      const tone = n.tone || 'info';
      const head = n.title ? `<b>${escapeHtml(n.title)}</b> ` : '';
      return `<div class="sh-box ${escapeHtml(tone)}">${head}${escapeHtml(n.text || '')}</div>`;
    }).join('');
  }

  _renderFieldsHtml(fields = [], theme = 'default') {
    if (!fields.length) return '';
    return `<div class="sh-grid">${fields.map(f => {
      const isEditing = this._editingField === f.id;
      const val = String(f.value ?? '');
      const editable = f.editable !== false;
      const btnHtml = editable
        ? renderButton({
            label: isEditing ? 'Cancelar' : '✏️ Editar',
            variant: isEditing ? 'ghost' : 'default',
            size: 'xs',
            theme,
            dataset: { shAction: 'toggle-field', field: f.id }
          })
        : '';

      const bodyHtml = isEditing
        ? `<div class="sh-editor">
            <textarea data-ref="fieldArea" placeholder="${escapeHtml(f.placeholder || '')}">${escapeHtml(val)}</textarea>
            <div class="sh-row sh-editor-actions">
              ${renderButton({
                label: f.saveLabel || '💾 Guardar',
                variant: 'primary',
                size: 'xs',
                theme,
                dataset: { shAction: 'save-field', field: f.id }
              })}
            </div>
          </div>`
        : `<div class="sh-item-body${val ? '' : ' empty'}">${val ? escapeHtml(val) : escapeHtml(f.emptyText || 'No especificado')}</div>`;

      return `<div class="sh-item">
        <div class="sh-item-hd"><b>${escapeHtml(f.title || f.id)}</b>${btnHtml}</div>
        ${bodyHtml}
      </div>`;
    }).join('')}</div>`;
  }

  _renderNoteHtml(note, theme = 'default') {
    if (!note) return '';
    const val = String(note.value ?? '');
    const editable = note.editable !== false;
    const tone = val ? (note.tone || 'info') : 'empty';
    const btnHtml = editable
      ? renderButton({
          label: this._editingNote ? 'Cancelar' : '✏️ Editar',
          variant: this._editingNote ? 'ghost' : 'default',
          size: 'xs',
          theme,
          dataset: { shAction: 'toggle-note' }
        })
      : '';

    const bodyHtml = this._editingNote
      ? `<div class="sh-editor">
          <textarea data-ref="noteArea" placeholder="${escapeHtml(note.placeholder || '')}">${escapeHtml(val)}</textarea>
          <div class="sh-row sh-editor-actions">
            ${renderButton({
              label: note.saveLabel || '💾 Guardar',
              variant: 'primary',
              size: 'xs',
              theme,
              dataset: { shAction: 'save-note' }
            })}
          </div>
        </div>`
      : `<div class="sh-box ${escapeHtml(tone)}">${val ? escapeHtml(val) : escapeHtml(note.emptyText || 'Sin nota.')}</div>`;

    return `<div class="sh-sec">
      <div class="sh-sec-hd">
        <span>${escapeHtml(note.title || 'Nota')}</span>
        ${btnHtml}
      </div>
      <div class="sh-sec-bd">${bodyHtml}</div>
    </div>`;
  }

  _render() {
    this._destroyTable();
    const d = this._data;
    const theme = this.theme;

    if (!d.hasData) {
      this.closeMenu();
      this._scroll.innerHTML = `<p class="sh-empty">${escapeHtml(d.emptyText || 'Sin datos.')}</p>`;
      return;
    }

    const tblSec = d.tableSection;
    const tableSecHtml = tblSec
      ? `<div class="sh-sec">
          <div class="sh-sec-hd">
            <span>${escapeHtml(tblSec.title || 'Datos')}</span>
            ${tblSec.hint ? `<span class="sh-hint">${escapeHtml(tblSec.hint)}</span>` : ''}
          </div>
          <div class="sh-sec-bd compact">
            <qa-table data-ref="tableMount" theme="${escapeHtml(theme)}" variant="sectioned" density="compact"></qa-table>
          </div>
        </div>`
      : '';

    this._scroll.innerHTML = `
      ${this._renderFieldsHtml(d.fields || [], theme)}
      ${this._renderNoticesHtml(d.notices || [])}
      ${tableSecHtml}
      ${this._renderNoteHtml(d.note, theme)}
    `;

    if (tblSec?.table) {
      const mount = this._scroll.querySelector('[data-ref="tableMount"]');
      const hasMenu = typeof tblSec.contextMenu?.getMenu === 'function';
      const baseCfg = tblSec.table;

      this._tableCtrl = createSectionedTable(mount, {
        ...baseCfg,
        collapseState: baseCfg.collapseState || this._tableCollapseState,
        theme,
        interactiveRows: baseCfg.interactiveRows ?? hasMenu,
        preventContextMenu: baseCfg.preventContextMenu ?? hasMenu,
        onToggleSection: (sectionId, open) => {
          this.closeMenu();
          this._callbacks.onTableSectionToggle?.(sectionId, open);
          this._emit('sheet-table-section-toggle', { sectionId, open });
        },
        onToggleInactive: (sectionId, open) => {
          this.closeMenu();
          this._callbacks.onTableInactiveToggle?.(sectionId, open);
          this._emit('sheet-table-inactive-toggle', { sectionId, open });
        },
        onRowClick: hasMenu
          ? (rowId, evt) => {
              evt.stopPropagation();
              this._openContextMenu(rowId, evt.clientX, evt.clientY, evt);
            }
          : null,
        onRowContextMenu: hasMenu
          ? (rowId, evt) => {
              this._openContextMenu(rowId, evt.clientX, evt.clientY, evt);
            }
          : null,
        onCellEditSave: (rowId, colKey, value) => {
          this._callbacks.onTableEditSave?.(rowId, colKey, value);
          this._emit('sheet-table-edit-save', { rowId, colKey, value });
        },
        onCellEditCancel: (rowId, colKey) => {
          this._callbacks.onTableEditCancel?.(rowId, colKey);
          this._emit('sheet-table-edit-cancel', { rowId, colKey });
        }
      });

      if (this._ctxRowId) {
        this._tableCtrl?.setSelectedRow(this._ctxRowId);
      }
    }
  }

  _openContextMenu(rowId, clientX, clientY, originalEvt) {
    const getMenu = this._data.tableSection?.contextMenu?.getMenu;
    if (typeof getMenu !== 'function') return;
    const spec = getMenu(rowId);
    if (!spec) return;

    this._lastOpenEvt = originalEvt || null;
    this._ctxRowId = rowId;
    this._tableCtrl?.setSelectedRow(rowId);

    const togglesHtml = (spec.toggles || []).map(t => `
      <label class="sh-ctx-item sh-ctx-check">
        <input type="checkbox" data-ctx-toggle="${escapeHtml(t.id)}"${t.checked ? ' checked' : ''}>
        <span>${escapeHtml(t.label)}</span>
      </label>
    `).join('');

    const actionsHtml = (spec.actions || []).map(a => `
      <button type="button" class="sh-ctx-item" data-ctx-action="${escapeHtml(a.id)}">${escapeHtml(a.label)}</button>
    `).join('');

    const sepHtml = togglesHtml && actionsHtml ? '<div class="sh-ctx-sep"></div>' : '';

    this._ctxMenu.innerHTML = `
      <div class="sh-ctx-head">
        <div>${escapeHtml(spec.title || rowId)}</div>
        <div class="sh-ctx-sub${spec.subtitle ? '' : ' hidden'}" data-ref="ctxSub">${escapeHtml(spec.subtitle || '')}</div>
      </div>
      ${togglesHtml}
      ${sepHtml}
      ${actionsHtml}
    `;

    this._ctxMenu.classList.remove('hidden');
    this._ctxMenu.style.left = '0px';
    this._ctxMenu.style.top = '0px';

    const rect = this._ctxMenu.getBoundingClientRect();
    const pad = 8;
    const left = Math.max(pad, Math.min(clientX, window.innerWidth - rect.width - pad));
    const top = Math.max(pad, Math.min(clientY, window.innerHeight - rect.height - pad));
    this._ctxMenu.style.left = `${left}px`;
    this._ctxMenu.style.top = `${top}px`;
  }

  _bindInternalEvents() {
    this._scroll.addEventListener('scroll', () => this.closeMenu());

    this._scroll.addEventListener('click', async e => {
      const btn = e.target.closest('[data-sh-action]');
      if (!btn || !this._scroll.contains(btn)) return;

      const action = btn.dataset.shAction;
      const fieldId = btn.dataset.field || '';

      if (action === 'toggle-field') {
        this.closeMenu();
        this._editingField = this._editingField === fieldId ? null : fieldId;
        if (this._editingField) this._editingNote = false;
        this._callbacks.onFieldToggle?.({ fieldId, open: Boolean(this._editingField) });
        this._emit('sheet-field-toggle', { fieldId, open: Boolean(this._editingField) });
        this._render();
        if (this._editingField) this._scroll.querySelector('[data-ref="fieldArea"]')?.focus();
        return;
      }

      if (action === 'save-field') {
        const value = this._scroll.querySelector('[data-ref="fieldArea"]')?.value ?? '';
        btn.disabled = true;
        this._editingField = null;
        this._emit('sheet-field-save', { fieldId, value });
        if (typeof this._callbacks.onFieldSave === 'function') {
          await this._callbacks.onFieldSave({ fieldId, value });
        } else {
          this._render();
        }
        return;
      }

      if (action === 'toggle-note') {
        this.closeMenu();
        this._editingNote = !this._editingNote;
        if (this._editingNote) this._editingField = null;
        this._callbacks.onNoteToggle?.({ open: this._editingNote });
        this._emit('sheet-note-toggle', { open: this._editingNote });
        this._render();
        if (this._editingNote) this._scroll.querySelector('[data-ref="noteArea"]')?.focus();
        return;
      }

      if (action === 'save-note') {
        const value = this._scroll.querySelector('[data-ref="noteArea"]')?.value ?? '';
        btn.disabled = true;
        this._editingNote = false;
        this._emit('sheet-note-save', { value });
        if (typeof this._callbacks.onNoteSave === 'function') {
          await this._callbacks.onNoteSave({ value });
        } else {
          this._render();
        }
      }
    });

    this._ctxMenu.addEventListener('change', async e => {
      const chk = e.target.closest('input[data-ctx-toggle]');
      if (!chk || !this._ctxRowId) return;

      const rowId = this._ctxRowId;
      const toggleId = chk.dataset.ctxToggle;
      const checked = chk.checked;
      const activeEditorValue = this.hasActiveTableEditor() ? this.getTableEditorValue() : null;

      chk.disabled = true;
      const detail = { rowId, toggleId, checked, activeEditorValue };
      this._emit('sheet-table-toggle', detail);

      let ok = true;
      if (typeof this._callbacks.onTableToggle === 'function') {
        ok = (await this._callbacks.onTableToggle(detail)) !== false;
      }
      if (!ok) chk.checked = !checked;

      if (this._ctxRowId === rowId) {
        chk.disabled = false;
        const fresh = this._data.tableSection?.contextMenu?.getMenu?.(rowId);
        const subEl = this._ctxMenu.querySelector('[data-ref="ctxSub"]');
        if (subEl && fresh) {
          const subTxt = fresh.subtitle || '';
          subEl.textContent = subTxt;
          subEl.classList.toggle('hidden', !subTxt);
        }
      }
    });

    this._ctxMenu.addEventListener('click', e => {
      const btn = e.target.closest('[data-ctx-action]');
      if (!btn || !this._ctxRowId) return;
      const rowId = this._ctxRowId;
      const actionId = btn.dataset.ctxAction;
      this.closeMenu();
      this._callbacks.onTableAction?.({ rowId, actionId });
      this._emit('sheet-table-action', { rowId, actionId });
    });
  }
}

if (!customElements.get(TAG_NAME)) {
  customElements.define(TAG_NAME, QaSheet);
}

export function createSheet(target = null, cfg = {}) {
  const {
    onFieldSave = null,
    onFieldToggle = null,
    onNoteSave = null,
    onNoteToggle = null,
    onTableToggle = null,
    onTableAction = null,
    onTableEditSave = null,
    onTableEditCancel = null,
    onTableSectionToggle = null,
    onTableInactiveToggle = null,
    ...restCfg
  } = cfg;

  const sheetEl = setupFactory(target, TAG_NAME, {}, controllers);
  if (!sheetEl) return null;

  sheetEl.configure({
    ...restCfg,
    onFieldSave,
    onFieldToggle,
    onNoteSave,
    onNoteToggle,
    onTableToggle,
    onTableAction,
    onTableEditSave,
    onTableEditCancel,
    onTableSectionToggle,
    onTableInactiveToggle
  });
  return sheetEl;
}
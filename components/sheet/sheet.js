// components/sheet/sheet.js — COMPONENTE NIVEL 2: ficha estructurada y editable (<qa-sheet>).
// Hereda <qa-button> (Nivel 0), <qa-table> y <qa-context-menu> (Nivel 1). 100% agnóstico del estado de la app.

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
import { createContextMenu } from '../context-menu/context-menu.js';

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
      addField: null,
      notices: [],
      tableSection: null,
      note: null
    };
    this._editingField = null;
    this._addingField = false;
    this._addingSubfieldParent = null;
    this._editingNote = false;
    this._renderedEditorKey = '';
    this._tableCtrl = null;
    this._tableCollapseState = { sections: {}, inactive: {} };
    this._callbacks = {
      onFieldSave: null,
      onFieldToggle: null,
      onFieldAdd: null,
      onFieldDelete: null,
      onLineAction: null,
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

    const ctxEl = document.createElement('qa-context-menu');
    ctxEl.setAttribute('part', 'context-menu');

    root.append(scroll, ctxEl);
    this._scroll = scroll;
    this._ctxMenu = createContextMenu(ctxEl, {
      theme: this.theme,
      onClose: () => {
        this._tableCtrl?.setSelectedRow(null);
      },
      onToggle: async ({ context: rowId, toggleId, checked }) => {
        const activeEditorValue = this.hasActiveTableEditor() ? this.getTableEditorValue() : null;
        const detail = { rowId, toggleId, checked, activeEditorValue };
        this._emit('sheet-table-toggle', detail);

        let ok = true;
        try {
          if (typeof this._callbacks.onTableToggle === 'function') {
            ok = (await this._callbacks.onTableToggle(detail)) !== false;
          }
        } catch (_) {
          ok = false;
        }

        if (this._ctxMenu?.open && this._ctxMenu.context === rowId) {
          const fresh = this._data.tableSection?.contextMenu?.getMenu?.(rowId);
          if (fresh) this._ctxMenu.setSubtitle(fresh.subtitle || '');
        }
        return ok;
      },
      onAction: ({ context: rowId, actionId }) => {
        this._callbacks.onTableAction?.({ rowId, actionId });
        this._emit('sheet-table-action', { rowId, actionId });
      }
    });

    this._bindInternalEvents();
  }

  connectedCallback() {
    this._syncTheme();
    if (this.hasAttribute('empty-text')) {
      this._data.emptyText = this.getAttribute('empty-text') || '';
    }
    this._render();
  }

  disconnectedCallback() {
    this.closeMenu();
    this._destroyTable();
  }

  attributeChangedCallback(name, oldVal, newVal) {
    if (oldVal === newVal) return;
    if (name === 'theme') return void this._syncTheme();
    if (name === 'empty-text') {
      this._data.emptyText = newVal || '';
      if (this.isConnected && !this._data.hasData) this._render();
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
    for (const k of ['hasData', 'emptyText', 'fields', 'addField', 'notices', 'tableSection', 'note']) {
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
      this._addingField = false;
      this._addingSubfieldParent = null;
      this._editingNote = false;
      this.closeMenu();
    } else {
      const hasFieldId = id => (this._data.fields || []).some(
        f => f.id === id || (f.subfields || []).some(sf => sf.id === id)
      );
      if (this._editingField && !hasFieldId(this._editingField)) {
        this._editingField = null;
      }
      if (!this._data.addField) {
        this._addingField = false;
      }
      if (
        this._addingSubfieldParent &&
        !(this._data.fields || []).some(f => f.id === this._addingSubfieldParent && f.addSubfield)
      ) {
        this._addingSubfieldParent = null;
      }
    }
    this._render();
    return this;
  }

  resetTableState() {
    this._tableCollapseState = { sections: {}, inactive: {} };
  }

  closeEditors({ rerender = true, resetTable = false } = {}) {
    const hadOpen = Boolean(
      this._editingField || this._addingField || this._addingSubfieldParent || this._editingNote
    );
    this._editingField = null;
    this._addingField = false;
    this._addingSubfieldParent = null;
    this._editingNote = false;
    if (resetTable) this.resetTableState();
    this.closeMenu();
    if (hadOpen && rerender) this._render();
  }

  closeInlineEditors({ rerender = false } = {}) {
    const hadOpen = Boolean(
      this._editingField || this._addingField || this._addingSubfieldParent || this._editingNote
    );
    this._editingField = null;
    this._addingField = false;
    this._addingSubfieldParent = null;
    this._editingNote = false;
    if (hadOpen && rerender) this._render();
  }

  closeMenu() {
    this._ctxMenu?.close('api');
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
    this._ctxMenu?.destroy?.();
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
    if (this._ctxMenu) this._ctxMenu.theme = t;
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

  _renderFieldsHtml(fields = [], theme = 'default', addField = null) {
    if (!fields.length && !addField) return '';
    const itemsHtml = fields.map(f => {
      const isEditing = this._editingField === f.id;
      const val = String(f.value ?? '');
      const editable = f.editable !== false;
      const editBtnHtml = editable
        ? renderButton({
            label: isEditing ? 'Cancelar' : 'Editar',
            variant: 'link',
            size: 'xs',
            theme,
            className: 'sh-edit-btn',
            dataset: { shAction: 'toggle-field', field: f.id }
          })
        : '';
      const delBtnHtml = f.deletable && !isEditing
        ? renderButton({
            label: f.deleteLabel || '',
            icon: 'papelera',
            variant: 'ghost',
            size: 'xs',
            theme,
            disabled: Boolean(f.deleteDisabled),
            title: f.deleteTitle || 'Eliminar sección',
            dataset: { shAction: 'delete-field', field: f.id }
          })
        : '';
      const actionsHtml = (editBtnHtml || delBtnHtml)
        ? `<div class="sh-row">${editBtnHtml}${delBtnHtml}</div>`
        : '';

      const nameVal = String(f.name ?? '').trim();
      const baseTitle = f.title || f.id;
      const headingText = (!isEditing && nameVal) ? `${baseTitle}: ${nameVal}` : baseTitle;
      const metaHtml = f.meta ? `<span class="sh-item-meta">${escapeHtml(f.meta)}</span>` : '';

      const nameInputHtml = f.nameEditable
        ? `<input type="text" class="sh-input" data-ref="fieldNameInput" value="${escapeHtml(f.name ?? '')}" placeholder="${escapeHtml(f.namePlaceholder || 'Nombre')}">`
        : '';

      const renderLinesHtml = lines => `<div class="sh-lines">${lines.map((ln, li) => {
        if (!ln) return '';
        const text = String(ln.text ?? '');
        if (!ln.icon) {
          return `<div class="sh-line sh-line-plain">${escapeHtml(text)}</div>`;
        }
        const tone = ln.tone ? ` tone-${escapeHtml(ln.tone)}` : '';
        const titleAttr = ln.title ? ` title="${escapeHtml(ln.title)}"` : '';
        const ariaAttr = ` aria-label="${escapeHtml(ln.title || ln.icon)}"`;
        const indHtml = ln.clickable
          ? `<button type="button" class="sh-line-ind is-clickable${tone}" data-sh-action="line-action" data-field="${escapeHtml(f.id)}" data-line-idx="${li}"${titleAttr}${ariaAttr}>${escapeHtml(ln.icon)}</button>`
          : `<span class="sh-line-ind${tone}"${titleAttr}${ariaAttr}>${escapeHtml(ln.icon)}</span>`;
        return `<div class="sh-line">${indHtml}<span class="sh-line-text">${escapeHtml(text)}</span></div>`;
      }).join('')}</div>`;

      const bodyHtml = isEditing
        ? `<div class="sh-editor">
            ${nameInputHtml}
            <textarea data-ref="fieldArea" placeholder="${escapeHtml(f.placeholder || '')}">${escapeHtml(val)}</textarea>
            <div class="sh-row sh-editor-actions">
              ${renderButton({
                label: f.saveLabel || 'Guardar',
                variant: 'primary',
                size: 'xs',
                theme,
                dataset: { shAction: 'save-field', field: f.id }
              })}
            </div>
          </div>`
        : (Array.isArray(f.lines) && f.lines.length
            ? renderLinesHtml(f.lines)
            : `<div class="sh-item-body${val ? '' : ' empty'}">${val ? escapeHtml(val) : escapeHtml(f.emptyText || 'No especificado')}</div>`);

      const subfields = Array.isArray(f.subfields) ? f.subfields : [];
      const addSub = f.addSubfield || null;
      let sublistHtml = '';
      if (subfields.length || addSub) {
        const subItemsHtml = subfields.map(sf => {
          const isSubEditing = this._editingField === sf.id;
          const subVal = String(sf.value ?? '');
          const subEditable = sf.editable !== false;
          const subEditBtn = subEditable
            ? renderButton({
                label: isSubEditing ? 'Cancelar' : 'Editar',
                variant: 'link',
                size: 'xs',
                theme,
                className: 'sh-edit-btn',
                dataset: { shAction: 'toggle-field', field: sf.id }
              })
            : '';
          const subDelBtn = sf.deletable && !isSubEditing
            ? renderButton({
                label: sf.deleteLabel || '',
                icon: 'papelera',
                variant: 'ghost',
                size: 'xs',
                theme,
                disabled: Boolean(sf.deleteDisabled),
                title: sf.deleteTitle || 'Eliminar elemento',
                dataset: { shAction: 'delete-field', field: sf.id }
              })
            : '';
          const subActions = (subEditBtn || subDelBtn)
            ? `<div class="sh-row">${subEditBtn}${subDelBtn}</div>`
            : '';
          const subMeta = sf.meta ? `<span class="sh-item-meta">${escapeHtml(sf.meta)}</span>` : '';
          const subBody = isSubEditing
            ? `<div class="sh-editor">
                <textarea data-ref="fieldArea" placeholder="${escapeHtml(sf.placeholder || '')}">${escapeHtml(subVal)}</textarea>
                <div class="sh-row sh-editor-actions">
                  ${renderButton({
                    label: sf.saveLabel || 'Guardar',
                    variant: 'primary',
                    size: 'xs',
                    theme,
                    dataset: { shAction: 'save-field', field: sf.id }
                  })}
                </div>
              </div>`
            : `<div class="sh-item-body${subVal ? '' : ' empty'}">${subVal ? escapeHtml(subVal) : escapeHtml(sf.emptyText || 'Sin descripción.')}</div>`;

          return `<div class="sh-subitem">
            <div class="sh-item-hd"><div class="sh-item-title"><b class="sh-subitem-tag">${escapeHtml(sf.title || sf.id)}</b>${subMeta}</div>${subActions}</div>
            ${subBody}
          </div>`;
        }).join('');

        let subAddHtml = '';
        if (addSub) {
          if (this._addingSubfieldParent === f.id) {
            subAddHtml = `<div class="sh-subitem sh-item-add">
              <div class="sh-item-hd">
                <b class="sh-subitem-tag">${escapeHtml(addSub.itemTitle || 'Nuevo elemento')}</b>
                ${renderButton({
                  label: 'Cancelar',
                  variant: 'default',
                  size: 'xs',
                  theme,
                  className: 'sh-edit-btn',
                  dataset: { shAction: 'toggle-add-subfield', parent: f.id }
                })}
              </div>
              <div class="sh-editor">
                <textarea data-ref="addSubfieldArea" placeholder="${escapeHtml(addSub.placeholder || '')}"></textarea>
                <div class="sh-row sh-editor-actions">
                  ${renderButton({
                    label: addSub.saveLabel || 'Guardar',
                    variant: 'primary',
                    size: 'xs',
                    theme,
                    dataset: { shAction: 'save-add-subfield', parent: f.id }
                  })}
                </div>
              </div>
            </div>`;
          } else {
            subAddHtml = `<div class="sh-sub-add-wrap">
              ${renderButton({
                label: addSub.label || 'Añadir',
                icon: 'mas',
                variant: 'default',
                size: 'xs',
                theme,
                title: addSub.title || '',
                dataset: { shAction: 'toggle-add-subfield', parent: f.id }
              })}
            </div>`;
          }
        }

        sublistHtml = `<div class="sh-sublist">${subItemsHtml}${subAddHtml}</div>`;
      }

      const divHtml = f.divider ? `<div class="sh-group-sep">${escapeHtml(f.divider)}</div>` : '';
      return `${divHtml}<div class="sh-item">
        <div class="sh-item-hd"><div class="sh-item-title"><b>${escapeHtml(headingText)}</b>${metaHtml}</div>${actionsHtml}</div>
        ${bodyHtml}
        ${sublistHtml}
      </div>`;
    }).join('');

    let addHtml = '';
    if (addField) {
      if (addField.divider) {
        addHtml += `<div class="sh-group-sep">${escapeHtml(addField.divider)}</div>`;
      }
      const showEmpty = addField.showEmpty !== undefined ? Boolean(addField.showEmpty) : !fields.length;
      if (showEmpty && !this._addingField && addField.emptyText) {
        addHtml += `<div class="sh-box empty">${escapeHtml(addField.emptyText)}</div>`;
      }
      if (this._addingField) {
        const addNameHtml = addField.hasName
          ? `<input type="text" class="sh-input" data-ref="addFieldNameInput" placeholder="${escapeHtml(addField.namePlaceholder || 'Nombre')}">`
          : '';
        addHtml += `<div class="sh-item sh-item-add">
          <div class="sh-item-hd">
            <b>${escapeHtml(addField.itemTitle || 'Nueva sección')}</b>
            ${renderButton({
              label: 'Cancelar',
              variant: 'default',
              size: 'xs',
              theme,
              className: 'sh-edit-btn',
              dataset: { shAction: 'toggle-add-field' }
            })}
          </div>
          <div class="sh-editor">
            ${addNameHtml}
            <textarea data-ref="addFieldArea" placeholder="${escapeHtml(addField.placeholder || '')}"></textarea>
            <div class="sh-row sh-editor-actions">
              ${renderButton({
                label: addField.saveLabel || 'Guardar',
                variant: 'primary',
                size: 'xs',
                theme,
                dataset: { shAction: 'save-add-field' }
              })}
            </div>
          </div>
        </div>`;
      } else {
        addHtml += `<div class="sh-add-wrap">
          ${renderButton({
            label: addField.label || 'Añadir',
            icon: 'mas',
            variant: 'default',
            size: 'xs',
            theme,
            title: addField.title || '',
            dataset: { shAction: 'toggle-add-field' }
          })}
        </div>`;
      }
    }

    return `<div class="sh-grid">${itemsHtml}${addHtml}</div>`;
  }

  _renderNoteHtml(note, theme = 'default') {
    if (!note) return '';
    const val = String(note.value ?? '');
    const editable = note.editable !== false;
    const tone = val ? (note.tone || 'info') : 'empty';
    const btnHtml = editable
      ? renderButton({
          label: this._editingNote ? 'Cancelar' : 'Editar',
          variant: 'link',
          size: 'xs',
          theme,
          className: 'sh-edit-btn',
          dataset: { shAction: 'toggle-note' }
        })
      : '';

    const bodyHtml = this._editingNote
      ? `<div class="sh-editor">
          <textarea data-ref="noteArea" placeholder="${escapeHtml(note.placeholder || '')}">${escapeHtml(val)}</textarea>
          <div class="sh-row sh-editor-actions">
            ${renderButton({
              label: note.saveLabel || 'Guardar',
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

  _getInlineEditorKey() {
    if (this._editingField) return `field:${this._editingField}`;
    if (this._addingField) return 'add:field';
    if (this._addingSubfieldParent) return `add-sub:${this._addingSubfieldParent}`;
    if (this._editingNote) return 'note';
    return '';
  }

  _captureInlineEditorDraft() {
    const key = this._renderedEditorKey;
    if (!key) return null;
    const refs = ['fieldNameInput', 'fieldArea', 'addFieldNameInput', 'addFieldArea', 'addSubfieldArea', 'noteArea'];
    const values = {};
    let hasAny = false;
    let activeRef = '';
    let selStart = null;
    let selEnd = null;
    const activeEl = this.shadowRoot?.activeElement || null;

    for (const ref of refs) {
      const el = this._scroll.querySelector(`[data-ref="${ref}"]`);
      if (!el) continue;
      values[ref] = el.value;
      hasAny = true;
      if (el === activeEl) {
        activeRef = ref;
        selStart = el.selectionStart;
        selEnd = el.selectionEnd;
      }
    }
    return hasAny ? { key, values, activeRef, selStart, selEnd } : null;
  }

  _restoreInlineEditorDraft(draft) {
    if (!draft || draft.key !== this._renderedEditorKey) return;
    for (const [ref, val] of Object.entries(draft.values)) {
      const el = this._scroll.querySelector(`[data-ref="${ref}"]`);
      if (el) el.value = val;
    }
    if (draft.activeRef) {
      const el = this._scroll.querySelector(`[data-ref="${draft.activeRef}"]`);
      if (el) {
        el.focus();
        if (draft.selStart != null && draft.selEnd != null) {
          try { el.setSelectionRange(draft.selStart, draft.selEnd); } catch (_) {}
        }
      }
    }
  }

  _render() {
    const draft = this._captureInlineEditorDraft();
    this._destroyTable();
    const d = this._data;
    const theme = this.theme;

    if (!d.hasData) {
      this._renderedEditorKey = '';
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
      ${this._renderFieldsHtml(d.fields || [], theme, d.addField || null)}
      ${this._renderNoticesHtml(d.notices || [])}
      ${tableSecHtml}
      ${this._renderNoteHtml(d.note, theme)}
    `;
    this._renderedEditorKey = this._getInlineEditorKey();
    this._restoreInlineEditorDraft(draft);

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

      if (this._ctxMenu?.open && this._ctxMenu.context != null) {
        this._tableCtrl?.setSelectedRow(this._ctxMenu.context);
      }
    }
  }

  _openContextMenu(rowId, clientX, clientY, originalEvt) {
    const getMenu = this._data.tableSection?.contextMenu?.getMenu;
    if (typeof getMenu !== 'function') return;
    const spec = getMenu(rowId);
    if (!spec) return;

    this._tableCtrl?.setSelectedRow(rowId);
    this._ctxMenu.open({
      x: clientX,
      y: clientY,
      context: rowId,
      title: spec.title || rowId,
      subtitle: spec.subtitle || '',
      toggles: spec.toggles || [],
      actions: spec.actions || [],
      originalEvent: originalEvt
    });
  }

  _bindInternalEvents() {
    this._scroll.addEventListener('scroll', () => this.closeMenu());

    this._scroll.addEventListener('keydown', e => {
      const editor = e.target.closest('.sh-editor');
      if (!editor) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        editor.closest('.sh-subitem, .sh-item, .sh-sec')?.querySelector('[data-sh-action^="toggle-"]')?.click();
      } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey || e.target.matches('.sh-input'))) {
        e.preventDefault();
        editor.querySelector('[data-sh-action^="save-"]')?.click();
      }
    });

    this._scroll.addEventListener('click', async e => {
      const btn = e.target.closest('[data-sh-action]');
      if (!btn || !this._scroll.contains(btn)) return;

      const action = btn.dataset.shAction;
      const fieldId = btn.dataset.field || '';

      if (action === 'line-action') {
        const lineIndex = Number(btn.dataset.lineIdx);
        const field = (this._data.fields || []).find(f => f.id === fieldId);
        const line = Number.isInteger(lineIndex) ? (field?.lines?.[lineIndex] || null) : null;
        if (line) {
          const detail = { fieldId, lineIndex, line };
          this._callbacks.onLineAction?.(detail);
          this._emit('sheet-line-action', detail);
        }
        return;
      }

      if (action === 'toggle-field') {
        this.closeMenu();
        this._editingField = this._editingField === fieldId ? null : fieldId;
        if (this._editingField) {
          this._addingField = false;
          this._addingSubfieldParent = null;
          this._editingNote = false;
        }
        this._callbacks.onFieldToggle?.({ fieldId, open: Boolean(this._editingField) });
        this._emit('sheet-field-toggle', { fieldId, open: Boolean(this._editingField) });
        this._render();
        if (this._editingField) {
          (this._scroll.querySelector('[data-ref="fieldNameInput"]') || this._scroll.querySelector('[data-ref="fieldArea"]'))?.focus();
        }
        return;
      }

      if (action === 'save-field') {
        const value = this._scroll.querySelector('[data-ref="fieldArea"]')?.value ?? '';
        const nameInp = this._scroll.querySelector('[data-ref="fieldNameInput"]');
        const detail = nameInp ? { fieldId, value, name: nameInp.value } : { fieldId, value };
        btn.disabled = true;
        this._editingField = null;
        this._emit('sheet-field-save', detail);
        try {
          if (typeof this._callbacks.onFieldSave === 'function') {
            await this._callbacks.onFieldSave(detail);
          } else {
            this._render();
          }
        } finally {
          if (btn.isConnected) btn.disabled = false;
        }
        return;
      }

      if (action === 'toggle-add-field') {
        this.closeMenu();
        this._addingField = !this._addingField;
        if (this._addingField) {
          this._editingField = null;
          this._addingSubfieldParent = null;
          this._editingNote = false;
        }
        this._callbacks.onFieldToggle?.({ fieldId: '__add__', open: this._addingField });
        this._emit('sheet-field-toggle', { fieldId: '__add__', open: this._addingField });
        this._render();
        if (this._addingField) {
          (this._scroll.querySelector('[data-ref="addFieldNameInput"]') || this._scroll.querySelector('[data-ref="addFieldArea"]'))?.focus();
        }
        return;
      }

      if (action === 'save-add-field') {
        const value = this._scroll.querySelector('[data-ref="addFieldArea"]')?.value ?? '';
        const nameInp = this._scroll.querySelector('[data-ref="addFieldNameInput"]');
        const detail = nameInp ? { value, name: nameInp.value } : { value };
        btn.disabled = true;
        this._addingField = false;
        this._emit('sheet-field-add', detail);
        try {
          if (typeof this._callbacks.onFieldAdd === 'function') {
            await this._callbacks.onFieldAdd(detail);
          } else {
            this._render();
          }
        } finally {
          if (btn.isConnected) btn.disabled = false;
        }
        return;
      }

      if (action === 'toggle-add-subfield') {
        const parentId = btn.dataset.parent || '';
        this.closeMenu();
        this._addingSubfieldParent = this._addingSubfieldParent === parentId ? null : parentId;
        const open = Boolean(this._addingSubfieldParent);
        if (open) {
          this._editingField = null;
          this._addingField = false;
          this._editingNote = false;
        }
        this._callbacks.onFieldToggle?.({ fieldId: `__add__:${parentId}`, parentId, open });
        this._emit('sheet-field-toggle', { fieldId: `__add__:${parentId}`, parentId, open });
        this._render();
        if (open) {
          this._scroll.querySelector('[data-ref="addSubfieldArea"]')?.focus();
        }
        return;
      }

      if (action === 'save-add-subfield') {
        const parentId = btn.dataset.parent || '';
        const value = this._scroll.querySelector('[data-ref="addSubfieldArea"]')?.value ?? '';
        const detail = { parentId, value };
        btn.disabled = true;
        this._addingSubfieldParent = null;
        this._emit('sheet-field-add', detail);
        try {
          if (typeof this._callbacks.onFieldAdd === 'function') {
            await this._callbacks.onFieldAdd(detail);
          } else {
            this._render();
          }
        } finally {
          if (btn.isConnected) btn.disabled = false;
        }
        return;
      }

      if (action === 'delete-field') {
        this.closeMenu();
        this._emit('sheet-field-delete', { fieldId });
        if (typeof this._callbacks.onFieldDelete === 'function') {
          await this._callbacks.onFieldDelete({ fieldId });
        }
        return;
      }

      if (action === 'toggle-note') {
        this.closeMenu();
        this._editingNote = !this._editingNote;
        if (this._editingNote) {
          this._editingField = null;
          this._addingField = false;
          this._addingSubfieldParent = null;
        }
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
        try {
          if (typeof this._callbacks.onNoteSave === 'function') {
            await this._callbacks.onNoteSave({ value });
          } else {
            this._render();
          }
        } finally {
          if (btn.isConnected) btn.disabled = false;
        }
      }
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
    onFieldAdd = null,
    onFieldDelete = null,
    onLineAction = null,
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
    onFieldAdd,
    onFieldDelete,
    onLineAction,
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
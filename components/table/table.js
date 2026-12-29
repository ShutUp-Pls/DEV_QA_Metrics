// components/table/table.js — COMPONENTE NIVEL 1: tabla configurable (<qa-table>).
// Hereda <qa-button> y <qa-badge> (Nivel 0).

import {
  escapeHtml,
  iconSvg,
  createStyleManager,
  setupFactory,
  getThemeAttr,
  setThemeAttr,
  setElementVisible
} from '../common.js';
import { renderButton } from '../button/button.js';
import { renderBadge } from '../badge/badge.js';

const TAG_NAME = 'qa-table';
const CSS_URL = new URL('./table.css', import.meta.url).href;
const controllers = new WeakMap();

export const TABLE_DEFAULTS = Object.freeze({
  variant: 'plain',
  density: 'md',
  theme: 'default',
  emptyText: 'Sin datos.',
  labels: Object.freeze({
    activeCount: n => `${n} ${n === 1 ? 'activa' : 'activas'}`,
    inactiveCount: n => `${n} sin uso`,
    showInactive: n => `Mostrar ${n} ${n === 1 ? 'fila sin uso' : 'filas sin uso'}`,
    hideInactive: n => `Ocultar ${n} ${n === 1 ? 'fila sin uso' : 'filas sin uso'}`,
    collapsedSectionTitle: title => `Sección ${title} contraída`,
    expandSectionTitle: title => `Desplegar sección ${title}`,
    collapseSectionTitle: title => `Contraer sección ${title}`,
    showInactiveColsTitle: 'Mostrar columnas sin uso',
    hideInactiveColsTitle: 'Ocultar columnas sin uso',
    saveEditor: 'Guardar',
    cancelEditor: 'Cancelar'
  })
});

/** Flecha de una sección o fila plegable; con `is-open` apunta hacia abajo. */
const chevron = (open, className = 'tbl-chevron') =>
  `<span class="${className}${open ? ' is-open' : ''}">${iconSvg('derecha', 12)}</span>`;

function renderBadgesHtml(badges = [], theme = 'default') {
  if (!Array.isArray(badges) || !badges.length) return '';
  return badges.map(b => {
    if (!b || !b.text) return '';
    // Con `action`, la insignia es clicable y emite `row-action` como un botón de acción
    const dataset = b.action ? { ...(b.dataset || {}), action: b.action } : (b.dataset || {});
    return renderBadge({
      label: b.text,
      tone: b.tone || 'neutral',
      size: 'xs',
      theme,
      bg: b.bg || '',
      color: b.color || '',
      icon: b.icon || '',
      bordered: Boolean(b.bordered),
      title: b.title || '',
      className: ['tbl-badge', b.action ? 'is-action' : '', b.className || ''].filter(Boolean).join(' '),
      dataset
    });
  }).join('');
}

function renderActionButtonHtml(btn = null, theme = 'default') {
  if (!btn || !(btn.label || btn.icon)) return '';
  return renderButton({
    ...btn,
    theme,
    size: btn.size || 'xs',
    className: ['tbl-row-action', btn.className || ''].filter(Boolean).join(' ')
  });
}

function renderCellHtml(
  cell = {},
  { col = null, rowId = '', colKey = '', labels = TABLE_DEFAULTS.labels, theme = 'default' } = {}
) {
  const classes = [];
  if (cell.className) classes.push(cell.className);
  const align = cell.align || col?.align;
  if (align) classes.push(`align-${align}`);
  const wrap = cell.wrap ?? col?.wrap;
  if (wrap) classes.push('cell-wrap');

  const styles = [];
  if (cell.bg) {
    classes.push('is-tinted');
    styles.push(`--cell-tint:${cell.bg}`);
  }
  if (cell.color) styles.push(`color:${cell.color}`);
  const minW = cell.minWidth || col?.minWidth;
  if (minW) styles.push(`min-width:${minW}`);

  const attrs = [];
  if (classes.length) attrs.push(`class="${escapeHtml(classes.join(' '))}"`);
  if (styles.length) attrs.push(`style="${escapeHtml(styles.join(';'))}"`);
  if (cell.title) attrs.push(`title="${escapeHtml(cell.title)}"`);

  let content;
  if (cell.editor?.active) {
    const ed = cell.editor;
    const lblHtml = ed.label ? `<div class="tbl-editor-lbl">${escapeHtml(ed.label)}</div>` : '';
    const saveLbl = ed.saveLabel || labels.saveEditor;
    const cancelLbl = ed.cancelLabel || labels.cancelEditor;
    content =
      `<div class="tbl-editor" data-tbl-editor-row="${escapeHtml(rowId)}" data-tbl-editor-col="${escapeHtml(colKey)}">` +
        lblHtml +
        `<textarea class="tbl-editor-area" placeholder="${escapeHtml(ed.placeholder || '')}">${escapeHtml(ed.value ?? '')}</textarea>` +
        `<div class="tbl-editor-actions">` +
          renderButton({ label: saveLbl, variant: 'primary', size: 'xs', theme, dataset: { tblEditorAction: 'save' } }) +
          renderButton({ label: cancelLbl, variant: 'default', size: 'xs', theme, className: 'tbl-editor-cancel', dataset: { tblEditorAction: 'cancel' } }) +
        `</div>` +
      `</div>`;
  } else if (cell.html !== undefined) {
    content = cell.html;
  } else if (wrap) {
    const inner = cell.bold ? `<b>${escapeHtml(cell.text ?? '')}</b>` : escapeHtml(cell.text ?? '');
    content = `<span class="cell-text-wrap">${inner}</span>`;
  } else {
    content = cell.bold ? `<b>${escapeHtml(cell.text ?? '')}</b>` : escapeHtml(cell.text ?? '');
  }

  return `<td${attrs.length ? ' ' + attrs.join(' ') : ''}>${content}</td>`;
}

export class QaTable extends HTMLElement {
  static get observedAttributes() {
    return ['variant', 'density', 'theme', 'empty-text', 'aria-label', 'striped', 'sticky-header'];
  }

  constructor() {
    super();
    this._selectedRowId = null;
    this._expandedRows = new Set();
    this._config = {
      variant: TABLE_DEFAULTS.variant,
      columns: [],
      rows: [],
      sections: [],
      fixedColumns: [],
      columnGroups: [],
      collapseState: { sections: {}, inactive: {} },
      labels: { ...TABLE_DEFAULTS.labels },
      emptyText: TABLE_DEFAULTS.emptyText,
      interactiveRows: false,
      preventContextMenu: false
    };

    const root = this.attachShadow({ mode: 'open' });
    this._styles = createStyleManager(root, CSS_URL);

    const wrap = document.createElement('div');
    wrap.className = 'tbl-wrap';
    wrap.setAttribute('part', 'wrapper');

    const table = document.createElement('table');
    table.className = 'tbl';
    table.setAttribute('part', 'table');

    wrap.appendChild(table);
    root.append(wrap);

    this._wrap = wrap;
    this._table = table;

    wrap.addEventListener('scroll', () => this._emit('table-scroll', {}), { passive: true });
    table.addEventListener('click', e => this._onClick(e));
    table.addEventListener('contextmenu', e => this._onContextMenu(e));
    table.addEventListener('keydown', e => this._onKeyDown(e));
  }

  connectedCallback() {
    this._styles.setTheme(this.theme);
    this._syncAriaLabel();
    if (this.hasAttribute('variant')) {
      this._config.variant = this.getAttribute('variant') || TABLE_DEFAULTS.variant;
    }
    if (this.hasAttribute('empty-text')) {
      this._config.emptyText = this.getAttribute('empty-text') || TABLE_DEFAULTS.emptyText;
    }
    this._render();
  }

  attributeChangedCallback(name, oldVal, newVal) {
    if (oldVal === newVal) return;
    if (name === 'theme') {
      this._styles.setTheme(newVal);
      this._syncButtonsTheme();
      return;
    }
    if (name === 'aria-label') return void this._syncAriaLabel();
    if (name === 'variant') {
      this._config.variant = newVal || TABLE_DEFAULTS.variant;
      if (this.isConnected) this._render();
      return;
    }
    if (name === 'empty-text') {
      this._config.emptyText = newVal || TABLE_DEFAULTS.emptyText;
      if (this.isConnected) this._render();
    }
  }

  /* ── Propiedades reflejadas ── */

  get variant() {
    return this._config.variant || this.getAttribute('variant') || TABLE_DEFAULTS.variant;
  }

  set variant(val) {
    const next = val || TABLE_DEFAULTS.variant;
    this._config.variant = next;
    this.setAttribute('variant', next);
  }

  get density() {
    return this.getAttribute('density') || TABLE_DEFAULTS.density;
  }

  set density(val) {
    if (val) this.setAttribute('density', val);
    else this.removeAttribute('density');
  }

  get theme() { return getThemeAttr(this, TABLE_DEFAULTS.theme); }
  set theme(val) { setThemeAttr(this, val); }

  get striped() {
    return this.hasAttribute('striped');
  }

  set striped(flag) {
    this.toggleAttribute('striped', Boolean(flag));
  }

  get stickyHeader() {
    return this.hasAttribute('sticky-header');
  }

  set stickyHeader(flag) {
    this.toggleAttribute('sticky-header', Boolean(flag));
  }

  /* ── API pública del elemento ── */

  configure(cfg = {}) {
    const variant = cfg.variant || this.getAttribute('variant') || this._config.variant || TABLE_DEFAULTS.variant;
    const collapseState = cfg.collapseState || this._config.collapseState || { sections: {}, inactive: {} };
    collapseState.sections ||= {};
    collapseState.inactive ||= {};

    this._config = {
      variant,
      columns: Array.isArray(cfg.columns) ? cfg.columns : [],
      rows: Array.isArray(cfg.rows) ? cfg.rows : [],
      sections: Array.isArray(cfg.sections) ? cfg.sections : [],
      fixedColumns: Array.isArray(cfg.fixedColumns) ? cfg.fixedColumns : [],
      columnGroups: Array.isArray(cfg.columnGroups) ? cfg.columnGroups : [],
      collapseState,
      labels: { ...TABLE_DEFAULTS.labels, ...(cfg.labels || {}) },
      emptyText: cfg.emptyText ?? this.getAttribute('empty-text') ?? TABLE_DEFAULTS.emptyText,
      interactiveRows: Boolean(cfg.interactiveRows),
      preventContextMenu: Boolean(cfg.preventContextMenu)
    };

    if (cfg.variant) this.setAttribute('variant', variant);
    if (cfg.density !== undefined) this.density = cfg.density;
    if (cfg.theme !== undefined) this.theme = cfg.theme;
    if (cfg.striped !== undefined) this.striped = cfg.striped;
    if (cfg.stickyHeader !== undefined) this.stickyHeader = cfg.stickyHeader;
    if (cfg.ariaLabel !== undefined) {
      if (cfg.ariaLabel) this.setAttribute('aria-label', cfg.ariaLabel);
      else this.removeAttribute('aria-label');
    }

    const allRows = variant === 'sectioned'
      ? this._config.sections.flatMap(s => s.rows || [])
      : this._config.rows;
    const preSelected = allRows.find(r => r?.selected);
    this._selectedRowId = preSelected ? String(preSelected.id) : null;

    this._render();
  }

  setSelectedRow(rowId) {
    this._selectedRowId = rowId == null ? null : String(rowId);
    this._table.querySelectorAll('tr.tbl-data-row.is-selected').forEach(tr => tr.classList.remove('is-selected'));
    if (this._selectedRowId != null) {
      this._table
        .querySelector(`tr.tbl-data-row[data-tbl-row="${CSS.escape(this._selectedRowId)}"]`)
        ?.classList.add('is-selected');
    }
  }

  hasActiveEditor() {
    return Boolean(this.shadowRoot.querySelector('.tbl-editor-area'));
  }

  getActiveEditorValue() {
    return this.shadowRoot.querySelector('.tbl-editor-area')?.value ?? '';
  }

  focusActiveEditor() {
    const ta = this.shadowRoot.querySelector('.tbl-editor-area');
    if (!ta) return;
    ta.focus();
    ta.setSelectionRange(ta.value.length, ta.value.length);
  }

  setEditorBusy(busy) {
    const btn = this.shadowRoot.querySelector('[data-tbl-editor-action="save"]');
    if (btn) btn.disabled = Boolean(busy);
  }

  setVisible(visible) { setElementVisible(this, visible); }

  resetCollapseState() {
    this._config.collapseState = { sections: {}, inactive: {} };
  }

  getExpandedRows() {
    return new Set(this._expandedRows);
  }

  setExpandedRows(ids = []) {
    this._expandedRows = new Set([...ids].map(String));
  }

  pruneExpandedRows(validIds) {
    const valid = validIds instanceof Set ? validIds : new Set(validIds);
    for (const id of [...this._expandedRows]) {
      if (!valid.has(id)) this._expandedRows.delete(id);
    }
  }

  deleteExpandedRow(rowId) {
    if (rowId != null) this._expandedRows.delete(String(rowId));
  }

  resetViewState() {
    this.resetCollapseState();
    this._expandedRows.clear();
  }

  _syncButtonsTheme() {
    const t = this.theme;
    this._table.querySelectorAll('qa-button, qa-badge').forEach(el => { el.theme = t; });
  }

  /* ── Internos: atributos ── */

  _syncAriaLabel() {
    const lbl = this.getAttribute('aria-label');
    if (lbl) this._table.setAttribute('aria-label', lbl);
    else this._table.removeAttribute('aria-label');
  }

  /* ── Renderizado por variante ── */

  _render() {
    if (this._config.variant === 'grouped-columns') this._renderGroupedColumns();
    else if (this._config.variant === 'sectioned' || this._config.sections.length) this._renderSectioned();
    else this._renderPlain();
  }

  _renderPlain() {
    const { columns, rows, emptyText } = this._config;
    const theadHtml = this._renderTheadSimple(columns);
    const colCount = Math.max(1, columns.length);
    const bodyHtml = rows.length
      ? rows.map(r => this._renderDataRow(r, columns)).join('')
      : `<tr><td colspan="${colCount}" class="tbl-empty">${escapeHtml(emptyText)}</td></tr>`;
    this._table.innerHTML = `${theadHtml}<tbody part="tbody">${bodyHtml}</tbody>`;
  }

  _renderTheadSimple(columns) {
    if (!columns.length) return '';
    return `<thead part="thead"><tr>${columns.map(col => {
      const classes = [];
      if (col.className) classes.push(col.className);
      if (col.align) classes.push(`align-${col.align}`);
      const attrs = [];
      if (col.title) attrs.push(`title="${escapeHtml(col.title)}"`);
      if (classes.length) attrs.push(`class="${escapeHtml(classes.join(' '))}"`);
      return `<th${attrs.length ? ' ' + attrs.join(' ') : ''}>${escapeHtml(col.label ?? '')}</th>`;
    }).join('')}</tr></thead>`;
  }

  _renderDataRow(row, columns) {
    const rowId = String(row.id ?? '');
    const cls = [
      'tbl-data-row',
      this._config.interactiveRows ? 'is-clickable' : '',
      row.inactive ? 'is-inactive' : '',
      rowId && rowId === this._selectedRowId ? 'is-selected' : '',
      row.className || ''
    ].filter(Boolean).join(' ');

    const cellsHtml = (row.cells || []).map((cell, ci) => {
      const col = columns[ci] || null;
      return renderCellHtml(cell, {
        col,
        rowId,
        colKey: col?.key ?? String(ci),
        labels: this._config.labels,
        theme: this.theme
      });
    }).join('');

    return `<tr class="${escapeHtml(cls)}" data-tbl-row="${escapeHtml(rowId)}">${cellsHtml}</tr>`;
  }

  _renderSectioned() {
    const { columns, sections, collapseState, labels, emptyText } = this._config;
    const theadHtml = this._renderTheadSimple(columns);
    const colCount = Math.max(1, columns.length);
    const bodyParts = [];

    for (const sec of sections) {
      const rows = sec.rows || [];
      if (!rows.length) continue;

      const activeRows = rows.filter(r => !r.inactive);
      const inactiveRows = rows.filter(r => r.inactive);
      const activeCount = activeRows.length;
      const inactiveCount = inactiveRows.length;
      const allInactive = activeCount === 0 && inactiveCount > 0;
      const hasMixed = activeCount > 0 && inactiveCount > 0;
      const hasForcedAny = rows.some(r => r.forceVisible);
      const hasForcedInactive = inactiveRows.some(r => r.forceVisible);

      const storedSec = collapseState.sections[sec.id];
      const defaultOpen = typeof sec.defaultOpen === 'boolean' ? sec.defaultOpen : !allInactive;
      const isSectionOpen = hasForcedAny
        ? true
        : (typeof storedSec === 'boolean' ? storedSec : defaultOpen);

      const storedInact = collapseState.inactive[sec.id];
      const isInactiveOpen = hasForcedInactive
        ? true
        : (typeof storedInact === 'boolean' ? storedInact : false);

      const badges = [];
      if (activeCount > 0) {
        badges.push(renderBadge({
          label: labels.activeCount(activeCount),
          tone: 'info',
          size: 'xs',
          pill: true,
          theme: this.theme
        }));
      }
      if (inactiveCount > 0) {
        badges.push(renderBadge({
          label: labels.inactiveCount(inactiveCount),
          tone: 'neutral',
          size: 'xs',
          pill: true,
          theme: this.theme
        }));
      }

      const secCls = [
        'tbl-sec-row',
        isSectionOpen ? 'is-open' : 'is-collapsed',
        allInactive ? 'is-all-inactive' : ''
      ].filter(Boolean).join(' ');

      bodyParts.push(
        `<tr class="${secCls}" data-tbl-sec="${escapeHtml(sec.id)}" tabindex="0" role="button" aria-expanded="${isSectionOpen}">` +
          `<td colspan="${colCount}">` +
            `<div class="tbl-sec-inner">` +
              chevron(isSectionOpen) +
              `<span class="tbl-sec-title">${escapeHtml(sec.title)}</span>` +
              `<span class="tbl-sec-badges">${badges.join('')}</span>` +
            `</div>` +
          `</td>` +
        `</tr>`
      );

      if (!isSectionOpen) continue;

      if (allInactive) {
        for (const r of inactiveRows) bodyParts.push(this._renderDataRow(r, columns));
        continue;
      }

      for (const r of activeRows) bodyParts.push(this._renderDataRow(r, columns));

      if (hasMixed) {
        const subText = isInactiveOpen
          ? labels.hideInactive(inactiveCount)
          : labels.showInactive(inactiveCount);
        bodyParts.push(
          `<tr class="tbl-subsec-row${isInactiveOpen ? ' is-open' : ''}" data-tbl-subsec="${escapeHtml(sec.id)}" tabindex="0" role="button" aria-expanded="${isInactiveOpen}">` +
            `<td colspan="${colCount}">` +
              `<div class="tbl-subsec-inner">` +
                chevron(isInactiveOpen) +
                `<span>${escapeHtml(subText)}</span>` +
              `</div>` +
            `</td>` +
          `</tr>`
        );

        if (isInactiveOpen) {
          for (const r of inactiveRows) bodyParts.push(this._renderDataRow(r, columns));
        }
      }
    }

    if (!bodyParts.length) {
      bodyParts.push(`<tr><td colspan="${colCount}" class="tbl-empty">${escapeHtml(emptyText)}</td></tr>`);
    }

    this._table.innerHTML = `${theadHtml}<tbody part="tbody">${bodyParts.join('')}</tbody>`;
  }

  _resolveColumnGroups() {
    const { columnGroups, collapseState } = this._config;
    return columnGroups
      .filter(g => (g.columns || []).length > 0)
      .map(g => {
        const cols = g.columns;
        const activeCols = cols.filter(c => !c.allInactive);
        const inactiveCols = cols.filter(c => c.allInactive);
        const allInactive = activeCols.length === 0 && inactiveCols.length > 0;
        const hasMixed = activeCols.length > 0 && inactiveCols.length > 0;

        const storedOpen = collapseState.sections[g.id];
        const defaultOpen = typeof g.defaultOpen === 'boolean' ? g.defaultOpen : !allInactive;
        const isOpen = typeof storedOpen === 'boolean' ? storedOpen : defaultOpen;
        const showInactive = Boolean(collapseState.inactive[g.id]);

        let visibleCols = [];
        if (isOpen) {
          visibleCols = allInactive
            ? inactiveCols
            : (showInactive ? [...activeCols, ...inactiveCols] : activeCols);
        }

        return {
          ...g,
          allInactive,
          hasMixed,
          activeCount: activeCols.length,
          inactiveCount: inactiveCols.length,
          isOpen,
          showInactive,
          visibleCols
        };
      });
  }

  _renderGroupedColumns() {
    const { fixedColumns, rows, labels, emptyText } = this._config;
    const theme = this.theme;
    const resolved = this._resolveColumnGroups();
    const hasOpenGroup = resolved.some(g => g.isOpen);
    const headerRowSpan = hasOpenGroup ? 2 : 1;

    const totalVisibleMetricCols = resolved.reduce(
      (sum, g) => sum + (g.isOpen ? g.visibleCols.length : 1),
      0
    );
    const totalDataCols = Math.max(1, fixedColumns.length + totalVisibleMetricCols);

    const topFixedHtml = fixedColumns.map(col =>
      `<th rowspan="${headerRowSpan}"${col.title ? ` title="${escapeHtml(col.title)}"` : ''}>${escapeHtml(col.label)}</th>`
    ).join('');

    const topGroupsHtml = resolved.map(g => {
      if (!g.isOpen) {
        const totalN = g.columns.length;
        const meta = g.allInactive ? labels.inactiveCount(totalN) : String(totalN);
        return `<th rowspan="${headerRowSpan}" class="tbl-colgrp tbl-grp-start tbl-colgrp-collapsed${g.allInactive ? ' is-all-inactive' : ''}" data-tbl-colgrp="${escapeHtml(g.id)}" tabindex="0" role="button" aria-expanded="false" title="${escapeHtml(labels.expandSectionTitle(g.title))}">` +
          `<div class="tbl-colgrp-inner">` +
            chevron(false) +
            `<span>${escapeHtml(g.title)}</span>` +
            renderBadge({ label: meta, tone: 'neutral', size: 'xs', pill: true, theme }) +
          `</div>` +
        `</th>`;
      }

      const subTitle = g.showInactive ? labels.hideInactiveColsTitle : labels.showInactiveColsTitle;
      const subBtn = g.hasMixed
        ? renderButton({
            label: `${g.showInactive ? '−' : '+'}${g.inactiveCount} sin uso`,
            size: 'xs',
            pill: true,
            theme,
            className: 'tbl-colgrp-subbtn',
            title: subTitle,
            ariaExpanded: String(g.showInactive),
            dataset: { tblColgrpSub: g.id }
          })
        : '';

      return `<th colspan="${g.visibleCols.length}" class="tbl-colgrp tbl-grp-start is-open" data-tbl-colgrp="${escapeHtml(g.id)}" tabindex="0" role="button" aria-expanded="true" title="${escapeHtml(labels.collapseSectionTitle(g.title))}">` +
        `<div class="tbl-colgrp-inner">` +
          chevron(true) +
          `<span>${escapeHtml(g.title)}</span>` +
          subBtn +
        `</div>` +
      `</th>`;
    }).join('');

    const subHeadersHtml = hasOpenGroup
      ? `<tr>${resolved.flatMap(g =>
          g.isOpen
            ? g.visibleCols.map((col, idx) =>
                `<th class="${idx === 0 ? 'tbl-grp-start' : ''}${col.allInactive ? ' tbl-col-inactive' : ''}"${col.title ? ` title="${escapeHtml(col.title)}"` : ''}>${escapeHtml(col.label)}</th>`
              )
            : []
        ).join('')}</tr>`
      : '';

    const tbodyHtml = rows.length
      ? rows.map((row, idx) => {
          const rowKey = String(row.id ?? '');
          const isExp = Boolean(
            row.expandable && (row.expanded !== undefined ? row.expanded : (rowKey && this._expandedRows.has(rowKey)))
          );
          if (row.expandable && rowKey && row.expanded !== undefined) {
            if (row.expanded) this._expandedRows.add(rowKey);
            else this._expandedRows.delete(rowKey);
          }

          const toggleIcon = row.expandable
            ? chevron(isExp, 'toggle-icon')
            : '';
          const nameContent = row.nameHtml !== undefined
            ? row.nameHtml
            : `${escapeHtml(row.name ?? '')}${renderBadgesHtml(row.badges, theme)}`;
          const actionBtn = renderActionButtonHtml(row.actionButton, theme) + renderBadgesHtml(row.actionBadges, theme);

          const nameCell =
            `<td class="${row.expandable ? 'row-name toggleable' : 'row-name'}"${isExp ? ' rowspan="2"' : ''} data-row-idx="${idx}" data-row-id="${escapeHtml(rowKey)}" title="${escapeHtml(row.nameTitle || '')}">` +
              `${toggleIcon}${nameContent}${actionBtn}` +
            `</td>`;

          const fixedCellsHtml = (row.fixedCells || []).map(c => renderCellHtml(c, { labels, theme })).join('');

          const groupCellsHtml = resolved.map(g => {
            if (!g.isOpen) {
              return `<td class="tbl-grp-start tbl-cell-collapsed" title="${escapeHtml(labels.collapsedSectionTitle(g.title))}">—</td>`;
            }
            return g.visibleCols.map((col, ci) => {
              const cell = row.cells?.[col.key] || { text: '—' };
              return renderCellHtml(
                {
                  ...cell,
                  className: [ci === 0 ? 'tbl-grp-start' : '', cell.className || ''].filter(Boolean).join(' ')
                },
                { col, rowId: rowKey, colKey: col.key, labels, theme }
              );
            }).join('');
          }).join('');

          const rowCls = [row.highlight ? 'tbl-row-highlight' : '', row.highlight === 'muted' ? 'tbl-row-highlight-muted' : '', row.className || ''].filter(Boolean).join(' ');
          let html = `<tr${rowCls ? ` class="${escapeHtml(rowCls)}"` : ''}>${nameCell}${fixedCellsHtml}${groupCellsHtml}</tr>`;

          if (row.expandable) {
            const tone = row.detailTone || row.detailClass || 'pass';
            const detailInner = row.detailHtml !== undefined
              ? row.detailHtml
              : `${row.detailPrefix ? `<b>${escapeHtml(row.detailPrefix)}</b> ` : ''}${escapeHtml(row.detailText ?? '')}`;
            html += `<tr class="desc-row ${escapeHtml(tone)}${isExp ? '' : ' hidden'}" data-desc-idx="${idx}">` +
              `<td colspan="${Math.max(1, totalDataCols - 1)}">${detailInner}</td>` +
            `</tr>`;
          }
          return html;
        }).join('')
      : `<tr><td colspan="${totalDataCols}" class="tbl-empty">${escapeHtml(emptyText)}</td></tr>`;

    this._table.innerHTML =
      `<thead part="thead"><tr>${topFixedHtml}${topGroupsHtml}</tr>${subHeadersHtml}</thead>` +
      `<tbody part="tbody">${tbodyHtml}</tbody>`;
  }

  /* ── Acciones y eventos ── */

  _toggleSection(id, isColGroup = false) {
    const item = isColGroup
      ? this._config.columnGroups.find(x => x.id === id)
      : this._config.sections.find(s => s.id === id);
    if (!item) return;
    const list = isColGroup ? (item.columns || []) : (item.rows || []);
    const allInactive = list.length > 0 && list.every(x => (isColGroup ? x.allInactive : x.inactive));
    const defaultOpen = typeof item.defaultOpen === 'boolean' ? item.defaultOpen : !allInactive;
    const cur = typeof this._config.collapseState.sections[id] === 'boolean'
      ? this._config.collapseState.sections[id]
      : defaultOpen;
    const next = !cur;
    this._config.collapseState.sections[id] = next;
    this._render();
    this._emit('section-toggle', { sectionId: id, open: next });
  }

  _toggleInactive(id) {
    const next = !Boolean(this._config.collapseState.inactive[id]);
    this._config.collapseState.inactive[id] = next;
    this._render();
    this._emit('inactive-toggle', { sectionId: id, open: next });
  }

  _emitEditorAction(editorEl, action) {
    const rowId = editorEl.dataset.tblEditorRow || '';
    const colKey = editorEl.dataset.tblEditorCol || '';
    if (action === 'save') {
      const value = editorEl.querySelector('.tbl-editor-area')?.value ?? '';
      this._emit('cell-edit-save', { rowId, colKey, value });
    } else {
      this._emit('cell-edit-cancel', { rowId, colKey });
    }
  }

  _emit(name, detail) {
    this.dispatchEvent(new CustomEvent(name, { bubbles: true, composed: true, detail }));
  }

  _hasTextSelection() {
    try {
      const sel = (this.shadowRoot.getSelection?.() || window.getSelection?.())?.toString().trim();
      return Boolean(sel);
    } catch (_) {
      return false;
    }
  }

  _onClick(e) {
    const edBtn = e.target.closest('[data-tbl-editor-action]');
    if (edBtn && this._table.contains(edBtn)) {
      e.stopPropagation();
      const editorEl = edBtn.closest('.tbl-editor');
      if (editorEl) this._emitEditorAction(editorEl, edBtn.dataset.tblEditorAction);
      return;
    }

    const secRow = e.target.closest('tr.tbl-sec-row[data-tbl-sec]');
    if (secRow && this._table.contains(secRow)) {
      e.stopPropagation();
      this._toggleSection(secRow.dataset.tblSec, false);
      return;
    }

    const subRow = e.target.closest('tr.tbl-subsec-row[data-tbl-subsec]');
    if (subRow && this._table.contains(subRow)) {
      e.stopPropagation();
      this._toggleInactive(subRow.dataset.tblSubsec);
      return;
    }

    const colSubBtn = e.target.closest('[data-tbl-colgrp-sub]');
    if (colSubBtn && this._table.contains(colSubBtn)) {
      e.stopPropagation();
      this._toggleInactive(colSubBtn.dataset.tblColgrpSub);
      return;
    }

    const grpTh = e.target.closest('th[data-tbl-colgrp]');
    if (grpTh && this._table.contains(grpTh)) {
      e.stopPropagation();
      this._toggleSection(grpTh.dataset.tblColgrp, true);
      return;
    }

    const actionEl = e.target.closest('[data-action]');
    if (actionEl && this._table.contains(actionEl)) {
      e.stopPropagation();
      this._emit('row-action', {
        action: actionEl.dataset.action,
        dataset: { ...actionEl.dataset },
        originalEvent: e
      });
      return;
    }

    const nameCell = e.target.closest('td.row-name.toggleable');
    if (nameCell && this._table.contains(nameCell)) {
      const idx = Number(nameCell.dataset.rowIdx);
      const rowId = nameCell.dataset.rowId;
      const descRow = this._table.querySelector(`tr.desc-row[data-desc-idx="${idx}"]`);
      if (!descRow) return;
      const hidden = descRow.classList.toggle('hidden');
      nameCell.rowSpan = hidden ? 1 : 2;
      const icon = nameCell.querySelector('.toggle-icon');
      icon?.classList.toggle('is-open', !hidden);
      if (this._config.rows[idx]) this._config.rows[idx].expanded = !hidden;
      if (rowId) {
        if (!hidden) this._expandedRows.add(rowId);
        else this._expandedRows.delete(rowId);
      }
      this._emit('row-toggle', { rowId, expanded: !hidden });
      return;
    }

    if (e.target.closest('.tbl-editor, button, qa-button, textarea, input, a')) return;
    if (this._hasTextSelection()) return;

    const dataRow = e.target.closest('tr.tbl-data-row[data-tbl-row]');
    if (!dataRow || !this._table.contains(dataRow)) return;
    this._emit('row-click', {
      rowId: dataRow.dataset.tblRow,
      originalEvent: e,
      rowEl: dataRow
    });
  }

  _onContextMenu(e) {
    if (e.target.closest('.tbl-editor, textarea, input')) return;
    const dataRow = e.target.closest('tr.tbl-data-row[data-tbl-row]');
    if (!dataRow || !this._table.contains(dataRow)) return;
    if (this._config.preventContextMenu) e.preventDefault();
    this._emit('row-contextmenu', {
      rowId: dataRow.dataset.tblRow,
      originalEvent: e,
      rowEl: dataRow
    });
  }

  _onKeyDown(e) {
    if (e.target.classList?.contains('tbl-editor-area')) {
      const editorEl = e.target.closest('.tbl-editor');
      if (!editorEl) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        this._emitEditorAction(editorEl, 'cancel');
      } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        this._emitEditorAction(editorEl, 'save');
      }
      return;
    }

    if (e.key !== 'Enter' && e.key !== ' ') return;

    const secRow = e.target.closest('tr.tbl-sec-row[data-tbl-sec]');
    if (secRow && this._table.contains(secRow)) {
      e.preventDefault();
      const id = secRow.dataset.tblSec;
      this._toggleSection(id, false);
      this._table.querySelector(`tr.tbl-sec-row[data-tbl-sec="${CSS.escape(id)}"]`)?.focus();
      return;
    }

    const subRow = e.target.closest('tr.tbl-subsec-row[data-tbl-subsec]');
    if (subRow && this._table.contains(subRow)) {
      e.preventDefault();
      const id = subRow.dataset.tblSubsec;
      this._toggleInactive(id);
      this._table.querySelector(`tr.tbl-subsec-row[data-tbl-subsec="${CSS.escape(id)}"]`)?.focus();
      return;
    }

    const grpTh = e.target.closest('th[data-tbl-colgrp]');
    if (grpTh && this._table.contains(grpTh) && !e.target.closest('[data-tbl-colgrp-sub]')) {
      e.preventDefault();
      const id = grpTh.dataset.tblColgrp;
      this._toggleSection(id, true);
      this._table.querySelector(`th[data-tbl-colgrp="${CSS.escape(id)}"]`)?.focus();
    }
  }
}

if (!customElements.get(TAG_NAME)) {
  customElements.define(TAG_NAME, QaTable);
}

export function createTable(target = null, cfg = {}) {
  const {
    onRowClick = null,
    onRowContextMenu = null,
    onToggleSection = null,
    onToggleInactive = null,
    onToggleRow = null,
    onAction = null,
    onCellEditSave = null,
    onCellEditCancel = null,
    onScroll = null,
    ...restCfg
  } = cfg;

  const tableEl = setupFactory(target, TAG_NAME, {
    'row-click': onRowClick ? e => onRowClick(e.detail.rowId, e.detail.originalEvent, e.detail.rowEl) : null,
    'row-contextmenu': onRowContextMenu ? e => onRowContextMenu(e.detail.rowId, e.detail.originalEvent, e.detail.rowEl) : null,
    'section-toggle': onToggleSection ? e => onToggleSection(e.detail.sectionId, e.detail.open) : null,
    'inactive-toggle': onToggleInactive ? e => onToggleInactive(e.detail.sectionId, e.detail.open) : null,
    'row-toggle': onToggleRow ? e => onToggleRow(e.detail.rowId, e.detail.expanded) : null,
    'row-action': onAction ? e => onAction(e.detail.action, e.detail.dataset, e.detail.originalEvent) : null,
    'cell-edit-save': onCellEditSave ? e => onCellEditSave(e.detail.rowId, e.detail.colKey, e.detail.value) : null,
    'cell-edit-cancel': onCellEditCancel ? e => onCellEditCancel(e.detail.rowId, e.detail.colKey) : null,
    'table-scroll': onScroll ? () => onScroll() : null
  }, controllers);
  if (!tableEl) return null;

  tableEl.configure({
    ...restCfg,
    interactiveRows: restCfg.interactiveRows ?? Boolean(onRowClick || onRowContextMenu),
    preventContextMenu: restCfg.preventContextMenu ?? Boolean(onRowContextMenu)
  });
  return tableEl;
}

export function createSectionedTable(target = null, cfg = {}) {
  return createTable(target, {
    density: 'compact',
    ...cfg,
    variant: 'sectioned'
  });
}

export function createGroupedColumnsTable(target = null, cfg = {}) {
  return createTable(target, {
    ...cfg,
    variant: 'grouped-columns'
  });
}
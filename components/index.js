// components/index.js — ÚNICO punto de salida de components/ hacia features/ y src/.
//
// Re-exporta los servicios comunes y todos los componentes (por niveles internos).

import {
  $,
  escapeHtml,
  resolveHostElement,
  normalizeTheme,
  getThemeAttr,
  setThemeAttr,
  setElementVisible,
  createStyleManager,
  applyStyleAttr,
  syncStyleAttrs,
  applyColorMap,
  showToast,
  copiarAlPortapapeles,
  descargarBlob
} from './common.js';
import {
  createButton,
  renderButton
} from './button/button.js';
import {
  createSegmentedSwitch
} from './switch/switch.js';
import {
  createTable,
  createSectionedTable,
  createGroupedColumnsTable
} from './table/table.js';
import {
  createEditor
} from './editor/editor.js';
import {
  absoluteBands,
  evolutionBands,
  createChart,
  createLineChart,
  createBarChart,
  createEditableLineChart,
  chartToPng
} from './chart/chart.js';

export {
  $,
  escapeHtml,
  resolveHostElement,
  normalizeTheme,
  getThemeAttr,
  setThemeAttr,
  setElementVisible,
  createStyleManager,
  applyStyleAttr,
  syncStyleAttrs,
  applyColorMap,
  showToast,
  copiarAlPortapapeles,
  descargarBlob,
  createButton,
  renderButton,
  createSegmentedSwitch,
  createTable,
  createSectionedTable,
  createGroupedColumnsTable,
  createEditor,
  absoluteBands,
  evolutionBands,
  createChart,
  createLineChart,
  createBarChart,
  createEditableLineChart,
  chartToPng
};
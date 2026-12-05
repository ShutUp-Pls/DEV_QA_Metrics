// components/index.js — ÚNICO punto de salida de components/ hacia features/ y src/.

export {
  $,
  escapeHtml,
  resolveHostElement,
  setupFactory,
  normalizeTheme,
  getThemeAttr,
  setThemeAttr,
  setElementVisible,
  createStyleManager,
  showToast,
  copiarAlPortapapeles,
  descargarBlob,
  median,
  mean,
  clamp,
  approxEq,
  rgb,
  escapeRegExp,
  fmt
} from './common.js';
export { renderButton } from './button/button.js';
export { createSegmentedSwitch } from './switch/switch.js';
export {
  createTable,
  createSectionedTable,
  createGroupedColumnsTable
} from './table/table.js';
export { createEditor } from './editor/editor.js';
export { createSheet } from './sheet/sheet.js';
export {
  absoluteBands,
  evolutionBands,
  createChart,
  createLineChart,
  createBarChart,
  createEditableLineChart,
  chartToPng
} from './chart/chart.js';
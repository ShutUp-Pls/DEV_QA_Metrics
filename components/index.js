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
  fmt,
  scoreColor,
  readableTextColor
} from './common.js';
export { renderButton } from './button/button.js';
export { createSegmentedSwitch } from './switch/switch.js';
export { renderBadge } from './badge/badge.js';
export { renderScore } from './score/score.js';
export { createTimeline } from './timeline/timeline.js';
export { createTabs } from './tabs/tabs.js';
export { createSelector } from './selector/selector.js';
export { createModal } from './modal/modal.js';
export { createContextMenu } from './context-menu/context-menu.js';
export { createChecklist } from './checklist/checklist.js';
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
// components/index.js — ÚNICO punto de salida de components/ hacia features/ y src/.
//
// Re-exporta los servicios comunes, todos los componentes (por niveles internos)
// y conecta el módulo autónomo runner/console.js con los servicios de common.js.

import {
  THEMES_CSS_URL,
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
import {
  initRunner as initRawRunner,
  updateContext
} from '../runner/console.js';

/** Consola de pytest conectada con los servicios de interfaz de `components/common.js`. */
export function initRunner(cfg = {}) {
  return initRawRunner({
    ...cfg,
    ui: {
      showToast,
      copiarAlPortapapeles,
      ...(cfg.ui || {})
    }
  });
}

export {
  THEMES_CSS_URL,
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
  chartToPng,
  updateContext
};
// components/chart/chart.js — COMPONENTE NIVEL 1: gráficos (<qa-chart>).
//
// Hereda directamente <qa-switch> y <qa-button> (Nivel 0) y consume ../common.js.
// Por defecto (theme="default" u omitido) usa ./chart.css (placeholder).
// Con cualquier otro theme (ej. "light", "dark") carga components/themes.css
// y propaga el tema a sus componentes hijos.

import {
  escapeHtml,
  createStyleManager,
  resolveHostElement,
  getThemeAttr,
  setThemeAttr,
  applyStyleAttr,
  syncStyleAttrs,
  applyColorMap
} from '../common.js';
import { createSegmentedSwitch } from '../switch/switch.js';
import { renderButton } from '../button/button.js';

const TAG_NAME = 'qa-chart';
const CSS_URL = new URL('./chart.css', import.meta.url).href;

const STYLE_ATTR_MAP = {
  bg: '--ch-bg',
  color: '--ch-color',
  muted: '--ch-muted',
  'border-color': '--ch-border',
  accent: '--ch-accent',
  'accent-hover': '--ch-accent-hover',
  'chart-bg': '--ch-chart-bg',
  'panel-bg': '--ch-panel-bg',
  'custom-bg': '--ch-custom-bg',
  'custom-border': '--ch-custom-border',
  'custom-color': '--ch-custom-color',
  radius: '--ch-radius',
  height: '--ch-height'
};

const COLOR_PROP_MAP = {
  bg: '--ch-bg',
  color: '--ch-color',
  muted: '--ch-muted',
  border: '--ch-border',
  borderColor: '--ch-border',
  accent: '--ch-accent',
  accentHover: '--ch-accent-hover',
  chartBg: '--ch-chart-bg',
  panelBg: '--ch-panel-bg',
  inputBg: '--ch-input-bg',
  inputBorder: '--ch-input-border',
  customBg: '--ch-custom-bg',
  customBorder: '--ch-custom-border',
  customColor: '--ch-custom-color',
  radius: '--ch-radius',
  height: '--ch-height'
};

/* ══════════════════════════════════════════════════════════════════════
 * 1 · Paleta y geometría de bandas
 * ══════════════════════════════════════════════════════════════════════ */

const BAND_COLORS = {
  maxActual:  'rgba(22, 163, 74, 0.15)',
  actualObj:  'rgba(220, 38, 38, 0.16)',
  overMax:    'rgba(220, 38, 38, 0.24)',
  objActual:  'rgba(16, 185, 129, 0.22)',
  objMin:     'rgba(59, 130, 246, 0.14)',
  underMin:   'rgba(148, 163, 184, 0.14)',
  dupOk:      'rgba(22, 163, 74, 0.14)',
  dupRisk:    'rgba(245, 158, 11, 0.16)',
  dupCrit:    'rgba(220, 38, 38, 0.14)'
};

export function absoluteBands({ ok, risk, v, colors } = {}) {
  const pal = colors ? { ...BAND_COLORS, ...colors } : BAND_COLORS;
  return [
    { from: 0, to: ok, color: pal.dupOk },
    { from: ok, to: risk, color: pal.dupRisk },
    { from: risk, to: 'max', color: pal.dupCrit }
  ];
}

export function evolutionBands({ hMin, target, hMax, v, colors } = {}) {
  if (target == null || hMax == null) return [];
  const pal = colors ? { ...BAND_COLORS, ...colors } : BAND_COLORS;
  const low = hMin == null ? target : Math.min(hMin, target);

  if (v == null) {
    return [
      { from: target, to: hMax, color: pal.underMin },
      { from: low, to: target, color: pal.objMin }
    ];
  }
  if (v > hMax) {
    return [
      { from: hMax, to: v, color: pal.overMax },
      { from: target, to: hMax, color: pal.actualObj },
      { from: low, to: target, color: pal.objMin }
    ];
  }
  if (v >= target) {
    return [
      { from: v, to: hMax, color: pal.maxActual },
      { from: target, to: v, color: pal.actualObj },
      { from: low, to: target, color: pal.objMin }
    ];
  }
  if (v >= low) {
    return [
      { from: target, to: hMax, color: pal.maxActual },
      { from: v, to: target, color: pal.objActual },
      { from: low, to: v, color: pal.objMin }
    ];
  }
  return [
    { from: target, to: hMax, color: pal.actualObj },
    { from: low, to: target, color: pal.objMin },
    { from: v, to: low, color: pal.underMin }
  ];
}

/* ══════════════════════════════════════════════════════════════════════
 * 2 · Plugins de Chart.js
 * ══════════════════════════════════════════════════════════════════════ */

const bgPlugin = {
  id: 'bg',
  beforeDraw(ch, _, o) {
    const x = ch.ctx;
    x.save();
    x.fillStyle = o?.color || '#fff';
    x.fillRect(0, 0, ch.width, ch.height);
    x.restore();
  }
};

const lastFailPlugin = {
  id: 'lastFail',
  afterDatasetsDraw(ch, _, o) {
    if (o?.x == null) return;
    const px = ch.scales.x.getPixelForValue(o.x), y = ch.scales.y, c = ch.ctx;
    c.save();
    c.beginPath();
    c.moveTo(px, y.top);
    c.lineTo(px, y.bottom);
    c.lineWidth = 1.5;
    c.strokeStyle = o.color || '#dc2626';
    c.setLineDash([5, 4]);
    c.stroke();
    c.restore();
  }
};

const metricBandsPlugin = {
  id: 'metricBands',
  beforeDatasetsDraw(ch, _, o) {
    if (!o?.bands?.length) return;
    const area = ch.chartArea;
    const yScale = ch.scales.y;
    if (!area || !yScale) return;

    const ctx = ch.ctx;
    const x = area.left;
    const w = area.right - area.left;

    ctx.save();
    ctx.beginPath();
    ctx.rect(area.left, area.top, w, area.bottom - area.top);
    ctx.clip();

    for (const band of o.bands) {
      const fromVal = band.from;
      const toVal = band.to === 'max' ? yScale.max : band.to;
      if (fromVal == null || toVal == null || toVal <= fromVal) continue;
      const yA = yScale.getPixelForValue(fromVal);
      const yB = yScale.getPixelForValue(toVal);
      const top = Math.min(yA, yB);
      const h = Math.abs(yB - yA);
      if (h > 0.25) {
        ctx.fillStyle = band.color;
        ctx.fillRect(x, top, w, h);
      }
    }

    if (o.actualY != null) {
      const py = yScale.getPixelForValue(o.actualY);
      if (py >= area.top && py <= area.bottom) {
        ctx.beginPath();
        ctx.moveTo(area.left, py);
        ctx.lineTo(area.right, py);
        ctx.lineWidth = 1.2;
        ctx.strokeStyle = o.actualLineColor || 'rgba(37, 99, 235, 0.55)';
        ctx.setLineDash([3, 3]);
        ctx.stroke();
      }
    }

    ctx.restore();
  }
};

const dragStates = new WeakMap();
const DRAG_HIT_PX = 7;

function snapDragValue(val, yMin, yMax, step) {
  if (step != null && step > 0) {
    return Math.round(val / step) * step;
  }
  const span = Math.abs(yMax - yMin) || 1;
  const decimals = span >= 100 ? 1 : span >= 10 ? 2 : span >= 1 ? 3 : span >= 0.1 ? 4 : 5;
  const factor = 10 ** decimals;
  return Math.round(val * factor) / factor;
}

function fmtDragVal(v, fmtFn) {
  if (typeof fmtFn === 'function') return fmtFn(v);
  if (v == null || !Number.isFinite(v)) return '-';
  return v === 0 ? '0' : String(Number(v.toPrecision(4)));
}

function fillRoundedRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h - r);
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  ctx.lineTo(x + r, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
  ctx.fill();
}

const dragLinesPlugin = {
  id: 'dragLines',
  afterInit(chart) {
    const opts = chart.options?.plugins?.dragLines;
    if (!opts?.items?.length) return;

    const canvas = chart.canvas;
    const st = {
      items: opts.items.map(it => ({ ...it })),
      values: Object.fromEntries(opts.items.map(it => [it.key, it.value])),
      origValues: Object.fromEntries(opts.items.map(it => [it.key, it.value])),
      origBands: chart.options?.plugins?.metricBands?.bands || [],
      hoveredKey: null,
      draggingKey: null,
      pointerId: null,
      startY: 0,
      moved: false,
      lockedY: null,
      busy: false,
      handlers: null
    };

    const getPos = e => {
      const rect = canvas.getBoundingClientRect();
      return { x: e.clientX - rect.left, y: e.clientY - rect.top };
    };

    const hitTest = (x, y) => {
      const area = chart.chartArea;
      const yScale = chart.scales?.y;
      if (!area || !yScale) return null;
      if (x < area.left - 6 || x > area.right + 6 || y < area.top - 8 || y > area.bottom + 8) {
        return null;
      }

      const hits = [];
      for (const it of st.items) {
        const val = st.values[it.key];
        if (val == null || !Number.isFinite(val)) continue;
        const py = yScale.getPixelForValue(val);
        if (py < area.top - 10 || py > area.bottom + 10) continue;
        const dist = Math.abs(y - py);
        if (dist <= DRAG_HIT_PX) hits.push({ it, py, dist });
      }
      if (!hits.length) return null;

      const minDist = Math.min(...hits.map(h => h.dist));
      const close = hits.filter(h => h.dist - minDist <= 1.5);
      if (close.length === 1) return close[0].it;

      if (y < close[0].py - 1) return close[0].it;
      if (y > close[0].py + 1) return close[close.length - 1].it;
      return close[Math.floor(close.length / 2)].it;
    };

    const clampValue = (it, raw) => {
      let v = raw;
      if (it.min != null) v = Math.max(v, it.min);
      if (it.max != null) v = Math.min(v, it.max);
      if (it.minKey && st.values[it.minKey] != null) v = Math.max(v, st.values[it.minKey]);
      if (it.maxKey && st.values[it.maxKey] != null) v = Math.min(v, st.values[it.maxKey]);
      return v;
    };

    const lockYScale = () => {
      const yScale = chart.scales?.y;
      const yCfg = chart.options?.scales?.y;
      if (!yScale || !yCfg || st.lockedY) return;
      st.lockedY = { min: yCfg.min, max: yCfg.max, beginAtZero: yCfg.beginAtZero };
      yCfg.min = yScale.min;
      yCfg.max = yScale.max;
      yCfg.beginAtZero = false;
    };

    const restoreYScale = () => {
      const yCfg = chart.options?.scales?.y;
      if (!yCfg || !st.lockedY) return;
      yCfg.min = st.lockedY.min;
      yCfg.max = st.lockedY.max;
      yCfg.beginAtZero = st.lockedY.beginAtZero;
      st.lockedY = null;
    };

    const applyLivePreview = (key, val) => {
      st.values[key] = val;
      const it = st.items.find(x => x.key === key);
      if (it?.datasetIndex != null) {
        const ds = chart.data?.datasets?.[it.datasetIndex];
        if (ds) ds.data = Array(chart.data.labels.length).fill(val);
      }
      if (typeof opts.computeBands === 'function' && chart.options?.plugins?.metricBands) {
        chart.options.plugins.metricBands.bands = opts.computeBands({ ...st.values });
      }
      chart.update('none');
    };

    const revertPreview = () => {
      st.values = { ...st.origValues };
      for (const it of st.items) {
        if (it.datasetIndex != null) {
          const ds = chart.data?.datasets?.[it.datasetIndex];
          if (ds) ds.data = Array(chart.data.labels.length).fill(st.origValues[it.key]);
        }
      }
      if (chart.options?.plugins?.metricBands) {
        chart.options.plugins.metricBands.bands = st.origBands;
      }
      restoreYScale();
      if (chart.ctx) chart.update('none');
    };

    const setIdleCursor = () => {
      canvas.style.cursor = st.hoveredKey
        ? 'ns-resize'
        : (chart.$onPointClick ? 'pointer' : '');
    };

    const onPointerDown = e => {
      if (e.button !== 0 || st.busy) return;
      const { x, y } = getPos(e);
      const hit = hitTest(x, y);
      if (!hit) return;

      e.preventDefault();
      st.draggingKey = hit.key;
      st.hoveredKey = hit.key;
      st.pointerId = e.pointerId;
      st.startY = y;
      st.moved = false;
      chart.$suppressPointClick = true;

      lockYScale();
      chart.setActiveElements?.([]);
      chart.tooltip?.setActiveElements?.([], { x: 0, y: 0 });
      canvas.setPointerCapture?.(e.pointerId);
      canvas.style.cursor = 'ns-resize';
      chart.draw();
    };

    const onPointerMove = e => {
      const { x, y } = getPos(e);
      if (st.draggingKey) {
        const area = chart.chartArea;
        const yScale = chart.scales?.y;
        if (!area || !yScale) return;

        if (Math.abs(y - st.startY) >= 2) st.moved = true;
        const py = Math.max(area.top, Math.min(area.bottom, y));
        const raw = yScale.getValueForPixel(py);
        const it = st.items.find(k => k.key === st.draggingKey);
        if (!it || !Number.isFinite(raw)) return;

        const snapped = snapDragValue(raw, yScale.min, yScale.max, it.step);
        const nextVal = clampValue(it, snapped);
        applyLivePreview(it.key, nextVal);
        return;
      }

      if (st.busy) return;
      const hit = hitTest(x, y);
      const nextHover = hit ? hit.key : null;
      if (nextHover !== st.hoveredKey) {
        st.hoveredKey = nextHover;
        setIdleCursor();
        chart.draw();
      }
    };

    const finishDrag = commit => {
      if (!st.draggingKey) return;
      const key = st.draggingKey;
      const moved = st.moved;
      const nextVal = st.values[key];
      const origVal = st.origValues[key];
      const pid = st.pointerId;

      st.draggingKey = null;
      st.pointerId = null;
      st.moved = false;
      if (pid != null) {
        try { canvas.releasePointerCapture?.(pid); } catch (_) {}
      }
      setIdleCursor();
      setTimeout(() => { chart.$suppressPointClick = false; }, 0);

      if (!commit || !moved || Math.abs(nextVal - origVal) <= 1e-12) {
        revertPreview();
        return;
      }

      if (typeof opts.onCommit === 'function') {
        st.busy = true;
        Promise.resolve(opts.onCommit(key, nextVal, { ...st.values }))
          .then(res => {
            st.busy = false;
            if (res === false || (typeof res === 'string' && res)) {
              revertPreview();
            } else if (chart.ctx) {
              st.origValues[key] = nextVal;
              st.origBands = chart.options?.plugins?.metricBands?.bands || st.origBands;
              restoreYScale();
              chart.update('none');
            }
          })
          .catch(() => {
            st.busy = false;
            revertPreview();
          });
      } else {
        st.origValues[key] = nextVal;
        restoreYScale();
        chart.update('none');
      }
    };

    const onPointerUp = () => finishDrag(true);
    const onPointerCancel = () => finishDrag(false);
    const onPointerLeave = () => {
      if (st.draggingKey) return;
      if (st.hoveredKey) {
        st.hoveredKey = null;
        setIdleCursor();
        chart.draw();
      }
    };
    const onKeyDown = e => {
      if (e.key === 'Escape' && st.draggingKey) {
        e.preventDefault();
        finishDrag(false);
      }
    };

    canvas.addEventListener('pointerdown', onPointerDown);
    canvas.addEventListener('pointermove', onPointerMove);
    canvas.addEventListener('pointerup', onPointerUp);
    canvas.addEventListener('pointercancel', onPointerCancel);
    canvas.addEventListener('pointerleave', onPointerLeave);
    window.addEventListener('keydown', onKeyDown);

    st.handlers = { onPointerDown, onPointerMove, onPointerUp, onPointerCancel, onPointerLeave, onKeyDown };
    dragStates.set(chart, st);
  },

  afterDatasetsDraw(chart) {
    const st = dragStates.get(chart);
    const opts = chart.options?.plugins?.dragLines;
    if (!st || !opts?.items?.length) return;

    const area = chart.chartArea;
    const yScale = chart.scales?.y;
    if (!area || !yScale) return;

    const ctx = chart.ctx;
    const activeKey = st.draggingKey || st.hoveredKey;

    ctx.save();

    for (const it of st.items) {
      const val = st.values[it.key];
      if (val == null || !Number.isFinite(val)) continue;
      const py = yScale.getPixelForValue(val);
      if (py < area.top - 2 || py > area.bottom + 2) continue;
      ctx.beginPath();
      ctx.arc(area.right - 6, py, 3.2, 0, Math.PI * 2);
      ctx.fillStyle = '#fff';
      ctx.fill();
      ctx.lineWidth = 1.6;
      ctx.strokeStyle = it.color || '#2563eb';
      ctx.stroke();
    }

    if (activeKey) {
      const it = st.items.find(x => x.key === activeKey);
      const val = it ? st.values[activeKey] : null;
      if (it && val != null && Number.isFinite(val)) {
        const py = Math.max(area.top, Math.min(area.bottom, yScale.getPixelForValue(val)));
        const col = it.color || '#2563eb';

        ctx.save();
        ctx.beginPath();
        ctx.rect(area.left, area.top - 1, area.right - area.left, area.bottom - area.top + 2);
        ctx.clip();
        ctx.beginPath();
        ctx.moveTo(area.left, py);
        ctx.lineTo(area.right, py);
        ctx.lineWidth = st.draggingKey ? 2.4 : 2;
        ctx.strokeStyle = col;
        ctx.setLineDash(st.draggingKey ? [] : [4, 2]);
        ctx.stroke();
        ctx.restore();

        ctx.beginPath();
        ctx.arc(area.right - 6, py, 4.5, 0, Math.PI * 2);
        ctx.fillStyle = col;
        ctx.fill();
        ctx.lineWidth = 1.5;
        ctx.strokeStyle = '#fff';
        ctx.stroke();

        const text = `${it.label}: ${fmtDragVal(val, opts.formatValue)}`;
        ctx.font = '600 10.5px system-ui, sans-serif';
        const tw = ctx.measureText(text).width;
        const padX = 6, boxH = 18;
        const boxW = tw + padX * 2;
        const boxX = Math.max(area.left + 4, area.right - boxW - 15);
        const boxY = (py - boxH - 5 >= area.top + 2) ? (py - boxH - 5) : Math.min(area.bottom - boxH - 2, py + 5);

        ctx.fillStyle = col;
        fillRoundedRect(ctx, boxX, boxY, boxW, boxH, 4);
        ctx.fillStyle = '#fff';
        ctx.textBaseline = 'middle';
        ctx.fillText(text, boxX + padX, boxY + boxH / 2 + 0.5);
      }
    }

    ctx.restore();
  },

  beforeDestroy(chart) {
    const st = dragStates.get(chart);
    if (!st?.handlers) return;
    const c = chart.canvas;
    const h = st.handlers;
    c.removeEventListener('pointerdown', h.onPointerDown);
    c.removeEventListener('pointermove', h.onPointerMove);
    c.removeEventListener('pointerup', h.onPointerUp);
    c.removeEventListener('pointercancel', h.onPointerCancel);
    c.removeEventListener('pointerleave', h.onPointerLeave);
    window.removeEventListener('keydown', h.onKeyDown);
    dragStates.delete(chart);
  }
};

const pointClickListeners = new WeakMap();

if (window.Chart?.register) {
  window.Chart.register({
    id: 'pointClick',
    afterInit(chart) {
      const handler = evt => {
        if (chart.$suppressPointClick) {
          chart.$suppressPointClick = false;
          return;
        }
        const cb = chart.$onPointClick;
        const area = chart.chartArea;
        if (!cb || !area) return;

        const rect = chart.canvas.getBoundingClientRect();
        const x = evt.clientX - rect.left;
        const y = evt.clientY - rect.top;
        if (x < area.left || x > area.right || y < area.top || y > area.bottom) return;

        let elements;
        try {
          elements = chart.getElementsAtEventForMode(evt, 'index', { intersect: false }, false);
        } catch (_) {
          elements = chart.getElementsAtEventForMode(evt, 'nearest', { intersect: false }, false);
        }
        if (!elements?.length) return;

        cb(elements[0].index);
      };
      chart.canvas.addEventListener('click', handler);
      pointClickListeners.set(chart, handler);
    },
    beforeDestroy(chart) {
      const handler = pointClickListeners.get(chart);
      if (handler) {
        chart.canvas.removeEventListener('click', handler);
        pointClickListeners.delete(chart);
      }
    }
  });
}

/* ══════════════════════════════════════════════════════════════════════
 * 3 · Renderizadores Chart.js de bajo nivel (canvas puro)
 * ══════════════════════════════════════════════════════════════════════ */

function mkChart(cv, cfg, size, onPointClick) {
  if (!window.Chart || !cv) return null;
  if (!size) window.Chart.getChart?.(cv)?.destroy();
  const prevFontSize = Chart.defaults.font.size;
  Chart.defaults.font.size = size ? 10 : 12;
  if (size) { cv.width = size.w; cv.height = size.h; }
  cfg.plugins = [bgPlugin, metricBandsPlugin, lastFailPlugin, dragLinesPlugin];
  cfg.options = {
    animation: false,
    responsive: !size,
    maintainAspectRatio: false,
    devicePixelRatio: size ? 1.5 : window.devicePixelRatio,
    ...cfg.options
  };
  let ch;
  try {
    ch = new Chart(cv, cfg);
  } finally {
    if (size) Chart.defaults.font.size = prevFontSize;
  }
  ch.$onPointClick = onPointClick || null;
  if (!size && onPointClick) cv.style.cursor = 'pointer';
  return ch;
}

function renderLineOnCanvas(canvas, cfg = {}) {
  const {
    labels = [], datasets = [], bands = [], actualY = null,
    actualLineColor, lastFailIndex = null, lastFailColor,
    draggableLines = null,
    title = '', subtitle = '', legend = false,
    yMin = 0, yMax = null, xTicksLimit = 7, size = null, onPointClick = null,
    bgColor = '#ffffff', subtitleColor = '#4b5563', titleColor, tickColor, gridColor
  } = cfg;

  const yScale = {
    beginAtZero: yMin === 0,
    min: yMin || undefined,
    max: yMax ?? undefined,
    ...(tickColor ? { ticks: { color: tickColor } } : {}),
    ...(gridColor ? { grid: { color: gridColor } } : {})
  };
  const xScale = {
    ticks: { maxTicksLimit: xTicksLimit, ...(tickColor ? { color: tickColor } : {}) },
    ...(gridColor ? { grid: { color: gridColor } } : {})
  };

  return mkChart(canvas, {
    type: 'line',
    data: { labels, datasets },
    options: {
      plugins: {
        bg: { color: bgColor },
        legend: { display: legend, ...(tickColor ? { labels: { color: tickColor } } : {}) },
        metricBands: { bands, actualY, actualLineColor },
        lastFail: { x: lastFailIndex, color: lastFailColor },
        dragLines: size ? null : draggableLines,
        title: { display: Boolean(title), text: title, ...(titleColor ? { color: titleColor } : {}) },
        subtitle: {
          display: Boolean(subtitle),
          text: subtitle,
          color: subtitleColor,
          font: { size: size ? 8.5 : 10, weight: 'normal' },
          padding: { bottom: 4 }
        }
      },
      scales: { y: yScale, x: xScale }
    }
  }, size, onPointClick);
}

function renderBarOnCanvas(canvas, cfg = {}) {
  const {
    labels = [], values = [], colors = [], title = '',
    horizontal = false, min = 0, max = null, size = null, onPointClick = null,
    bgColor = '#ffffff', titleColor, tickColor, gridColor
  } = cfg;

  const valScale = {
    min,
    max: max ?? undefined,
    ...(horizontal ? {} : { beginAtZero: min === 0 }),
    ...(tickColor ? { ticks: { color: tickColor } } : {}),
    ...(gridColor ? { grid: { color: gridColor } } : {})
  };
  const catScale = {
    ...(tickColor ? { ticks: { color: tickColor } } : {}),
    ...(gridColor ? { grid: { color: gridColor } } : {})
  };

  return mkChart(canvas, {
    type: 'bar',
    data: {
      labels,
      datasets: [{
        data: values,
        backgroundColor: colors.length ? colors : undefined
      }]
    },
    options: {
      indexAxis: horizontal ? 'y' : 'x',
      plugins: {
        bg: { color: bgColor },
        legend: { display: false },
        title: { display: Boolean(title), text: title, ...(titleColor ? { color: titleColor } : {}) }
      },
      scales: horizontal ? { x: valScale, y: catScale } : { y: valScale, x: catScale }
    }
  }, size, onPointClick);
}

/* ══════════════════════════════════════════════════════════════════════
 * 4 · Helpers del Web Component <qa-chart>
 * ══════════════════════════════════════════════════════════════════════ */

let uidSeq = 0;

function fmtInputNum(v) {
  if (v == null || !Number.isFinite(v)) return '';
  if (v === 0) return '0';
  return String(Number(v.toPrecision(6)));
}

function parseListAttr(raw, numeric = false) {
  const s = String(raw ?? '').trim();
  if (!s) return [];
  let arr;
  if (s.startsWith('[')) {
    try { arr = JSON.parse(s); } catch (_) { arr = []; }
  } else {
    arr = s.split('|').map(x => x.trim()).filter(Boolean);
  }
  if (!Array.isArray(arr)) return [];
  return numeric ? arr.map(Number).filter(Number.isFinite) : arr;
}

/* ══════════════════════════════════════════════════════════════════════
 * 5 · Custom Element <qa-chart>
 * ══════════════════════════════════════════════════════════════════════ */

export class QaChart extends HTMLElement {
  static get observedAttributes() {
    return [
      'type', 'mode', 'editable', 'title', 'subtitle', 'theme', 'disabled',
      'chart-label', 'edit-label',
      'labels', 'values', 'colors',
      ...Object.keys(STYLE_ATTR_MAP)
    ];
  }

  constructor() {
    super();
    this._uid = ++uidSeq;
    this._type = 'line';
    this._mode = 'chart';
    this._title = '';
    this._badge = null;
    this._customBadge = null;
    this._chartCfg = null;
    this._stats = [];
    this._params = [];
    this._reason = null;
    this._hasCustom = false;
    this._callbacks = { onModeChange: null, onApply: null, onReset: null, onPointClick: null };
    this._canvasThemeOverride = {};
    this._chartInst = null;
    this._busy = false;
    this._reflecting = false;

    const root = this.attachShadow({ mode: 'open' });
    this._styles = createStyleManager(root, CSS_URL, {
      onLoad: () => {
        if (this.isConnected && this._mode === 'chart' && this._chartCfg) {
          this._mountChart();
        }
      }
    });

    const head = document.createElement('div');
    head.className = 'ch-head hidden';
    head.setAttribute('part', 'head');
    head.innerHTML = `
      <div class="ch-title-wrap">
        <span class="ch-title" part="title"></span>
        <span class="ch-status-pill hidden" part="badge"></span>
        <span class="ch-manual-badge hidden" part="custom-badge"></span>
      </div>
      <div class="ch-mode-wrap hidden" part="mode-switch"></div>
    `;

    const body = document.createElement('div');
    body.className = 'ch-body';
    body.setAttribute('part', 'body');
    body.innerHTML = `
      <div class="ch-chart-wrap" part="chart-wrap">
        <canvas part="canvas"></canvas>
      </div>
      <div class="ch-edit-wrap hidden" part="edit-wrap"></div>
    `;

    root.append(head, body);

    this._head = head;
    this._titleEl = head.querySelector('.ch-title');
    this._badgeEl = head.querySelector('.ch-status-pill');
    this._customBadgeEl = head.querySelector('.ch-manual-badge');
    this._modeWrap = head.querySelector('.ch-mode-wrap');
    this._chartWrap = body.querySelector('.ch-chart-wrap');
    this._canvas = body.querySelector('canvas');
    this._editWrap = body.querySelector('.ch-edit-wrap');

    // Herencia directa de <qa-switch> (Nivel 0)
    this._modeSwitch = createSegmentedSwitch(this._modeWrap, {
      size: 'sm',
      theme: this.theme,
      options: this._getModeOptions(),
      value: this._mode,
      ariaLabel: 'Modo de vista del gráfico',
      onChange: next => {
        if (next === 'chart' || next === 'edit') {
          this._handleModeSwitchRequest(next);
        }
      }
    });

    this._bindEditEvents();
  }

  connectedCallback() {
    this._syncTheme();
    syncStyleAttrs(this, STYLE_ATTR_MAP);
    if (this.hasAttribute('type')) this._type = this.getAttribute('type') === 'bar' ? 'bar' : 'line';
    if (this.hasAttribute('mode')) this._mode = this.getAttribute('mode') === 'edit' ? 'edit' : 'chart';
    if (this.hasAttribute('title') && !this._title) this._title = this.getAttribute('title') || '';

    this._syncDeclarativeData();
    this._renderHeader();
    this._renderEditForm();
    this._applyModeVisual(this._mode, { focus: false });
  }

  disconnectedCallback() {
    this._destroyChart();
  }

  attributeChangedCallback(name, oldVal, newVal) {
    if (oldVal === newVal) return;

    if (name === 'theme') {
      this._syncTheme();
      return;
    }

    if (name in STYLE_ATTR_MAP) {
      applyStyleAttr(this, STYLE_ATTR_MAP, name, newVal);
      if ((name === 'chart-bg' || name === 'muted') && this._chartInst && this._mode === 'chart') {
        this._mountChart();
      }
      return;
    }

    if (name === 'type') {
      this._type = newVal === 'bar' ? 'bar' : 'line';
      if (this.isConnected && this._mode === 'chart' && this._chartCfg) this._mountChart();
      return;
    }

    if (name === 'mode' && !this._reflecting) {
      this.setMode(newVal === 'edit' ? 'edit' : 'chart', { silent: true });
      return;
    }

    if (name === 'editable') {
      this._renderHeader();
      if (!this.editable && this._mode === 'edit') {
        this._applyModeVisual('chart', { focus: false });
      }
      return;
    }

    if (name === 'title') {
      this._title = newVal || '';
      this._renderHeader();
      return;
    }

    if (name === 'subtitle') {
      if (this._chartCfg) {
        this._chartCfg = { ...this._chartCfg, subtitle: newVal || '' };
        if (this.isConnected && this._mode === 'chart') this._mountChart();
      }
      return;
    }

    if (name === 'chart-label' || name === 'edit-label') {
      this._modeSwitch?.setOptions(this._getModeOptions());
      this._syncModeControl(this._mode);
      return;
    }

    if (name === 'disabled') {
      this._syncModeControl(this._mode);
      return;
    }

    if (name === 'labels' || name === 'values' || name === 'colors') {
      this._syncDeclarativeData();
      if (this.isConnected && this._mode === 'chart') this._mountChart();
    }
  }

  /* ── Propiedades públicas ── */

  get type() { return this._type; }
  set type(v) {
    this._type = v === 'bar' ? 'bar' : 'line';
    this.setAttribute('type', this._type);
  }

  get mode() { return this._mode; }
  set mode(v) { this.setMode(v, { silent: true }); }

  get editable() { return this.hasAttribute('editable'); }
  set editable(flag) { this.toggleAttribute('editable', Boolean(flag)); }

  get theme() { return getThemeAttr(this); }
  set theme(val) { setThemeAttr(this, val); }

  get disabled() { return this.hasAttribute('disabled'); }
  set disabled(flag) {
    this.toggleAttribute('disabled', Boolean(flag));
    this._syncModeControl(this._mode);
  }

  get chartConfig() { return this._chartCfg; }
  set chartConfig(cfg) { this.setChart(cfg); }

  /* ── API pública ── */

  configure(cfg = {}) {
    if (cfg.type !== undefined) this._type = cfg.type === 'bar' ? 'bar' : 'line';
    if (cfg.editable !== undefined) this.toggleAttribute('editable', Boolean(cfg.editable));
    if (cfg.title !== undefined) this._title = String(cfg.title ?? '');
    if (cfg.badge !== undefined) this._badge = cfg.badge;
    if (cfg.customBadge !== undefined) this._customBadge = cfg.customBadge;
    if (cfg.stats !== undefined) this._stats = Array.isArray(cfg.stats) ? cfg.stats : [];
    if (cfg.params !== undefined) this._params = Array.isArray(cfg.params) ? cfg.params : [];
    if (cfg.reason !== undefined) this._reason = cfg.reason;
    if (cfg.hasCustom !== undefined) this._hasCustom = Boolean(cfg.hasCustom);
    if (cfg.theme !== undefined) this.theme = cfg.theme;
    if (cfg.height !== undefined) this.setColors({ height: cfg.height });
    if (cfg.colors !== undefined) this.setColors(cfg.colors);
    if (cfg.modeLabels) {
      if (cfg.modeLabels.chart) this.setAttribute('chart-label', cfg.modeLabels.chart);
      if (cfg.modeLabels.edit) this.setAttribute('edit-label', cfg.modeLabels.edit);
    }

    if (cfg.onModeChange !== undefined) this._callbacks.onModeChange = cfg.onModeChange;
    if (cfg.onApply !== undefined) this._callbacks.onApply = cfg.onApply;
    if (cfg.onReset !== undefined) this._callbacks.onReset = cfg.onReset;
    if (cfg.onPointClick !== undefined) this._callbacks.onPointClick = cfg.onPointClick;

    if (cfg.chart !== undefined) {
      this._chartCfg = cfg.chart ? { ...cfg.chart } : null;
      if (cfg.chart?.type) this._type = cfg.chart.type === 'bar' ? 'bar' : 'line';
    }

    if (cfg.mode !== undefined) {
      this._mode = (cfg.mode === 'edit' && this.editable) ? 'edit' : 'chart';
      this._reflectModeAttr();
    }

    this._renderHeader();
    this._renderEditForm();
    if (this.isConnected) {
      this._applyModeVisual(this._mode, { focus: false });
    }
    return this;
  }

  setChart(chartCfg = {}) {
    this._chartCfg = chartCfg ? { ...chartCfg } : null;
    if (chartCfg?.type) this._type = chartCfg.type === 'bar' ? 'bar' : 'line';
    if (this.isConnected && this._mode === 'chart') {
      this._mountChart();
    }
    return this;
  }

  setMode(next, { silent = false } = {}) {
    const mode = (next === 'edit' && this.editable) ? 'edit' : 'chart';
    const prev = this._mode;
    this._mode = mode;
    this._reflectModeAttr();
    if (this.isConnected) {
      this._applyModeVisual(mode, { focus: !silent && mode === 'edit' });
    } else {
      this._syncModeControl(mode);
    }
    if (!silent && mode !== prev) {
      this._emitModeChange(mode, prev);
    }
  }

  setColors(colors = {}) {
    if (!colors) return;
    const rest = {};
    for (const [k, v] of Object.entries(colors)) {
      if (k === 'tickColor' || k === 'gridColor' || k === 'titleColor' || k === 'subtitleColor') {
        this._canvasThemeOverride[k] = v;
      } else {
        rest[k] = v;
      }
    }
    applyColorMap(this, COLOR_PROP_MAP, rest);
    if (this.isConnected && this._mode === 'chart' && this._chartCfg) {
      this._mountChart();
    }
  }

  getChart() { return this._chartInst; }
  getCanvas() { return this._canvas; }

  destroy() {
    this._destroyChart();
  }

  /* ── Internos: tema y canvas ── */

  _getModeOptions() {
    return [
      { value: 'chart', label: this.getAttribute('chart-label') || 'Gráfico' },
      { value: 'edit', label: this.getAttribute('edit-label') || 'Editar' }
    ];
  }

  _syncTheme() {
    const t = this.theme;
    this._styles.setTheme(t);
    this._modeSwitch?.setTheme(t);
    this._editWrap?.querySelectorAll('qa-button').forEach(b => { b.theme = t; });
  }

  _resolveCanvasColors() {
    const cs = getComputedStyle(this);
    const read = name => cs.getPropertyValue(name).trim();
    const dark = this.theme === 'dark';

    return {
      bgColor: read('--ch-chart-bg') || read('--_ch-chart-bg') || (dark ? '#18181b' : '#ffffff'),
      titleColor: this._canvasThemeOverride.titleColor || read('--ch-color') || read('--_ch-color') || (dark ? '#f3f4f6' : '#111827'),
      subtitleColor: this._canvasThemeOverride.subtitleColor || read('--ch-muted') || read('--_ch-muted') || (dark ? '#9ca3af' : '#4b5563'),
      tickColor: this._canvasThemeOverride.tickColor || (dark ? '#cbd5e1' : undefined),
      gridColor: this._canvasThemeOverride.gridColor || (dark ? 'rgba(148, 163, 184, 0.16)' : undefined)
    };
  }

  _syncDeclarativeData() {
    if (this._chartCfg) return;
    const labels = parseListAttr(this.getAttribute('labels'), false);
    const values = parseListAttr(this.getAttribute('values'), true);
    if (!labels.length && !values.length) return;
    const colors = parseListAttr(this.getAttribute('colors'), false);

    if (this._type === 'bar') {
      this._chartCfg = {
        type: 'bar',
        labels,
        values,
        colors,
        title: this.editable ? '' : this._title
      };
    } else {
      this._chartCfg = {
        type: 'line',
        labels,
        datasets: [{
          label: this._title || 'Serie',
          data: values,
          borderColor: colors[0] || this.getAttribute('accent') || '#2563eb',
          tension: 0.2,
          borderWidth: 2
        }],
        title: this.editable ? '' : this._title,
        subtitle: this.getAttribute('subtitle') || ''
      };
    }
  }

  /* ── Internos: header y switch heredado ── */

  _renderHeader() {
    const showHead = Boolean(this.editable || this._title || this._badge || this._customBadge);
    this._head.classList.toggle('hidden', !showHead);

    this._titleEl.textContent = this._title || '';
    this._titleEl.title = this._title || '';

    if (this._badge) {
      this._badgeEl.textContent = this._badge.text || '';
      this._badgeEl.style.background = this._badge.bg || '';
      this._badgeEl.title = this._badge.title || '';
      this._badgeEl.classList.remove('hidden');
    } else {
      this._badgeEl.classList.add('hidden');
    }

    if (this._customBadge) {
      this._customBadgeEl.textContent = this._customBadge.text || '';
      this._customBadgeEl.title = this._customBadge.title || '';
      this._customBadgeEl.classList.remove('hidden');
    } else {
      this._customBadgeEl.classList.add('hidden');
    }

    this._modeWrap.classList.toggle('hidden', !this.editable);
    this._modeSwitch?.el.setAttribute('aria-label', `Modo de vista para ${this._title || 'gráfico'}`);
    this._syncModeControl(this._mode);
  }

  _syncModeControl(mode) {
    if (!this._modeSwitch) return;
    this._modeSwitch.setValue(mode, { silent: true });
    this._modeSwitch.setDisabled(this.disabled);
  }

  _reflectModeAttr() {
    this._reflecting = true;
    try {
      this.setAttribute('mode', this._mode);
    } finally {
      this._reflecting = false;
    }
  }

  _emitModeChange(mode, prev) {
    this._callbacks.onModeChange?.(mode, prev);
    this.dispatchEvent(new CustomEvent('mode-change', {
      bubbles: true,
      composed: true,
      detail: { mode, prev }
    }));
  }

  /* ── Internos: montaje de Chart.js ── */

  _destroyChart() {
    if (this._chartInst) {
      this._chartInst.destroy();
      this._chartInst = null;
    }
  }

  _mountChart() {
    this._destroyChart();
    if (!this._canvas || !this._chartCfg) return;

    const themeCols = this._resolveCanvasColors();
    const userOnPointClick = this._chartCfg.onPointClick || this._callbacks.onPointClick;
    const onPointClick = index => {
      userOnPointClick?.(index);
      this.dispatchEvent(new CustomEvent('point-click', {
        bubbles: true,
        composed: true,
        detail: { index }
      }));
    };

    const merged = {
      ...themeCols,
      ...this._chartCfg,
      onPointClick: userOnPointClick ? onPointClick : null
    };

    this._chartInst = this._type === 'bar'
      ? renderBarOnCanvas(this._canvas, merged)
      : renderLineOnCanvas(this._canvas, merged);
  }

  /* ── Internos: vista de edición ── */

  _renderEditForm() {
    if (!this.editable) {
      this._editWrap.innerHTML = '';
      return;
    }

    const uid = this._uid;
    const theme = this.theme;
    const statsHtml = this._stats.length
      ? `<div class="ch-stats">${this._stats.map(s =>
          `<div class="ch-stat"><span class="ch-stat-k">${escapeHtml(s.label)}</span><b class="ch-stat-v">${escapeHtml(s.value)}</b></div>`
        ).join('')}</div>`
      : '';

    const paramsHtml = this._params.map(p => {
      const initStr = fmtInputNum(p.value);
      const autoStr = p.displayDefault ?? fmtInputNum(p.defaultValue);
      return `<div class="ch-field${p.custom ? ' is-custom' : ''}" data-ch-field="${escapeHtml(p.key)}">
        <div class="ch-field-top">
          <label class="ch-field-lbl" for="chInp_${uid}_${escapeHtml(p.key)}">${escapeHtml(p.label)}</label>
          <span class="ch-field-auto" title="Valor calculado automáticamente">Auto: ${escapeHtml(autoStr || '—')}</span>
        </div>
        <div class="ch-field-input-row">
          <input
            type="number"
            id="chInp_${uid}_${escapeHtml(p.key)}"
            class="ch-input"
            data-ch-key="${escapeHtml(p.key)}"
            data-initial="${escapeHtml(initStr)}"
            data-default="${escapeHtml(fmtInputNum(p.defaultValue))}"
            value="${escapeHtml(initStr)}"
            step="${escapeHtml(p.step ?? 'any')}"
            ${p.min != null ? `min="${escapeHtml(p.min)}"` : ''}
            placeholder="${escapeHtml(autoStr ? `Auto (${autoStr})` : 'Sin valor')}"
          >
          ${renderButton({
            label: '↺',
            variant: 'ghost',
            size: 'xs',
            theme,
            className: 'ch-field-reset',
            disabled: !p.custom,
            title: `Volver al valor automático (${autoStr || '—'})`,
            dataset: { chResetKey: p.key }
          })}
        </div>
      </div>`;
    }).join('');

    const initReason = String(this._reason?.value ?? '');
    const reasonHtml = this._reason
      ? `<div class="ch-reason">
          <label class="ch-field-lbl" for="chReason_${uid}">${escapeHtml(this._reason.label || 'Motivo del ajuste (opcional)')}</label>
          <input
            type="text"
            id="chReason_${uid}"
            class="ch-input ch-reason-input"
            data-initial="${escapeHtml(initReason)}"
            value="${escapeHtml(initReason)}"
            placeholder="${escapeHtml(this._reason.placeholder || 'Razón del valor manual (opcional)...')}"
          >
        </div>`
      : '';

    this._editWrap.innerHTML = `
      ${statsHtml}
      <div class="ch-fields">${paramsHtml}</div>
      ${reasonHtml}
      <div class="ch-err hidden" role="alert"></div>
      <div class="ch-actions">
        ${renderButton({ label: 'Aplicar', variant: 'primary', size: 'xs', theme, title: 'Guardar cambios y volver al gráfico (Enter)', dataset: { chAction: 'apply' } })}
        ${renderButton({ label: '↺ Por defecto', size: 'xs', theme, disabled: !this._hasCustom, title: 'Restablecer valores automáticos y quitar del .md', dataset: { chAction: 'reset' } })}
        ${renderButton({ label: 'Cancelar', variant: 'ghost', size: 'xs', theme, title: 'Descartar cambios sin guardar (Esc)', dataset: { chAction: 'cancel' } })}
      </div>
    `;
  }

  _setError(msg) {
    const errEl = this._editWrap.querySelector('.ch-err');
    if (!errEl) return;
    errEl.textContent = msg || '';
    errEl.classList.toggle('hidden', !msg);
  }

  _resetFormInputsToInitial() {
    this._setError('');
    this._editWrap.querySelectorAll('input[data-ch-key]').forEach(inp => {
      inp.value = inp.dataset.initial ?? '';
      delete inp.dataset.resetAuto;
      const p = this._params.find(x => x.key === inp.dataset.chKey);
      const wrap = inp.closest('.ch-field');
      wrap?.classList.toggle('is-custom', Boolean(p?.custom));
      const rBtn = wrap?.querySelector('.ch-field-reset');
      if (rBtn) rBtn.disabled = !p?.custom;
    });
    const reasonInput = this._editWrap.querySelector('.ch-reason-input');
    if (reasonInput) reasonInput.value = reasonInput.dataset.initial ?? '';
    const resetAllBtn = this._editWrap.querySelector('[data-ch-action="reset"]');
    if (resetAllBtn) resetAllBtn.disabled = !this._hasCustom;
  }

  _collectFormState() {
    const values = {};
    let changed = false;

    for (const p of this._params) {
      const inp = this._editWrap.querySelector(`input[data-ch-key="${CSS.escape(p.key)}"]`);
      if (!inp) continue;
      const raw = inp.value.trim();
      const initialRaw = inp.dataset.initial ?? '';
      const wasReset = inp.dataset.resetAuto === '1';

      if (wasReset || raw === '') {
        values[p.key] = null;
        if (p.custom) changed = true;
        continue;
      }

      if (raw === initialRaw) {
        values[p.key] = p.custom ? p.value : null;
        continue;
      }

      const num = Number(raw.replace(',', '.'));
      if (!Number.isFinite(num)) {
        return { ok: false, error: `Valor inválido en "${p.label}".` };
      }
      if (p.min != null && num < p.min) {
        return { ok: false, error: `"${p.label}" no puede ser menor que ${p.min}.` };
      }
      values[p.key] = num;
      changed = true;
    }

    const reasonInput = this._editWrap.querySelector('.ch-reason-input');
    const nextReason = reasonInput ? reasonInput.value.trim() : '';
    const prevReason = reasonInput ? (reasonInput.dataset.initial ?? '').trim() : '';
    if (nextReason !== prevReason) changed = true;

    return { ok: true, values, reason: nextReason, changed };
  }

  _applyModeVisual(mode, { focus = true } = {}) {
    this._mode = mode;
    const isEdit = mode === 'edit' && this.editable;
    this._chartWrap.classList.toggle('hidden', isEdit);
    this._editWrap.classList.toggle('hidden', !isEdit);
    this._syncModeControl(mode);

    if (isEdit) {
      this._destroyChart();
      this._setError('');
      if (focus) {
        const firstInput = this._editWrap.querySelector('input[data-ch-key]');
        if (firstInput) requestAnimationFrame(() => firstInput.focus());
      }
    } else {
      this._mountChart();
    }
  }

  async _handleApply() {
    if (this._busy) return false;
    const st = this._collectFormState();
    if (!st.ok) {
      this._setError(st.error);
      return false;
    }
    if (!st.changed) {
      const prev = this._mode;
      this._applyModeVisual('chart', { focus: false });
      this._reflectModeAttr();
      if (prev !== 'chart') this._emitModeChange('chart', prev);
      return true;
    }

    this.dispatchEvent(new CustomEvent('apply', {
      bubbles: true,
      composed: true,
      detail: st
    }));

    if (typeof this._callbacks.onApply !== 'function') {
      const prev = this._mode;
      this._applyModeVisual('chart', { focus: false });
      this._reflectModeAttr();
      if (prev !== 'chart') this._emitModeChange('chart', prev);
      return true;
    }

    this._busy = true;
    this._setError('');
    try {
      const res = await this._callbacks.onApply(st);
      if (res === false) {
        this._syncModeControl('edit');
        return false;
      }
      if (typeof res === 'string' && res) {
        this._setError(res);
        this._syncModeControl('edit');
        return false;
      }
      if (this.isConnected && this._mode === 'edit') {
        const prev = this._mode;
        this._applyModeVisual('chart', { focus: false });
        this._reflectModeAttr();
        this._emitModeChange('chart', prev);
      }
      return true;
    } finally {
      this._busy = false;
    }
  }

  async _handleReset() {
    if (this._busy) return;
    this.dispatchEvent(new CustomEvent('reset', { bubbles: true, composed: true }));

    if (typeof this._callbacks.onReset !== 'function') {
      this._resetFormInputsToInitial();
      const prev = this._mode;
      this._applyModeVisual('chart', { focus: false });
      this._reflectModeAttr();
      if (prev !== 'chart') this._emitModeChange('chart', prev);
      return;
    }

    this._busy = true;
    this._setError('');
    try {
      await this._callbacks.onReset();
    } finally {
      this._busy = false;
    }
  }

  async _handleModeSwitchRequest(nextMode) {
    if (nextMode === this._mode) return;
    if (nextMode === 'edit') {
      const prev = this._mode;
      this._applyModeVisual('edit', { focus: true });
      this._reflectModeAttr();
      this._emitModeChange('edit', prev);
      return;
    }
    const ok = await this._handleApply();
    if (!ok) this._syncModeControl('edit');
  }

  _bindEditEvents() {
    this._editWrap.addEventListener('input', e => {
      this._setError('');
      const inp = e.target.closest('input[data-ch-key]');
      if (inp) {
        delete inp.dataset.resetAuto;
        const wrap = inp.closest('.ch-field');
        const isDiff = inp.value.trim() !== '' && inp.value.trim() !== (inp.dataset.default ?? '');
        wrap?.classList.toggle('is-custom', isDiff);
        const rBtn = wrap?.querySelector('.ch-field-reset');
        if (rBtn) rBtn.disabled = !isDiff;
      }
      const resetAllBtn = this._editWrap.querySelector('[data-ch-action="reset"]');
      if (resetAllBtn) {
        const anyDiff = this._hasCustom || [...this._editWrap.querySelectorAll('input[data-ch-key]')]
          .some(x => x.value.trim() !== (x.dataset.default ?? ''));
        resetAllBtn.disabled = !anyDiff;
      }
    });

    this._editWrap.addEventListener('click', e => {
      const fieldReset = e.target.closest('[data-ch-reset-key]');
      if (fieldReset) {
        const key = fieldReset.dataset.chResetKey;
        const inp = this._editWrap.querySelector(`input[data-ch-key="${CSS.escape(key)}"]`);
        if (inp) {
          inp.value = inp.dataset.default ?? '';
          inp.dataset.resetAuto = '1';
          inp.closest('.ch-field')?.classList.remove('is-custom');
          fieldReset.disabled = true;
          this._setError('');
        }
        return;
      }

      const actionBtn = e.target.closest('[data-ch-action]');
      if (!actionBtn) return;
      switch (actionBtn.dataset.chAction) {
        case 'apply':
          this._handleApply();
          break;
        case 'reset':
          this._handleReset();
          break;
        case 'cancel': {
          this._resetFormInputsToInitial();
          const prev = this._mode;
          this._applyModeVisual('chart', { focus: false });
          this._reflectModeAttr();
          if (prev !== 'chart') this._emitModeChange('chart', prev);
          break;
        }
      }
    });

    this._editWrap.addEventListener('keydown', e => {
      if (e.key === 'Enter') {
        e.preventDefault();
        this._handleApply();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        this._resetFormInputsToInitial();
        const prev = this._mode;
        this._applyModeVisual('chart', { focus: false });
        this._reflectModeAttr();
        if (prev !== 'chart') this._emitModeChange('chart', prev);
      }
    });
  }
}

if (!customElements.get(TAG_NAME)) {
  customElements.define(TAG_NAME, QaChart);
}

/* ══════════════════════════════════════════════════════════════════════
 * 6 · Fábricas JS (compatibles con <qa-chart>, contenedores y <canvas>)
 * ══════════════════════════════════════════════════════════════════════ */

function makeController(el, mountedInside) {
  return {
    el,
    setMode: (m, opts) => el.setMode(m, opts),
    setChart: c => el.setChart(c),
    setTheme: next => { el.theme = next; },
    setColors: map => el.setColors(map),
    getChart: () => el.getChart(),
    destroy() {
      el.destroy();
      if (mountedInside) el.remove();
    }
  };
}

export function createChart(target = null, cfg = {}) {
  const { el, mountedInside, notFound } = resolveHostElement(target, TAG_NAME);
  if (notFound) return null;
  el.configure(cfg);
  return makeController(el, mountedInside);
}

export function createLineChart(target, cfg = {}) {
  if (target instanceof HTMLCanvasElement) {
    return renderLineOnCanvas(target, cfg);
  }
  return createChart(target, { type: 'line', editable: false, chart: cfg });
}

export function createBarChart(target, cfg = {}) {
  if (target instanceof HTMLCanvasElement) {
    return renderBarOnCanvas(target, cfg);
  }
  return createChart(target, { type: 'bar', editable: false, chart: cfg });
}

export function createEditableLineChart(target = null, cfg = {}) {
  return createChart(target, {
    ...cfg,
    type: 'line',
    editable: true
  });
}

export const chartToPng = (canvasOrEl, chart) => {
  const cv = canvasOrEl instanceof HTMLCanvasElement
    ? canvasOrEl
    : canvasOrEl?.getCanvas?.();
  const url = cv ? cv.toDataURL('image/png') : '';
  chart?.destroy?.();
  return url;
};
// components/chart/chart.js — COMPONENTE NIVEL 1: gráfico Chart.js interactivo y editable (<qa-chart>).
// Hereda <qa-switch>, <qa-button>, <qa-badge> y <qa-score> (Nivel 0).

import {
  escapeHtml,
  clamp,
  fmt,
  createStyleManager,
  setupFactory,
  getThemeAttr,
  setThemeAttr
} from '../common.js';
import { createSegmentedSwitch } from '../switch/switch.js';
import { renderButton } from '../button/button.js';
import '../badge/badge.js';
import '../score/score.js';

const TAG_NAME = 'qa-chart';
const CSS_URL = new URL('./chart.css', import.meta.url).href;
const controllers = new WeakMap();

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
    const area = ch.chartArea;
    const px = ch.scales.x.getPixelForValue(o.x), y = ch.scales.y, c = ch.ctx;
    if (!area || !Number.isFinite(px) || px < area.left || px > area.right) return;
    c.save();
    c.beginPath();
    c.moveTo(px, area.top);
    c.lineTo(px, area.bottom);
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
const rawDragLinesOpts = new WeakMap();
const rawPanZoomOpts = new WeakMap();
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
    const opts = rawDragLinesOpts.get(chart.canvas);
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

    const getYCfg = () => chart.config?.options?.scales?.y || chart.options?.scales?.y;

    const lockYScale = () => {
      const yScale = chart.scales?.y;
      const yCfg = getYCfg();
      if (!yScale || !yCfg || st.lockedY) return;
      st.lockedY = { min: yCfg.min, max: yCfg.max, beginAtZero: yCfg.beginAtZero };
      yCfg.min = yScale.min;
      yCfg.max = yScale.max;
      yCfg.beginAtZero = false;
    };

    const restoreYScale = () => {
      const yCfg = getYCfg();
      if (!yCfg || !st.lockedY) return;
      yCfg.min = st.lockedY.min;
      yCfg.max = st.lockedY.max;
      yCfg.beginAtZero = st.lockedY.beginAtZero;
      st.lockedY = null;
    };

    const fillDatasetValue = (ds, val) => {
      const len = chart.data?.labels?.length || ds.data?.length || 0;
      const usesXY = Array.isArray(ds.data) && ds.data.some(pt => pt != null && typeof pt === 'object');
      ds.data = usesXY
        ? Array.from({ length: len }, (_, i) => ({ x: i, y: val }))
        : Array(len).fill(val);
    };

    const applyLivePreview = (key, val) => {
      st.values[key] = val;
      const it = st.items.find(x => x.key === key);
      if (it?.datasetIndex != null) {
        const ds = chart.data?.datasets?.[it.datasetIndex];
        if (ds) fillDatasetValue(ds, val);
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
          if (ds) fillDatasetValue(ds, st.origValues[it.key]);
        }
      }
      if (chart.options?.plugins?.metricBands) {
        chart.options.plugins.metricBands.bands = st.origBands;
      }
      restoreYScale();
      if (chart.ctx) chart.update('none');
    };

    const setIdleCursor = () => {
      if (chart.$isPanning) {
        canvas.style.cursor = 'grabbing';
        return;
      }
      canvas.style.cursor = st.hoveredKey
        ? 'ns-resize'
        : (chart.$canPan ? 'grab' : (chart.$onPointClick ? 'pointer' : ''));
    };

    const onPointerDown = e => {
      if (e.button !== 0 || st.busy) return;
      const { x, y } = getPos(e);
      const prevDown = chart.$lastPointerDown;
      if (
        prevDown &&
        (performance.now() - prevDown.t) <= PAN_DBLCLICK_MS &&
        Math.hypot(x - prevDown.x, y - prevDown.y) <= PAN_DBLCLICK_PX
      ) {
        return;
      }
      const hit = hitTest(x, y);
      if (!hit) return;

      e.preventDefault();
      st.draggingKey = hit.key;
      st.hoveredKey = hit.key;
      st.pointerId = e.pointerId;
      st.startY = y;
      st.moved = false;
      chart.$isDraggingLine = true;
      chart.$isHoveringDragLine = true;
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

      if (st.busy || chart.$isPanning) return;
      const hit = hitTest(x, y);
      const nextHover = hit ? hit.key : null;
      if (nextHover !== st.hoveredKey) {
        st.hoveredKey = nextHover;
        chart.$isHoveringDragLine = Boolean(nextHover);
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
      chart.$isDraggingLine = false;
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
        chart.$isHoveringDragLine = false;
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
    const opts = rawDragLinesOpts.get(chart.canvas);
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
    rawDragLinesOpts.delete(c);
  }
};

const panZoomStates = new WeakMap();
const PAN_DRAG_THRESHOLD_PX = 3;
const PAN_DBLCLICK_MS = 350;
const PAN_DBLCLICK_PX = 14;
const MIN_ZOOM = 1;
const MAX_ZOOM = 20;
const ZOOM_EPS = 0.005;

function formatAxisCoord(scale, val, fmtFn, indexLabels = null) {
  if (!scale || !Number.isFinite(val)) return '-';
  if (scale.type === 'category' || Array.isArray(indexLabels)) {
    const labels = Array.isArray(indexLabels) ? indexLabels : (scale.getLabels?.() || []);
    if (labels.length) {
      const idx = Math.round(val);
      if (idx >= 0 && idx < labels.length) {
        const raw = String(labels[idx] ?? idx);
        return raw.length > 14 ? raw.slice(0, 13) + '…' : raw;
      }
    }
    if (scale.type === 'category') return '-';
  }
  return fmtDragVal(val, fmtFn);
}

function formatAxisOffset(axisBase, pan, fmtFn) {
  if (!axisBase?.canNav) return '0';
  const eps = Math.max(1e-9, axisBase.span * 1e-4);
  if (Math.abs(pan) <= eps) return '0';
  const sign = pan > 0 ? '+' : '-';
  if (axisBase.type === 'category' || axisBase.isIndexAxis) {
    const abs = Math.abs(pan);
    const num = Math.abs(abs - Math.round(abs)) < 0.05
      ? String(Math.round(abs))
      : abs.toFixed(1);
    return `${sign}${num}`;
  }
  return `${sign}${fmtDragVal(Math.abs(pan), fmtFn)}`;
}

const panZoomPlugin = {
  id: 'panZoom',
  afterInit(chart) {
    const opts = rawPanZoomOpts.get(chart.canvas);
    if (!opts) return;

    const getScaleCfg = axisKey =>
      chart.config?.options?.scales?.[axisKey] || chart.options?.scales?.[axisKey];

    const canvas = chart.canvas;
    const st = {
      baseCaptured: false,
      base: { x: null, y: null },
      zoom: 1,
      panX: 0,
      panY: 0,
      panning: false,
      moved: false,
      pointerId: null,
      startX: 0,
      startY: 0,
      startPanX: 0,
      startPanY: 0,
      startSpanX: 0,
      startSpanY: 0,
      startAreaW: 1,
      startAreaH: 1,
      startXDir: 1,
      startYDir: -1,
      hover: null,
      handlers: null
    };

    const getPos = e => {
      const rect = canvas.getBoundingClientRect();
      return { x: e.clientX - rect.left, y: e.clientY - rect.top };
    };

    const inArea = (x, y) => {
      const area = chart.chartArea;
      return Boolean(area && x >= area.left && x <= area.right && y >= area.top && y <= area.bottom);
    };

    const readAxisBase = (scale, cfg, isIndexAxis = false) => {
      if (!scale || !cfg) return null;
      const isCat = scale.type === 'category';
      const labels = isCat ? (scale.getLabels?.() || []) : null;
      let min = isCat ? 0 : scale.min;
      let max = isCat ? Math.max(0, labels.length - 1) : scale.max;
      if (!Number.isFinite(min) || !Number.isFinite(max)) return null;
      if (!isCat && max <= min) {
        min -= 0.5;
        max += 0.5;
      }
      const span = max - min;
      return {
        type: scale.type,
        isIndexAxis,
        min,
        max,
        center: (min + max) / 2,
        span,
        canNav: span > 0,
        origCfg: { min: cfg.min, max: cfg.max, beginAtZero: cfg.beginAtZero }
      };
    };

    const ensureBase = () => {
      if (st.baseCaptured) return true;
      const area = chart.chartArea;
      if (!area || area.right - area.left <= 0 || area.bottom - area.top <= 0) return false;
      const bx = readAxisBase(chart.scales?.x, getScaleCfg('x'), Array.isArray(opts.xLabels));
      const by = readAxisBase(chart.scales?.y, getScaleCfg('y'), false);
      if (!bx && !by) return false;
      st.base.x = bx;
      st.base.y = by;
      st.baseCaptured = true;
      chart.$canPan = Boolean(bx?.canNav || by?.canNav);
      if (!chart.$isDraggingLine && !chart.$isHoveringDragLine) {
        canvas.style.cursor = chart.$canPan ? 'grab' : (chart.$onPointClick ? 'pointer' : '');
      }
      return true;
    };

    const getAxisDir = (axisKey, axisBase) => {
      const scale = chart.scales?.[axisKey];
      if (!scale || !axisBase?.canNav) return axisKey === 'y' ? -1 : 1;
      const pMin = scale.getPixelForValue(axisBase.min);
      const pMax = scale.getPixelForValue(axisBase.max);
      if (!Number.isFinite(pMin) || !Number.isFinite(pMax) || pMin === pMax) {
        return axisKey === 'y' ? -1 : 1;
      }
      return pMax > pMin ? 1 : -1;
    };

    const clampPanForAxis = (axisBase, zoom, pan) => {
      if (!axisBase?.canNav) return 0;
      if (axisBase.type === 'category') {
        const curSpan = axisBase.span / zoom;
        const maxPan = Math.max(0, (axisBase.span - curSpan) / 2);
        return clamp(pan, -maxPan, maxPan);
      }
      const limit = axisBase.span * 50;
      return clamp(pan, -limit, limit);
    };

    const applyAxisBounds = (axisKey, axisBase, pan) => {
      const cfg = getScaleCfg(axisKey);
      if (!cfg || !axisBase?.canNav) return;
      const eps = Math.max(1e-9, axisBase.span * 1e-4);
      const isDefault = Math.abs(st.zoom - 1) <= ZOOM_EPS && Math.abs(pan) <= eps;

      if (isDefault) {
        cfg.min = axisBase.origCfg.min;
        cfg.max = axisBase.origCfg.max;
        cfg.beginAtZero = axisBase.origCfg.beginAtZero;
        return;
      }

      const curSpan = axisBase.span / st.zoom;
      const center = axisBase.center + pan;
      let nextMin = center - curSpan / 2;
      let nextMax = center + curSpan / 2;

      if (axisBase.type === 'category') {
        const visSpan = Math.max(1, Math.min(axisBase.span, Math.round(curSpan)));
        nextMin = clamp(Math.round(center - visSpan / 2), axisBase.min, Math.max(axisBase.min, axisBase.max - visSpan));
        nextMax = Math.min(axisBase.max, nextMin + visSpan);
      }

      cfg.min = nextMin;
      cfg.max = nextMax;
      cfg.beginAtZero = false;
    };

    const getViewInfo = () => {
      const bx = st.base.x;
      const by = st.base.y;
      const epsX = bx?.canNav ? Math.max(1e-9, bx.span * 1e-4) : 1;
      const epsY = by?.canNav ? Math.max(1e-9, by.span * 1e-4) : 1;
      const isZoomed = Math.abs(st.zoom - 1) > ZOOM_EPS;
      const isPanned = Boolean(
        (bx?.canNav && Math.abs(st.panX) > epsX) ||
        (by?.canNav && Math.abs(st.panY) > epsY)
      );
      const canZoom = Boolean(bx?.canNav || by?.canNav);
      return {
        zoom: st.zoom,
        zoomPct: Math.round(st.zoom * 100),
        isZoomed,
        isPanned,
        canZoom,
        canZoomIn: canZoom && st.zoom < MAX_ZOOM - ZOOM_EPS,
        canZoomOut: canZoom && st.zoom > MIN_ZOOM + ZOOM_EPS,
        panXText: formatAxisOffset(bx, st.panX, opts.formatValue),
        panYText: formatAxisOffset(by, st.panY, opts.formatValue),
        hover: st.hover,
        isPanning: st.panning
      };
    };

    const notify = () => opts.onChange?.(getViewInfo());

    const applyViewport = () => {
      if (!ensureBase()) return;
      applyAxisBounds('x', st.base.x, st.panX);
      applyAxisBounds('y', st.base.y, st.panY);
      if (chart.ctx) chart.update('none');
      notify();
    };

    const setCursor = () => {
      if (chart.$isDraggingLine || chart.$isHoveringDragLine) {
        canvas.style.cursor = 'ns-resize';
      } else if (st.panning) {
        canvas.style.cursor = 'grabbing';
      } else {
        canvas.style.cursor = chart.$canPan ? 'grab' : (chart.$onPointClick ? 'pointer' : '');
      }
    };

    const zoomAt = (targetZoom, px = null, py = null) => {
      if (!ensureBase()) return;
      const bx = st.base.x;
      const by = st.base.y;
      if (!bx?.canNav && !by?.canNav) return;

      let nextZoom = clamp(targetZoom, MIN_ZOOM, MAX_ZOOM);
      if (Math.abs(nextZoom - 1) < 0.015) nextZoom = 1;
      if (Math.abs(nextZoom - st.zoom) <= 1e-6) return;

      const oldZoom = st.zoom;
      const area = chart.chartArea;
      const areaW = area ? Math.max(1, area.right - area.left) : 1;
      const areaH = area ? Math.max(1, area.bottom - area.top) : 1;

      if (bx?.canNav) {
        const xDir = getAxisDir('x', bx);
        const fx = (px != null && area)
          ? clamp(xDir > 0 ? (px - area.left) / areaW : (area.right - px) / areaW, 0, 1)
          : 0.5;
        const curSpan = bx.span / oldZoom;
        const curMin = (bx.center + st.panX) - curSpan / 2;
        const uX = curMin + fx * curSpan;
        const newSpan = bx.span / nextZoom;
        const newCenter = (uX - fx * newSpan) + newSpan / 2;
        st.panX = clampPanForAxis(bx, nextZoom, newCenter - bx.center);
      }

      if (by?.canNav) {
        const yDir = getAxisDir('y', by);
        const fy = (py != null && area)
          ? clamp(yDir > 0 ? (py - area.top) / areaH : (area.bottom - py) / areaH, 0, 1)
          : 0.5;
        const curSpan = by.span / oldZoom;
        const curMin = (by.center + st.panY) - curSpan / 2;
        const uY = curMin + fy * curSpan;
        const newSpan = by.span / nextZoom;
        const newCenter = (uY - fy * newSpan) + newSpan / 2;
        st.panY = clampPanForAxis(by, nextZoom, newCenter - by.center);
      }

      st.zoom = nextZoom;
      applyViewport();
    };

    const zoomBy = factor => {
      if (!ensureBase()) return;
      zoomAt(st.zoom * factor);
    };

    const resetZoom = () => {
      if (!ensureBase()) return;
      st.zoom = 1;
      st.panX = clampPanForAxis(st.base.x, 1, st.panX);
      st.panY = clampPanForAxis(st.base.y, 1, st.panY);
      applyViewport();
    };

    const resetPan = () => {
      if (!ensureBase()) return;
      st.panX = 0;
      st.panY = 0;
      applyViewport();
    };

    const onWheel = e => {
      if (opts.isDisabled?.() || chart.$isDraggingLine) return;
      const { x, y } = getPos(e);
      if (!inArea(x, y)) return;
      if (!ensureBase() || !chart.$canPan) return;

      if (e.deltaY > 0 && st.zoom <= MIN_ZOOM + ZOOM_EPS && !e.ctrlKey) return;

      e.preventDefault();
      const normDelta = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaMode === 2 ? e.deltaY * 120 : e.deltaY;
      const clamped = clamp(normDelta, -180, 180);
      const factor = Math.exp(-clamped * 0.0022);
      zoomAt(st.zoom * factor, x, y);
    };

    const onWindowPanMove = e => {
      if (!st.panning || (st.pointerId != null && e.pointerId !== st.pointerId)) return;
      const { x, y } = getPos(e);
      const dx = x - st.startX;
      const dy = y - st.startY;
      if (!st.moved && Math.hypot(dx, dy) >= PAN_DRAG_THRESHOLD_PX) {
        st.moved = true;
        chart.$suppressPointClick = true;
        chart.setActiveElements?.([]);
        chart.tooltip?.setActiveElements?.([], { x: 0, y: 0 });
      }
      if (!st.moved) return;

      if (st.base.x?.canNav) {
        const deltaX = -st.startXDir * (dx / st.startAreaW) * st.startSpanX;
        st.panX = clampPanForAxis(st.base.x, st.zoom, st.startPanX + deltaX);
      }
      if (st.base.y?.canNav) {
        const deltaY = -st.startYDir * (dy / st.startAreaH) * st.startSpanY;
        st.panY = clampPanForAxis(st.base.y, st.zoom, st.startPanY + deltaY);
      }
      applyViewport();
    };

    const finishPan = commit => {
      if (!st.panning) return;
      const moved = st.moved;
      const pid = st.pointerId;
      st.panning = false;
      st.moved = false;
      st.pointerId = null;
      chart.$isPanning = false;

      window.removeEventListener('pointermove', onWindowPanMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerCancel);

      if (pid != null) {
        try { canvas.releasePointerCapture?.(pid); } catch (_) {}
      }
      if (!commit && moved) {
        st.panX = st.startPanX;
        st.panY = st.startPanY;
        applyViewport();
      } else {
        notify();
      }
      setCursor();
      if (moved) {
        setTimeout(() => { chart.$suppressPointClick = false; }, 0);
      }
    };

    const onPointerUp = e => {
      if (st.pointerId != null && e?.pointerId != null && e.pointerId !== st.pointerId) return;
      finishPan(true);
    };
    const onPointerCancel = e => {
      if (st.pointerId != null && e?.pointerId != null && e.pointerId !== st.pointerId) return;
      finishPan(true);
    };

    const onPointerDown = e => {
      if (e.button !== 0 || e.isPrimary === false || opts.isDisabled?.()) return;
      const { x, y } = getPos(e);
      if (!inArea(x, y)) return;

      const now = performance.now();
      const prevDown = chart.$lastPointerDown;
      const isDoubleDown = Boolean(
        prevDown &&
        (now - prevDown.t) <= PAN_DBLCLICK_MS &&
        Math.hypot(x - prevDown.x, y - prevDown.y) <= PAN_DBLCLICK_PX
      );
      chart.$lastPointerDown = isDoubleDown ? null : { t: now, x, y };

      if (chart.$isDraggingLine) return;
      if (!ensureBase() || !chart.$canPan) return;

      e.preventDefault();
      const area = chart.chartArea;
      st.panning = true;
      st.moved = isDoubleDown;
      st.pointerId = e.pointerId;
      if (isDoubleDown) {
        chart.$suppressPointClick = true;
        chart.setActiveElements?.([]);
        chart.tooltip?.setActiveElements?.([], { x: 0, y: 0 });
      }
      st.startX = x;
      st.startY = y;
      st.startPanX = st.panX;
      st.startPanY = st.panY;
      st.startSpanX = st.base.x?.canNav ? st.base.x.span / st.zoom : 0;
      st.startSpanY = st.base.y?.canNav ? st.base.y.span / st.zoom : 0;
      st.startAreaW = Math.max(1, area.right - area.left);
      st.startAreaH = Math.max(1, area.bottom - area.top);
      st.startXDir = getAxisDir('x', st.base.x);
      st.startYDir = getAxisDir('y', st.base.y);
      st.hover = null;
      chart.$isPanning = true;

      try { canvas.setPointerCapture?.(e.pointerId); } catch (_) {}
      window.addEventListener('pointermove', onWindowPanMove);
      window.addEventListener('pointerup', onPointerUp);
      window.addEventListener('pointercancel', onPointerCancel);
      setCursor();
      notify();
    };

    const onPointerMove = e => {
      if (st.panning || chart.$isDraggingLine || !ensureBase()) return;
      const { x, y } = getPos(e);
      if (inArea(x, y)) {
        const xScale = chart.scales?.x;
        const yScale = chart.scales?.y;
        const xText = formatAxisCoord(xScale, xScale?.getValueForPixel(x), opts.formatValue, opts.xLabels);
        const yText = formatAxisCoord(yScale, yScale?.getValueForPixel(y), opts.formatValue);
        if (!st.hover || st.hover.xText !== xText || st.hover.yText !== yText) {
          st.hover = { xText, yText };
          notify();
        }
      } else if (st.hover) {
        st.hover = null;
        notify();
      }
    };

    const onPointerLeave = () => {
      if (st.panning) return;
      if (st.hover) {
        st.hover = null;
        notify();
      }
    };
    const onKeyDown = e => {
      if (e.key === 'Escape' && st.panning) {
        e.preventDefault();
        finishPan(false);
      }
    };

    canvas.addEventListener('wheel', onWheel, { passive: false });
    canvas.addEventListener('pointerdown', onPointerDown);
    canvas.addEventListener('pointermove', onPointerMove);
    canvas.addEventListener('pointerleave', onPointerLeave);
    window.addEventListener('keydown', onKeyDown);

    st.handlers = {
      onWheel,
      onPointerDown,
      onPointerMove,
      onWindowPanMove,
      onPointerUp,
      onPointerCancel,
      onPointerLeave,
      onKeyDown
    };
    st.ensureBase = ensureBase;
    st.notify = notify;
    chart.$panZoom = { zoomBy, resetZoom, resetPan, getViewInfo };
    panZoomStates.set(chart, st);
  },

  afterLayout(chart) {
    const st = panZoomStates.get(chart);
    if (!st || st.baseCaptured) return;
    if (st.ensureBase()) st.notify();
  },

  beforeDestroy(chart) {
    const st = panZoomStates.get(chart);
    if (!st?.handlers) return;
    const c = chart.canvas;
    const h = st.handlers;
    c.removeEventListener('wheel', h.onWheel);
    c.removeEventListener('pointerdown', h.onPointerDown);
    c.removeEventListener('pointermove', h.onPointerMove);
    c.removeEventListener('pointerleave', h.onPointerLeave);
    window.removeEventListener('pointermove', h.onWindowPanMove);
    window.removeEventListener('pointerup', h.onPointerUp);
    window.removeEventListener('pointercancel', h.onPointerCancel);
    window.removeEventListener('keydown', h.onKeyDown);
    delete chart.$panZoom;
    panZoomStates.delete(chart);
    rawPanZoomOpts.delete(c);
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

function mkChart(cv, cfg, size, onPointClick, rawOpts = {}) {
  const ChartCtor = window.Chart;
  if (!ChartCtor || !cv) return null;
  if (!size) ChartCtor.getChart?.(cv)?.destroy();
  if (!size && rawOpts.dragLines) rawDragLinesOpts.set(cv, rawOpts.dragLines);
  else rawDragLinesOpts.delete(cv);
  if (!size && rawOpts.panZoom) rawPanZoomOpts.set(cv, rawOpts.panZoom);
  else rawPanZoomOpts.delete(cv);
  const prevFontSize = ChartCtor.defaults.font.size;
  ChartCtor.defaults.font.size = size ? 14 : 12;
  if (size) { cv.width = size.w; cv.height = size.h; }
  cfg.plugins = [bgPlugin, metricBandsPlugin, lastFailPlugin, dragLinesPlugin, panZoomPlugin];
  cfg.options = {
    animation: false,
    responsive: !size,
    maintainAspectRatio: false,
    devicePixelRatio: size ? 1.5 : window.devicePixelRatio,
    ...cfg.options
  };
  let ch;
  try {
    ch = new ChartCtor(cv, cfg);
  } finally {
    if (size) ChartCtor.defaults.font.size = prevFontSize;
  }
  ch.$onPointClick = onPointClick || null;
  if (!size) cv.style.cursor = ch.$canPan ? 'grab' : (onPointClick ? 'pointer' : '');
  return ch;
}

function renderLineOnCanvas(canvas, cfg = {}) {
  const {
    labels = [], datasets = [], bands = [], actualY = null,
    actualLineColor, lastFailIndex = null, lastFailColor,
    draggableLines = null, panZoom = null,
    title = '', subtitle = '', legend = false,
    yMin = 0, yMax = null, yUnit = '', xTicksLimit = 7, size = null, onPointClick = null,
    bgColor = '#ffffff', subtitleColor = '#4b5563', titleColor, tickColor, gridColor
  } = cfg;

  const useLinearX = Boolean(!size && panZoom && labels.length > 0);
  const mappedDatasets = useLinearX
    ? datasets.map(ds => ({
        ...ds,
        data: Array.isArray(ds.data)
          ? ds.data.map((v, i) => (v != null && typeof v === 'object' ? v : { x: i, y: v }))
          : ds.data
      }))
    : datasets;

  const yScale = {
    beginAtZero: yMin === 0,
    min: yMin || undefined,
    max: yMax ?? undefined,
    ...(yUnit ? { title: { display: true, text: yUnit, padding: 0, ...(tickColor ? { color: tickColor } : {}) } } : {}),
    ...(tickColor ? { ticks: { color: tickColor } } : {}),
    ...(gridColor ? { grid: { color: gridColor } } : {})
  };
  const xScale = useLinearX
    ? {
        type: 'linear',
        min: labels.length > 1 ? 0 : -0.5,
        max: labels.length > 1 ? labels.length - 1 : 0.5,
        ticks: {
          maxTicksLimit: xTicksLimit,
          precision: 0,
          callback(val) {
            if (!Number.isFinite(val)) return '';
            const idx = Math.round(val);
            if (Math.abs(val - idx) > 1e-6) return '';
            return labels[idx] ?? '';
          },
          ...(tickColor ? { color: tickColor } : {})
        },
        ...(gridColor ? { grid: { color: gridColor } } : {})
      }
    : {
        ticks: { maxTicksLimit: xTicksLimit, ...(tickColor ? { color: tickColor } : {}) },
        ...(gridColor ? { grid: { color: gridColor } } : {})
      };

  const panZoomOpts = size || !panZoom
    ? null
    : (useLinearX ? { ...panZoom, xLabels: labels } : panZoom);

  return mkChart(canvas, {
    type: 'line',
    data: { labels, datasets: mappedDatasets },
    options: {
      plugins: {
        bg: { color: bgColor },
        legend: { display: legend, ...(tickColor ? { labels: { color: tickColor } } : {}) },
        tooltip: {
          callbacks: {
            ...(useLinearX
              ? {
                  title(items) {
                    const it = items?.[0];
                    if (!it) return '';
                    const idx = it.parsed?.x != null ? Math.round(it.parsed.x) : it.dataIndex;
                    return labels[idx] ?? String(idx);
                  }
                }
              : {}),
            ...(yUnit ? { label: it => `${it.dataset.label}: ${it.formattedValue} ${yUnit}` } : {})
          }
        },
        metricBands: { bands, actualY, actualLineColor },
        lastFail: { x: lastFailIndex, color: lastFailColor },
        title: { display: Boolean(title), text: title, ...(titleColor ? { color: titleColor } : {}) },
        subtitle: {
          display: Boolean(subtitle),
          text: subtitle,
          color: subtitleColor,
          font: { size: size ? 12 : 10, weight: 'normal' },
          padding: { bottom: 4 }
        }
      },
      scales: { y: yScale, x: xScale }
    }
  }, size, onPointClick, {
    dragLines: size ? null : draggableLines,
    panZoom: panZoomOpts
  });
}

function renderBarOnCanvas(canvas, cfg = {}) {
  const {
    labels = [], values = [], colors = [], title = '',
    horizontal = false, min = 0, max = null, size = null, onPointClick = null,
    panZoom = null,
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
  }, size, onPointClick, {
    panZoom: size ? null : panZoom
  });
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

/* ══════════════════════════════════════════════════════════════════════
 * 5 · Custom Element <qa-chart>
 * ══════════════════════════════════════════════════════════════════════ */

export class QaChart extends HTMLElement {
  static get observedAttributes() {
    return ['type', 'mode', 'editable', 'title', 'subtitle', 'theme', 'disabled', 'height', 'chart-label', 'edit-label'];
  }

  constructor() {
    super();
    this._uid = ++uidSeq;
    this._type = 'line';
    this._mode = 'chart';
    this._title = '';
    this._titleHint = '';
    this._score = null;
    this._customBadge = null;
    this._chartCfg = null;
    this._stats = [];
    this._params = [];
    this._reason = null;
    this._hasCustom = false;
    this._callbacks = { onModeChange: null, onApply: null, onReset: null, onPointClick: null };
    this._chartInst = null;
    this._navInfo = null;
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
        <qa-score class="ch-status-pill hidden" part="score" pill size="sm"></qa-score>
        <qa-badge class="ch-manual-badge hidden" part="custom-badge" pill bordered size="xs"></qa-badge>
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
      <div class="ch-nav-bar" part="nav-bar">
        <div class="ch-nav-group">
          <qa-button class="ch-nav-step" data-ref="zoomOut" size="xs" variant="ghost" title="Alejar (−)" aria-label="Alejar zoom">−</qa-button>
          <button type="button" class="ch-nav-ind" data-ref="zoomInd" part="zoom-indicator" title="Zoom: 100%. Clic para restablecer el zoom al 100%">100%</button>
          <qa-button class="ch-nav-step" data-ref="zoomIn" size="xs" variant="ghost" title="Acercar (+)" aria-label="Acercar zoom">+</qa-button>
        </div>
        <button type="button" class="ch-nav-ind ch-nav-coord" data-ref="coordInd" part="coord-indicator" title="Posición predeterminada (0, 0). Arrastra sobre el gráfico para navegar; clic para restablecer el arrastre">(0, 0)</button>
      </div>
      <div class="ch-edit-wrap hidden" part="edit-wrap"></div>
    `;

    root.append(head, body);

    this._head = head;
    this._titleEl = head.querySelector('.ch-title');
    this._scoreEl = head.querySelector('.ch-status-pill');
    this._customBadgeEl = head.querySelector('.ch-manual-badge');
    this._modeWrap = head.querySelector('.ch-mode-wrap');
    this._chartWrap = body.querySelector('.ch-chart-wrap');
    this._canvas = body.querySelector('canvas');
    this._navBar = body.querySelector('.ch-nav-bar');
    this._zoomOutBtn = body.querySelector('[data-ref="zoomOut"]');
    this._zoomInd = body.querySelector('[data-ref="zoomInd"]');
    this._zoomInBtn = body.querySelector('[data-ref="zoomIn"]');
    this._coordInd = body.querySelector('[data-ref="coordInd"]');
    this._editWrap = body.querySelector('.ch-edit-wrap');

    this._zoomOutBtn.addEventListener('click', () => this.zoomBy(1 / 1.25));
    this._zoomInBtn.addEventListener('click', () => this.zoomBy(1.25));
    this._zoomInd.addEventListener('click', () => this.resetZoom());
    this._coordInd.addEventListener('click', () => this.resetPan());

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
    this._syncHeight();
    if (this.hasAttribute('type')) this._type = this.getAttribute('type') === 'bar' ? 'bar' : 'line';
    if (this.hasAttribute('mode')) this._mode = (this.getAttribute('mode') === 'edit' && this.editable) ? 'edit' : 'chart';
    if (this.hasAttribute('title') && !this._title) this._title = this.getAttribute('title') || '';

    this._renderHeader();
    this._renderEditForm();
    this._applyModeVisual(this._mode, { focus: false });
  }

  disconnectedCallback() {
    this._destroyChart();
  }

  attributeChangedCallback(name, oldVal, newVal) {
    if (oldVal === newVal) return;
    if (name === 'theme') return void this._syncTheme();
    if (name === 'height') return void this._syncHeight();
    if (name === 'type') {
      this._type = newVal === 'bar' ? 'bar' : 'line';
      if (this.isConnected && this._mode === 'chart' && this._chartCfg) this._mountChart();
      return;
    }
    if (name === 'mode' && !this._reflecting) {
      return void this.setMode(newVal === 'edit' ? 'edit' : 'chart', { silent: true });
    }
    if (name === 'editable') {
      this._renderHeader();
      if (!this.editable && this._mode === 'edit') this._applyModeVisual('chart', { focus: false });
      return;
    }
    if (name === 'title') {
      this._title = newVal || '';
      this._renderHeader();
      return;
    }
    if (name === 'subtitle' && this._chartCfg) {
      this._chartCfg = { ...this._chartCfg, subtitle: newVal || '' };
      if (this.isConnected && this._mode === 'chart') this._mountChart();
      return;
    }
    if (name === 'chart-label' || name === 'edit-label') {
      this._modeSwitch?.setOptions(this._getModeOptions());
      this._syncModeControl(this._mode);
      return;
    }
    if (name === 'disabled') this._syncModeControl(this._mode);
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
    if (cfg.titleHint !== undefined) this._titleHint = String(cfg.titleHint ?? '');
    if (cfg.score !== undefined) this._score = cfg.score;
    if (cfg.customBadge !== undefined) this._customBadge = cfg.customBadge;
    if (cfg.stats !== undefined) this._stats = Array.isArray(cfg.stats) ? cfg.stats : [];
    if (cfg.params !== undefined) this._params = Array.isArray(cfg.params) ? cfg.params : [];
    if (cfg.reason !== undefined) this._reason = cfg.reason;
    if (cfg.hasCustom !== undefined) this._hasCustom = Boolean(cfg.hasCustom);
    if (cfg.theme !== undefined) this.theme = cfg.theme;
    if (cfg.height !== undefined) this.setAttribute('height', String(cfg.height));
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

  getChart() { return this._chartInst; }
  getCanvas() { return this._canvas; }
  zoomBy(factor = 1.25) { if (!this.disabled) this._chartInst?.$panZoom?.zoomBy(factor); }
  resetZoom() { if (!this.disabled) this._chartInst?.$panZoom?.resetZoom(); }
  resetPan() { if (!this.disabled) this._chartInst?.$panZoom?.resetPan(); }

  /* ── Internos: tema y canvas ── */

  _getModeOptions() {
    return [
      { value: 'chart', label: this.getAttribute('chart-label') || 'Gráfico' },
      { value: 'edit', label: this.getAttribute('edit-label') || 'Editar' }
    ];
  }

  _onDestroy() {
    this._destroyChart();
    this._modeSwitch?.destroy?.();
  }

  _syncHeight() {
    const h = this.getAttribute('height');
    if (h) this.style.setProperty('--ch-height', h);
    else this.style.removeProperty('--ch-height');
  }

  _syncTheme() {
    const t = this.theme;
    this._styles.setTheme(t);
    if (this._modeSwitch) this._modeSwitch.theme = t;
    if (this._scoreEl) this._scoreEl.theme = t;
    if (this._customBadgeEl) this._customBadgeEl.theme = t;
    if (this._zoomOutBtn) this._zoomOutBtn.theme = t;
    if (this._zoomInBtn) this._zoomInBtn.theme = t;
    this._editWrap?.querySelectorAll('qa-button').forEach(b => { b.theme = t; });
  }

  _resolveCanvasColors() {
    const cs = getComputedStyle(this);
    const read = name => cs.getPropertyValue(name).trim();
    const dark = this.theme === 'dark';
    return {
      bgColor: read('--ch-chart-bg') || read('--_ch-chart-bg') || (dark ? '#18181b' : '#ffffff'),
      titleColor: read('--ch-color') || read('--_ch-color') || (dark ? '#f3f4f6' : '#111827'),
      subtitleColor: read('--ch-muted') || read('--_ch-muted') || (dark ? '#9ca3af' : '#4b5563'),
      tickColor: read('--ch-tick') || read('--_ch-tick') || (dark ? '#cbd5e1' : undefined),
      gridColor: read('--ch-grid') || read('--_ch-grid') || (dark ? 'rgba(148, 163, 184, 0.16)' : undefined)
    };
  }

  /** Color de un trazo tal como lo entiende el canvas: `var(--x)` se sustituye por su valor en la página. */
  _resolveColor(color) {
    const m = typeof color === 'string' && /^var\((--[\w-]+)(?:,\s*(.+))?\)$/.exec(color);
    return m ? (getComputedStyle(this).getPropertyValue(m[1]).trim() || m[2] || '#000') : color;
  }

  /** Vuelve a pintar el canvas con los colores vigentes de la página (al cambiar de tema). */
  refreshColors() {
    if (this._chartInst) this._mountChart();
  }

  /* ── Internos: header y switch heredado ── */

  _renderHeader() {
    const showHead = Boolean(this.editable || this._title || this._score || this._customBadge);
    this._head.classList.toggle('hidden', !showHead);
    this._titleEl.textContent = this._title || '';
    this._titleEl.title = this._titleHint || this._title || '';

    if (this._score) {
      this._scoreEl.value = this._score.value ?? null;
      this._scoreEl.min = this._score.min ?? 0;
      this._scoreEl.max = this._score.max ?? 100;
      this._scoreEl.label = this._score.label ?? '';
      this._scoreEl.color = this._score.color || '';
      this._scoreEl.title = this._score.title || '';
      this._scoreEl.classList.remove('hidden');
    } else {
      this._scoreEl.classList.add('hidden');
    }

    if (this._customBadge) {
      this._customBadgeEl.textContent = this._customBadge.text || '';
      this._customBadgeEl.title = this._customBadge.title || '';
      this._customBadgeEl.classList.remove('hidden');
    } else {
      this._customBadgeEl.classList.add('hidden');
    }

    this._modeWrap.classList.toggle('hidden', !this.editable);
    this._modeSwitch?.setAttribute('aria-label', `Modo de vista para ${this._title || 'gráfico'}`);
    this._syncModeControl(this._mode);
  }

  _syncModeControl(mode) {
    if (this._modeSwitch) {
      this._modeSwitch.setValue(mode, { silent: true });
      this._modeSwitch.setDisabled(this.disabled);
    }
    this._syncNavIndicators(this._navInfo);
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
    this._navInfo = null;
  }

  _syncNavIndicators(info = null) {
    this._navInfo = info;
    if (!this._navBar) return;

    const disabled = this.disabled;
    const canZoom = Boolean(info?.canZoom);
    const zoomPct = info?.zoomPct ?? 100;
    const isZoomed = Boolean(info?.isZoomed);
    const isPanned = Boolean(info?.isPanned);
    const panXText = info?.panXText ?? '0';
    const panYText = info?.panYText ?? '0';
    const hover = info?.hover || null;

    this._zoomOutBtn.disabled = disabled || !info?.canZoomOut;
    this._zoomInBtn.disabled = disabled || !info?.canZoomIn;

    this._zoomInd.disabled = disabled || !canZoom;
    this._zoomInd.textContent = `${zoomPct}%`;
    this._zoomInd.classList.toggle('is-active', isZoomed);
    this._zoomInd.title = isZoomed
      ? `Zoom actual: ${zoomPct}%. Clic para restablecer el zoom al 100%`
      : 'Zoom: 100% (predeterminado). Usa la rueda del ratón o +/− para hacer zoom';

    this._coordInd.disabled = disabled || !canZoom;
    this._coordInd.textContent = hover && !info?.isPanning
      ? `${hover.xText}, ${hover.yText}`
      : `(${panXText}, ${panYText})`;
    this._coordInd.classList.toggle('is-active', isPanned);
    this._coordInd.title = isPanned
      ? `Desplazamiento: (${panXText}, ${panYText}). Clic para restablecer el arrastre a (0, 0)`
      : 'Posición predeterminada (0, 0). Arrastra sobre el gráfico para navegar';
  }

  _mountChart() {
    this._destroyChart();
    if (!this._canvas || !this._chartCfg) return;

    this._syncNavIndicators(null);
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

    const userPanZoom = this._chartCfg.panZoom;
    const panZoom = userPanZoom === false
      ? null
      : {
          formatValue: fmt,
          ...(typeof userPanZoom === 'object' && userPanZoom ? userPanZoom : {}),
          isDisabled: () => this.disabled,
          onChange: info => {
            this._syncNavIndicators(info);
            userPanZoom?.onChange?.(info);
          }
        };

    this._navBar?.classList.toggle('hidden', !panZoom || (this._mode === 'edit' && this.editable));

    const resolve = c => (Array.isArray(c) ? c.map(x => this._resolveColor(x)) : this._resolveColor(c));
    const datasets = this._chartCfg.datasets?.map(d => ({
      ...d,
      borderColor: resolve(d.borderColor),
      pointBackgroundColor: resolve(d.pointBackgroundColor),
      pointBorderColor: resolve(d.pointBorderColor)
    }));
    const merged = {
      ...themeCols,
      ...this._chartCfg,
      ...(datasets ? { datasets } : {}),
      ...(this._chartCfg.actualLineColor ? { actualLineColor: resolve(this._chartCfg.actualLineColor) } : {}),
      panZoom,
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
            label: '',
            icon: 'actualizar',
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
            placeholder="${escapeHtml(this._reason.placeholder || 'Motivo del valor manual (opcional)')}"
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
        ${renderButton({ label: 'Por defecto', size: 'xs', theme, disabled: !this._hasCustom, title: 'Restablecer valores automáticos y quitar del .md', dataset: { chAction: 'reset' } })}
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
    this._navBar?.classList.toggle('hidden', isEdit || this._chartCfg?.panZoom === false);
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
      this.setMode('chart');
      return true;
    }

    this.dispatchEvent(new CustomEvent('apply', { bubbles: true, composed: true, detail: st }));
    if (typeof this._callbacks.onApply !== 'function') {
      this.setMode('chart');
      return true;
    }

    this._busy = true;
    this._setError('');
    try {
      const res = await this._callbacks.onApply(st);
      if (res === false || (typeof res === 'string' && res)) {
        if (typeof res === 'string') this._setError(res);
        this._syncModeControl('edit');
        return false;
      }
      if (this.isConnected && this._mode === 'edit') this.setMode('chart');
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
      this.setMode('chart');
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
    if (nextMode === 'edit') return void this.setMode('edit');
    const ok = await this._handleApply();
    if (!ok) this._syncModeControl('edit');
  }

  _handleCancel() {
    if (this._busy) return;
    this._resetFormInputsToInitial();
    const prev = this._mode;
    this._applyModeVisual('chart', { focus: false });
    this._reflectModeAttr();
    if (prev !== 'chart') this._emitModeChange('chart', prev);
  }

  _syncResetAllButton() {
    const resetAllBtn = this._editWrap.querySelector('[data-ch-action="reset"]');
    if (!resetAllBtn) return;
    const anyDiff = this._hasCustom || [...this._editWrap.querySelectorAll('input[data-ch-key]')]
      .some(x => x.value.trim() !== (x.dataset.default ?? ''));
    resetAllBtn.disabled = !anyDiff;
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
      this._syncResetAllButton();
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
          this._syncResetAllButton();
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
        case 'cancel':
          this._handleCancel();
          break;
      }
    });

    this._editWrap.addEventListener('keydown', e => {
      if (e.key === 'Enter') {
        e.preventDefault();
        this._handleApply();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        this._handleCancel();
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

export function createChart(target = null, cfg = {}) {
  const el = setupFactory(target, TAG_NAME, {}, controllers);
  if (!el) return null;
  el.configure(cfg);
  return el;
}

export function createLineChart(target, cfg = {}) {
  if (target instanceof HTMLCanvasElement) return renderLineOnCanvas(target, cfg);
  return createChart(target, { type: 'line', editable: false, chart: cfg });
}

export function createBarChart(target, cfg = {}) {
  if (target instanceof HTMLCanvasElement) return renderBarOnCanvas(target, cfg);
  return createChart(target, { type: 'bar', editable: false, chart: cfg });
}

export function createEditableLineChart(target = null, cfg = {}) {
  return createChart(target, { ...cfg, type: 'line', editable: true });
}

export const chartToPng = (canvasOrEl, chart) => {
  const cv = canvasOrEl instanceof HTMLCanvasElement
    ? canvasOrEl
    : canvasOrEl?.getCanvas?.();
  const url = cv ? cv.toDataURL('image/png') : '';
  chart?.destroy?.();
  return url;
};
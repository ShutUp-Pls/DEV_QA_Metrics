// components/common.js — NEXO COMÚN de components/ (0 imports).

export const $ = id => document.getElementById(id);

export const escapeHtml = s => String(s ?? '').replace(/[&<>"']/g, m => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
}[m]));

export function resolveHostElement(target, tagName) {
  const host = typeof target === 'string' ? $(target) : target;
  if (typeof target === 'string' && !host) {
    return { host: null, el: null, mountedInside: false, notFound: true };
  }
  if (host && host.tagName === tagName.toUpperCase()) {
    return { host, el: host, mountedInside: false, notFound: false };
  }
  const el = document.createElement(tagName);
  let mountedInside = false;
  if (host) {
    host.innerHTML = '';
    host.appendChild(el);
    mountedInside = true;
  }
  return { host, el, mountedInside, notFound: false };
}

/**
 * Hidrata o monta un Custom Element, enlaza sus listeners y adjunta `el.destroy()`.
 * Limpia automáticamente listeners previos si el mismo `host` se re-hidrata.
 */
export function setupFactory(target, tagName, events = {}, registry = null) {
  const existingHost = typeof target === 'string' ? $(target) : target;
  if (existingHost && registry) registry.get(existingHost)?.();

  const { host, el, mountedInside, notFound } = resolveHostElement(target, tagName);
  if (notFound) return null;

  const bound = Object.entries(events).filter(([, fn]) => typeof fn === 'function');
  for (const [ev, fn] of bound) el.addEventListener(ev, fn);

  const cleanup = () => {
    if (mountedInside) el._onDestroy?.();
    for (const [ev, fn] of bound) el.removeEventListener(ev, fn);
    if (mountedInside) el.remove();
    if (host && registry?.get(host) === cleanup) registry.delete(host);
  };
  if (host && registry) registry.set(host, cleanup);

  el.destroy = () => {
    if (!mountedInside) el._onDestroy?.();
    cleanup();
  };
  return el;
}

export const normalizeTheme = raw => String(raw ?? '').trim() || 'default';
export const getThemeAttr = (el, fallback = 'default') => el.getAttribute('theme') || fallback;

export function setThemeAttr(el, val) {
  if (val) el.setAttribute('theme', val);
  else el.removeAttribute('theme');
}

export function setElementVisible(el, visible) {
  el.hidden = !visible;
  el.classList.toggle('hidden', !visible);
}

const styleCache = new Map();
const supportsAdoptedSheets = typeof CSSStyleSheet !== 'undefined' && 'adoptedStyleSheets' in Document.prototype;

export function createStyleManager(shadowRoot, componentCssUrl, { onLoad = null } = {}) {
  let currentTheme = 'default';

  const cached = styleCache.get(componentCssUrl);
  if (supportsAdoptedSheets && cached instanceof CSSStyleSheet) {
    shadowRoot.adoptedStyleSheets = [cached, ...shadowRoot.adoptedStyleSheets];
    if (typeof onLoad === 'function') queueMicrotask(() => onLoad(currentTheme));
  } else {
    const baseLink = document.createElement('link');
    baseLink.rel = 'stylesheet';
    baseLink.href = componentCssUrl;
    if (typeof onLoad === 'function') {
      baseLink.addEventListener('load', () => onLoad(currentTheme));
    }
    shadowRoot.prepend(baseLink);

    if (supportsAdoptedSheets && !cached) {
      const p = fetch(componentCssUrl)
        .then(r => (r.ok ? r.text() : Promise.reject()))
        .then(css => {
          const sheet = new CSSStyleSheet();
          sheet.replaceSync(css);
          styleCache.set(componentCssUrl, sheet);
          return sheet;
        })
        .catch(() => {
          styleCache.delete(componentCssUrl);
        });
      styleCache.set(componentCssUrl, p);
    }
  }

  return {
    getTheme: () => currentTheme,
    setTheme(rawTheme) {
      const next = normalizeTheme(rawTheme);
      const prev = currentTheme;
      currentTheme = next;
      if (prev !== next && typeof onLoad === 'function') onLoad(currentTheme);
    }
  };
}

let toastTimer = null;

export function showToast(msg, kind = 'ok') {
  const el = $('toast');
  if (!el) return;
  el.textContent = msg;
  el.className = `toast show ${kind === 'warn' ? 'warn' : kind === 'err' ? 'err' : ''}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 3200);
}

export function descargarBlob(blob, nombre) {
  const url = URL.createObjectURL(blob);
  const a = Object.assign(document.createElement('a'), { href: url, download: nombre });
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function copiarAlPortapapeles(texto, mensaje = 'Copiado al portapapeles') {
  const s = texto == null ? '' : String(texto);
  if (!s) return showToast('Nada que copiar', 'warn');
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(s);
    } else {
      const ta = document.createElement('textarea');
      ta.value = s;
      ta.style.cssText = 'position:fixed;opacity:0;pointer-events:none';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    showToast(mensaje, 'ok');
  } catch (_) {
    showToast('No se pudo copiar al portapapeles', 'err');
  }
}

/* ══════════════════════════════════════════════════════════════════════
 * Utilidades puras genéricas (matemática, formato, cadenas y color CSS)
 * ══════════════════════════════════════════════════════════════════════ */

export const median = a => {
  if (!a?.length) return 0;
  const s = [...a].sort((x, y) => x - y);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

export const mean = a => (a?.length ? a.reduce((s, x) => s + x, 0) / a.length : 0);
export const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
export const approxEq = (a, b) => a != null && b != null && Math.abs(a - b) <= Math.max(1e-9, Math.abs(b) * 1e-6);
export const rgb = c => `rgb(${(c || [229, 231, 235]).join(',')})`;

const SCORE_PALETTES = Object.freeze({
  soft: Object.freeze({
    empty: [229, 231, 235],
    min: [228, 160, 156],
    low: [246, 216, 213],
    mid: [247, 234, 186],
    high: [214, 236, 219],
    max: [152, 204, 167]
  }),
  solid: Object.freeze({
    empty: [156, 163, 175],
    min: [150, 58, 54],
    low: [208, 108, 101],
    mid: [214, 178, 84],
    high: [104, 168, 122],
    max: [52, 122, 78]
  })
});

/**
 * Color [r, g, b] de un valor dentro de [min, max]: color especial exactamente en `max` y en `min`,
 * y entre ambos un degradado continuo de rojo a verde pasando por amarillo en el punto medio.
 * Sin valor numérico devuelve un gris neutro.
 */
export function scoreColor(value, { min = 0, max = 100, solid = false } = {}) {
  const pal = solid ? SCORE_PALETTES.solid : SCORE_PALETTES.soft;
  const n = value == null || (typeof value === 'string' && value.trim() === '') ? NaN : Number(value);
  if (!Number.isFinite(n) || !(max > min)) return [...pal.empty];
  if (n >= max) return [...pal.max];
  if (n <= min) return [...pal.min];
  const span = max - min;
  const lo = span > 2 ? min + 1 : min;
  const hi = span > 2 ? max - 1 : max;
  const f = clamp((n - lo) / (hi - lo), 0, 1);
  const [a, b, t] = f <= 0.5 ? [pal.low, pal.mid, f * 2] : [pal.mid, pal.high, (f - 0.5) * 2];
  return a.map((c, i) => Math.round(c + (b[i] - c) * t));
}

/** Color de texto legible (oscuro o blanco) sobre un fondo [r, g, b]. */
export function readableTextColor(c) {
  const [r, g, b] = Array.isArray(c) ? c : [229, 231, 235];
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255 > 0.55 ? '#111827' : '#ffffff';
}
export const escapeRegExp = s => String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export const fmt = v => (
  v == null || !Number.isFinite(v)
    ? '-'
    : v === 0
      ? '0'
      : Math.abs(v) < 0.0001
        ? v.toExponential(1)
        : String(Number(v.toPrecision(3)))
);
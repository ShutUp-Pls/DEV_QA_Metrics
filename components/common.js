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

/* ══════════════════════════════════════════════════════════════════════
 * Iconos de trazo (viewBox 16 × 16), los mismos de mapa-repo.html y en su estilo
 * ══════════════════════════════════════════════════════════════════════ */

const ICONS = Object.freeze({
  lupa: '<circle cx="7" cy="7" r="4.5"/><path d="m10.5 10.5 3.5 3.5"/>',
  actualizar: '<path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9L13.5 5.6M13.5 2.4v3.2h-3.2"/>',
  derecha: '<path d="m6 3.5 4.5 4.5L6 12.5"/>',
  izquierda: '<path d="M10 3.5 5.5 8l4.5 4.5"/>',
  abajo: '<path d="M4 6.5 8 10.5l4-4"/>',
  fin: '<path d="M8 2.5v8M4.5 7.5 8 11l3.5-3.5M3.5 13.5h9"/>',
  cerrar: '<path d="m4 4 8 8M12 4l-8 8"/>',
  hecho: '<path d="m3.5 8.5 3 3 6-7"/>',
  panel: '<rect x="2" y="3" width="12" height="10" rx="1.5"/><path d="M6.5 3v10"/>',
  tema: '<circle cx="8" cy="8" r="5.5"/><path d="M8 2.5v11M8 5l4-1M8 8h5.4M8 11l4 1"/>',
  mas: '<path d="M8 3.5v9M3.5 8h9"/>',
  menos: '<path d="M3.5 8h9"/>',
  ajustes: '<path d="M2 4.5h6.5M12 4.5h2M2 11.5h2M7.5 11.5H14"/><circle cx="10.2" cy="4.5" r="1.7"/><circle cx="5.7" cy="11.5" r="1.7"/>',
  copiar: '<rect x="5.5" y="5.5" width="8" height="8" rx="1.3"/><path d="M10.5 3.5v-.2A.8.8 0 0 0 9.7 2.5H3.3a.8.8 0 0 0-.8.8v6.4c0 .4.4.8.8.8h.2"/>',
  pegar: '<path d="M10.5 3.5h1.7a.8.8 0 0 1 .8.8v8.4a.8.8 0 0 1-.8.8H3.8a.8.8 0 0 1-.8-.8V4.3a.8.8 0 0 1 .8-.8h1.7"/><rect x="5.5" y="2.2" width="5" height="2.6" rx=".7"/><path d="M8 7v4.2M6.2 9.5 8 11.3l1.8-1.8"/>',
  papelera: '<path d="M3 4.5h10M6.3 4.3V3.2c0-.4.3-.7.7-.7h2c.4 0 .7.3.7.7v1.1M4.3 4.7l.6 7.9c0 .5.4.9.9.9h4.4c.5 0 .9-.4.9-.9l.6-7.9M6.8 7.2v3.8M9.2 7.2v3.8"/>',
  editar: '<path d="m3 13 .6-2.8 7-7a1 1 0 0 1 1.4 0l.8.8a1 1 0 0 1 0 1.4l-7 7L3 13ZM9.5 4.3l2.2 2.2"/>',
  descargar: '<path d="M8 2.5v7.3M4.8 6.9 8 10l3.2-3.1M2.8 11.5v1.2c0 .4.4.8.8.8h8.8c.4 0 .8-.4.8-.8v-1.2"/>',
  carpeta: '<path d="M2 12V4.3c0-.4.4-.8.8-.8h3.1l1.4 1.6h5.9c.4 0 .8.4.8.8V12c0 .4-.4.8-.8.8H2.8A.8.8 0 0 1 2 12Z"/>',
  ejecutar: '<path d="M5 3.4v9.2L12.4 8 5 3.4Z"/>',
  detener: '<rect x="4" y="4" width="8" height="8" rx="1"/>',
  nota: '<path d="M3.5 3.3c0-.4.4-.8.8-.8h7.4c.4 0 .8.4.8.8v6.4l-3.6 3.8H4.3a.8.8 0 0 1-.8-.8V3.3ZM12.3 9.8H9.5c-.4 0-.7.3-.7.7v2.8M6 5.5h4M6 8h2.5"/>',
  codigo: '<path d="M5.5 4.5 2 8l3.5 3.5M10.5 4.5 14 8l-3.5 3.5"/>'
});

/** Marcado del icono `name`, del tamaño `size` en píxeles, o '' si no existe. */
export function iconSvg(name, size = 16) {
  const d = ICONS[name];
  if (!d) return '';
  return `<svg class="icono" width="${size}" height="${size}" viewBox="0 0 16 16" aria-hidden="true" style="flex:none;fill:none;stroke:currentColor;stroke-width:1.5;stroke-linecap:round;stroke-linejoin:round">${d}</svg>`;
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
    min: [252, 165, 165],
    low: [254, 202, 202],
    mid: [254, 240, 138],
    high: [187, 247, 208],
    max: [134, 239, 172]
  }),
  solid: Object.freeze({
    empty: [156, 163, 175],
    min: [185, 28, 28],
    low: [239, 68, 68],
    mid: [234, 179, 8],
    high: [34, 197, 94],
    max: [22, 163, 74]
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
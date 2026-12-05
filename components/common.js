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
  const { host, el, mountedInside, notFound } = resolveHostElement(target, tagName);
  if (notFound) return null;

  if (host && registry) registry.get(host)?.();

  const bound = Object.entries(events).filter(([, fn]) => typeof fn === 'function');
  for (const [ev, fn] of bound) el.addEventListener(ev, fn);

  const cleanup = () => {
    for (const [ev, fn] of bound) el.removeEventListener(ev, fn);
    if (mountedInside) el.remove();
    if (host && registry?.get(host) === cleanup) registry.delete(host);
  };
  if (host && registry) registry.set(host, cleanup);

  el.destroy = () => {
    el._onDestroy?.();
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

export function createStyleManager(shadowRoot, componentCssUrl, { onLoad = null } = {}) {
  let currentTheme = 'default';

  const baseLink = document.createElement('link');
  baseLink.rel = 'stylesheet';
  baseLink.href = componentCssUrl;
  if (typeof onLoad === 'function') {
    baseLink.addEventListener('load', () => onLoad(currentTheme));
  }
  shadowRoot.prepend(baseLink);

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
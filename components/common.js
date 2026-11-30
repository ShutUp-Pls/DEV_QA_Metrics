// components/common.js — NEXO COMÚN de components/ (0 imports).
//
// Coordina a todos los componentes de la carpeta entregando:
//   1 · Utilidades DOM/texto compartidas ($, escapeHtml, resolveHostElement)
//   2 · Gestión de estilos y temas (createStyleManager, getThemeAttr, setThemeAttr, setElementVisible, applyStyleAttr, syncStyleAttrs, applyColorMap)
//   3 · Servicios globales de interfaz (showToast, descargarBlob, copiarAlPortapapeles)

export const THEMES_CSS_URL = new URL('./themes.css', import.meta.url).href;

/* ══════════════════════════════════════════════════════════════════════
 * 1 · Utilidades compartidas entre componentes
 * ══════════════════════════════════════════════════════════════════════ */

export const $ = id => document.getElementById(id);

export const escapeHtml = s => String(s ?? '').replace(/[&<>"']/g, m => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
}[m]));

/**
 * Resuelve o monta un Custom Element en una fábrica `create*(target, cfg)`.
 *  - Si `target` ya es el elemento `tagName` (o su ID), lo reutiliza.
 *  - Si `target` es otro contenedor, monta el elemento dentro.
 *  - Si `target` es null/undefined, crea un elemento desacoplado listo para insertar.
 */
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

/* ══════════════════════════════════════════════════════════════════════
 * 2 · Gestor de estilos por tema y mapeo de tokens CSS
 * ══════════════════════════════════════════════════════════════════════ */

/** Normaliza el nombre del tema (`''` o `'default'` → `'default'`). */
export function normalizeTheme(raw) {
  const val = String(raw ?? '').trim();
  return val || 'default';
}

export function getThemeAttr(el, fallback = 'default') {
  return el.getAttribute('theme') || fallback;
}

export function setThemeAttr(el, val) {
  if (val && val !== 'default') el.setAttribute('theme', val);
  else if (val === 'default') el.setAttribute('theme', 'default');
  else el.removeAttribute('theme');
}

export function setElementVisible(el, visible) {
  el.hidden = !visible;
  el.classList.toggle('hidden', !visible);
}

/**
 * Inyecta el CSS placeholder del componente dentro de su Shadow DOM y,
 * cuando `theme !== 'default'`, añade `components/themes.css` detrás para
 * aplicar el tema unificado correspondiente.
 */
export function createStyleManager(shadowRoot, defaultCssUrl, { onLoad = null } = {}) {
  let themeLink = null;
  let currentTheme = 'default';

  const baseLink = document.createElement('link');
  baseLink.rel = 'stylesheet';
  baseLink.href = defaultCssUrl;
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

      if (next === 'default') {
        if (themeLink) {
          themeLink.remove();
          themeLink = null;
        }
        if (prev !== 'default' && typeof onLoad === 'function') {
          onLoad(currentTheme);
        }
        return;
      }

      if (!themeLink) {
        themeLink = document.createElement('link');
        themeLink.rel = 'stylesheet';
        themeLink.href = THEMES_CSS_URL;
        if (typeof onLoad === 'function') {
          themeLink.addEventListener('load', () => onLoad(currentTheme));
        }
        baseLink.after(themeLink);
      } else if (prev !== next && typeof onLoad === 'function') {
        onLoad(currentTheme);
      }
    }
  };
}

/** Aplica un atributo HTML mapeado a una custom property CSS en el host. */
export function applyStyleAttr(el, attrMap, attr, val) {
  const cssVar = attrMap[attr];
  if (!cssVar) return;
  if (val == null || val === '') el.style.removeProperty(cssVar);
  else el.style.setProperty(cssVar, String(val));
}

/** Sincroniza todos los atributos de estilo declarados en un host al conectarse. */
export function syncStyleAttrs(el, attrMap) {
  for (const attr of Object.keys(attrMap)) {
    if (el.hasAttribute(attr)) {
      applyStyleAttr(el, attrMap, attr, el.getAttribute(attr));
    }
  }
}

/** Aplica un diccionario de colores/tokens (`setColors()`) a un host. */
export function applyColorMap(el, propMap, colors = {}) {
  for (const [k, v] of Object.entries(colors || {})) {
    const cssVar = k.startsWith('--') ? k : propMap[k];
    if (!cssVar) continue;
    if (v == null || v === '') el.style.removeProperty(cssVar);
    else el.style.setProperty(cssVar, String(v));
  }
}

/* ══════════════════════════════════════════════════════════════════════
 * 3 · Servicios globales de interfaz
 * ══════════════════════════════════════════════════════════════════════ */

let toastTimer = null;

/** Aviso efímero en la esquina inferior. `kind`: 'ok' | 'warn' | 'err'. */
export function showToast(msg, kind = 'ok') {
  const el = $('toast');
  if (!el) return;
  el.textContent = msg;
  el.className = `toast show ${kind === 'warn' ? 'warn' : kind === 'err' ? 'err' : ''}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 3200);
}

/** Descarga un blob con el nombre indicado. */
export function descargarBlob(blob, nombre) {
  const url = URL.createObjectURL(blob);
  const a = Object.assign(document.createElement('a'), { href: url, download: nombre });
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Copia texto al portapapeles (con respaldo para navegadores sin API asíncrona). */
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
// features/admin/admin.js — FEATURE: panel de administración (<qa-admin>).
// Reúne los parámetros, reglas y conclusiones propios de la herramienta que actúan sobre los tests
// pero que no están definidos en el .csv, el .md ni el .py. Edita los que viven en config.json.
//
// Reglas:
//   · Bebe solo de ../common.js y ../../components/index.js.
//   · Nunca importa de src/, de features/index.js ni de otras features.
//   · Notifica los cambios con el evento `admin-config-change`; src/ decide cómo recalcular.

import {
  CFG,
  label,
  QA_PRIORIDADES,
  QA_ETIQUETA_OMITIDO,
  CICLO_VIDA,
  RESULTADOS_TEST,
  updateConfigJson
} from '../common.js';
import {
  escapeHtml,
  createStyleManager,
  setupFactory,
  getThemeAttr,
  setThemeAttr,
  showToast,
  renderButton,
  renderBadge
} from '../../components/index.js';

const TAG_NAME = 'qa-admin';
const CSS_URL = new URL('./admin.css', import.meta.url).href;
const controllers = new WeakMap();

const ORIGINS = Object.freeze({
  config: { label: 'Editable · config.json', tone: 'info' },
  file: { label: 'Solo lectura · config.json', tone: 'neutral' },
  code: { label: 'Fijo en el código', tone: 'neutral' },
  ui: { label: 'Se cambia en pantalla', tone: 'neutral' }
});

export class QaAdmin extends HTMLElement {
  static get observedAttributes() {
    return ['theme'];
  }

  constructor() {
    super();
    this._busy = false;

    const root = this.attachShadow({ mode: 'open' });
    this._styles = createStyleManager(root, CSS_URL);

    const wrap = document.createElement('div');
    wrap.className = 'ad-root';
    wrap.setAttribute('part', 'root');
    root.append(wrap);
    this._wrap = wrap;

    wrap.addEventListener('click', e => {
      const btn = e.target.closest('[data-ad-action]');
      if (!btn || btn.disabled) return;
      if (btn.dataset.adAction === 'save') this._save();
      else if (btn.dataset.adAction === 'discard') this.refresh();
    });
    wrap.addEventListener('input', () => this._setErr(''));
  }

  connectedCallback() {
    this._styles.setTheme(this.theme);
    this._render();
  }

  attributeChangedCallback(name, oldVal, newVal) {
    if (oldVal === newVal) return;
    if (name === 'theme') {
      this._styles.setTheme(newVal);
      if (this.isConnected) this._render();
    }
  }

  get theme() { return getThemeAttr(this); }
  set theme(val) { setThemeAttr(this, val); }

  /** Vuelve a leer los valores vigentes (descarta lo editado sin guardar). */
  refresh() {
    this._render();
    return this;
  }

  /* ── Render ── */

  _origin(kind) {
    const o = ORIGINS[kind] || ORIGINS.code;
    return renderBadge({ label: o.label, tone: o.tone, size: 'xs', pill: true, theme: this.theme });
  }

  _row({ name, desc = '', control = '', kind = 'code' }) {
    return `<tr>
      <td class="ad-name"><b>${escapeHtml(name)}</b>${desc ? `<div class="ad-desc">${escapeHtml(desc)}</div>` : ''}</td>
      <td class="ad-val">${control}</td>
      <td class="ad-org">${this._origin(kind)}</td>
    </tr>`;
  }

  _num(key, text, { min = 0, max = null, step = 'any' } = {}) {
    const raw = key.startsWith('PISO:') ? CFG.PISO?.[key.slice(5)] : CFG[key];
    const value = Number.isFinite(Number(raw)) ? String(Number(raw)) : '';
    return `<input type="number" class="ad-input" data-ad-key="${escapeHtml(key)}" data-ad-label="${escapeHtml(text)}"` +
      ` value="${escapeHtml(value)}" min="${min}"${max != null ? ` max="${max}"` : ''} step="${step}">`;
  }

  _section(title, hint, rows) {
    return `<section class="ad-sec">
      <h3 class="ad-title">${escapeHtml(title)}</h3>
      ${hint ? `<p class="ad-hint">${escapeHtml(hint)}</p>` : ''}
      <table class="ad-tbl"><tbody>${rows.join('')}</tbody></table>
    </section>`;
  }

  _render() {
    const t = this.theme;
    const piso = Object.keys(CFG.PISO || {});
    const auto = Array.isArray(CFG.AUTO_NO_APLICA) ? CFG.AUTO_NO_APLICA : [];
    const excluded = Array.isArray(CFG.EXCLUDED_COLS) ? CFG.EXCLUDED_COLS : [];
    const prefs = CFG.REPORT_PREFS || {};
    const refTxt = CFG.REF_MODE === 'promedio' ? 'Promedio' : 'Mediana';

    const sections = [];

    sections.push(this._section(
      'Ciclo de vida y resultado del test',
      'Conclusiones que la herramienta deduce del historial del .csv; no se escriben en ningún archivo.',
      [
        ...CICLO_VIDA.map(c => this._row({ name: c.value, desc: c.regla })),
        ...RESULTADOS_TEST.map(r => this._row({ name: `Resultado: ${r.value}`, desc: r.regla })),
        this._row({
          name: 'Umbral de fallo y omisión',
          desc: 'Fracción de repeticiones de un commit. El commit cuenta como fallido (o como omitido) cuando más de esta fracción terminó así (0,5 = más de la mitad).',
          control: this._num('FALLO_UMBRAL', 'Umbral de fallo y omisión', { max: 0.99, step: '0.05' }),
          kind: 'config'
        })
      ]
    ));

    sections.push(this._section(
      'Salud de las métricas y del test (0-100)',
      'Cómo se calcula la puntuación a partir de los commits exitosos.',
      [
        this._row({ name: 'Referencia de puntuación', desc: 'Mediana o promedio de los commits exitosos.', control: escapeHtml(refTxt), kind: 'ui' }),
        this._row({
          name: 'Valor de una métrica por commit',
          desc: 'Métricas de tiempo: mínimo de las repeticiones exitosas. Conteos y memoria: mediana. Una celda vacía significa "no medido", no cero.'
        }),
        this._row({
          name: 'Objetivo de 100 puntos',
          desc: 'Es la referencia; si tras alcanzarla la métrica logró bajar de ella sin fallar (superando el piso de ruido), ese mínimo especial pasa a ser el objetivo. 0 puntos en el máximo histórico exitoso, lineal entre ambos.'
        }),
        this._row({
          name: 'Tope de salud si el test falla',
          desc: 'Si falla en el último commit, su salud no supera este valor.',
          control: this._num('TOPE_SALUD_FALLANDO', 'Tope de salud si el test falla', { max: 100, step: '1' }),
          kind: 'config'
        }),
        this._row({ name: 'Salud del test y global', desc: 'Test: promedio de sus métricas evaluadas por evolución, sin las no aplicables. Global: promedio de los tests, sin los omitidos ni los sin ejecuciones.' }),
        this._row({ name: 'Colores', desc: 'Verde especial en 100, rojo especial en 0, degradado continuo de verde a rojo pasando por amarillo en 50; gris para omitidos, sin ejecuciones y métricas no aplicables.' })
      ]
    ));

    sections.push(this._section(
      'Piso de ruido por métrica',
      'Variaciones menores al piso no penalizan ni activan un mínimo especial. Las métricas de conteo no tienen piso.',
      piso.length
        ? piso.map(c => this._row({ name: label(c), desc: c, control: this._num(`PISO:${c}`, `Piso de ${label(c)}`), kind: 'config' }))
        : [this._row({ name: 'Sin pisos definidos', desc: 'PISO está vacío en config.json.' })]
    ));

    sections.push(this._section(
      'Consultas duplicadas (métrica absoluta)',
      'No se compara con la evolución del test ni entra en su salud; se evalúa sobre el último commit.',
      [
        this._row({ name: 'Límite de 100 puntos (≤)', desc: 'Con esta cantidad de duplicadas o menos la métrica puntúa 100.', control: this._num('DUP_OK', 'Límite de 100 puntos', { step: '1' }), kind: 'config' }),
        this._row({ name: 'Límite de 0 puntos (≥)', desc: 'Con esta cantidad o más puntúa 0; lineal entre ambos límites. Debe ser mayor que el anterior.', control: this._num('DUP_RISK', 'Límite de 0 puntos', { step: '1' }), kind: 'config' })
      ]
    ));

    sections.push(this._section(
      'Métricas no aplicables y excluidas',
      'Cada test puede forzar el resultado contrario en la sección 5 de su caso del .md (con "!" para que aplique).',
      [
        ...(auto.length
          ? auto.map(r => this._row({
              name: `Regla automática: ${r.id || 'sin id'}`,
              desc: `${r.motivo || 'No aplica'}. Se activa cuando ${(r.cuando_cero || []).map(label).join(' y ') || '—'} valen 0 en todos los commits exitosos. Afecta a: ${(r.metricas || []).map(label).join(', ') || '—'}.`,
              kind: 'file'
            }))
          : [this._row({ name: 'Sin reglas automáticas', desc: 'AUTO_NO_APLICA está vacío.', kind: 'file' })]),
        this._row({
          name: 'Columnas excluidas del análisis',
          desc: 'Columnas numéricas del .csv que la herramienta ignora por completo.',
          control: escapeHtml(excluded.length ? excluded.join(', ') : 'Ninguna'),
          kind: 'file'
        })
      ]
    ));

    sections.push(this._section(
      'Historial de commits',
      'Qué commits y qué ejecuciones se consideran.',
      [
        this._row({ name: 'Rama de datos', desc: 'Se analiza la rama main (o la elegida en la consola pytest).' }),
        this._row({ name: 'Línea principal', desc: 'Los commits siguen el orden cronológico de la rama, solo por primer padre. Los commits del .csv que no pertenecen a la rama se ignoran.' }),
        this._row({ name: 'Repeticiones por commit', desc: 'Se define en la consola pytest (features/runner/config.json y preferencias del navegador).' })
      ]
    ));

    sections.push(this._section(
      'Etiquetas QA y omisión automática',
      'Las etiquetas se registran en el .md del caso de prueba; esta lista es la que reconoce la herramienta.',
      [
        this._row({
          name: 'Etiquetas disponibles',
          desc: `"${QA_ETIQUETA_OMITIDO}" además añade @pytest.mark.skip al código del test.`,
          control: QA_PRIORIDADES.map(p => renderBadge({ label: p.value, tone: p.tone, size: 'xs', pill: true, bordered: true, theme: t })).join(' ')
        }),
        this._row({
          name: 'Omitir automáticamente los tests que fallan siempre',
          desc: 'Al cargar un .csv o terminar una ejecución, un test que falló en todos los commits sin etiqueta ni observación QA previa pasa a Omitido.',
          control: `<input type="checkbox" class="ad-check" data-ad-key="OMITIR_AUTO" data-ad-label="Omisión automática"${CFG.OMITIR_AUTO !== false ? ' checked' : ''}>`,
          kind: 'config'
        })
      ]
    ));

    sections.push(this._section(
      'Informes',
      'Preferencias guardadas al descargar un informe.',
      [
        this._row({ name: 'Secciones activas', desc: 'Bloques de contenido marcados en el último informe descargado.', control: escapeHtml(String(prefs.blocks?.length ?? 0)), kind: 'file' }),
        this._row({ name: 'Orden de las secciones', desc: 'Orden elegido dentro de cada hoja.', control: escapeHtml(Array.isArray(prefs.order) ? 'Personalizado' : 'Por defecto'), kind: 'file' })
      ]
    ));

    this._wrap.innerHTML = `
      <div class="ad-grid">${sections.join('')}</div>
      <div class="ad-bar">
        <div class="ad-err hidden" role="alert"></div>
        <div class="ad-actions">
          ${renderButton({ label: 'Descartar cambios', variant: 'ghost', size: 'sm', theme: t, dataset: { adAction: 'discard' } })}
          ${renderButton({ label: '💾 Guardar cambios', variant: 'primary', size: 'sm', theme: t, title: 'Guardar los parámetros editables en config.json y recalcular', dataset: { adAction: 'save' } })}
        </div>
      </div>
    `;
  }

  _setErr(msg) {
    const el = this._wrap.querySelector('.ad-err');
    if (!el) return;
    el.textContent = msg || '';
    el.classList.toggle('hidden', !msg);
  }

  /* ── Guardado ── */

  async _save() {
    if (this._busy) return;

    const scalars = {};
    const pisos = {};
    for (const inp of this._wrap.querySelectorAll('[data-ad-key]')) {
      const key = inp.dataset.adKey;
      if (inp.type === 'checkbox') {
        scalars[key] = inp.checked;
        continue;
      }
      const raw = inp.value.trim().replace(',', '.');
      const num = Number(raw);
      if (raw === '' || !Number.isFinite(num) || num < 0) {
        return this._setErr(`Valor inválido en "${inp.dataset.adLabel}".`);
      }
      if (key.startsWith('PISO:')) pisos[key.slice(5)] = num;
      else scalars[key] = num;
    }

    if (!(scalars.FALLO_UMBRAL >= 0 && scalars.FALLO_UMBRAL < 1)) {
      return this._setErr('El umbral de fallo debe ser un valor entre 0 y 0,99.');
    }
    if (scalars.TOPE_SALUD_FALLANDO > 100) {
      return this._setErr('El tope de salud no puede superar 100.');
    }
    if (!(scalars.DUP_RISK > scalars.DUP_OK)) {
      return this._setErr('El límite de 0 puntos debe ser mayor que el de 100 puntos.');
    }

    this._busy = true;
    this._setErr('');
    try {
      const res = await updateConfigJson(cfg => ({
        ...cfg,
        ...scalars,
        PISO: { ...(cfg.PISO || {}), ...pisos }
      }));
      if (!res.ok) {
        this._setErr(res.error || 'No se pudo guardar config.json.');
        showToast(res.error || 'No se pudo guardar config.json.', 'err');
        return;
      }
      this._render();
      showToast('✔ Parámetros guardados en config.json', 'ok');
      this.dispatchEvent(new CustomEvent('admin-config-change', {
        bubbles: true,
        composed: true,
        detail: { config: res.config }
      }));
    } finally {
      this._busy = false;
    }
  }
}

if (!customElements.get(TAG_NAME)) {
  customElements.define(TAG_NAME, QaAdmin);
}

export function createAdmin(target = null, { theme, onConfigChange = null } = {}) {
  const el = setupFactory(target, TAG_NAME, {
    'admin-config-change': onConfigChange ? e => onConfigChange(e.detail) : null
  }, controllers);
  if (!el) return null;

  if (theme !== undefined) el.theme = theme;
  return el;
}

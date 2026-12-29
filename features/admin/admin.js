// features/admin/admin.js — FEATURE: panel de administración (<qa-admin>).
// Reúne los parámetros, reglas y conclusiones propios de la herramienta que actúan sobre los tests
// pero que no están definidos en el .csv, el .md ni el .py. Edita los que viven en config.json y las
// preferencias de este equipo, que server.py guarda en config.local.json.
//
// Reglas:
//   · Bebe solo de ../common.js y ../../components/index.js.
//   · Nunca importa de src/, de features/index.js ni de otras features.
//   · Notifica los cambios con el evento `admin-config-change`; src/ decide cómo recalcular.

import {
  CFG,
  label,
  labelU,
  unidad,
  mide,
  QA_PRIORIDADES,
  QA_ETIQUETA_OMITIDO,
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
  config: { label: 'Editable · config.json', editable: true },
  local: { label: 'Editable · config.local.json', editable: true },
  file: { label: 'Solo lectura · config.json' },
  code: { label: 'Fijo en el código' },
  ui: { label: 'Se cambia en el panel del proyecto' }
});

export /** Claves del formulario que apuntan a un mapa por métrica de config.json: "PISO:col" → ['PISO', 'col']. */
const MAPAS_POR_METRICA = ['PISO', 'TOLERANCIA_MIN', 'ESCALA_RELATIVA'];
function splitMapKey(key) {
  const k = String(key || '');
  const p = k.indexOf(':');
  const grupo = p > 0 ? k.slice(0, p) : '';
  return MAPAS_POR_METRICA.includes(grupo) ? [grupo, k.slice(p + 1)] : ['', ''];
}

class QaAdmin extends HTMLElement {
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
    return `<span class="ad-origin${o.editable ? ' is-editable' : ''}">${escapeHtml(o.label)}</span>`;
  }

  _row({ name, desc = '', control = '', kind = 'code' }) {
    return `<tr>
      <td class="ad-name"><b>${escapeHtml(name)}</b>${desc ? `<div class="ad-desc">${escapeHtml(desc)}</div>` : ''}</td>
      <td class="ad-val">${control}</td>
      <td class="ad-org">${this._origin(kind)}</td>
    </tr>`;
  }

  _num(key, text, { min = 0, max = null, step = 'any' } = {}) {
    const [grupo, col] = splitMapKey(key);
    const raw = grupo ? CFG[grupo]?.[col] : CFG[key];
    const value = Number.isFinite(Number(raw)) ? String(Number(raw)) : '';
    return `<input type="number" class="ad-input" data-ad-key="${escapeHtml(key)}" data-ad-label="${escapeHtml(text)}"` +
      ` value="${escapeHtml(value)}" min="${min}"${max != null ? ` max="${max}"` : ''} step="${step}">`;
  }

  _check(key, text, checked) {
    return `<label class="ad-check"><input type="checkbox" data-ad-check="${escapeHtml(key)}"${checked ? ' checked' : ''}` +
      ` aria-label="${escapeHtml(text)}"> <span>Sí</span></label>`;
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
    const tolMin = Object.keys(CFG.TOLERANCIA_MIN || {});
    const escala = Object.keys(CFG.ESCALA_RELATIVA || {});
    const relativa = CFG.ESCALA_SALUD !== 'historica';
    const etiquetas = Array.isArray(CFG.ETIQUETAS) ? CFG.ETIQUETAS : [];
    // Antes del informe por historia las preferencias se guardaban sin separar: son las de «por test»
    const saved = CFG.REPORT_PREFS || {};
    const prefs = { test: saved.test || (saved.blocks ? saved : {}), story: saved.story || {} };
    const refTxt = CFG.REF_MODE === 'promedio' ? 'Promedio' : 'Mediana';

    const sections = [];

    const conUnidad = Object.keys(CFG.UNIDADES || {});
    if (conUnidad.length) {
      sections.push(this._section(
        'Qué mide cada métrica y en qué unidad',
        'El valor, el objetivo, los límites, la tolerancia y los escalones de una métrica van en su unidad. La salud son puntos de 0 a 100.',
        conUnidad.map(c => this._row({ name: label(c), desc: `${c}. ${mide(c)}`, control: escapeHtml(unidad(c) || 'Sin unidad'), kind: 'file' }))
      ));
    }

    sections.push(this._section(
      'Consola pytest',
      '',
      [
        this._row({
          name: 'Actualizar los datos al terminar una corrida',
          desc: 'Cuando una corrida termina sin errores se vuelven a leer los datos del proyecto, sin cambiar de vista. Si se desmarca, se leen con el botón Actualizar.',
          control: this._check('ACTUALIZAR_AL_TERMINAR', 'Actualizar los datos al terminar una corrida', CFG.ACTUALIZAR_AL_TERMINAR !== false),
          kind: 'local'
        })
      ]
    ));

    sections.push(this._section(
      'Salud de las métricas y del test (0-100)',
      'Cómo se calcula la puntuación a partir de los commits exitosos.',
      [
        this._row({ name: 'Referencia de puntuación', desc: 'Mediana o promedio de las mediciones de repeticiones PASSED.', control: escapeHtml(refTxt), kind: 'ui' }),
        this._row({
          name: 'Valor de una métrica por commit',
          desc: 'Métricas de tiempo: mínimo de las repeticiones PASSED. Conteos y memoria: mediana. Una celda vacía significa «no medido», no cero. La fila que el runner copia del commit anterior solo completa el tiempo: en las demás métricas se usa la medición propia del commit si la tiene.'
        }),
        this._row({
          name: 'Objetivo de 100 puntos',
          desc: 'Es la referencia; si tras alcanzarla la métrica bajó de ella sin fallar, superando la tolerancia, y se mantuvo abajo los commits exitosos seguidos que pide la persistencia, ese nivel (mínimo especial) pasa a ser el objetivo. Una bajada de un solo commit no cuenta, y el nivel caduca (el objetivo vuelve a la referencia) cuando la métrica lleva fuera de él al menos tantos commits exitosos como los que estuvo en él.'
        }),
        this._row({
          name: 'Persistencia del mínimo especial y de los escalones',
          desc: 'Commits exitosos seguidos que debe mantenerse una bajada para fijar un mínimo especial, o una subida para informarse como escalón persistente aunque la salud siga en 100.',
          control: this._num('MIN_ESPECIAL_PERSISTENCIA', 'Persistencia', { min: 1, step: '1' }),
          kind: 'config'
        }),
        this._row({
          name: 'Commits exitosos para un objetivo asentado',
          desc: 'Con menos commits exitosos que estos, el test lleva el aviso «Objetivo sin asentar»: su objetivo sale de esos mismos valores y un 100 no dice nada todavía. No cambia la salud. 0 = sin aviso.',
          control: this._num('OBJETIVO_MIN_COMMITS', 'Commits para un objetivo asentado', { step: '1' }),
          kind: 'config'
        }),
        this._row({
          name: 'Factor del aviso de salto de consultas',
          desc: 'Avisa cuando las consultas de un test se multiplican o dividen por este factor o más entre dos commits exitosos seguidos: puede haber pasado sin llegar al código que prueba. No cambia la salud. 0 = sin aviso.',
          control: this._num('AVISO_SALTO_CONSULTAS', 'Factor del aviso de consultas'),
          kind: 'config'
        }),
        this._row({
          name: 'Límite de 0 puntos',
          desc: relativa
            ? 'Escala relativa: objetivo + tolerancia + una fracción del objetivo (Escala relativa, abajo; con un objetivo menor que el piso de la métrica se usa el piso, y 1 en los conteos). Lineal entre el objetivo (100) y ese límite (0): el puntaje dice cuánto empeoró, no si el valor es el máximo de la historia.'
            : 'Escala histórica: el máximo histórico exitoso. Lineal entre el objetivo (100) y ese máximo (0).',
          control: escapeHtml(relativa ? 'Relativa' : 'Histórica'),
          kind: 'config'
        }),
        this._row({ name: 'Salud del test y global', desc: 'Test: promedio de sus métricas evaluadas por evolución, sin las no aplicables. Global: promedio de los tests, sin los omitidos por el QA, los excluidos por etiqueta ni los sin ejecuciones. Un test que no pasa en su último commit vale 0, sin ajustes: sus medidas son de una corrida fallida.' }),
        this._row({ name: 'Colores', desc: 'Verde especial en 100, rojo especial en 0, degradado continuo de verde a rojo pasando por amarillo en 50; gris para omitidos, sin ejecuciones y métricas no aplicables.' })
      ]
    ));

    sections.push(this._section(
      'Tolerancia mínima por métrica',
      'Piso de la tolerancia de ruido: la estimada desde el historial nunca baja de este valor. Hace falta porque la mayoría de los commits no toca el código de un test, así que la mediana de sus saltos tiende a 0. Las métricas de conteo no tienen: son deterministas.',
      tolMin.length
        ? tolMin.map(c => this._row({ name: labelU(c), desc: c, control: this._num(`TOLERANCIA_MIN:${c}`, `Tolerancia mínima de ${label(c)}`), kind: 'config' }))
        : [this._row({ name: 'Sin tolerancias mínimas', desc: 'TOLERANCIA_MIN está vacío en config.json.' })]
    ));

    if (relativa) {
      sections.push(this._section(
        'Escala relativa por métrica',
        'Sin unidad: es la fracción del objetivo que lleva la métrica de 100 a 0 puntos (0,5 = a la mitad más del objetivo, 0 puntos). «default» vale para las métricas sin valor propio.',
        escala.length
          ? escala.map(c => this._row({ name: c === 'default' ? 'Por defecto' : label(c), desc: c, control: this._num(`ESCALA_RELATIVA:${c}`, `Escala de ${c}`), kind: 'config' }))
          : [this._row({ name: 'Sin escala', desc: 'ESCALA_RELATIVA está vacío en config.json: se usa la escala histórica.' })]
      ));
    }

    sections.push(this._section(
      'Piso de ruido por métrica',
      'Tope máximo de la tolerancia de ruido, que se estima desde el historial (2σ de los saltos entre commits exitosos consecutivos) y nunca baja de la tolerancia mínima. Las métricas de tiempo usan el piso fijo y su objetivo es siempre la referencia. Las métricas de conteo no tienen piso.',
      piso.length
        ? piso.map(c => this._row({ name: labelU(c), desc: c, control: this._num(`PISO:${c}`, `Piso de ${label(c)}`), kind: 'config' }))
        : [this._row({ name: 'Sin pisos definidos', desc: 'PISO está vacío en config.json.' })]
    ));

    sections.push(this._section(
      'Consultas duplicadas (métrica absoluta)',
      'No se compara con la evolución del test ni entra en su salud; se evalúa sobre el último commit.',
      [
        this._row({ name: 'Límite de 100 puntos (≤, consultas)', desc: 'Con esta cantidad de duplicadas o menos la métrica puntúa 100.', control: this._num('DUP_OK', 'Límite de 100 puntos', { step: '1' }), kind: 'config' }),
        this._row({ name: 'Límite de 0 puntos (≥, consultas)', desc: 'Con esta cantidad o más puntúa 0; lineal entre ambos límites. Debe ser mayor que el anterior.', control: this._num('DUP_RISK', 'Límite de 0 puntos', { step: '1' }), kind: 'config' })
      ]
    ));

    sections.push(this._section(
      'Métricas no aplicables y etiquetas del sistema',
      'Una métrica queda sin uso por una etiqueta de la sección 8 del caso. Para cada etiqueta, la verificación escribe y la aplicación solo lee; «!etiqueta» evita ambas.',
      etiquetas.length
        ? etiquetas.map(r => {
            if (r.dinamica === 'ajuste_salud') {
              return this._row({
                name: `Etiqueta dinámica: ${r.id}`,
                desc: `Se escribe a mano como <metrica>:sum_N o <metrica>:res_N (N de 0 a 100), una por métrica, con «!» delante para dejarla sin aplicar. sum_N sube la salud de la métrica un N % de lo que le falta para 100; res_N la baja un N % de lo que tiene. ${r.motivo || ''}`.trim(),
                kind: 'file'
              });
            }
            const verif = (r.cuando_cero || []).length
              ? `Verificación (al cargar o generar un .csv, solo si la etiqueta no está escrita): se escribe cuando ${(r.cuando_cero || []).map(label).join(' y ')} valen 0 en todas las repeticiones PASSED.`
              : 'Verificación: ninguna; solo se escribe a mano (Observaciones QA o el .md).';
            const efectos = [];
            if ((r.metricas || []).length) efectos.push(`deja sin uso ${(r.metricas || []).map(label).join(', ')}`);
            if (r.excluye_test) efectos.push('saca el test de la salud de la historia y de la global');
            if (r.resalta_fila) efectos.push(`resalta su fila completa en ${r.resalta_fila === 'gris' ? 'gris' : 'amarillo'}`);
            if (r.omite_test) efectos.push('omite el test: sale de la salud, salvo sus métricas absolutas');
            if (r.marca_skip) efectos.push('añade @pytest.mark.skip al código del test y lo retira al quitarla');
            const efecto = efectos.join('; ') || 'sin efecto';
            return this._row({
              name: `Etiqueta: ${r.id}`,
              desc: `${verif} Aplicación (solo lee la etiqueta): ${efecto}${r.motivo ? ` (${r.motivo})` : ''}.`,
              kind: 'file'
            });
          })
        : [this._row({ name: 'Sin etiquetas del sistema', desc: 'ETIQUETAS está vacío en config.json.', kind: 'file' })]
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
      'Prioridad e importancia (Etiqueta QA)',
      'La asigna el QA manualmente junto a su observación y se registra en el .md del caso de prueba.',
      [
        this._row({
          name: 'Prioridades disponibles',
          desc: `Para omitir un test se usa la etiqueta del sistema omitido; un «${QA_ETIQUETA_OMITIDO}» heredado en este campo se migra a ella al cargar el .csv.`,
          control: QA_PRIORIDADES.map(p => renderBadge({ label: p.value, tone: p.tone, size: 'xs', theme: t })).join(' ')
        })
      ]
    ));

    sections.push(this._section(
      'Informes',
      'Preferencias guardadas al descargar un informe.',
      [
        ...[['test', 'por test'], ['story', 'por historia de usuario']].flatMap(([mode, lbl]) => [
          this._row({ name: `Informe ${lbl}: secciones activas`, desc: `Bloques de contenido marcados en el último informe ${lbl} descargado.`, control: escapeHtml(String(prefs[mode].blocks?.length ?? 'Por defecto')), kind: 'file' }),
          this._row({ name: `Informe ${lbl}: orden de las secciones`, desc: 'Orden elegido dentro de cada hoja.', control: escapeHtml(Array.isArray(prefs[mode].order) ? 'Personalizado' : 'Por defecto'), kind: 'file' })
        ])
      ]
    ));

    this._wrap.innerHTML = `
      <div class="ad-grid">${sections.join('')}</div>
      <div class="ad-bar">
        <div class="ad-err hidden" role="alert"></div>
        <div class="ad-actions">
          ${renderButton({ label: 'Descartar cambios', variant: 'ghost', size: 'sm', theme: t, dataset: { adAction: 'discard' } })}
          ${renderButton({ label: 'Guardar cambios', variant: 'primary', size: 'sm', theme: t, title: 'Guardar los parámetros editables y recalcular', dataset: { adAction: 'save' } })}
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
    const mapas = {};
    for (const inp of this._wrap.querySelectorAll('[data-ad-key]')) {
      const key = inp.dataset.adKey;
      const raw = inp.value.trim().replace(',', '.');
      const num = Number(raw);
      if (raw === '' || !Number.isFinite(num) || num < 0) {
        return this._setErr(`Valor inválido en "${inp.dataset.adLabel}".`);
      }
      const [grupo, col] = splitMapKey(key);
      if (grupo) (mapas[grupo] ||= {})[col] = num;
      else scalars[key] = num;
    }

    for (const chk of this._wrap.querySelectorAll('[data-ad-check]')) scalars[chk.dataset.adCheck] = chk.checked;

    if (!(scalars.DUP_RISK > scalars.DUP_OK)) {
      return this._setErr('El límite de 0 puntos debe ser mayor que el de 100 puntos.');
    }

    this._busy = true;
    this._setErr('');
    try {
      const res = await updateConfigJson(cfg => ({
        ...cfg,
        ...scalars,
        ...Object.fromEntries(Object.entries(mapas).map(([g, vals]) => [g, { ...(cfg[g] || {}), ...vals }]))
      }));
      if (!res.ok) {
        this._setErr(res.error || 'No se pudo guardar config.json.');
        showToast(res.error || 'No se pudo guardar config.json.', 'err');
        return;
      }
      this._render();
      showToast('Parámetros guardados', 'ok');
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

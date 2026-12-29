// components/timeline/timeline.js — COMPONENTE NIVEL 0: línea de tiempo con filas (<qa-timeline>).
// Agnóstica: una fila de sucesos con fecha y, debajo y sobre el mismo eje, filas que dicen hasta dónde
// llega cada cosa. Cada fila lleva una marca única (`single`) o las cuatro de un grupo (`min`, `mean`,
// `median`, `max`). El relleno llega entero hasta la primera marca y suave hasta la última.

import { createStyleManager, setupFactory, getThemeAttr, setThemeAttr, clamp } from '../common.js';

const TAG_NAME = 'qa-timeline';
const CSS_URL = new URL('./timeline.css', import.meta.url).href;
const controllers = new WeakMap();

const DIA = 864e5;
const BORDE = 2;               // % libre a cada lado del eje, para que las marcas de los extremos quepan
const SEPARACION_ROTULOS = 9;  // % mínimo entre dos rótulos del eje
const PASOS_MES = [1, 2, 3, 6, 12, 24, 60];
const PASOS_DIA = [1, 2, 5, 10];

/** Forma de cada marca (viewBox 12 × 12): se distinguen sin color. */
const FORMAS = {
  min: '<path d="M9.5 1.5v9L2 6z"/>',
  max: '<path d="M2.5 1.5v9L10 6z"/>',
  median: '<path d="M6 .8 11.2 6 6 11.2.8 6z"/>',
  mean: '<circle cx="6" cy="6" r="3.7" class="hueca"/>',
  single: '<circle cx="6" cy="6" r="4.6"/>'
};

const nuevo = (tag, clase = '', texto = '') => {
  const el = document.createElement(tag);
  if (clase) el.className = clase;
  if (texto) el.textContent = texto;
  return el;
};

function marca(kind) {
  const el = nuevo('span', `marca ${kind}`);
  el.innerHTML = `<svg viewBox="0 0 12 12" aria-hidden="true">${FORMAS[kind] || FORMAS.single}</svg>`;
  return el;
}

export class QaTimeline extends HTMLElement {
  static get observedAttributes() { return ['theme']; }

  constructor() {
    super();
    this._events = [];
    this._rows = [];
    this._scale = 'time';
    this._head = {};
    this._activo = -1;

    const root = this.attachShadow({ mode: 'open' });
    this._styles = createStyleManager(root, CSS_URL);
    this._el = nuevo('div', 'tl');
    this._el.tabIndex = 0;
    this._el.setAttribute('part', 'timeline');
    this._cruz = nuevo('i', 'cruz');
    this._globo = nuevo('div', 'globo');
    this._cruz.hidden = this._globo.hidden = true;
    root.append(this._el, this._globo);
    this._bindEvents();
  }

  connectedCallback() { this._styles.setTheme(this.theme); }

  attributeChangedCallback(name, prev, next) {
    if (prev !== next) this._styles.setTheme(next);
  }

  get theme() { return getThemeAttr(this); }
  set theme(val) { setThemeAttr(this, val); }

  /**
   * @param {object} data
   * @param {{t:number,title:string,lines?:string[]}[]} data.events sucesos en orden; `t` en milisegundos.
   * @param {'time'|'order'} data.scale distancia según la fecha o la misma entre un suceso y el siguiente.
   * @param {{label:string,sub?:string,value?:string}} data.head textos de la fila de sucesos.
   * @param {object[]} data.rows filas: `{ id, size:'lg'|'sm', label, name, sub, title, current, selectable,
   *   marks:[{ kind, t, index?, label, value, note }], value, note, empty, detail:(i) => string }`, o
   *   `{ heading, slot }` para un título que separa grupos.
   */
  setData({ events = [], scale = 'time', head = {}, rows = [] } = {}) {
    Object.assign(this, { _events: events, _scale: scale, _head: head, _rows: rows });
    this._render();
  }

  /* ── Eje ── */

  /** Posición (0 a 100) de un instante; `index` la fija en un suceso concreto. */
  _x(t, index = null) {
    const ev = this._events, n = ev.length;
    if (!n) return 50;
    let f;
    if (this._scale === 'order') {
      let i = index;
      if (i == null) {
        const sig = ev.findIndex(e => e.t > t);
        if (sig < 0) i = n - 1;
        else if (sig === 0) i = 0;
        else i = sig - 1 + (t - ev[sig - 1].t) / (ev[sig].t - ev[sig - 1].t || 1);
      }
      f = n > 1 ? i / (n - 1) : .5;
    } else {
      const a = this._desde, b = this._hasta;
      f = b > a ? ((index != null ? ev[index].t : t) - a) / (b - a) : .5;
    }
    return BORDE + clamp(f, 0, 1) * (100 - 2 * BORDE);
  }

  /** Rótulos del eje: comienzos de mes o, si todo ocurre en pocas semanas, días. */
  _rotulos() {
    const ev = this._events;
    if (!ev.length) return [];
    const mes = (d, conAnio) => d.toLocaleDateString('es', { month: 'short', ...(conAnio ? { year: 'numeric' } : {}) });
    const salida = [];
    const poner = (x, txt) => {
      if (!salida.length || x - salida.at(-1).x >= SEPARACION_ROTULOS) salida.push({ x, txt });
    };

    if (this._scale === 'order') {
      let previo = '', anio = 0;
      ev.forEach((e, i) => {
        const d = new Date(e.t), clave = `${d.getFullYear()}-${d.getMonth()}`;
        if (clave === previo) return;
        previo = clave;
        const antes = salida.length;
        poner(this._x(e.t, i), mes(d, d.getFullYear() !== anio));
        if (salida.length > antes) anio = d.getFullYear();
      });
      return salida;
    }

    const a = new Date(this._desde), dias = (this._hasta - this._desde) / DIA;
    if (dias < 50) {
      const paso = PASOS_DIA.find(p => dias / p <= 9) || 10;
      const d = new Date(a.getFullYear(), a.getMonth(), a.getDate());
      for (; +d <= this._hasta; d.setDate(d.getDate() + paso)) {
        if (+d >= this._desde) poner(this._x(+d), d.toLocaleDateString('es', { day: 'numeric', month: 'short' }));
      }
      if (!salida.length) poner(this._x(ev[0].t), a.toLocaleDateString('es', { day: 'numeric', month: 'short' }));
      return salida;
    }
    const paso = PASOS_MES.find(p => dias / 30.4 / p <= 9) || 120;
    const d = new Date(a.getFullYear(), Math.floor(a.getMonth() / paso) * paso, 1);
    for (let primero = true; +d <= this._hasta; d.setMonth(d.getMonth() + paso)) {
      if (+d < this._desde) continue;
      poner(this._x(+d), mes(d, primero || d.getMonth() === 0));
      primero = false;
    }
    return salida;
  }

  /* ── Pintado ── */

  _render() {
    this._ocultar();
    this._desde = Math.min(...this._events.map(e => e.t));
    this._hasta = Math.max(...this._events.map(e => e.t));
    const rotulos = this._rotulos();
    const frag = document.createDocumentFragment();
    frag.append(this._filaSucesos(rotulos));
    this._rows.forEach((r, i) => frag.append(r.heading ? this._titulo(r) : this._fila(r, i, rotulos)));
    this._el.replaceChildren(frag, this._cruz);
  }

  _titulo(r) {
    const el = nuevo('div', 'titulo');
    el.append(nuevo('h3', '', r.heading));
    if (r.slot) {
      const s = document.createElement('slot');
      s.name = r.slot;
      el.append(s);
    }
    return el;
  }

  _filaSucesos(rotulos) {
    const fila = nuevo('div', 'fila sucesos');
    const rot = nuevo('div', 'rotulo');
    rot.append(nuevo('b', '', this._head.label || ''), nuevo('span', 'sub', this._head.sub || ''));
    const pista = nuevo('div', 'pista');
    this._events.forEach((e, i) => {
      const p = nuevo('i', 'suceso');
      p.style.left = `${this._x(e.t, i)}%`;
      pista.append(p);
    });
    for (const { x, txt } of rotulos) {
      const l = nuevo('span', 'mes', txt);
      l.style.left = `${x}%`;
      pista.append(l);
    }
    const val = nuevo('div', 'valores');
    val.append(nuevo('span', 'nota', this._head.value || ''));
    fila.append(rot, pista, val);
    return fila;
  }

  _fila(r, i, rotulos) {
    const marcas = r.marks || [];
    const fila = nuevo('div', `fila ${r.size === 'lg' ? 'lg' : 'sm'}${r.current ? ' actual' : ''}${r.selectable ? ' elegible' : ''}`);
    fila.dataset.fila = i;

    const rot = nuevo(r.selectable ? 'button' : 'div', 'rotulo');
    if (r.selectable) rot.type = 'button';
    if (r.current) rot.setAttribute('aria-current', 'true');
    if (r.title) rot.title = r.title;
    if (r.label) rot.append(nuevo('b', '', r.label));
    if (r.name) rot.append(nuevo('span', 'nombre', r.name));
    if (r.sub) rot.append(nuevo('span', 'sub', r.sub));

    const pista = nuevo('div', 'pista');
    pista.style.setProperty('--lineas', Math.max(1, marcas.length));
    for (const { x } of rotulos) {
      const l = nuevo('i', 'guia');
      l.style.left = `${x}%`;
      pista.append(l);
    }
    if (marcas.length) {
      const xs = marcas.map(m => this._x(m.t, m.index ?? null));
      const a = Math.min(...xs), b = Math.max(...xs);
      for (const [clase, de, hasta] of [['todo', 0, a], ['parte', a, b]]) {
        if (hasta <= de) continue;
        const f = nuevo('i', `relleno ${clase}`);
        f.style.left = `${de}%`;
        f.style.width = `${hasta - de}%`;
        pista.append(f);
      }
      marcas.forEach((m, k) => {
        const el = marca(m.kind);
        el.style.left = `${xs[k]}%`;
        el.style.setProperty('--linea', k);
        pista.append(el);
      });
    }

    const val = nuevo('div', 'valores');
    if (!marcas.length) val.append(nuevo('span', 'nota', r.empty || ''));
    else if (r.size === 'lg') {
      for (const m of marcas) {
        val.append(marca(m.kind), nuevo('span', 'que', m.label || ''), nuevo('span', 'fecha', m.value || ''), nuevo('span', 'nota', m.note || ''));
      }
    } else val.append(nuevo('span', 'fecha', r.value || ''), nuevo('span', 'nota', r.note || ''));

    fila.append(rot, pista, val);
    return fila;
  }

  /* ── Lectura al pasar el ratón o con las flechas ── */

  _bindEvents() {
    const filaDe = e => e.target.closest?.('.fila') || null;
    this._el.addEventListener('pointermove', e => {
      const pista = filaDe(e)?.querySelector('.pista');
      if (!pista || !this._events.length) return this._ocultar();
      const { left, width } = pista.getBoundingClientRect();
      const x = (e.clientX - left) / width * 100;
      if (x < 0 || x > 100) return this._ocultar();
      let mejor = 0, d = Infinity;
      this._events.forEach((ev, i) => {
        const q = Math.abs(this._x(ev.t, i) - x);
        if (q <= d) { d = q; mejor = i; }
      });
      this._mostrar(mejor, filaDe(e), e.clientY);
    });
    this._el.addEventListener('pointerleave', () => this._ocultar());
    this._el.addEventListener('scroll', () => this._ocultar());
    this._el.addEventListener('blur', () => this._ocultar());
    this._el.addEventListener('keydown', e => {
      if (e.key === 'Escape') return this._ocultar();
      const paso = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
      if (!paso || !this._events.length || e.target !== this._el) return;
      e.preventDefault();
      const i = this._activo < 0 ? this._events.length - 1 : clamp(this._activo + paso, 0, this._events.length - 1);
      this._mostrar(i, this._el.querySelector('.sucesos'));
    });
    this._el.addEventListener('click', e => {
      const fila = filaDe(e);
      if (!fila) return;
      if (fila.classList.contains('sucesos')) {
        if (e.target.closest('.pista') && this._activo >= 0) this._emit('timeline-event', { index: this._activo });
        return;
      }
      const r = this._rows[+fila.dataset.fila];
      if (r?.selectable) this._emit('timeline-select', { id: r.id });
    });
  }

  _emit(name, detail) {
    this.dispatchEvent(new CustomEvent(name, { bubbles: true, composed: true, detail }));
  }

  _ocultar() {
    this._activo = -1;
    this._cruz.hidden = this._globo.hidden = true;
  }

  _mostrar(i, fila, clientY = null) {
    const ev = this._events[i], r = this._rows[+fila.dataset.fila] || null;
    const caja = this._el.getBoundingClientRect(), pista = fila.querySelector('.pista').getBoundingClientRect();
    const px = pista.left + this._x(ev.t, i) / 100 * pista.width;
    this._activo = i;
    this._cruz.hidden = false;
    this._cruz.style.left = `${px - caja.left + this._el.scrollLeft}px`;
    this._cruz.style.height = `${this._el.scrollHeight}px`;

    const g = this._globo;
    const partes = [nuevo('b', '', ev.title), ...(ev.lines || []).map(l => nuevo('div', 'sub', l))];
    const juntos = this._events.filter((o, k) => k !== i && Math.abs(this._x(o.t, k) - this._x(ev.t, i)) * pista.width < 300).length;
    if (juntos) partes.push(nuevo('div', 'sub', `y ${juntos} más en este punto; con las flechas se recorren`));
    if (r) {
      const caso = nuevo('div', 'caso');
      caso.append(nuevo('b', '', r.name || r.label || ''));
      const txt = r.detail?.(i);
      if (txt) caso.append(nuevo('div', '', txt));
      if (r.size !== 'lg') {
        for (const m of r.marks || []) {
          const l = nuevo('div', 'linea');
          l.append(marca(m.kind), nuevo('span', '', m.value || ''), nuevo('span', 'sub', m.label || ''));
          caso.append(l);
        }
      }
      partes.push(caso);
    }
    g.replaceChildren(...partes);
    g.hidden = false;
    const y = clientY ?? pista.bottom, w = g.offsetWidth, h = g.offsetHeight;
    g.style.left = `${Math.max(6, px + 14 + w <= innerWidth - 6 ? px + 14 : px - w - 14)}px`;
    g.style.top = `${Math.max(6, y + 16 + h <= innerHeight - 6 ? y + 16 : y - h - 12)}px`;
  }
}

if (!customElements.get(TAG_NAME)) customElements.define(TAG_NAME, QaTimeline);

/** Hidrata o monta un <qa-timeline>. `onSelect({ id })` al elegir una fila y `onEvent({ index })` un suceso. */
export function createTimeline(target, { theme, onSelect = null, onEvent = null } = {}) {
  const el = setupFactory(target, TAG_NAME, {
    'timeline-select': onSelect && (e => onSelect(e.detail)),
    'timeline-event': onEvent && (e => onEvent(e.detail))
  }, controllers);
  if (el && theme) el.theme = theme;
  return el;
}

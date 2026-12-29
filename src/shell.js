// src/shell.js — barra de la app: selector de vistas, panel lateral y tema claro u oscuro.
//
// CAPA: aplicación (src/). Gobierna el contenedor `#vistas` (<qa-tabs> sin cabecera): el
// selector de la barra decide qué vista se ve. La vista del mapa trae su propia barra, igual a
// esta, así que recibe de aquí las vistas y su estado para ofrecer el mismo selector.
//
//   src/shell.js ──► components/index.js

import { $, createTabs, createContextMenu } from '../components/index.js';

const CLAVE_TEMA = 'mapa-repo:tema';
const CLAVE_LADO = 'qa-metrics:lado';
const TITULO_APP = 'QA Metrics';

const guardado = {
  leer(clave) { try { return JSON.parse(localStorage.getItem(clave)); } catch (_) { return null; } },
  guardar(clave, valor) { try { localStorage.setItem(clave, JSON.stringify(valor)); } catch (_) { /* sin almacenamiento */ } }
};

let vistas = null;
let menu = null;
let alCambiarTema = null;
const detalles = {};   // vista → { tono, texto } (estado que se lee a la derecha en el selector)

/* ── Vistas ── */

/** Vistas de la app con su estado, para el selector de la barra y para el del mapa. */
export function listarVistas() {
  return vistas.getTabs().map(t => ({
    id: t.id,
    nombre: t.label,
    detalle: detalles[t.id]?.texto || '',
    actual: t.active
  }));
}

export function vistaActual() {
  return vistas?.getValue() || '';
}

export function abrirVista(id) {
  return vistas.setValue(id);
}

/** Estado de una vista: `tono` pinta el punto de la barra ('' = sin punto) y `texto` va en el selector. */
export function ponerEstadoVista(id, tono = '', texto = '', { breve = texto } = {}) {
  detalles[id] = { tono, texto: breve };
  const punto = $('estadoConsola');
  if (id !== 'consola' || !punto) return;
  punto.className = `estado ${tono}`;
  punto.title = texto;
  punto.setAttribute('aria-label', texto);
  punto.hidden = !tono || tono === 'idle';
}

function pintarVista() {
  const actual = listarVistas().find(v => v.actual);
  if (!actual) return;
  $('nombreVista').textContent = actual.nombre;
  document.title = `${actual.nombre} · ${TITULO_APP}`;
  document.body.classList.toggle('vista-mapa', actual.id === 'mapa');
  $('btnLado').disabled = actual.id !== 'proyecto';
}

function abrirMenuVistas(e) {
  if (menu.hasAttribute('open')) return void menu.close('trigger');
  const { left, bottom } = $('btnVista').getBoundingClientRect();
  menu.open({
    x: left,
    y: bottom + 4,
    originalEvent: e,
    actions: listarVistas().map(v => ({ id: v.id, label: v.nombre, detail: v.detalle, current: v.actual }))
  });
}

/* ── Panel lateral ── */

const esEstrecha = () => matchMedia('(max-width:860px)').matches;

function ponerLado(abierto, { recordar = true } = {}) {
  document.body.classList.toggle('sin-lado', !abierto);
  $('btnLado').active = abierto;
  $('btnLado').setAttribute('aria-pressed', String(abierto));
  if (recordar) guardado.guardar(CLAVE_LADO, abierto);
}

/* ── Tema: la misma preferencia que el mapa, que también la cambia desde su barra ── */

function ponerTema(tema) {
  document.documentElement.dataset.tema = tema;
  alCambiarTema?.(tema);
}

export function initShell({ onVista = null, onTema = null } = {}) {
  alCambiarTema = onTema;
  vistas = createTabs('vistas', {
    onChange: ({ value, prev }) => {
      pintarVista();
      onVista?.(value, prev);
    }
  });
  menu = createContextMenu('menuVistas', {
    onAction: ({ actionId }) => abrirVista(actionId)
  });
  $('btnVista').addEventListener('click', abrirMenuVistas);

  $('btnLado').addEventListener('click', () => ponerLado(document.body.classList.contains('sin-lado')));
  ponerLado(guardado.leer(CLAVE_LADO) !== false && !esEstrecha(), { recordar: false });

  $('btnTema').addEventListener('click', () => {
    const tema = document.documentElement.dataset.tema === 'oscuro' ? 'claro' : 'oscuro';
    guardado.guardar(CLAVE_TEMA, tema);
    ponerTema(tema);
  });
  window.addEventListener('storage', e => {
    if (e.key === CLAVE_TEMA) ponerTema(guardado.leer(CLAVE_TEMA) === 'oscuro' ? 'oscuro' : 'claro');
  });
  pintarVista();
  return vistas;
}

/** En pantallas estrechas el panel tapa el análisis: al elegir un test se aparta. */
export function apartarLado() {
  if (esEstrecha()) ponerLado(false, { recordar: false });
}

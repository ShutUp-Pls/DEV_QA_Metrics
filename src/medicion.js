// src/medicion.js — pestaña «Medido hasta»: hasta qué commit están medidos el proyecto, la historia y el test.
//
// CAPA: aplicación (src/). Prepara las filas de <qa-timeline> con lo que resume el dominio. Todas comparten
// el eje de los commits de la rama. Un test tiene una fecha; una historia y el proyecto, cuatro (la medición
// más vieja, la media, la mediana y la más nueva), o una si todos sus tests llegan al mismo commit.
//
//   src/medicion.js ──► src/domain.js, components/index.js, features/index.js

import { state, medicionDe, commitsDeMedicion, resumirMedicion } from './domain.js';
import { $, createTimeline, createSegmentedSwitch, copiarAlPortapapeles } from '../components/index.js';
import { getProjectGitBranch } from '../features/index.js';

const NOMBRES = { min: 'Más vieja', mean: 'Media', median: 'Mediana', max: 'Más nueva', single: 'Todos' };

let linea = null;
let hooks = {};
let commits = [];
let historias = null;      // última lectura del proyecto; se sigue viendo mientras se relee
let lectura = 0;
const ver = { escala: 'time', desglose: 'historias' };

const cuantos = (n, uno, varios = `${uno}s`) => `${n} ${n === 1 ? uno : varios}`;
const dia = t => new Date(t).toLocaleDateString('es', { day: 'numeric', month: 'short', year: 'numeric' });
const diaHora = t => new Date(t).toLocaleString('es', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
const atraso = n => (n ? `${cuantos(n, 'commit')} detrás` : 'al día');

/** Textos de las marcas; la de un único test no necesita decir de quién es. */
const conTextos = (marcas, unico = NOMBRES.single) => marcas.map(m => ({
  ...m,
  label: m.kind === 'single' ? unico : NOMBRES[m.kind],
  value: diaHora(m.t),
  note: atraso(m.detras)
}));

const textoTests = r => cuantos(r.total, 'test') + (r.sinMedir ? ` · ${r.sinMedir} sin medir` : '');

/** Cuántos tests del grupo están medidos hasta un commit o más allá. */
const alcanzan = r => i => {
  const n = r.indices.filter(k => k >= i).length;
  return `${n} de ${cuantos(r.total, 'test')} ${n === 1 ? 'medido' : 'medidos'} hasta este commit`;
};

const filaGrupo = (id, label, name, medicion, sub = '') => {
  const r = resumirMedicion(medicion, commits);
  return {
    id, label, name, size: 'lg',
    sub: [sub, textoTests(r)].filter(Boolean).join(' · '),
    marks: conTextos(r.marcas),
    empty: 'Ningún test medido en esta rama todavía',
    detail: alcanzan(r)
  };
};

function filaTest() {
  const t = state.report.data?.tests[state.ui.testIdx];
  if (!t) return { size: 'lg', label: 'Test', name: '', empty: 'Elige un test en el panel lateral o en el desglose' };
  const r = resumirMedicion(medicionDe({ tests: [t], commits: state.report.data.commits }), commits);
  return {
    size: 'lg', label: 'Test', name: t.name,
    marks: conTextos(r.marcas, 'Medido hasta'),
    empty: 'Sin medir en esta rama todavía',
    detail: i => (r.indices[0] >= i ? 'Medido hasta este commit' : 'Sin medir hasta este commit')
  };
}

/** Fila breve del desglose; `orden` pone primero lo que va más atrasado y al final lo que no se ha medido. */
function filaBreve(id, name, medicion, { current, deTest = false }) {
  const r = resumirMedicion(medicion || [], commits);
  const [a, b] = [r.marcas[0], r.marcas.at(-1)];
  return {
    id, name, title: name, current, selectable: true,
    marks: conTextos(r.marcas, deTest ? 'Medido hasta' : NOMBRES.single),
    value: !a ? '' : dia(a.t) === dia(b.t) ? dia(a.t) : `${dia(a.t)} a ${dia(b.t)}`,
    note: a ? [atraso(a.detras), r.sinMedir && `${r.sinMedir} sin medir`].filter(Boolean).join(' · ') : '',
    empty: medicion ? 'sin medir' : 'no se pudo leer',
    detail: deTest ? null : alcanzan(r),
    orden: a ? a.index : Infinity
  };
}

function filas() {
  const R = state.report.data, activa = state.pairs.map.get(state.pairs.activeKey);
  const deHistoria = medicionDe(R);
  const legibles = (historias || []).filter(h => h.medicion);
  const ilegibles = (historias?.length || 0) - legibles.length;

  const lista = ver.desglose === 'tests'
    ? deHistoria.map(m => filaBreve(m.name, m.name, [m], { current: m.name === R?.tests[state.ui.testIdx]?.name, deTest: true }))
    : (historias || []).map(h => filaBreve(h.key, h.label, h.medicion, { current: h.key === state.pairs.activeKey }));
  // El orden de partida (historias por número, tests por nombre) desempata
  lista.sort((a, b) => (a.orden === b.orden ? 0 : a.orden - b.orden));

  return [
    historias
      ? filaGrupo('', 'Proyecto', hooks.getNombre?.() || '', legibles.flatMap(h => h.medicion),
        cuantos(legibles.length, 'historia') + (ilegibles ? ` · ${ilegibles} sin poder leer` : ''))
      : { size: 'lg', label: 'Proyecto', name: hooks.getNombre?.() || '', empty: 'Leyendo las historias…' },
    filaGrupo('', 'Historia', activa?.label || state.pairs.activeKey, deHistoria),
    filaTest(),
    { heading: 'Desglose, primero lo más atrasado', slot: 'desglose' },
    ...lista
  ];
}

function pintar() {
  if (!state.report.data) return;
  commits = commitsDeMedicion([...(historias || []).flatMap(h => h.medicion || []), ...state.report.data.commits]);
  const rama = getProjectGitBranch(), ultimo = commits.at(-1);
  linea.setData({
    scale: ver.escala,
    events: commits.map(c => ({
      t: c.t,
      title: diaHora(c.t),
      lines: [[String(c.hash).slice(0, 7), c.autor].filter(Boolean).join(' · '), c.asunto].filter(Boolean)
    })),
    head: {
      label: rama ? `Commits de ${rama}` : 'Commits medidos',
      sub: cuantos(commits.length, 'commit'),
      value: ultimo ? `Último: ${diaHora(ultimo.t)}` : ''
    },
    rows: filas()
  });
}

/** Pinta la pestaña con lo que ya se sabe y la completa cuando termina de leer las demás historias. */
export async function dibujarMedicion() {
  if (!linea || !state.report.data) return;
  const n = ++lectura;
  pintar();
  const leidas = await hooks.leerProyecto?.() || [];
  if (n !== lectura || !state.report.data) return;
  historias = leidas;
  pintar();
}

/**
 * @param {object} opciones
 * @param {() => Promise<{key:string,label:string,medicion:object[]|null}[]>} opciones.leerProyecto
 * @param {() => string} opciones.getNombre nombre del proyecto
 * @param {(key:string) => void} opciones.onHistoria se eligió una historia en el desglose
 * @param {(name:string) => void} opciones.onTest se eligió un test en el desglose
 */
export function initMedicion(opciones = {}) {
  hooks = opciones;
  linea = createTimeline('lineaMedicion', {
    onSelect: ({ id }) => (ver.desglose === 'tests' ? hooks.onTest : hooks.onHistoria)?.(id),
    onEvent: ({ index }) => {
      const { hash } = commits[index];
      copiarAlPortapapeles(hash, `Commit ${hash.slice(0, 7)} copiado`);
    }
  });
  for (const [id, clave] of [['segEscala', 'escala'], ['segDesglose', 'desglose']]) {
    createSegmentedSwitch(id, { value: ver[clave], onChange: v => { ver[clave] = v; pintar(); } });
  }
}

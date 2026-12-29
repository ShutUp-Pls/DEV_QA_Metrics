// features/report/libro-datos.js — Libro de Excel (.xlsx) del proyecto: datos y petición al servidor.
//
// Reúne en un JSON las series ya analizadas de cada historia con sus etiquetas y ajustes, y se lo envía a
// server.py (POST /api/report/xlsx), que arma el libro con ./libro_xlsx.py y lo devuelve.
// El libro recalcula la salud con fórmulas, así que aquí van los valores medidos y no los puntajes.
//
// Reglas: bebe solo de ../common.js; los datos de dominio llegan en `P`, el proyecto de la feature report.

import { CFG } from '../common.js';

/** Lo que el libro usa de config.json. */
const CONFIG_KEYS = [
  'DUP_OK', 'DUP_RISK', 'PISO', 'TOLERANCIA_MIN', 'ESCALA_SALUD', 'ESCALA_RELATIVA',
  'MIN_ESPECIAL_PERSISTENCIA', 'OBJETIVO_MIN_COMMITS', 'AVISO_SALTO_CONSULTAS', 'METODOLOGIA'
];

/** Puntaje tras un ajuste de salud, con el mismo redondeo que el motor. */
const ajustar = (s, modo, pct) => Math.round(modo === 'res' ? s - s * pct / 100 : s + (100 - s) * pct / 100);

/**
 * Ajustes de salud de una métrica como el único que admite su celda en el libro. Si hay varios, se escribe
 * el equivalente para el puntaje actual y la nota conserva los originales.
 */
function unirAjustes(ajustes, puntaje) {
  if (!ajustes.length) return null;
  const texto = a => `${a.estado === 'off' ? '!' : ''}${a.modo}_${a.pct}`;
  const on = ajustes.filter(a => a.estado === 'on');
  if (ajustes.length === 1 || !on.length) return { texto: texto(ajustes[0]) };
  const nota = `En el .md: ${ajustes.map(texto).join(', ')}.`;
  if (on.length === 1) return { texto: texto(on[0]), nota };
  const s = puntaje ?? 50;
  const final = on.reduce((x, a) => ajustar(x, a.modo, a.pct), s);
  const modo = final < s ? 'res' : 'sum';
  let mejor = 0;
  for (let n = 1; n <= 100; n++) {
    if (Math.abs(ajustar(s, modo, n) - final) < Math.abs(ajustar(s, modo, mejor) - final)) mejor = n;
  }
  return { texto: `${modo}_${mejor}`, nota: `${nota} Aquí va el ajuste único que da el mismo resultado con el puntaje actual.` };
}

function datosDeTest(t, cols, qa) {
  const ajustes = {};
  const manuales = {};
  for (const c of cols) {
    const m = t.metrics[c];
    const aj = unirAjustes((qa?.salud || []).filter(a => a.cols.includes(c)), t.unexecuted ? null : (m.scoreSinAjuste ?? m.score));
    if (aj) ajustes[c] = aj;
    const o = qa?.manuales?.get(c);
    if (o) manuales[c] = { obj: o.target ?? o.ok ?? null, lim: o.max ?? o.risk ?? null, min: o.min ?? null, motivo: o.reason || '' };
  }
  return {
    nombre: t.name,
    xs: t.xs,
    ok: t.ok,
    repeticiones: t.passRatios,
    valores: t.unexecuted ? {} : Object.fromEntries(cols.map(c => [c, t.metrics[c].vals])),
    etiquetas: Object.fromEntries(qa?.etiquetas || []),
    ajustes,
    manuales
  };
}

/** JSON que espera libro_xlsx.py a partir del proyecto (`getProject`). */
export function datosDelLibro(P) {
  const ids = new Set();
  const idUnico = h => {
    let id = h.short || h.label;
    if (ids.has(id)) id = h.label;
    for (let n = 2, base = id; ids.has(id); n++) id = `${base} (${n})`;
    ids.add(id);
    return id;
  };
  const historias = P.stories.map(h => ({
    id: idUnico(h),
    titulo: String(h.story?.title || '').replace(/^.*?\bus[-_ ]?\d+\s*[:.·–—-]*\s*/i, '').trim(),
    csv: h.csvPath || '',
    columnas: h.report.commits.length ? h.report.cols : [],
    commits: h.report.commits.map(({ hash, fecha }) => ({ hash, fecha: String(fecha || '') })),
    tests: h.report.tests.map(t => datosDeTest(t, h.report.cols, h.qa?.get(t.name)))
  }));
  return {
    ...P.metodologia,
    proyecto: P.name || '',
    config: { ...Object.fromEntries(CONFIG_KEYS.map(k => [k, CFG[k]])), ETIQUETAS: P.metodologia.etiquetas },
    historiaActiva: historias[P.currentIndex]?.id || '',
    testActivo: P.currentTest || '',
    historias
  };
}

/** Pide el libro al servidor. Devuelve el archivo como Blob o lanza un error con el motivo. */
export async function pedirLibro(P) {
  let resp;
  try {
    resp = await fetch('/api/report/xlsx', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(datosDelLibro(P))
    });
  } catch (_) {
    throw new Error('no hay conexión con server.py');
  }
  if (resp.ok) return resp.blob();
  if (resp.status === 404 || resp.status === 501) throw new Error('server.py no conoce esta descarga: reinícialo para cargar la versión actual');
  const info = await resp.json().catch(() => null);
  throw new Error(info?.error || `el servidor respondió ${resp.status}`);
}

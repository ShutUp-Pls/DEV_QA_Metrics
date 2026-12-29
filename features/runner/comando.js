// Lee un comando de pytest_history_oev.sh pegado en la consola. Solo analiza texto: qué historia, tests y
// commits de la app son los decide runner.js. Las opciones son las que admite el script; si allí cambia
// una, hay que cambiarla también aquí.

const SCRIPT_RE = /(?:^|[\s"'/])pytest_history_oev\.sh(?=["'\s]|$)/;
const ES_SCRIPT = /(?:^|\/)pytest_history_oev\.sh$/;

const CON_VALOR = {
  '--repo': 'repo', '--rama': 'rama', '--ejecuciones': 'ejecuciones', '--fuente': 'fuente', '--venv': 'venv', '--timeout': 'timeout',
  '--us': 'us', '--csv': 'csv', '--py': 'py', '--test': 'tests', '--tests': 'tests', '--commit': 'commits', '--commits': 'commits'
};
const SUELTAS = { '--reemplazar': 'reemplazar', '--listar': 'listar', '--estricto': 'estricto' };
const LISTAS = new Set(['tests', 'commits']);
// Las mismas opciones, dadas como variables de entorno delante del comando
const VARIABLES = { REPO: 'repo', RAMA: 'rama', EJECUCIONES: 'ejecuciones', FUENTE: 'fuente', VENV: 'venv', TIMEOUT: 'timeout' };

/** Palabras de una línea de shell, sin comillas ni comentarios; `;`, `&&`, `|` y `&` separan comandos. */
function trocear(linea) {
  const comandos = [[]];
  let palabra = null;
  let comilla = '';
  const cerrar = () => { if (palabra !== null) comandos.at(-1).push(palabra); palabra = null; };
  for (let i = 0; i < linea.length; i++) {
    const c = linea[i];
    if (comilla) {
      if (c === comilla) comilla = '';
      else if (c === '\\' && comilla === '"' && /["\\$`]/.test(linea[i + 1] || '')) palabra += linea[++i];
      else palabra += c;
    } else if (c === "'" || c === '"') {
      comilla = c;
      palabra ??= '';
    } else if (c === '\\' && i + 1 < linea.length) {
      palabra = (palabra ?? '') + linea[++i];
    } else if (/\s/.test(c)) {
      cerrar();
    } else if (/[;&|]/.test(c)) {
      cerrar();
      comandos.push([]);
    } else if (c === '#' && palabra === null) {
      break;
    } else {
      palabra = (palabra ?? '') + c;
    }
  }
  if (comilla) throw new Error('le falta cerrar unas comillas');
  cerrar();
  return comandos;
}

function leerComando(palabras) {
  const inicio = palabras.findIndex(p => ES_SCRIPT.test(p));
  if (inicio < 0) return null;
  const cmd = { tests: [], commits: [], reemplazar: false, listar: false, estricto: false, extra: [] };
  const poner = (clave, valor) => {
    if (LISTAS.has(clave)) cmd[clave].push(...valor.split(',').map(v => v.trim()).filter(Boolean));
    else cmd[clave] = valor.trim();
  };
  for (const p of palabras.slice(0, inicio)) {
    const m = /^([A-Z_]+)=(.*)$/s.exec(p);
    if (m && VARIABLES[m[1]]) poner(VARIABLES[m[1]], m[2]);
  }
  for (let i = inicio + 1; i < palabras.length; i++) {
    const p = palabras[i];
    if (p === '--') {
      cmd.extra = palabras.slice(i + 1);
      break;
    }
    if (SUELTAS[p]) cmd[SUELTAS[p]] = true;
    else if (!CON_VALOR[p]) throw new Error(`«${p}» no es una opción del script`);
    else if (i + 1 >= palabras.length) throw new Error(`falta el valor de ${p}`);
    else poner(CON_VALOR[p], palabras[++i]);
  }
  return cmd;
}

/** ¿El texto contiene algún comando de pytest_history_oev.sh? */
export const hayComando = texto => SCRIPT_RE.test(String(texto || ''));

/**
 * Comandos de un texto, en orden; lo demás (comentarios, salida de la consola) se ignora. Cada uno es
 * { repo, rama, ejecuciones, fuente, venv, timeout, us, csv, py, tests[], commits[], reemplazar, listar, estricto, extra[] },
 * sin las claves que no lleva. Lanza un error con el motivo si alguno está mal escrito.
 */
export function leerComandos(texto) {
  return String(texto || '')
    .replace(/\\\r?\n/g, ' ')
    .split(/\r?\n/)
    .filter(hayComando)
    .flatMap(trocear)
    .map(leerComando)
    .filter(Boolean);
}

/**
 * Hashes a los que apuntan unas referencias de git (`a1b2`, `HEAD~2`, `a1b2^..c3d4`) dentro de `commits`, la
 * línea principal de la rama de la más antigua a la más reciente. Lanza un error si alguna no está.
 */
export function resolverCommits(refs, commits, rama = '') {
  const lugar = ref => {
    const [, base, pasos] = /^(.*?)((?:\^|~\d*)*)$/.exec(ref);
    const atras = [...pasos.matchAll(/\^|~(\d*)/g)].reduce((n, m) => n + (m[1] ? Number(m[1]) : m[0] === '~0' ? 0 : 1), 0);
    let i = commits.length - 1;
    if (base && base !== 'HEAD' && base !== rama) {
      const suyos = commits.flatMap((c, k) => (c.hash.startsWith(base.toLowerCase()) ? [k] : []));
      if (suyos.length > 1) throw new Error(`«${ref}» vale para varios commits`);
      i = suyos.length ? suyos[0] : -1;
    }
    if (i < 0) throw new Error(`el commit «${ref}» no está en la rama`);
    return i - atras;
  };
  const hashes = new Set();
  for (const ref of refs) {
    const rango = /^(.+?)\.\.([^.].*)?$/.exec(ref);
    const desde = rango ? Math.max(-1, lugar(rango[1])) + 1 : lugar(ref);
    const hasta = rango ? lugar(rango[2] || 'HEAD') : desde;
    if (desde < 0 || hasta < desde) throw new Error(`«${ref}» no corresponde a ningún commit de la rama`);
    for (let k = desde; k <= hasta; k++) hashes.add(commits[k].hash);
  }
  return hashes;
}

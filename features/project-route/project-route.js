// features/project-route/project-route.js — FEATURE: búsqueda, validación, carga,
// bloqueo y persistencia de la ruta del proyecto (<qa-project-route>).
//
// Reglas:
//   · Bebe solo de ../common.js, ../interactions.js y ../../components/index.js.
//   · Nunca importa de src/, de features/index.js ni de otras features.
//   · Administra el estado global `projectRoute` en ../interactions.js.

// Imports y constantes de features/project-route/project-route.js
import {
  SKIP_DIRS,
  normalizeRelPath,
  cleanInputPath,
  joinFsPath,
  ServerDirHandle,
  ensurePermission,
  readConfigJson,
  updateConfigJson,
  QA_OBS_COLUMN
} from '../common.js';
import {
  PROJECT_ROUTE_INITIAL_STATE,
  registerFeatureState,
  getFeatureState,
  setFeatureState,
  bindFeatureController,
  unbindFeatureController
} from '../interactions.js';
import {
  createStyleManager,
  setupFactory,
  getThemeAttr,
  setThemeAttr,
  setElementVisible,
  createSelector,
  showToast,
  copiarAlPortapapeles
} from '../../components/index.js';

const TAG_NAME = 'qa-project-route';
const FEATURE_NAME = 'projectRoute';
const CSS_URL = new URL('./project-route.css', import.meta.url).href;
const controllers = new WeakMap();
let activeController = null;

const BACKUP_DIRS = new Set(['respaldo', 'respaldo_original', 'backup', 'backups']);
const SCAN_MAX_DEPTH = 6;
const DEFAULT_DATA_BRANCH = 'main';

/* ══════════════════════════════════════════════════════════════════════
 * 1 · Formatos esperados y plantillas de restauración (.csv y .md)
 * ══════════════════════════════════════════════════════════════════════ */

export const CSV_FORMAT = Object.freeze({
  columns: Object.freeze([
    'fecha_ejecucion', 'modulo_archivo', 'nombre_caso_prueba',
    'resultado_final', 'mensaje_error',
    'duracion_ejecucion', 'duracion_verificacion',
    'consultas_db', 'consultas_lectura', 'consultas_escritura',
    'tiempo_db_total_s', 'tiempo_db_promedio_s', 'consulta_mas_lenta_s',
    'consultas_duplicadas', 'memoria_peak_mb', 'memoria_final_mb',
    'marcadores', 'ruta_completa', 'git_version'
  ]),
  extraColumns: Object.freeze([QA_OBS_COLUMN]),
  matchesSchema(headers = []) {
    if (!Array.isArray(headers)) return false;
    const base = this.columns;
    const full = [...base, ...this.extraColumns];
    const eq = expected => headers.length === expected.length && expected.every((col, idx) => headers[idx] === col);
    return eq(base) || eq(full);
  },
  buildDefaultTemplate(delim = ',') {
    return [...this.columns, ...this.extraColumns].map(col => `"${col}"`).join(delim) + '\n';
  }
});

export const MD_FORMAT = Object.freeze({
  requiredFields: Object.freeze(['setup', 'pasos', 'oraculo', 'teardown']),
  defaultValues: Object.freeze({
    setup: 'Pendiente de definir.',
    pasos: 'Pendiente de definir.',
    oraculo: 'Pendiente de definir.',
    teardown: 'Pendiente de definir.'
  }),
  fieldHeaders: Object.freeze({
    setup: '1. **Setup (Precondiciones):**',
    pasos: '2. **Ejecución (Pasos a seguir):**',
    oraculo: '3. **Verificación (Resultado Esperado / Oráculo):**',
    teardown: '4. **Teardown (Postcondiciones/Limpieza):**',
    ajustes: '5. **Ajustes de gráficos (Parámetros manuales):**',
    etiqueta: '6. **Etiqueta QA (Prioridad):**',
    observacion: '7. **Observación QA (Comentario):**',
    etiquetas: '8. **Etiquetas:**'
  }),
  storyDefaultValue: 'Pendiente de definir.',
  acSectionHeader: '## Criterios de Aceptación',
  casesSectionHeader: '## Casos de Prueba',
  acDefaultValue: 'Pendiente de definir.',
  formatAcItem(num, data = '') {
    const isObj = data && typeof data === 'object';
    const rawName = isObj ? (data.name ?? '') : '';
    const rawDesc = isObj
      ? ('description' in data ? (data.description ?? '') : (data.title ?? ''))
      : String(data ?? '');
    const name = String(rawName)
      .replace(/\r\n/g, '\n')
      .replace(/\s*\n\s*/g, ' ')
      .replace(/\*+/g, '')
      .replace(/:\s*$/, '')
      .trim();
    const cleanName = /^pendiente de definir\.?$/i.test(name) ? '' : name;
    const desc = String(rawDesc)
      .replace(/\r\n/g, '\n')
      .replace(/\s*\n\s*/g, ' ')
      .trim();
    const cleanDesc = /^pendiente de definir\.?$/i.test(desc) ? '' : desc;
    const body = cleanDesc || this.acDefaultValue;
    if (cleanName) {
      return `- **AC${num}: ${cleanName}:** ${body}`;
    }
    return `- **AC${num}:** ${body}`;
  },
  formatAcTestItem(token, titulo = '') {
    const cleanToken = String(token ?? '').replace(/^\[|\]$/g, '').trim();
    const cleanTitle = String(titulo ?? '')
      .replace(/\r\n/g, '\n')
      .replace(/\s*\n\s*/g, ' ')
      .trim();
    if (!cleanToken) return '';
    return cleanTitle ? `  - **[${cleanToken}]:** ${cleanTitle}` : `  - **[${cleanToken}]:**`;
  },
  buildAcSection(acs = []) {
    const list = [...(acs || [])]
      .filter(a => Number.isFinite(Number(a?.num)) && Number(a.num) >= 1)
      .sort((a, b) => Number(a.num) - Number(b.num));
    if (!list.length) {
      return `${this.acSectionHeader}\n> ${this.acDefaultValue}`;
    }
    const lines = [this.acSectionHeader];
    for (const a of list) {
      lines.push(this.formatAcItem(Number(a.num), a));
      const tests = [...(a.tests || [])]
        .filter(t => t && (t.token || t.serialStr || t.serial != null))
        .sort((x, y) => {
          const sx = Number(x.serial ?? parseInt(x.serialStr || x.token, 10) ?? 0);
          const sy = Number(y.serial ?? parseInt(y.serialStr || y.token, 10) ?? 0);
          return sx - sy || String(x.letter || '').localeCompare(String(y.letter || ''));
        });
      for (const t of tests) {
        const token = t.token || `${t.serialStr || ''}${t.letter || ''}`;
        const line = this.formatAcTestItem(token, t.titulo || t.testName || '');
        if (line) lines.push(line);
      }
    }
    return lines.join('\n');
  },
  buildStorySection({ como = '', quiero = '', para = '' } = {}) {
    const def = this.storyDefaultValue;
    const fmtClause = (keyword, raw) => {
      const clean = String(raw ?? '')
        .replace(/\r\n/g, '\n')
        .trim()
        .replace(new RegExp(`^(?:>\\s*)?(?:\\*\\*)?${keyword}(?:\\*\\*)?\\s*[:\\-]?\\s*`, 'i'), '')
        .trim();
      const lines = (clean || def).split('\n').map(l => l.trim()).filter(Boolean);
      return lines
        .map((l, i) => (i === 0 ? `> **${keyword}** ${l}` : `> ${l}`))
        .join('\n');
    };
    return [
      '## Historia de Usuario',
      fmtClause('Como', como),
      '<br>',
      fmtClause('Quiero', quiero),
      '<br>',
      fmtClause('Para', para)
    ].join('\n');
  },
  buildDefaultHeader({ usTitle = '', storyFields = null, ruta = '', acs = [] } = {}) {
    const parts = [
      `# ${usTitle || 'Documentación de Pruebas'}`,
      this.buildStorySection(storyFields || {}),
      '---'
    ];
    if (ruta) {
      parts.push(`**Ruta Implementación:** \`${normalizeRelPath(ruta)}\``);
    }
    parts.push(this.buildAcSection(acs), '---', this.casesSectionHeader);
    return parts.join('\n\n') + '\n';
  },
  buildDefaultCaseBlock(spec, { globalRuta = '' } = {}) {
    const labelId = spec.labelId || String(spec.id || '').toUpperCase().replace('_', '-');
    const testName = String(spec.testName || '').trim();
    const ruta = normalizeRelPath(spec.rutaImpl);
    const gRuta = normalizeRelPath(globalRuta);

    const lines = [
      `### [${labelId}]`,
      `> **Firma Implementación:** \`${testName}\``
    ];
    if (ruta && ruta !== gRuta) {
      lines.push(`> **Ruta Implementación:** \`${ruta}\``);
    }
    lines.push(
      '',
      `${this.fieldHeaders.setup}\n    - ${this.defaultValues.setup}`,
      `${this.fieldHeaders.pasos}\n    - ${this.defaultValues.pasos}`,
      `${this.fieldHeaders.oraculo}\n    - ${this.defaultValues.oraculo}`,
      `${this.fieldHeaders.teardown}\n    - ${this.defaultValues.teardown}`,
      '',
      '#### Notas:',
      '>'
    );
    return lines.join('\n') + '\n';
  }
});

export const PY_FORMAT = Object.freeze({
  testDefRe: /^[ \t]*(?:async\s+)?def\s+(test_[a-zA-Z0-9_]*)\s*\(/gm,
  pytestImportRe: /^\s*(?:import\s+pytest\b|from\s+pytest\s+import\b)/m,
  pytestMarkRe: /(?:@|\b)pytest\.mark\.([a-zA-Z_][a-zA-Z0-9_]*)/gi,
  requiredFixture: 'fases',
  buildDefaultHeader({ usTitle = '', usMarker = '' } = {}) {
    const lines = [];
    const cleanTitle = String(usTitle || '').replace(/"""/g, "'''").trim();
    if (cleanTitle) {
      lines.push(`"""${cleanTitle}."""`, '');
    }
    lines.push('import pytest');
    const marker = String(usMarker || '').trim().replace(/^@pytest\.mark\./i, '');
    if (marker && /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(marker)) {
      lines.push('', `pytestmark = [pytest.mark.django_db, pytest.mark.${marker}]`);
    } else {
      lines.push('', 'pytestmark = [pytest.mark.django_db]');
    }
    return lines.join('\n') + '\n';
  },
  buildDefaultTestBlock(spec = {}) {
    const testName = String(spec.testName || '').trim();
    const labelId = spec.labelId || '';
    const titulo = String(spec.titulo || testName).replace(/"""/g, "'''").trim();
    const docRaw = labelId ? `[${labelId}] ${titulo}` : titulo;
    const doc = docRaw.endsWith('.') ? docRaw : `${docRaw}.`;

    return [
      `def ${testName}(fases):`,
      `    """${doc}"""`,
      `    with fases.setup():`,
      `        pass`,
      ``,
      `    try:`,
      `        with fases.ejecucion():`,
      `            pytest.skip("Pendiente de implementación")`,
      ``,
      `        with fases.verificacion():`,
      `            pass`,
      `    finally:`,
      `        with fases.teardown():`,
      `            pass`
    ].join('\n');
  }
});

export const PROJECT_FORMATS = Object.freeze({
  csv: CSV_FORMAT,
  md: MD_FORMAT,
  py: PY_FORMAT
});

/**
 * Guardián de integridad del `.csv`: permite archivos en blanco (sin ejecuciones aún)
 * y solo restaura la plantilla si un archivo con contenido perdió la cabecera mínima.
 */
export function ensureCsvIntegrity(rawCsv) {
  const text = String(rawCsv || '');
  const clean = text.replace(/^\uFEFF/, '');
  const firstLine = clean.split(/\r?\n/).find(l => l.trim() !== '') || '';
  if (!firstLine) {
    return { content: text, restored: false, reason: '' };
  }
  const headers = parseCsvLineSimple(firstLine).map(h => h.trim().toLowerCase());
  if (!CSV_FORMAT.matchesSchema(headers)) {
    return {
      content: CSV_FORMAT.buildDefaultTemplate(),
      restored: true,
      reason: 'esquema CSV distinto al de conftest.py'
    };
  }
  return { content: text, restored: false, reason: '' };
}

/* ══════════════════════════════════════════════════════════════════════
 * 2 · Detección por formato de contenido y correlación de pares
 * ══════════════════════════════════════════════════════════════════════ */

function parseCsvLineSimple(line, delim = ',') {
  const out = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (ch === '"') inQuotes = false;
      else cur += ch;
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delim) {
      out.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out;
}

const GENERIC_PY_NAMES = new Set(['tests.py', 'test.py', 'conftest.py', '__init__.py']);
const GENERIC_MD_TITLES = new Set(['documentacion de pruebas', 'casos de prueba', 'historia de usuario']);

function normalizeTextKey(s) {
  return String(s || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function collectStorySignals(text, storyIds, storyNums) {
  const src = String(text || '');
  if (!src) return;

  let m;
  const codeRe = /(?:^|[^a-z0-9])us[-_ ]?0*(\d+)(?=[^a-z0-9]|$)/gi;
  while ((m = codeRe.exec(src)) !== null) {
    const num = String(parseInt(m[1], 10));
    if (!num || num === 'NaN') continue;
    storyIds.add(`us:${num}`);
    storyIds.add(`story:${num}`);
    storyNums.add(num);
  }

  const proseRe = /(?:historia(?:\s+de\s+usuario)?|user\s+story)\s*(?:#|n[°º.]?)?\s*0*(\d+)\b/gi;
  while ((m = proseRe.exec(src)) !== null) {
    const num = String(parseInt(m[1], 10));
    if (!num || num === 'NaN') continue;
    storyIds.add(`story:${num}`);
    storyNums.add(num);
  }
}

function addTestNameSignal(rawName, testNames, acIds) {
  const clean = String(rawName || '').replace(/\[.*\]$/, '').trim().toLowerCase();
  if (!clean) return;
  testNames.add(clean);
  const tail = clean.includes('::') ? clean.split('::').pop().trim() : clean;
  if (tail) {
    testNames.add(tail);
    const ac = tail.match(/ac\d+_\d+[a-z]?/i);
    if (ac) acIds.add(ac[0].toLowerCase());
  }
}

function addPyPathSignal(rawPath, filePaths, fileBasenames, storyIds, storyNums) {
  const fp = normalizeRelPath(rawPath).toLowerCase();
  if (!fp) return;
  if (fp.includes('/')) filePaths.add(fp);
  const base = fp.split('/').pop();
  if (base) fileBasenames.add(base);
  collectStorySignals(fp, storyIds, storyNums);
}

function inspectCsvFormat(text, relPath = '', { strictDiscovery = true } = {}) {
  const clean = String(text || '').replace(/^\uFEFF/, '');
  const lines = clean.split(/\r?\n/).filter(l => l.trim() !== '');
  if (!lines.length) {
    const storyIds = new Set();
    const storyNums = new Set();
    collectStorySignals(relPath, storyIds, storyNums);
    if (strictDiscovery && storyNums.size === 0) return null;
    return {
      testNames: new Set(),
      acIds: new Set(),
      filePaths: new Set(),
      fileBasenames: new Set(),
      storyIds,
      storyNums,
      rowCount: 0,
      empty: true
    };
  }

  const headers = parseCsvLineSimple(lines[0]).map(h => h.trim().toLowerCase());

  if (!CSV_FORMAT.matchesSchema(headers)) return null;

  const testCol = headers.indexOf('nombre_caso_prueba');
  const routeCol = headers.indexOf('ruta_completa');
  const modCol = headers.indexOf('modulo_archivo');
  const markCol = headers.indexOf('marcadores');

  const testNames = new Set();
  const acIds = new Set();
  const filePaths = new Set();
  const fileBasenames = new Set();
  const storyIds = new Set();
  const storyNums = new Set();

  for (let i = 1; i < lines.length; i++) {
    const cols = parseCsvLineSimple(lines[i]);
    if (testCol >= 0 && cols[testCol]) {
      addTestNameSignal(cols[testCol], testNames, acIds);
    }
    if (routeCol >= 0 && cols[routeCol]) {
      const rawRoute = cols[routeCol].trim();
      const sepIdx = rawRoute.indexOf('::');
      const pathPart = sepIdx >= 0 ? rawRoute.slice(0, sepIdx) : rawRoute;
      addPyPathSignal(pathPart, filePaths, fileBasenames, storyIds, storyNums);
      if (sepIdx >= 0) {
        addTestNameSignal(rawRoute.slice(sepIdx + 2), testNames, acIds);
      }
    }
    if (modCol >= 0 && cols[modCol]) {
      addPyPathSignal(cols[modCol], filePaths, fileBasenames, storyIds, storyNums);
    }
    if (markCol >= 0 && cols[markCol]) {
      collectStorySignals(cols[markCol], storyIds, storyNums);
    }
  }

  if (storyNums.size === 0 && relPath) {
    collectStorySignals(relPath, storyIds, storyNums);
  }

  return {
    testNames,
    acIds,
    filePaths,
    fileBasenames,
    storyIds,
    storyNums,
    rowCount: Math.max(0, lines.length - 1),
    empty: false
  };
}

function inspectMdFormat(text) {
  const raw = String(text || '').replace(/\r\n/g, '\n');
  if (!raw.trim()) return null;

  const hasCaseHeading = /^###\s+\[AC\d+[-_]\d+[a-z]?\]/im.test(raw);
  const hasFirma = /\*\*Firma Implementaci[oó]n:\*\*/i.test(raw);
  const hasCasesSection = /^##\s+Casos de Prueba\b/im.test(raw);
  const hasAcSection = /^##\s+Criterios de Aceptaci[oó]n\b/im.test(raw);
  const hasUsSection = /^##\s+Historia de Usuario\b/im.test(raw);
  const hasRutaImpl = /\*\*Ruta Implementaci[oó]n:\*\*/i.test(raw);
  const hasDocFields = /\*\*(?:Setup|Ejecuci[oó]n|Verificaci[oó]n|Teardown)[^:\n]*:\*\*/i.test(raw);

  const isQaMd =
    hasCaseHeading ||
    hasFirma ||
    hasUsSection ||
    hasAcSection ||
    (hasCasesSection && (hasRutaImpl || hasDocFields));
  if (!isQaMd) return null;

  const testNames = new Set();
  const acIds = new Set();
  const filePaths = new Set();
  const fileBasenames = new Set();
  const storyIds = new Set();
  const storyNums = new Set();

  const titleMatch = raw.match(/^#\s+(.*)/m);
  const title = titleMatch ? titleMatch[1].trim() : '';
  collectStorySignals(title, storyIds, storyNums);

  const storyMatch = raw.match(/^##\s+Historia de Usuario\s*\n([\s\S]*?)(?=\n[ \t]*>?\s*\*\*Ruta Implementaci[oó]n:\*\*|\n---|\n##\s|$)/im);
  if (storyMatch && storyNums.size === 0) {
    collectStorySignals(storyMatch[1], storyIds, storyNums);
  }

  let m;
  const firmaRe = /\*\*Firma Implementaci[oó]n:\*\*\s*`?([^`\n<]+)`?/gi;
  while ((m = firmaRe.exec(raw)) !== null) {
    addTestNameSignal(m[1], testNames, acIds);
  }

  const caseRe = /^###\s+\[([^\]]+)\]/gim;
  while ((m = caseRe.exec(raw)) !== null) {
    const ac = m[1].trim().toLowerCase().replace('-', '_');
    if (ac) acIds.add(ac);
  }

  const rutaRe = /\*\*Ruta Implementaci[oó]n:\*\*\s*`?([^`\n<]+)`?/gi;
  while ((m = rutaRe.exec(raw)) !== null) {
    const tmpIds = new Set();
    const tmpNums = new Set();
    addPyPathSignal(m[1], filePaths, fileBasenames, tmpIds, tmpNums);
    if (storyNums.size === 0) {
      tmpIds.forEach(v => storyIds.add(v));
      tmpNums.forEach(v => storyNums.add(v));
    }
  }

  return { testNames, acIds, filePaths, fileBasenames, storyIds, storyNums, title };
}

function inspectPyFormat(text, relPath = '', { strictDiscovery = true } = {}) {
  const raw = String(text || '').replace(/\r\n/g, '\n');
  const normPath = normalizeRelPath(relPath).toLowerCase();
  const baseName = normPath.split('/').pop() || '';

  if (strictDiscovery && (baseName === 'conftest.py' || baseName === '__init__.py')) {
    return null;
  }

  const testNames = new Set();
  const acIds = new Set();
  const filePaths = new Set();
  const fileBasenames = new Set();
  const storyIds = new Set();
  const storyNums = new Set();
  const markers = new Set();

  let m;
  const defRe = new RegExp(PY_FORMAT.testDefRe.source, 'gm');
  while ((m = defRe.exec(raw)) !== null) {
    addTestNameSignal(m[1], testNames, acIds);
  }

  const markRe = new RegExp(PY_FORMAT.pytestMarkRe.source, 'gi');
  while ((m = markRe.exec(raw)) !== null) {
    const mk = (m[1] || m[2] || '').trim().toLowerCase();
    if (mk) {
      markers.add(mk);
      collectStorySignals(mk, storyIds, storyNums);
    }
  }

  const hasPytestImport = PY_FORMAT.pytestImportRe.test(raw);
  const hasTestDef = testNames.size > 0;
  const hasPytestMark = markers.size > 0;

  if (strictDiscovery) {
    if (!hasTestDef && !(hasPytestImport && hasPytestMark)) return null;
  } else {
    if (!hasTestDef && !hasPytestImport && !hasPytestMark) return null;
  }

  if (normPath) {
    if (normPath.includes('/')) filePaths.add(normPath);
    if (baseName) fileBasenames.add(baseName);
    if (storyNums.size === 0) collectStorySignals(normPath, storyIds, storyNums);
  }

  return { testNames, acIds, filePaths, fileBasenames, storyIds, storyNums, markers };
}

function validateFileByExt(ext, text, relPath = '') {
  if (ext === 'csv') {
    if (!String(relPath || '').toLowerCase().endsWith('.csv')) {
      return { ok: false, meta: null, reason: 'La ruta debe apuntar a un archivo .csv' };
    }
    const meta = inspectCsvFormat(text, relPath, { strictDiscovery: false });
    return meta
      ? {
          ok: true,
          meta,
          reason: meta.empty ? 'CSV vacío (sin ejecuciones)' : `CSV válido (${meta.rowCount} filas)`
        }
      : { ok: false, meta: null, reason: 'Esquema CSV inválido (requiere las 19 columnas de conftest.py, más qa_observacion opcional)' };
  }
  if (ext === 'md') {
    const meta = inspectMdFormat(text);
    return meta
      ? { ok: true, meta, reason: 'MD válido' }
      : { ok: false, meta: null, reason: 'Formato MD inválido (no sigue la estructura de documentación QA)' };
  }
  if (ext === 'py') {
    if (!String(relPath || '').toLowerCase().endsWith('.py')) {
      return { ok: false, meta: null, reason: 'La ruta debe apuntar a un archivo .py' };
    }
    const meta = inspectPyFormat(text, relPath, { strictDiscovery: false });
    return meta
      ? { ok: true, meta, reason: `PY válido (${meta.testNames.size} tests)` }
      : { ok: false, meta: null, reason: 'Formato PY inválido (sin funciones test_* ni uso de pytest)' };
  }
  return { ok: false, meta: null, reason: 'Extensión no soportada' };
}

async function getFileHandleByRelPath(rootDirHandle, relPath) {
  if (!rootDirHandle || !relPath) return null;
  const clean = normalizeRelPath(relPath);
  if (!clean) return null;

  const parts = clean.split('/').filter(Boolean);
  if (!parts.length) return null;

  try {
    let dir = rootDirHandle;
    for (let i = 0; i < parts.length - 1; i++) {
      dir = await dir.getDirectoryHandle(parts[i]);
    }
    const name = parts[parts.length - 1];
    const handle = await dir.getFileHandle(name);
    const norm = parts.join('/');
    const folder = parts.slice(0, -1).join('/');
    return { handle, dirHandle: dir, relPath: norm, folder, name };
  } catch (_) {
    return null;
  }
}

async function writeNewFileByRelPath(rootDirHandle, relPath, content) {
  const clean = normalizeRelPath(relPath);
  const parts = clean.split('/').filter(Boolean);
  if (!parts.length) throw new Error('Ruta de archivo inválida.');

  let dir = rootDirHandle;
  for (let i = 0; i < parts.length - 1; i++) {
    dir = await dir.getDirectoryHandle(parts[i], { create: true });
  }
  const fileHandle = await dir.getFileHandle(parts[parts.length - 1], { create: true });
  if (!await ensurePermission(fileHandle, true)) {
    throw new Error(`Sin permiso de escritura en ${clean}`);
  }
  const w = await fileHandle.createWritable();
  await w.write(content);
  await w.close();
  return { handle: fileHandle, dirHandle: dir, relPath: parts.join('/') };
}

async function deleteFileByRelPath(rootDirHandle, relPath) {
  if (!rootDirHandle || !relPath) return false;
  const clean = normalizeRelPath(relPath);
  const parts = clean.split('/').filter(Boolean);
  if (!parts.length) return false;

  let dir = rootDirHandle;
  for (let i = 0; i < parts.length - 1; i++) {
    dir = await dir.getDirectoryHandle(parts[i]);
  }
  if (!await ensurePermission(dir, true)) {
    throw new Error(`Sin permiso de escritura en ${parts.slice(0, -1).join('/') || '/'}`);
  }
  await dir.removeEntry(parts[parts.length - 1]);
  return true;
}

async function listProjectDirectories(rootDirHandle, maxDepth = SCAN_MAX_DEPTH) {
  const dirs = [''];
  if (!rootDirHandle) return dirs;

  async function walk(dirHandle, parent, depth) {
    if (depth >= maxDepth) return;
    try {
      for await (const [name, handle] of dirHandle.entries()) {
        if (
          handle.kind === 'directory' &&
          !SKIP_DIRS.has(name) &&
          !BACKUP_DIRS.has(name.toLowerCase()) &&
          !name.startsWith('.')
        ) {
          const rel = parent ? `${parent}/${name}` : name;
          dirs.push(rel);
          await walk(handle, rel, depth + 1);
        }
      }
    } catch (_) {}
  }

  await walk(rootDirHandle, '', 0);
  return [...new Set(dirs)].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
}

function setIntersectionCount(a, b) {
  if (!a?.size || !b?.size) return 0;
  let count = 0;
  for (const x of a) if (b.has(x)) count++;
  return count;
}

function countMatchingBasenames(a, b) {
  let specific = 0;
  let generic = 0;
  if (!a?.size || !b?.size) return { specific, generic, total: 0 };
  for (const name of a) {
    if (!b.has(name)) continue;
    if (GENERIC_PY_NAMES.has(name)) generic++;
    else specific++;
  }
  return { specific, generic, total: specific + generic };
}

function computeMetaAffinity(metaA, metaB, sameFolder = false) {
  const testMatches = setIntersectionCount(metaA.testNames, metaB.testNames);
  const exactPathMatches = setIntersectionCount(metaA.filePaths, metaB.filePaths);
  const baseMatches = countMatchingBasenames(metaA.fileBasenames, metaB.fileBasenames);
  const exactStoryMatches = setIntersectionCount(metaA.storyIds, metaB.storyIds);
  const numStoryMatches = setIntersectionCount(metaA.storyNums, metaB.storyNums);
  const acMatches = setIntersectionCount(metaA.acIds, metaB.acIds);

  // Un nombre de test solo es único dentro de su .py: historias distintas pueden repetir
  // firmas (p. ej. `test_ac1_006_gestion_restringida_al_administrador` en US-05 y US-08).
  // Con números de historia en conflicto, solo la ruta exacta del .py puede unirlas.
  const hasStoryConflict = metaA.storyNums.size > 0 && metaB.storyNums.size > 0 && numStoryMatches === 0;
  if (hasStoryConflict && exactPathMatches === 0) return 0;

  const hasPathSignal = exactPathMatches > 0 || baseMatches.specific > 0;
  const hasStorySignal = exactStoryMatches > 0 || numStoryMatches > 0;
  const hasStrongSignal = testMatches > 0 || hasPathSignal || hasStorySignal;

  if (!hasStrongSignal) {
    if (acMatches === 0) return 0;
    const testsConflict = metaA.testNames.size > 0 && metaB.testNames.size > 0;
    const pathsConflict = metaA.fileBasenames.size > 0 && metaB.fileBasenames.size > 0 && baseMatches.total === 0;
    if (testsConflict || pathsConflict) return 0;
  }

  let score = 0;
  if (testMatches > 0) {
    const denom = Math.max(1, Math.min(metaA.testNames.size, metaB.testNames.size));
    score += testMatches * 20 + Math.round((testMatches / denom) * 15);
  }
  score += exactPathMatches * 14;
  score += baseMatches.specific * 8 + baseMatches.generic * 2;
  score += exactStoryMatches * 12;
  if (exactStoryMatches === 0 && numStoryMatches > 0) {
    score += numStoryMatches * 8;
  }
  if (acMatches > 0) {
    score += hasStrongSignal ? acMatches * 3 : acMatches * 2;
  }
  if (score > 0 && sameFolder) score += 1;
  return score;
}

function computePyAffinity(storyMeta, pyItem) {
  const pm = pyItem.meta;
  const pyPathLow = pyItem.path.toLowerCase();
  const pyBaseLow = pyItem.name.toLowerCase();

  const exactPathMatch = storyMeta.filePaths.has(pyPathLow);
  const baseMatch = storyMeta.fileBasenames.has(pyBaseLow);
  const specificBaseMatch = baseMatch && !GENERIC_PY_NAMES.has(pyBaseLow);
  const testMatches = setIntersectionCount(storyMeta.testNames, pm.testNames);
  const numStoryMatches = setIntersectionCount(storyMeta.storyNums, pm.storyNums);
  const acMatches = setIntersectionCount(storyMeta.acIds, pm.acIds);

  // Igual que en computeMetaAffinity: firmas repetidas no bastan si el marcador es de otra historia.
  const hasStoryConflict = storyMeta.storyNums.size > 0 && pm.storyNums.size > 0 && numStoryMatches === 0;
  if (hasStoryConflict && !exactPathMatch) return 0;

  let score = 0;
  if (exactPathMatch) score += 60;
  else if (specificBaseMatch) score += 28;
  else if (baseMatch) score += 6;

  score += testMatches * 22;
  score += numStoryMatches * 14;
  if (score > 0 && acMatches > 0) score += acMatches * 3;
  return score;
}

function mergeStoryMeta(target, src) {
  if (!src) return;
  src.testNames?.forEach(v => target.testNames.add(v));
  src.acIds?.forEach(v => target.acIds.add(v));
  src.filePaths?.forEach(v => target.filePaths.add(v));
  src.fileBasenames?.forEach(v => target.fileBasenames.add(v));
  src.storyIds?.forEach(v => target.storyIds.add(v));
  src.storyNums?.forEach(v => target.storyNums.add(v));
}

function stripRedundantDocPrefix(rawTitle) {
  const s = String(rawTitle || '').trim();
  if (!s) return '';
  const m = s.match(/documentaci[oó]n\s+de\s+pruebas\s*[:\-–—]\s*(.*)$/i);
  if (m) return m[1].trim();
  return s.replace(/^documentaci[oó]n\s+de\s+pruebas\b\s*[:\-–—]?\s*/i, '').trim();
}

function buildStoryLabel(story) {
  const num = story.storyNum;
  const code = num ? `US-${String(num).padStart(2, '0')}` : '';

  const strippedTitle = stripRedundantDocPrefix(story.md?.meta?.title);
  const normTitle = normalizeTextKey(strippedTitle);
  const cleanTitle = strippedTitle && !GENERIC_MD_TITLES.has(normTitle) ? strippedTitle : '';

  if (code && cleanTitle) {
    const hasCodeInTitle = new RegExp(`us[-_ ]?0*${num}\\b`, 'i').test(cleanTitle);
    const full = hasCodeInTitle ? cleanTitle : `${code}: ${cleanTitle}`;
    return full.length > 68 ? full.slice(0, 65).trimEnd() + '…' : full;
  }
  if (code) return code;
  if (cleanTitle) return cleanTitle.length > 68 ? cleanTitle.slice(0, 65).trimEnd() + '…' : cleanTitle;
  return story.csv?.stem || story.md?.stem || 'Historia sin nombre';
}

function buildProjectStories(csvFiles, mdFiles, pyFiles, rootDirHandle) {
  const sortedMd = [...mdFiles].sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true }));
  const sortedCsv = [...csvFiles].sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true }));
  const sortedPy = [...pyFiles].sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true }));

  const groups = [];
  const byStoryNum = new Map();

  const createGroup = () => ({
    storyNum: '',
    md: null,
    csv: null,
    py: null,
    meta: {
      testNames: new Set(),
      acIds: new Set(),
      filePaths: new Set(),
      fileBasenames: new Set(),
      storyIds: new Set(),
      storyNums: new Set()
    }
  });

  const singleStoryNum = meta => (meta?.storyNums?.size === 1 ? [...meta.storyNums][0] : '');
  // Un archivo con número de historia propio nunca se suma por afinidad a un grupo de otra historia.
  const otraHistoria = (grp, sNum) => Boolean(sNum && grp.storyNum && grp.storyNum !== sNum);
  // Casos documentados de un .md: desempata cuando dos .md apuntan a la misma historia
  // (p. ej. un informe exportado `informe_us-01_*.md`, que no trae casos, frente al .md de la historia).
  const casosMd = md => (md?.meta?.acIds?.size || 0) + (md?.meta?.testNames?.size || 0);

  // 1) Sembrar historias desde los .md válidos (por historia se conserva el que documenta más casos;
  //    a igualdad, el primero que aparezca)
  for (const md of sortedMd) {
    const sNum = singleStoryNum(md.meta);
    let grp = sNum ? byStoryNum.get(sNum) : null;

    if (!grp) {
      let best = null;
      let bestScore = 0;
      for (const g of groups) {
        if (otraHistoria(g, sNum)) continue;
        const sc = computeMetaAffinity(g.meta, md.meta, g.md?.folder === md.folder);
        if (sc > bestScore) { bestScore = sc; best = g; }
      }
      grp = best;
    }

    if (!grp) {
      grp = createGroup();
      if (sNum) {
        grp.storyNum = sNum;
        byStoryNum.set(sNum, grp);
      }
      groups.push(grp);
    }

    if (!grp.md || casosMd(md) > casosMd(grp.md)) {
      grp.md = md;
      mergeStoryMeta(grp.meta, md.meta);
      if (!grp.storyNum && sNum) {
        grp.storyNum = sNum;
        if (!byStoryNum.has(sNum)) byStoryNum.set(sNum, grp);
      }
    }
  }

  // 2) Asociar o sembrar historias desde los .csv válidos (el primero por historia se conserva)
  for (const csv of sortedCsv) {
    const sNum = singleStoryNum(csv.meta);
    let grp = sNum ? byStoryNum.get(sNum) : null;

    if (!grp && csv.meta?.empty) {
      grp = groups.find(
        g => !g.csv && g.md && g.md.stem.toLowerCase() === csv.stem.toLowerCase() && g.md.folder === csv.folder
      ) || null;
    }

    if (!grp) {
      let best = null;
      let bestScore = 0;
      for (const g of groups) {
        if (otraHistoria(g, sNum)) continue;
        const refFolder = g.csv?.folder ?? g.md?.folder ?? '';
        const sc = computeMetaAffinity(g.meta, csv.meta, refFolder === csv.folder);
        if (sc > bestScore) { bestScore = sc; best = g; }
      }
      grp = best;
    }

    if (!grp) {
      grp = createGroup();
      if (sNum) {
        grp.storyNum = sNum;
        byStoryNum.set(sNum, grp);
      }
      groups.push(grp);
    }

    if (!grp.csv) {
      grp.csv = csv;
      mergeStoryMeta(grp.meta, csv.meta);
      if (!grp.storyNum && sNum) {
        grp.storyNum = sNum;
        if (!byStoryNum.has(sNum)) byStoryNum.set(sNum, grp);
      }
    }
  }

  // 3) Asociar el primer .py coincidente a cada historia
  for (const grp of groups) {
    let bestPy = null;
    let bestScore = 0;
    for (const py of sortedPy) {
      const sc = computePyAffinity(grp.meta, py);
      if (sc > bestScore) {
        bestScore = sc;
        bestPy = py;
      }
    }
    if (bestPy) grp.py = bestPy;
  }

  const usedKeys = new Set();
  const uniqueKey = raw => {
    const base = String(raw || 'historia')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '_')
      .replace(/^_+|_+$/g, '') || 'historia';
    let k = base;
    let n = 2;
    while (usedKeys.has(k)) { k = `${base}_${n++}`; }
    usedKeys.add(k);
    return k;
  };

  const stories = groups.map((grp, idx) => {
    const storyNum = grp.storyNum || (grp.meta.storyNums.size === 1 ? [...grp.meta.storyNums][0] : '');
    grp.storyNum = storyNum;
    const storyId = storyNum ? `us${String(storyNum).padStart(2, '0')}` : '';
    const label = buildStoryLabel(grp);
    const rawKey = storyNum
      ? `us-${String(storyNum).padStart(2, '0')}`
      : (grp.csv?.stem || grp.md?.stem || `historia_${idx + 1}`);
    const key = uniqueKey(rawKey);

    const csv = grp.csv;
    const md = grp.md;
    const py = grp.py;

    return {
      key,
      label,
      storyId,
      storyNum,
      title: md?.meta?.title || '',
      dirHandle: csv?.dirHandle || md?.dirHandle || py?.dirHandle || rootDirHandle || null,
      folder: csv?.folder ?? md?.folder ?? '',
      mdDirHandle: md?.dirHandle || null,
      mdFolder: md?.folder || '',

      csvHandle: csv?.handle || null,
      csvName: csv?.name || '',
      csvPath: csv?.path || '',
      csvStatus: csv ? 'ok' : 'missing',
      csvReason: csv
        ? (csv.meta.empty ? 'CSV vacío (sin ejecuciones)' : `CSV válido (${csv.meta.rowCount} filas)`)
        : 'Sin archivo .csv',
      csv,

      mdHandle: md?.handle || null,
      mdName: md?.name || '',
      mdPath: md?.path || '',
      mdStatus: md ? 'ok' : 'missing',
      mdReason: md ? 'MD válido' : 'Sin archivo .md',
      md,

      pyHandle: py?.handle || null,
      pyName: py?.name || '',
      pyPath: py?.path || '',
      pyStatus: py ? 'ok' : 'missing',
      pyReason: py ? `PY válido (${py.meta.testNames.size} tests)` : 'Sin archivo .py',
      py,
      pyManual: false
    };
  });

  stories.sort((a, b) => {
    if (a.storyNum && b.storyNum) return Number(a.storyNum) - Number(b.storyNum);
    if (a.storyNum) return -1;
    if (b.storyNum) return 1;
    return a.label.localeCompare(b.label, undefined, { numeric: true });
  });

  return stories;
}

async function scanProjectFilesByFormat(rootDirHandle) {
  const csvFiles = [];
  const emptyCsvCandidates = [];
  const mdFiles = [];
  const pyFiles = [];

  async function walk(dirHandle, parent, depth) {
    if (depth > SCAN_MAX_DEPTH) return;
    try {
      for await (const [name, handle] of dirHandle.entries()) {
        const relPath = parent ? `${parent}/${name}` : name;
        if (handle.kind === 'file') {
          const lower = name.toLowerCase();
          if (lower.endsWith('.csv')) {
            try {
              const text = await (await handle.getFile()).text();
              const meta = inspectCsvFormat(text, relPath, { strictDiscovery: true });
              if (meta) {
                csvFiles.push({
                  name,
                  stem: name.replace(/\.csv$/i, ''),
                  path: relPath,
                  folder: parent,
                  handle,
                  dirHandle,
                  meta
                });
              } else if (!text.replace(/^\uFEFF/, '').trim()) {
                emptyCsvCandidates.push({
                  name,
                  stem: name.replace(/\.csv$/i, ''),
                  path: relPath,
                  folder: parent,
                  handle,
                  dirHandle
                });
              }
            } catch (_) {}
          } else if (lower.endsWith('.md')) {
            try {
              const text = await (await handle.getFile()).text();
              const meta = inspectMdFormat(text);
              if (meta) {
                mdFiles.push({
                  name,
                  stem: name.replace(/\.md$/i, ''),
                  path: relPath,
                  folder: parent,
                  handle,
                  dirHandle,
                  meta
                });
              }
            } catch (_) {}
          } else if (lower.endsWith('.py')) {
            try {
              const text = await (await handle.getFile()).text();
              const meta = inspectPyFormat(text, relPath, { strictDiscovery: true });
              if (meta) {
                pyFiles.push({
                  name,
                  stem: name.replace(/\.py$/i, ''),
                  path: relPath,
                  folder: parent,
                  handle,
                  dirHandle,
                  meta
                });
              }
            } catch (_) {}
          }
        } else if (
          handle.kind === 'directory' &&
          !SKIP_DIRS.has(name) &&
          !BACKUP_DIRS.has(name.toLowerCase()) &&
          !name.startsWith('.')
        ) {
          await walk(handle, relPath, depth + 1);
        }
      }
    } catch (_) { /* ignorar carpetas sin permiso */ }
  }

  if (rootDirHandle) {
    await walk(rootDirHandle, '', 0);
  }
  if (emptyCsvCandidates.length && mdFiles.length) {
    const mdKeys = new Set(mdFiles.map(m => `${m.folder}\0${m.stem.toLowerCase()}`));
    for (const cand of emptyCsvCandidates) {
      if (mdKeys.has(`${cand.folder}\0${cand.stem.toLowerCase()}`)) {
        const meta = inspectCsvFormat('', cand.path, { strictDiscovery: false });
        if (meta) csvFiles.push({ ...cand, meta });
      }
    }
  }
  const pairs = buildProjectStories(csvFiles, mdFiles, pyFiles, rootDirHandle);
  return { csvFiles, mdFiles, pyFiles, pairs, formats: PROJECT_FORMATS };
}

function buildActiveFileRoute(story, ext) {
  if (!story) return null;
  const rawPath = normalizeRelPath(story[`${ext}Path`] || '');
  const ok = story[`${ext}Status`] === 'ok' && Boolean(rawPath);
  return Object.freeze({
    storyKey: story.key || '',
    ext,
    path: ok ? rawPath : '',
    rawPath,
    name: ok ? (story[`${ext}Name`] || rawPath.split('/').pop() || '') : '',
    handle: ok ? (story[`${ext}Handle`] || null) : null,
    status: story[`${ext}Status`] || 'missing',
    reason: story[`${ext}Reason`] || `Sin archivo .${ext}`
  });
}

function buildActiveRoutesPatch(story) {
  return {
    activeCsvRoute: buildActiveFileRoute(story, 'csv'),
    activeMdRoute: buildActiveFileRoute(story, 'md'),
    activePyRoute: buildActiveFileRoute(story, 'py')
  };
}

async function fetchGitCommits(dirHandle, explicitPath = '', branch = DEFAULT_DATA_BRANCH) {
  const empty = { isGitRepo: false, branch: '', currentBranch: '', branches: [], commits: [] };
  const targetPath = cleanInputPath(explicitPath || dirHandle?.fullPath || '');
  if (!dirHandle?.isServerHandle || !targetPath) return empty;

  try {
    const qs = new URLSearchParams({ path: targetPath });
    if (String(branch || '').trim()) qs.set('branch', String(branch).trim());
    const resp = await fetch(`/api/git/commits?${qs.toString()}`, { cache: 'no-store' });
    if (!resp.ok) return empty;
    const data = await resp.json();
    if (!data?.ok) return empty;
    return {
      isGitRepo: Boolean(data.isGitRepo),
      branch: String(data.branch || '').trim(),
      currentBranch: String(data.currentBranch || '').trim(),
      branches: Array.isArray(data.branches) ? data.branches : [],
      commits: Array.isArray(data.commits) ? data.commits : []
    };
  } catch (_) {
    return empty;
  }
}

registerFeatureState(FEATURE_NAME, {
  ...PROJECT_ROUTE_INITIAL_STATE,
  formats: PROJECT_FORMATS
});
setFeatureState(FEATURE_NAME, { formats: PROJECT_FORMATS });

/** Única función del software autorizada a interpretar RUTAS_DEFECTO desde config.json. */
function extractDefaultProjectRoute(cfg = {}) {
  return String(cfg?.RUTAS_DEFECTO?.proyecto || '').trim();
}

async function verifyDirectoryPath(rawPath) {
  const cleaned = cleanInputPath(rawPath);
  if (!cleaned) {
    return { ok: false, serverAvailable: true, error: 'La ruta está vacía.' };
  }

  try {
    const resp = await fetch(`/api/fs/info?path=${encodeURIComponent(cleaned)}`, { cache: 'no-store' });
    const data = await resp.json();
    if (!resp.ok || !data.ok) {
      return {
        ok: false,
        serverAvailable: true,
        error: data.error || `No se encontró la carpeta: ${cleaned}`
      };
    }
    return {
      ok: true,
      serverAvailable: true,
      path: data.path,
      name: data.name
    };
  } catch (e) {
    return {
      ok: false,
      serverAvailable: false,
      error: e?.message || 'Servidor local no disponible.'
    };
  }
}

async function pickDirectoryNative(initialDir = '') {
  try {
    const resp = await fetch('/api/fs/pick-dir', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ initialDir: cleanInputPath(initialDir) })
    });
    if (!resp.ok) return { available: false, path: '', cancelled: false };
    const data = await resp.json();
    if (!data.ok) return { available: false, path: '', cancelled: false };
    return {
      available: true,
      path: data.path || '',
      cancelled: Boolean(data.cancelled)
    };
  } catch (_) {
    return { available: false, path: '', cancelled: false };
  }
}

export class QaProjectRoute extends HTMLElement {
  static get observedAttributes() {
    return ['theme', 'placeholder', 'show-refresh', 'auto-hydrate', 'disabled', 'flat'];
  }

  constructor() {
    super();

    this._dirHandle = null;
    this._fullPath = '';
    this._locked = false;
    this._refreshing = false;
    this._defaultRoute = '';
    this._lastAppliedPath = '';
    this._lastAttemptedInput = '';
    this._skipNextBlur = false;
    this._hydrated = false;
    this._hydratePromise = null;
    this._csvFiles = [];
    this._mdFiles = [];
    this._pyFiles = [];
    this._stories = [];
    this._storyHealth = {};     // key → salud global (runner:storyHealth->projectRoute)
    this._activeStoryKey = '';
    this._storyOverrides = new Map();
    this._commits = [];
    this._gitBranch = '';
    this._gitCurrentBranch = '';
    this._gitBranches = [];
    this._isGitRepo = false;

    const root = this.attachShadow({ mode: 'open' });
    this._styles = createStyleManager(root, CSS_URL);

    const wrap = document.createElement('div');
    wrap.className = 'pr-root';
    wrap.innerHTML = `
      <section class="pr-panel" part="panel">
        <div class="pr-box" data-ref="box" part="box">
          <div class="pr-bar-row" part="bar-row">
            <div class="pr-git-meta hidden" data-ref="gitMeta" part="git-meta">
              <span class="pr-git-seg" data-ref="gitCountSeg">
                <b data-ref="gitCount">0</b>
                <span class="pr-git-lbl" data-ref="gitCountLbl">commits</span>
              </span>
              <span class="pr-git-seg" data-ref="gitCommitSeg">
                <code class="pr-git-hash" data-ref="gitLastHash">—</code>
                <qa-button
                  class="pr-copy-btn"
                  data-ref="btnCopyCommit"
                  variant="ghost"
                  size="xs"
                  disabled
                  title="Copiar hash completo del último commit"
                  aria-label="Copiar último commit"
                >📋</qa-button>
              </span>
            </div>
            <div class="pr-path-bar" data-ref="pathBar" part="path-bar">
              <input
                type="text"
                class="pr-path-input"
                data-ref="input"
                part="input"
                placeholder="Ingresa, pega o selecciona la ruta de la carpeta del proyecto..."
                aria-label="Ruta del proyecto"
                autocomplete="off"
                spellcheck="false"
              >
              <qa-button
                class="pr-select-btn"
                data-ref="btnSelect"
                size="sm"
                title="Seleccionar carpeta del proyecto"
              >📂 Seleccionar</qa-button>
            </div>
            <qa-button
              class="hidden"
              data-ref="btnRefresh"
              size="sm"
              disabled
              title="Recargar datos desde disco sin reiniciar la vista"
            >🔄 Actualizar datos</qa-button>
            <qa-button
              data-ref="btnToggleLock"
              variant="primary"
              size="sm"
              disabled
              title="Establecer ruta por defecto y bloquear edición"
            >🔒 Establecer Ruta</qa-button>
          </div>

          <div class="pr-story-bar hidden" data-ref="storyBar" part="story-bar">
            <div class="pr-story-col">
              <span class="pr-story-lbl">Historia</span>
              <qa-selector
                class="pr-story-selector"
                data-ref="storySelector"
                size="xs"
                full-width
                allow-add
                empty-label="— Sin historias detectadas —"
                add-label="➕ Nueva historia de usuario..."
                delete-label="🗑️"
                prev-title="Historia anterior"
                next-title="Historia siguiente"
                delete-title="Eliminar la historia de usuario seleccionada (.md, .csv y .py)"
                aria-label="Seleccionar historia de usuario"
              ></qa-selector>
            </div>

            <div class="pr-files-col">
              <div class="pr-file-row">
                <span class="pr-ext-tag">.csv</span>
                <qa-selector
                  class="pr-file-selector"
                  data-ref="csvSelector"
                  variant="plain"
                  size="xs"
                  full-width
                  empty-label="— Sin archivo .csv —"
                  aria-label="Seleccionar archivo .csv"
                ></qa-selector>
                <qa-badge class="pr-file-ind" data-ref="csvInd" tone="danger" pill bordered size="xs">✕ Sin archivo</qa-badge>
              </div>

              <div class="pr-file-row">
                <span class="pr-ext-tag">.md</span>
                <qa-selector
                  class="pr-file-selector"
                  data-ref="mdSelector"
                  variant="plain"
                  size="xs"
                  full-width
                  empty-label="— Sin archivo .md —"
                  aria-label="Seleccionar archivo .md"
                ></qa-selector>
                <qa-badge class="pr-file-ind" data-ref="mdInd" tone="danger" pill bordered size="xs">✕ Sin archivo</qa-badge>
              </div>

              <div class="pr-file-row">
                <span class="pr-ext-tag">.py</span>
                <qa-selector
                  class="pr-file-selector"
                  data-ref="pySelector"
                  variant="plain"
                  size="xs"
                  full-width
                  empty-label="— Sin archivo .py —"
                  aria-label="Seleccionar archivo .py"
                ></qa-selector>
                <qa-badge class="pr-file-ind" data-ref="pyInd" tone="danger" pill bordered size="xs">✕ Sin archivo</qa-badge>
              </div>
            </div>
          </div>

          <slot></slot>
        </div>
      </section>
    `;

    root.append(wrap);

    const q = ref => wrap.querySelector(`[data-ref="${ref}"]`);
    this._box = q('box');
    this._gitMeta = q('gitMeta');
    this._gitCountSeg = q('gitCountSeg');
    this._gitCount = q('gitCount');
    this._gitCountLbl = q('gitCountLbl');
    this._gitCommitSeg = q('gitCommitSeg');
    this._gitLastHash = q('gitLastHash');
    this._btnCopyCommit = q('btnCopyCommit');
    this._pathBar = q('pathBar');
    this._input = q('input');
    this._btnSelect = q('btnSelect');
    this._btnRefresh = q('btnRefresh');
    this._btnToggleLock = q('btnToggleLock');
    this._storyBar = q('storyBar');
    this._fileInds = { csv: q('csvInd'), md: q('mdInd'), py: q('pyInd') };
    this._fileSelectors = {
      csv: createSelector(q('csvSelector'), {
        theme: this.theme,
        variant: 'plain',
        onChange: ({ value }) => this.setStoryFilePath('csv', value)
      }),
      md: createSelector(q('mdSelector'), {
        theme: this.theme,
        variant: 'plain',
        onChange: ({ value }) => this.setStoryFilePath('md', value)
      }),
      py: createSelector(q('pySelector'), {
        theme: this.theme,
        variant: 'plain',
        onChange: ({ value }) => this.setStoryFilePath('py', value)
      })
    };

    this._storySelector = createSelector(q('storySelector'), {
      theme: this.theme,
      onChange: ({ value }) => this._handleStoryChange(value),
      onAdd: () => {
        this._emit('project-story-create-request', {
          fullPath: this._fullPath,
          isServerHandle: Boolean(this._dirHandle?.isServerHandle),
          stories: this._stories,
          csvFiles: this._csvFiles,
          mdFiles: this._mdFiles,
          pyFiles: this._pyFiles
        });
      },
      onDelete: () => this._handleStoryDeleteRequest()
    });

    this._bindEvents();
  }

  connectedCallback() {
    this._syncTheme();
    this._syncPlaceholder();
    this._syncShowRefresh();
    this._renderUI();
    activeController = this;
    bindFeatureController(FEATURE_NAME, this);
    if (this.hasAttribute('auto-hydrate') && !this._hydrated) {
      this.hydrateFromConfig();
    }
  }

  disconnectedCallback() {
    if (activeController === this) activeController = null;
    unbindFeatureController(FEATURE_NAME, this);
  }

  attributeChangedCallback(name, oldVal, newVal) {
    if (oldVal === newVal) return;
    if (name === 'theme') return void this._syncTheme();
    if (name === 'placeholder') return void this._syncPlaceholder();
    if (name === 'show-refresh') return void this._syncShowRefresh();
    if (name === 'disabled') this._renderUI();
  }

  /* ── Propiedades estándar ── */

  get theme() { return getThemeAttr(this); }
  set theme(val) { setThemeAttr(this, val); }

  get showRefresh() { return this.hasAttribute('show-refresh'); }
  set showRefresh(flag) { this.toggleAttribute('show-refresh', Boolean(flag)); }

  get flat() { return this.hasAttribute('flat'); }
  set flat(flag) { this.toggleAttribute('flat', Boolean(flag)); }

  get disabled() { return this.hasAttribute('disabled'); }
  set disabled(flag) {
    this.toggleAttribute('disabled', Boolean(flag));
    this._renderUI();
  }

  get value() { return this._input.value; }
  set value(val) {
    this._input.value = String(val ?? '');
    this._renderUI();
  }

  /* ── API pública del widget ── */

  getState() {
    return getFeatureState(FEATURE_NAME);
  }

  getPath({ fsOnly = false } = {}) {
    if (!this._dirHandle) return '';
    if (fsOnly && !this._dirHandle.isServerHandle) return '';
    return this._fullPath || this._dirHandle.name || '';
  }

  getDirHandle() {
    return this._dirHandle || null;
  }

  async resolveRoute() {
    if (!this._hydrated) {
      await this.hydrateFromConfig();
    }
    return this.getState();
  }

  setVisible(visible) {
    setElementVisible(this, visible);
  }

  setRefreshing(flag) {
    const next = Boolean(flag);
    if (this._refreshing === next) return;
    this._refreshing = next;
    this._publishState({ refreshing: next });
    this._renderUI();
  }

  /** Desconecta el proyecto actual y limpia estado global y banner. */
  /** Desconecta el proyecto actual y limpia estado global y banner. */
  disconnect({ clearInput = true, silent = false } = {}) {
    const wasConnected = Boolean(this._dirHandle || this._fullPath);
    this._dirHandle = null;
    this._fullPath = '';
    this._lastAppliedPath = '';
    this._lastAttemptedInput = '';
    this._refreshing = false;
    this._csvFiles = [];
    this._mdFiles = [];
    this._pyFiles = [];
    this._stories = [];
    this._activeStoryKey = '';
    this._storyOverrides.clear();
    this._commits = [];
    this._gitBranch = '';
    this._gitCurrentBranch = '';
    this._gitBranches = [];
    this._isGitRepo = false;

    if (clearInput) this._input.value = '';

    this._publishState({
      connected: false,
      path: '',
      name: '',
      dirHandle: null,
      isServerHandle: false,
      locked: this._locked,
      refreshing: false,
      status: 'idle',
      csvFiles: [],
      mdFiles: [],
      pyFiles: [],
      pairs: [],
      activeStoryKey: '',
      ...buildActiveRoutesPatch(null),
      commits: [],
      gitBranch: '',
      gitCurrentBranch: '',
      gitBranches: [],
      isGitRepo: false,
      formats: PROJECT_FORMATS
    });
    this._renderUI();

    if (wasConnected && !silent) {
      this._emit('project-disconnect', { cleared: clearInput });
    }
  }

  /** Recarga desde .git la lista de commits del proyecto conectado (sobre main por defecto o la rama indicada). */
  async loadGitCommits(branch = this._gitBranch || DEFAULT_DATA_BRANCH) {
    if (!this._dirHandle) {
      this._commits = [];
      this._gitBranch = '';
      this._gitCurrentBranch = '';
      this._gitBranches = [];
      this._isGitRepo = false;
      this._publishState({
        commits: [],
        gitBranch: '',
        gitCurrentBranch: '',
        gitBranches: [],
        isGitRepo: false
      });
      this._renderGitMeta();
      return { isGitRepo: false, branch: '', currentBranch: '', branches: [], commits: [] };
    }
    const targetBranch = String(branch || '').trim() || DEFAULT_DATA_BRANCH;
    const git = await fetchGitCommits(this._dirHandle, this._fullPath, targetBranch);
    this._commits = git.commits;
    this._gitBranch = git.branch;
    this._gitCurrentBranch = git.currentBranch;
    this._gitBranches = git.branches;
    this._isGitRepo = git.isGitRepo;
    this._publishState({
      commits: git.commits,
      gitBranch: git.branch,
      gitCurrentBranch: git.currentBranch,
      gitBranches: git.branches,
      isGitRepo: git.isGitRepo
    });
    this._renderGitMeta();
    return git;
  }

  /** Re-escanea por formato los archivos .csv, .md y .py y los commits .git de la rama de datos (main). */
  async rescanFiles({ preserveActiveKey = this._activeStoryKey, branch = this._gitBranch || DEFAULT_DATA_BRANCH } = {}) {
    if (!this._dirHandle) {
      return {
        csvFiles: [],
        mdFiles: [],
        pyFiles: [],
        pairs: [],
        commits: [],
        gitBranch: '',
        gitCurrentBranch: '',
        gitBranches: [],
        isGitRepo: false,
        activeStoryKey: '',
        formats: PROJECT_FORMATS
      };
    }
    const targetBranch = String(branch || '').trim() || DEFAULT_DATA_BRANCH;
    const [scan, git] = await Promise.all([
      scanProjectFilesByFormat(this._dirHandle),
      fetchGitCommits(this._dirHandle, this._fullPath, targetBranch)
    ]);
    await this._applyStoredOverrides(scan.pairs);

    this._csvFiles = scan.csvFiles;
    this._mdFiles = scan.mdFiles;
    this._pyFiles = scan.pyFiles;
    this._stories = scan.pairs;
    this._commits = git.commits;
    this._gitBranch = git.branch;
    this._gitCurrentBranch = git.currentBranch;
    this._gitBranches = git.branches;
    this._isGitRepo = git.isGitRepo;
    this._activeStoryKey = scan.pairs.some(s => s.key === preserveActiveKey)
      ? preserveActiveKey
      : (scan.pairs[0]?.key || '');

    this._renderStoriesUI();
    this._renderGitMeta();
    this._publishState({
      csvFiles: scan.csvFiles,
      mdFiles: scan.mdFiles,
      pyFiles: scan.pyFiles,
      pairs: scan.pairs,
      activeStoryKey: this._activeStoryKey,
      ...buildActiveRoutesPatch(this.getActiveStory()),
      commits: git.commits,
      gitBranch: git.branch,
      gitCurrentBranch: git.currentBranch,
      gitBranches: git.branches,
      isGitRepo: git.isGitRepo,
      formats: scan.formats
    });
    return {
      ...scan,
      commits: git.commits,
      gitBranch: git.branch,
      gitCurrentBranch: git.currentBranch,
      gitBranches: git.branches,
      isGitRepo: git.isGitRepo,
      activeStoryKey: this._activeStoryKey
    };
  }

  getActiveStory() {
    return this._stories.find(s => s.key === this._activeStoryKey) || null;
  }

  /** Lista todas las subcarpetas navegables dentro del proyecto conectado. */
  /** Activa una historia por su clave, como si se eligiera en el selector de historia. */
  selectStory(key) {
    const next = String(key || '');
    if (!this._stories.some(s => s.key === next)) return false;
    this._handleStoryChange(next);
    this._syncStorySelector();
    return true;
  }

  async listProjectDirs() {
    return listProjectDirectories(this._dirHandle);
  }

  /** Abre el selector nativo para elegir una carpeta dentro del proyecto conectado. */
  async pickProjectSubdirectory(initialRelDir = '') {
    if (!this._dirHandle?.isServerHandle || !this._fullPath) {
      return { ok: false, unavailable: true };
    }
    const cleanInit = normalizeRelPath(initialRelDir);
    const startDir = cleanInit ? joinFsPath(this._fullPath, cleanInit) : this._fullPath;
    const native = await pickDirectoryNative(startDir);
    if (!native.available) return { ok: false, unavailable: true };
    if (native.cancelled || !native.path) return { ok: false, cancelled: true };

    const rootNorm = String(this._fullPath).replace(/\\/g, '/').replace(/\/+$/, '');
    const pickedNorm = String(native.path).replace(/\\/g, '/').replace(/\/+$/, '');

    if (pickedNorm.toLowerCase() === rootNorm.toLowerCase()) {
      return { ok: true, relDir: '' };
    }
    if (pickedNorm.toLowerCase().startsWith((rootNorm + '/').toLowerCase())) {
      return { ok: true, relDir: pickedNorm.slice(rootNorm.length + 1) };
    }
    return {
      ok: false,
      outside: true,
      error: 'La carpeta seleccionada debe estar dentro de la carpeta del proyecto.'
    };
  }

  /** Crea los archivos .csv (en blanco), .md y .py de una nueva historia, re-escanea y la selecciona. */
  async createStoryFiles({ csvRelPath, csvContent = '', mdRelPath, mdContent, pyRelPath, pyContent }) {
    if (!this._dirHandle) {
      return { ok: false, error: 'No hay ningún proyecto conectado.' };
    }
    if (!await ensurePermission(this._dirHandle, true)) {
      return { ok: false, error: 'Sin permiso de escritura en la carpeta del proyecto.' };
    }

    const cleanCsv = normalizeRelPath(csvRelPath);
    const cleanMd = normalizeRelPath(mdRelPath);
    const cleanPy = normalizeRelPath(pyRelPath);
    if (!cleanCsv || !cleanMd || !cleanPy) {
      return { ok: false, error: 'Faltan las rutas para crear los archivos .csv, .md y .py.' };
    }

    const existingCsv = await getFileHandleByRelPath(this._dirHandle, cleanCsv);
    if (existingCsv) {
      return { ok: false, error: `Ya existe el archivo .csv: ${cleanCsv}` };
    }
    const existingMd = await getFileHandleByRelPath(this._dirHandle, cleanMd);
    if (existingMd) {
      return { ok: false, error: `Ya existe el archivo .md: ${cleanMd}` };
    }
    const existingPy = await getFileHandleByRelPath(this._dirHandle, cleanPy);
    if (existingPy) {
      return { ok: false, error: `Ya existe el archivo .py: ${cleanPy}` };
    }

    try {
      await writeNewFileByRelPath(this._dirHandle, cleanCsv, csvContent ?? '');
      await writeNewFileByRelPath(this._dirHandle, cleanMd, mdContent);
      await writeNewFileByRelPath(this._dirHandle, cleanPy, pyContent);
    } catch (e) {
      return { ok: false, error: e.message || 'No se pudieron crear los archivos.' };
    }

    const scan = await this.rescanFiles({ preserveActiveKey: '' });
    const createdStory = scan.pairs.find(
      s => normalizeRelPath(s.mdPath).toLowerCase() === cleanMd.toLowerCase()
    ) || scan.pairs[scan.pairs.length - 1] || null;

    if (createdStory) {
      this._activeStoryKey = createdStory.key;
      this._renderStoriesUI();
      this._publishState({
        activeStoryKey: createdStory.key,
        ...buildActiveRoutesPatch(createdStory)
      });
    }
    return { ok: true, story: createdStory, scan };
  }

  /** Devuelve los archivos eliminables de una historia (excluyendo los compartidos con otras). */
  getStoryDeletableFiles(story) {
    if (!story) return { toDelete: [], shared: [] };
    const toDelete = [];
    const shared = [];
    for (const ext of ['md', 'csv', 'py']) {
      const handle = story[`${ext}Handle`];
      const rawPath = story[`${ext}Path`];
      if (!handle || !rawPath) continue;
      const norm = normalizeRelPath(rawPath).toLowerCase();
      const usedElsewhere = this._stories.some(
        s => s.key !== story.key && normalizeRelPath(s[`${ext}Path`]).toLowerCase() === norm
      );
      if (usedElsewhere) shared.push({ ext, path: rawPath });
      else toDelete.push({ ext, path: rawPath });
    }
    return { toDelete, shared };
  }

  /** Elimina de disco los archivos indicados de una historia, re-escanea y actualiza la selección. */
  async deleteStoryFiles(storyKey, relPaths = []) {
    if (!this._dirHandle) {
      return { ok: false, error: 'No hay ningún proyecto conectado.' };
    }
    const idx = this._stories.findIndex(s => s.key === storyKey);
    const nextFallbackKey = idx >= 0
      ? (this._stories[idx + 1]?.key || this._stories[idx - 1]?.key || '')
      : '';

    const deleted = [];
    const failed = [];
    for (const relPath of relPaths) {
      try {
        await deleteFileByRelPath(this._dirHandle, relPath);
        deleted.push(relPath);
      } catch (e) {
        failed.push({ path: relPath, error: e.message });
      }
    }

    this._storyOverrides.delete(storyKey);
    const scan = await this.rescanFiles({ preserveActiveKey: nextFallbackKey });
    return {
      ok: failed.length === 0,
      deleted,
      failed,
      scan,
      nextStory: this.getActiveStory()
    };
  }

  /** Actualiza los metadatos e indicadores de la historia activa tras cambios externos (ej. al crear .md). */
  syncStoryMetadata(updatedStory) {
    if (!updatedStory?.key) return;
    const idx = this._stories.findIndex(s => s.key === updatedStory.key);
    if (idx >= 0) this._stories[idx] = updatedStory;
    if (updatedStory.key === this._activeStoryKey) {
      this._renderActiveStoryFiles();
    }
    this._publishState({
      pairs: [...this._stories],
      ...buildActiveRoutesPatch(this.getActiveStory())
    });
  }

  /** Resuelve y valida una ruta editada por el usuario para .csv, .md o .py de la historia activa. */
  async setStoryFilePath(ext, rawPath, { silent = false } = {}) {
    const story = this.getActiveStory();
    if (!story || !this._dirHandle || !['csv', 'md', 'py'].includes(ext)) return false;

    const normalized = this._normalizeStoryInputPath(rawPath);
    const curPath = story[`${ext}Path`] || '';
    const curStatus = story[`${ext}Status`] || 'missing';
    if (normalized === curPath && (curStatus === 'ok' || (!normalized && curStatus === 'missing'))) {
      this._renderActiveStoryFiles();
      return curStatus === 'ok';
    }

    const overrides = this._storyOverrides.get(story.key) || {};
    overrides[ext] = normalized;
    this._storyOverrides.set(story.key, overrides);

    const res = await this._applyFilePathToStory(story, ext, normalized);
    this._renderActiveStoryFiles();
    this._publishState({
      pairs: [...this._stories],
      ...buildActiveRoutesPatch(this.getActiveStory())
    });

    if (!silent) {
      if (res.status === 'invalid') {
        showToast(res.reason, 'warn');
      } else if (res.status === 'missing' && normalized) {
        showToast(`No se encontró el archivo: ${normalized}`, 'warn');
      }
      this._emit('project-story-file-change', {
        ext,
        story,
        key: story.key,
        path: story[`${ext}Path`],
        status: res.status,
        reason: res.reason,
        valid: res.status === 'ok',
        pairs: this._stories
      });
    }
    return res.status === 'ok';
  }

  /** Valida y conecta una ruta escrita o pegada (vía features/common.js). */
  async connectPath(rawValue, { silentToast = false } = {}) {
    const cleaned = cleanInputPath(rawValue);
    this._lastAttemptedInput = cleaned;

    if (!cleaned) {
      if (this._dirHandle || this._fullPath) {
        this.disconnect({ clearInput: true });
        if (!silentToast) showToast('Ruta borrada', 'ok');
      } else {
        this._renderUI();
      }
      return true;
    }

    if (cleaned === this._lastAppliedPath && this._dirHandle) {
      return true;
    }

    const res = await verifyDirectoryPath(cleaned);
    if (!res.ok) {
      if (res.serverAvailable) {
        if (!silentToast) showToast(res.error || `No se encontró la carpeta: ${cleaned}`, 'err');
        this._publishState({ status: 'missing' });
      } else {
        if (!silentToast) {
          showToast('Servidor local no disponible. Inicia la app con "python3 server.py".', 'warn');
        }
        this._publishState({ status: 'error' });
      }
      this._renderUI();
      return false;
    }

    const handle = new ServerDirHandle(res.path, res.name);
    await this._connectHandle(handle, res.path, { silentToast });
    return true;
  }

  /** Abre el selector nativo de carpetas vía server.py. */
  async selectDirectory() {
    if (this._locked || this.disabled) return false;

    const initialDir = this._fullPath || cleanInputPath(this._input.value);
    const native = await pickDirectoryNative(initialDir);
    if (!native.available) {
      showToast('Selector nativo no disponible. Inicia la app con "python3 server.py" o escribe la ruta manualmente.', 'warn');
      return false;
    }
    if (native.cancelled || !native.path) return false;

    const handle = new ServerDirHandle(native.path);
    await this._connectHandle(handle, native.path);
    return true;
  }

  /** Alterna entre editar la ruta y establecerla/guardarla en config.json. */
  async toggleLock() {
    if (this.disabled) return false;

    if (this._locked) {
      this._locked = false;
      this._publishState({ locked: false });
      this._renderUI();
      this._emit('project-lock-change', { locked: false, path: this._fullPath });
      this._input.focus();
      this._input.select();
      return true;
    }

    const inputVal = cleanInputPath(this._input.value);
    if (inputVal !== this._lastAppliedPath) {
      const ok = await this.connectPath(inputVal);
      if (!ok) return false;
    }

    if (!this._dirHandle) {
      showToast('Primero ingresa o selecciona una ruta de proyecto válida.', 'warn');
      return false;
    }

    const routeToSave = this._fullPath || this._dirHandle.name;

    const res = await updateConfigJson(cfg => ({
      ...cfg,
      RUTAS_DEFECTO: { ...(cfg.RUTAS_DEFECTO || {}), proyecto: routeToSave }
    }));

    if (!res.ok) {
      showToast(res.error || 'No se pudo guardar config.json en el servidor.', 'err');
      return false;
    }

    this._defaultRoute = routeToSave;
    this._locked = true;
    this._publishState({ locked: true });
    this._renderUI();

    this._emit('project-config-change', { config: res.config, route: routeToSave, mode: res.mode });
    this._emit('project-lock-change', { locked: true, path: routeToSave });

    showToast('🔒 Ruta establecida y guardada en config.json.', 'ok');
    return true;
  }

  /** Elimina la ruta por defecto de config.json y desconecta. */
  async clearDefaultRoute() {
    const res = await updateConfigJson(cfg => ({
      ...cfg,
      RUTAS_DEFECTO: { ...(cfg.RUTAS_DEFECTO || {}), proyecto: '' }
    }));

    if (!res.ok) {
      showToast(res.error || 'No se pudo actualizar config.json en el servidor.', 'err');
      return false;
    }

    this._defaultRoute = '';
    this._locked = false;
    this.disconnect({ clearInput: true });
    this._emit('project-config-change', { config: res.config, route: '', mode: res.mode });
    this._emit('project-lock-change', { locked: false, path: '' });
    showToast('Ruta por defecto eliminada.', 'ok');
    return true;
  }

  /**
   * Hidrata la ruta por defecto leyendo config.json (exclusivo de esta feature)
   * y conectando vía server.py. Evita ejecuciones paralelas duplicadas.
   */
  async hydrateFromConfig() {
    if (this._hydratePromise) return this._hydratePromise;
    this._hydratePromise = this._runHydrateFromConfig();
    try {
      return await this._hydratePromise;
    } finally {
      this._hydratePromise = null;
    }
  }

  async _runHydrateFromConfig() {
    this._hydrated = true;

    const cfgRes = await readConfigJson();
    const defName = extractDefaultProjectRoute(cfgRes.data);
    this._defaultRoute = defName;

    if (!defName) {
      this._renderUI();
      return { ok: true, connected: false, configLoaded: cfgRes.ok };
    }

    const verified = await verifyDirectoryPath(defName);
    if (verified.ok) {
      this._locked = true;
      await this._connectHandle(
        new ServerDirHandle(verified.path, verified.name),
        verified.path,
        { silentToast: true }
      );
      return { ok: true, connected: true, configLoaded: cfgRes.ok };
    }

    this._fullPath = defName;
    this._locked = false;
    this._lastAttemptedInput = defName;
    this._input.value = defName;
    this._publishState({
      connected: false,
      path: defName,
      name: '',
      dirHandle: null,
      isServerHandle: false,
      locked: false,
      ...buildActiveRoutesPatch(null),
      commits: [],
      gitBranch: '',
      gitCurrentBranch: '',
      gitBranches: [],
      isGitRepo: false,
      status: verified.serverAvailable ? 'missing' : 'error'
    });
    this._renderUI();
    showToast(
      verified.serverAvailable
        ? `La ruta guardada no existe: ${defName}`
        : 'Servidor local no disponible. Inicia la app con "python3 server.py".',
      'warn'
    );
    return { ok: false, connected: false, configLoaded: cfgRes.ok };
  }

  /* ── Internos ── */

  async _connectHandle(dirHandle, explicitPath, { silentToast = false } = {}) {
    const fullPath = explicitPath || dirHandle.fullPath || dirHandle.name || '';
    const changedProject = fullPath !== this._fullPath || dirHandle !== this._dirHandle;
    this._dirHandle = dirHandle;
    this._fullPath = fullPath;
    this._lastAppliedPath = fullPath;
    this._lastAttemptedInput = fullPath;
    if (changedProject) this._storyOverrides.clear();

    this._input.value = fullPath;

    const [scan, git] = await Promise.all([
      scanProjectFilesByFormat(dirHandle),
      fetchGitCommits(dirHandle, fullPath, DEFAULT_DATA_BRANCH)
    ]);
    this._csvFiles = scan.csvFiles;
    this._mdFiles = scan.mdFiles;
    this._pyFiles = scan.pyFiles;
    this._stories = scan.pairs;
    this._commits = git.commits;
    this._gitBranch = git.branch;
    this._gitCurrentBranch = git.currentBranch;
    this._gitBranches = git.branches;
    this._isGitRepo = git.isGitRepo;
    this._activeStoryKey = scan.pairs[0]?.key || '';

    const nextState = {
      connected: true,
      path: fullPath,
      name: dirHandle.name || '',
      dirHandle,
      isServerHandle: Boolean(dirHandle.isServerHandle),
      locked: this._locked,
      refreshing: false,
      status: 'connected',
      csvFiles: scan.csvFiles,
      mdFiles: scan.mdFiles,
      pyFiles: scan.pyFiles,
      pairs: scan.pairs,
      activeStoryKey: this._activeStoryKey,
      ...buildActiveRoutesPatch(this.getActiveStory()),
      commits: git.commits,
      gitBranch: git.branch,
      gitCurrentBranch: git.currentBranch,
      gitBranches: git.branches,
      isGitRepo: git.isGitRepo,
      formats: scan.formats
    };

    this._publishState(nextState);
    this._renderUI();

    if (!silentToast) showToast('Proyecto conectado: ' + fullPath, 'ok');

    this._emit('project-connect', {
      dirHandle,
      fullPath,
      name: dirHandle.name || '',
      isServerHandle: Boolean(dirHandle.isServerHandle),
      locked: this._locked,
      silent: silentToast,
      csvFiles: scan.csvFiles,
      mdFiles: scan.mdFiles,
      pyFiles: scan.pyFiles,
      pairs: scan.pairs,
      activeStoryKey: this._activeStoryKey,
      activeStory: this.getActiveStory(),
      commits: git.commits,
      gitBranch: git.branch,
      gitCurrentBranch: git.currentBranch,
      gitBranches: git.branches,
      isGitRepo: git.isGitRepo,
      formats: scan.formats
    });
  }

  _normalizeStoryInputPath(rawPath) {
    let cleaned = cleanInputPath(rawPath).replace(/\\/g, '/');
    if (!cleaned) return '';
    const rootNorm = String(this._fullPath || '').replace(/\\/g, '/').replace(/\/+$/, '');
    if (rootNorm && cleaned.toLowerCase().startsWith((rootNorm + '/').toLowerCase())) {
      cleaned = cleaned.slice(rootNorm.length + 1);
    }
    return normalizeRelPath(cleaned);
  }

  async _applyFilePathToStory(story, ext, relPath) {
    const clearSlot = (status, reason, keptPath = '') => {
      story[`${ext}Handle`] = null;
      story[`${ext}Name`] = '';
      story[`${ext}Path`] = keptPath;
      story[`${ext}Status`] = status;
      story[`${ext}Reason`] = reason;
      story[ext] = null;
      if (ext === 'py') story.pyManual = Boolean(keptPath);
      return { status, reason };
    };

    if (!relPath) {
      return clearSlot('missing', `Sin archivo .${ext}`, '');
    }

    const found = await getFileHandleByRelPath(this._dirHandle, relPath);
    if (!found) {
      return clearSlot('missing', `No encontrado: ${relPath}`, relPath);
    }

    try {
      const text = await (await found.handle.getFile()).text();
      const check = validateFileByExt(ext, text, found.relPath);
      if (!check.ok) {
        return clearSlot('invalid', check.reason, found.relPath);
      }

      const stem = found.name.replace(new RegExp(`\\.${ext}$`, 'i'), '');
      const item = {
        name: found.name,
        stem,
        path: found.relPath,
        folder: found.folder,
        handle: found.handle,
        dirHandle: found.dirHandle,
        meta: check.meta
      };

      story[`${ext}Handle`] = found.handle;
      story[`${ext}Name`] = found.name;
      story[`${ext}Path`] = found.relPath;
      story[`${ext}Status`] = 'ok';
      story[`${ext}Reason`] = check.reason;
      story[ext] = item;

      if (ext === 'csv') {
        story.dirHandle = found.dirHandle;
        story.folder = found.folder;
      } else if (ext === 'md') {
        story.mdDirHandle = found.dirHandle;
        story.mdFolder = found.folder;
        if (!story.csvHandle) {
          story.dirHandle = found.dirHandle;
          story.folder = found.folder;
        }
      } else if (ext === 'py') {
        story.pyManual = true;
      }
      return { status: 'ok', reason: check.reason };
    } catch (e) {
      return clearSlot('invalid', `No se pudo leer: ${e.message}`, found.relPath);
    }
  }

  async _applyStoredOverrides(stories) {
    if (!this._storyOverrides.size || !this._dirHandle) return;
    for (const story of stories) {
      const ov = this._storyOverrides.get(story.key);
      if (!ov) continue;
      for (const ext of ['csv', 'md', 'py']) {
        if (ext in ov) {
          await this._applyFilePathToStory(story, ext, ov[ext]);
        }
      }
    }
  }

  _getFileSelectorOptions(ext, currentPath = '') {
    const pool = ext === 'csv' ? this._csvFiles : ext === 'md' ? this._mdFiles : this._pyFiles;
    const seen = new Set();
    const fileOpts = [];

    for (const item of pool) {
      if (!item?.path || seen.has(item.path)) continue;
      seen.add(item.path);
      fileOpts.push({
        value: item.path,
        label: item.path,
        title: item.path
      });
    }

    if (currentPath && !seen.has(currentPath)) {
      fileOpts.unshift({
        value: currentPath,
        label: currentPath,
        title: currentPath
      });
    }

    if (!fileOpts.length) return [];
    return [
      { value: '', label: `— Sin archivo .${ext} —`, title: `Sin archivo .${ext}` },
      ...fileOpts
    ];
  }

  /**
   * Salud global de cada historia (key → 0-100, o null si no tiene tests evaluables),
   * que calcula la consola pytest y llega por la interacción `runner:storyHealth->projectRoute`.
   */
  setStoryHealth(map = {}) {
    this._storyHealth = map && typeof map === 'object' ? map : {};
    this._syncStorySelector();
  }

  /** Puntos de salud de una historia para su opción del selector (<qa-score>). */
  _storyHealthScore(key) {
    const health = this._storyHealth?.[key];
    if (health === undefined) {
      return { value: null, label: '…', title: 'Calculando la salud global de la historia...' };
    }
    return {
      value: health,
      title: health == null
        ? 'Salud global: sin tests evaluables'
        : `Salud global de la historia: ${health}/100 (sin tests omitidos ni excluidos por etiqueta)`
    };
  }

  _syncStorySelector() {
    if (!this._storySelector) return;
    const options = this._stories.map(s => ({
      value: s.key,
      label: s.label,
      title: s.label,
      deletable: this.getStoryDeletableFiles(s).toDelete.length > 0,
      score: this._storyHealthScore(s.key)
    }));
    this._storySelector.setState({
      options,
      value: this._activeStoryKey,
      allowAdd: true,
      disabled: this.disabled || !this._dirHandle
    });
  }

  _handleStoryChange(nextKey) {
    if (!nextKey || nextKey === this._activeStoryKey) return;
    this._activeStoryKey = nextKey;
    this._renderActiveStoryFiles();
    this._publishState({
      activeStoryKey: nextKey,
      ...buildActiveRoutesPatch(this.getActiveStory())
    });
    this._emit('project-story-change', {
      key: nextKey,
      story: this.getActiveStory(),
      pairs: this._stories
    });
  }

  _handleStoryDeleteRequest() {
    const story = this.getActiveStory();
    if (!story || this.disabled || !this._dirHandle) return;
    const { toDelete, shared } = this.getStoryDeletableFiles(story);
    if (!toDelete.length) return;
    this._emit('project-story-delete-request', {
      key: story.key,
      story,
      toDelete,
      shared
    });
  }

  _renderActiveStoryFiles() {
    const story = this.getActiveStory();
    const disabled = this.disabled || !this._dirHandle || !story;

    for (const ext of ['csv', 'md', 'py']) {
      const sel = this._fileSelectors[ext];
      const ind = this._fileInds[ext];
      if (!sel || !ind) continue;

      const pathVal = story ? (story[`${ext}Path`] || '') : '';
      const status = story ? (story[`${ext}Status`] || 'missing') : 'missing';
      const reason = story ? (story[`${ext}Reason`] || `Sin archivo .${ext}`) : `Sin archivo .${ext}`;
      const options = story ? this._getFileSelectorOptions(ext, pathVal) : [];

      sel.setState({
        options,
        value: pathVal,
        disabled
      });

      ind.title = reason;
      if (status === 'ok') {
        ind.tone = 'ok';
        ind.textContent = '✔ Válido';
      } else if (status === 'invalid') {
        ind.tone = 'warn';
        ind.textContent = '⚠ Inválido';
      } else {
        ind.tone = 'danger';
        ind.textContent = pathVal ? '✕ No existe' : '✕ Sin archivo';
      }
    }
    this._syncStorySelector();
  }

  _renderStoriesUI() {
    const show = Boolean(this._dirHandle);
    this._storyBar.classList.toggle('hidden', !show);
    if (!show) return;

    if (!this._stories.length) {
      this._activeStoryKey = '';
    } else if (!this._stories.some(s => s.key === this._activeStoryKey)) {
      this._activeStoryKey = this._stories[0]?.key || '';
    }

    this._renderActiveStoryFiles();
  }

  _publishState(patch) {
    setFeatureState(FEATURE_NAME, patch, { source: TAG_NAME });
  }

  _emit(name, detail = {}) {
    this.dispatchEvent(new CustomEvent(name, { bubbles: true, composed: true, detail }));
  }

  _syncTheme() {
    const t = this.theme;
    this._styles.setTheme(t);
    this._btnCopyCommit.theme = t;
    this._btnSelect.theme = t;
    this._btnRefresh.theme = t;
    this._btnToggleLock.theme = t;
    if (this._storySelector) this._storySelector.theme = t;
    for (const sel of Object.values(this._fileSelectors)) {
      if (sel) sel.theme = t;
    }
    for (const ind of Object.values(this._fileInds)) {
      if (ind) ind.theme = t;
    }
  }

  _syncPlaceholder() {
    const ph = this.getAttribute('placeholder');
    this._input.placeholder = ph || 'Ingresa, pega o selecciona la ruta de la carpeta del proyecto...';
  }

  _syncShowRefresh() {
    this._btnRefresh.setVisible(this.showRefresh);
  }

  _renderUI() {
    const connected = Boolean(this._dirHandle);
    const locked = Boolean(this._locked);
    const disabled = this.disabled;

    this._box.classList.toggle('connected', connected);

    if (this.shadowRoot.activeElement !== this._input) {
      const displayPath = this._fullPath || this._dirHandle?.name || '';
      if (displayPath || !connected) {
        this._input.value = displayPath;
      }
    }

    this._pathBar.classList.toggle('locked', locked);
    this._input.readOnly = locked || disabled;
    this._input.disabled = disabled;
    this._input.setAttribute('aria-readonly', String(locked));

    this._btnSelect.disabled = locked || disabled;

    this._btnRefresh.disabled = !connected || this._refreshing || disabled;
    this._btnRefresh.textContent = this._refreshing ? '⏳ Actualizando...' : '🔄 Actualizar datos';

    const hasCandidate = connected || Boolean(this._input.value.trim());
    this._btnToggleLock.disabled = disabled || (!locked && !hasCandidate);
    this._btnToggleLock.textContent = locked ? '🔓 Editar Ruta' : '🔒 Establecer Ruta';
    this._btnToggleLock.variant = locked ? 'default' : 'primary';
    this._btnToggleLock.title = locked
      ? 'Desbloquear para editar o seleccionar otra ruta'
      : 'Establecer ruta por defecto y bloquear edición';

    this._renderGitMeta();
    this._renderStoriesUI();
  }

  _renderGitMeta() {
    if (!this._gitMeta) return;
    const show = Boolean(this._dirHandle && (this._isGitRepo || this._commits.length));
    this._gitMeta.classList.toggle('hidden', !show);
    if (!show) return;

    const count = this._commits.length;
    const branch = this._gitBranch || '';
    const curBranch = this._gitCurrentBranch || '';
    const last = count ? this._commits[count - 1] : null;
    const fullHash = last?.hash || '';
    const shortHash = last ? (last.shortHash || fullHash.slice(0, 7)) : '—';
    const fecha = last?.fecha ? last.fecha.slice(0, 10) : '';

    this._gitCount.textContent = String(count);
    const unit = count === 1 ? 'commit' : 'commits';
    this._gitCountLbl.textContent = branch ? `${unit} (${branch})` : unit;
    const localNote = curBranch && curBranch !== branch ? ` · Worktree local: ${curBranch}` : '';
    this._gitCountSeg.title = branch
      ? `${count} ${unit} en rama ${branch}${localNote}`
      : `${count} ${unit}`;

    this._gitLastHash.textContent = shortHash;
    const commitTitleParts = [branch ? `[${branch}]` : '', fullHash, fecha, last?.asunto].filter(Boolean);
    this._gitCommitSeg.title = commitTitleParts.join(' · ') || 'Sin commits';

    this._btnCopyCommit.dataset.hash = fullHash;
    this._btnCopyCommit.disabled = !fullHash || this.disabled;
    this._btnCopyCommit.title = fullHash
      ? `Copiar hash completo del último commit (${fullHash})`
      : 'Sin último commit para copiar';
  }

  _bindEvents() {
    this._btnCopyCommit.addEventListener('click', () => {
      const hash = this._btnCopyCommit.dataset.hash || '';
      if (!hash) return;
      copiarAlPortapapeles(hash, `Commit ${hash.slice(0, 7)} copiado`);
    });

    this._btnSelect.addEventListener('mousedown', () => { this._skipNextBlur = true; });
    this._btnToggleLock.addEventListener('mousedown', () => { this._skipNextBlur = true; });

    this._input.addEventListener('input', () => {
      if (this._locked || this.disabled) return;
      this._renderUI();
    });

    this._input.addEventListener('keydown', async e => {
      if (this._locked || this.disabled) return;
      if (e.key === 'Enter') {
        e.preventDefault();
        this._skipNextBlur = true;
        await this.connectPath(this._input.value);
        this._input.blur();
        this._skipNextBlur = false;
      }
    });

    this._input.addEventListener('blur', async () => {
      if (this._skipNextBlur) {
        this._skipNextBlur = false;
        return;
      }
      if (this._locked || this.disabled) return;
      const val = cleanInputPath(this._input.value);
      if (val === this._lastAppliedPath || val === this._lastAttemptedInput) return;
      await this.connectPath(val);
    });

    this._btnSelect.addEventListener('click', () => {
      this._skipNextBlur = false;
      this.selectDirectory();
    });

    this._btnToggleLock.addEventListener('click', () => {
      this._skipNextBlur = false;
      this.toggleLock();
    });

    this._btnRefresh.addEventListener('click', () => {
      if (!this._dirHandle || this._refreshing || this.disabled) return;
      this._emit('project-refresh', {
        dirHandle: this._dirHandle,
        fullPath: this._fullPath
      });
    });
  }
}

if (!customElements.get(TAG_NAME)) {
  customElements.define(TAG_NAME, QaProjectRoute);
}

/** Estado global actual de la feature de ruta del proyecto. */
export function getProjectRouteState() {
  return getFeatureState(FEATURE_NAME);
}

/** Devuelve la ruta del proyecto actualmente conectada (o '' si no hay proyecto). */
export function getProjectPath({ fsOnly = false } = {}) {
  const st = getFeatureState(FEATURE_NAME);
  if (!st?.connected || !st?.dirHandle) return '';
  if (fsOnly && !st.isServerHandle) return '';
  return String(st.path || '').trim();
}

/** Devuelve el handle de directorio del proyecto actualmente conectado (o null). */
export function getProjectDirHandle() {
  const st = getFeatureState(FEATURE_NAME);
  return st?.connected && st?.dirHandle ? st.dirHandle : null;
}

/** Devuelve la lista de archivos .csv válidos detectados por formato. */
export function getProjectCsvFiles() {
  const st = getFeatureState(FEATURE_NAME);
  return st?.connected && Array.isArray(st.csvFiles) ? st.csvFiles : [];
}

/** Devuelve la lista de archivos .md válidos detectados por formato. */
export function getProjectMdFiles() {
  const st = getFeatureState(FEATURE_NAME);
  return st?.connected && Array.isArray(st.mdFiles) ? st.mdFiles : [];
}

/** Devuelve la lista de archivos .py de test válidos detectados por formato. */
export function getProjectPyFiles() {
  const st = getFeatureState(FEATURE_NAME);
  return st?.connected && Array.isArray(st.pyFiles) ? st.pyFiles : [];
}

/** Devuelve las historias detectadas con sus rutas (.csv, .md, .py). */
export function getProjectPairs() {
  const st = getFeatureState(FEATURE_NAME);
  return st?.connected && Array.isArray(st.pairs) ? st.pairs : [];
}

/** Devuelve la ruta `.csv` activa de la historia seleccionada. */
export function getProjectActiveCsv() {
  const st = getFeatureState(FEATURE_NAME);
  return st?.connected ? (st.activeCsvRoute || null) : null;
}

/** Devuelve la ruta `.md` activa de la historia seleccionada. */
export function getProjectActiveMd() {
  const st = getFeatureState(FEATURE_NAME);
  return st?.connected ? (st.activeMdRoute || null) : null;
}

/** Devuelve la ruta `.py` activa de la historia seleccionada. */
export function getProjectActivePy() {
  const st = getFeatureState(FEATURE_NAME);
  return st?.connected ? (st.activePyRoute || null) : null;
}

/** Devuelve la lista cronológica de commits `.git` del proyecto conectado. */
export function getProjectCommits() {
  const st = getFeatureState(FEATURE_NAME);
  return st?.connected && Array.isArray(st.commits) ? st.commits : [];
}

/** Devuelve la rama git de datos/commits usada para el proyecto conectado (main por defecto). */
export function getProjectGitBranch() {
  const st = getFeatureState(FEATURE_NAME);
  return st?.connected ? String(st.gitBranch || '').trim() : '';
}

/** Devuelve la rama git local actual del worktree conectado. */
export function getProjectGitCurrentBranch() {
  const st = getFeatureState(FEATURE_NAME);
  return st?.connected ? String(st.gitCurrentBranch || '').trim() : '';
}

/** Devuelve la lista de ramas locales del proyecto conectado. */
export function getProjectGitBranches() {
  const st = getFeatureState(FEATURE_NAME);
  return st?.connected && Array.isArray(st.gitBranches) ? st.gitBranches : [];
}

/** Recarga la lista de commits `.git` del proyecto conectado (opcionalmente para otra rama). */
export function reloadProjectCommits(branch = '') {
  return activeController ? activeController.loadGitCommits(branch) : Promise.resolve(null);
}

/** Devuelve los formatos esperados y plantillas de restauración (.csv, .md y .py). */
export function getProjectFormats() {
  return PROJECT_FORMATS;
}

/** Sincroniza los indicadores de la historia activa en <qa-project-route> tras cambios externos. */
export function syncActiveProjectStory(story) {
  activeController?.syncStoryMetadata(story);
}

/**
 * Punto único para obtener la ruta del proyecto consultando config.json
 * (exclusivamente desde esta feature) si aún no se ha hidratado.
 */
export async function resolveProjectRoute() {
  if (activeController) {
    return activeController.resolveRoute();
  }
  const cur = getFeatureState(FEATURE_NAME);
  if (cur?.connected && cur?.dirHandle) return cur;

  const cfgRes = await readConfigJson();
  const defRoute = extractDefaultProjectRoute(cfgRes.data);
  if (!defRoute) return cur;

  const verified = await verifyDirectoryPath(defRoute);
  if (!verified.ok) {
    return setFeatureState(FEATURE_NAME, {
      connected: false,
      path: defRoute,
      name: '',
      dirHandle: null,
      isServerHandle: false,
      csvFiles: [],
      mdFiles: [],
      pyFiles: [],
      pairs: [],
      activeStoryKey: '',
      ...buildActiveRoutesPatch(null),
      commits: [],
      gitBranch: '',
      gitCurrentBranch: '',
      gitBranches: [],
      isGitRepo: false,
      formats: PROJECT_FORMATS,
      status: verified.serverAvailable ? 'missing' : 'error'
    });
  }

  const dirHandle = new ServerDirHandle(verified.path, verified.name);
  const [scan, git] = await Promise.all([
    scanProjectFilesByFormat(dirHandle),
    fetchGitCommits(dirHandle, verified.path, DEFAULT_DATA_BRANCH)
  ]);
  return setFeatureState(FEATURE_NAME, {
    connected: true,
    path: verified.path,
    name: verified.name || dirHandle.name,
    dirHandle,
    isServerHandle: true,
    locked: true,
    refreshing: false,
    status: 'connected',
    csvFiles: scan.csvFiles,
    mdFiles: scan.mdFiles,
    pyFiles: scan.pyFiles,
    pairs: scan.pairs,
    activeStoryKey: scan.pairs[0]?.key || '',
    ...buildActiveRoutesPatch(scan.pairs[0] || null),
    commits: git.commits,
    gitBranch: git.branch,
    gitCurrentBranch: git.currentBranch,
    gitBranches: git.branches,
    isGitRepo: git.isGitRepo,
    formats: scan.formats
  });
}

// Fábrica createProjectRoute simplificada
export function createProjectRoute(target = null, {
  theme,
  placeholder,
  showRefresh,
  flat,
  disabled,
  onConnect = null,
  onDisconnect = null,
  onRefresh = null,
  onLockChange = null,
  onConfigChange = null,
  onStoryChange = null,
  onStoryFileChange = null,
  onStoryCreateRequest = null,
  onStoryDeleteRequest = null
} = {}) {
  const el = setupFactory(target, TAG_NAME, {
    'project-connect': onConnect ? e => onConnect(e.detail) : null,
    'project-disconnect': onDisconnect ? e => onDisconnect(e.detail) : null,
    'project-refresh': onRefresh ? e => onRefresh(e.detail) : null,
    'project-lock-change': onLockChange ? e => onLockChange(e.detail) : null,
    'project-config-change': onConfigChange ? e => onConfigChange(e.detail) : null,
    'project-story-change': onStoryChange ? e => onStoryChange(e.detail) : null,
    'project-story-file-change': onStoryFileChange ? e => onStoryFileChange(e.detail) : null,
    'project-story-create-request': onStoryCreateRequest ? e => onStoryCreateRequest(e.detail) : null,
    'project-story-delete-request': onStoryDeleteRequest ? e => onStoryDeleteRequest(e.detail) : null
  }, controllers);
  if (!el) return null;

  if (theme !== undefined) el.theme = theme;
  if (placeholder !== undefined) el.setAttribute('placeholder', String(placeholder));
  if (showRefresh !== undefined) el.showRefresh = Boolean(showRefresh);
  if (flat !== undefined) el.flat = Boolean(flat);
  if (disabled !== undefined) el.disabled = Boolean(disabled);
  return el;
}
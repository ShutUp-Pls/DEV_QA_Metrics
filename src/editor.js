// src/editor.js — lógica de dominio de los editores de código (.py) y documentación (.md):
// resolución de archivos, localización de funciones/casos, guardianes de integridad y guardado.
//
// CAPA: aplicación (src/). No conoce las pantallas ni manipula el DOM interno del editor:
// toda la interfaz vive en el componente autónomo <qa-editor>, consumido vía js/app.js.
//
//   src/editor.js ──► src/{core,domain}.js, js/app.js

import {
  state, SKIP_DIRS, escapeRegExp, ensurePermission, normalizeRelPath
} from './core.js';
import {
  mdInfoDe, buildDefaultPyTestBlock, getCandidatePaths, getCandidateFuncNames,
  setTestResolvedPath, asegurarIntegridadMd, parseMd, aplicarAlcanceMetricas
} from './domain.js';
import { createEditor, showToast, descargarBlob } from '../components/index.js';

let loadSeq = 0;
let codeEdCtrl = null;
let mdEdCtrl = null;

/**
 * Conecta ambos <qa-editor> (#codeEditor y #paneMdEditor) y registra sus callbacks de dominio.
 * @param {object} [opts]
 * @param {() => void} [opts.onBeforeMdModeChange]
 * @param {() => void} [opts.onMdInput]
 * @param {() => void} [opts.onMdBlur]
 * @param {() => Promise<void>|void} [opts.onMdSave]
 */
export function initEditors({
  onBeforeMdModeChange = null,
  onMdInput = null,
  onMdBlur = null,
  onMdSave = null
} = {}) {
  codeEdCtrl = createEditor('codeEditor', {
    theme: 'dark',
    searchPlaceholder: 'Buscar en el código...',
    emptyText: 'Selecciona la carpeta raíz del proyecto en el panel superior para ubicar automáticamente la función de cada test.',
    emptyStatus: 'Sin archivo',
    mode: state.editor.mode,
    modeAriaLabel: 'Modo de vista del editor de código',
    modeOptions: [
      { value: 'full', label: 'Archivo' },
      { value: 'func', label: 'Solo test', title: 'Editar únicamente el bloque de este test' }
    ],
    modeDisabled: { full: true, func: true },
    onInput: value => syncCodeValueToFile(value),
    onSave: () => guardarCodigoActual(),
    onModeChange: nextMode => {
      state.editor.mode = nextMode;
      renderEditorForCurrentTest();
      if (nextMode === 'full' && state.editor.range) irALaFuncionDelTest(false);
    },
    onSearchMiss: q => showToast(`Sin coincidencias para "${q}"`, 'warn')
  });

  mdEdCtrl = createEditor('paneMdEditor', {
    theme: 'dark',
    flat: true,
    searchPlaceholder: 'Buscar en el .md...',
    emptyText: 'Carga un proyecto con un par x-us-yy para editar su documentación .md.',
    emptyStatus: 'Sin archivo .md',
    mode: state.mdEditor.mode,
    modeAriaLabel: 'Modo de vista del editor Markdown',
    modeOptions: [
      { value: 'full', label: 'Archivo' },
      { value: 'func', label: 'Solo test', title: 'Editar únicamente el bloque de este test en el .md' }
    ],
    modeDisabled: { full: true, func: true },
    onInput: value => {
      syncMdValueToState(value);
      onMdInput?.();
    },
    onBlur: () => onMdBlur?.(),
    onSave: () => {
      if (state.md.dirty || state.md.raw !== state.md.savedRaw) {
        onMdSave?.();
      }
    },
    onModeChange: nextMode => {
      onBeforeMdModeChange?.();
      state.mdEditor.mode = nextMode;
      renderMdEditorForCurrentTest({ jump: nextMode === 'full' });
    },
    onSearchMiss: q => showToast(`Sin coincidencias para "${q}"`, 'warn')
  });
}

/** Captura el scroll vertical actual de ambos editores (para recargas sin reiniciar UI). */
export function getEditorsScroll() {
  return {
    code: codeEdCtrl?.getScrollTop() || 0,
    md: mdEdCtrl?.getScrollTop() || 0
  };
}

/** Restaura el scroll vertical de ambos editores. */
export function restoreEditorsScroll({ code = 0, md = 0 } = {}) {
  codeEdCtrl?.setScrollTop(code);
  mdEdCtrl?.setScrollTop(md);
}

/* ══════════════════════════════════════════════════════════════════════
 * 1 · Resolución de archivos en la carpeta del proyecto
 * ══════════════════════════════════════════════════════════════════════ */

/** Resuelve una ruta relativa dentro de la carpeta raíz del proyecto. */
export async function getFileHandleByPath(rootDirHandle, relPath) {
  if (!rootDirHandle || !relPath) return null;
  const clean = String(relPath).replace(/\\/g, '/').replace(/^\/+|^\.\//g, '').trim();
  if (!clean) return null;

  const trySegments = async (parts) => {
    let dir = rootDirHandle;
    for (let i = 0; i < parts.length - 1; i++) {
      dir = await dir.getDirectoryHandle(parts[i]);
    }
    return await dir.getFileHandle(parts[parts.length - 1]);
  };

  const parts = clean.split('/').filter(Boolean);
  if (!parts.length) return null;

  try {
    return await trySegments(parts);
  } catch (_) {
    if (parts.length > 1 && parts[0].toLowerCase() === rootDirHandle.name.toLowerCase()) {
      try { return await trySegments(parts.slice(1)); } catch (_) {}
    }
    return null;
  }
}

/** Busca el archivo por nombre o, si no aparece, por la función Python que lo contiene. */
async function findFileByNameOrFunc(rootDirHandle, targetFileNames, funcNames, maxDepth = 5) {
  const wantedFiles = new Set(targetFileNames.map(n => n.toLowerCase()));
  const pyMatches = [];

  async function walk(dirHandle, prefix, depth) {
    if (depth > maxDepth) return null;
    try {
      for await (const [name, handle] of dirHandle.entries()) {
        const rel = prefix ? `${prefix}/${name}` : name;
        if (handle.kind === 'file') {
          if (wantedFiles.has(name.toLowerCase())) {
            return { handle, path: rel, name };
          }
          if (name.endsWith('.py') && /^test_|_test\.py$/i.test(name)) {
            pyMatches.push({ handle, path: rel, name });
          }
        } else if (handle.kind === 'directory' && !SKIP_DIRS.has(name) && !name.startsWith('.')) {
          const found = await walk(handle, rel, depth + 1);
          if (found) return found;
        }
      }
    } catch (_) { /* ignorar directorios sin acceso */ }
    return null;
  }

  const byName = await walk(rootDirHandle, '', 0);
  if (byName) return byName;

  if (funcNames.length) {
    const patterns = funcNames.map(fn => new RegExp(`^\\s*(?:async\\s+)?def\\s+${escapeRegExp(fn)}\\s*\\(`, 'm'));
    for (const item of pyMatches) {
      try {
        const text = await (await item.handle.getFile()).text();
        if (patterns.some(re => re.test(text))) return item;
      } catch (_) {}
    }
  }
  return null;
}

/* ══════════════════════════════════════════════════════════════════════
 * 3 · Localizador de función Python (incluye decoradores @... y multilínea)
 * ══════════════════════════════════════════════════════════════════════ */

function indentLen(line) {
  const m = line.match(/^[ \t]*/);
  return m ? m[0].replace(/\t/g, '    ').length : 0;
}

/**
 * Actualiza el estado léxico de Python al recorrer una línea física:
 * cadenas triple-comilla, cadenas con continuación '\', paréntesis/corchetes/llaves
 * y continuación explícita de línea, ignorando comentarios fuera de cadenas.
 */
function scanPythonLine(line, st) {
  let { tripleQuote, singleQuote, bracketDepth } = st;
  let i = 0;
  const n = line.length;
  let endedWithComment = false;

  while (i < n) {
    const ch = line[i];

    if (tripleQuote) {
      if (ch === '\\') { i += 2; continue; }
      if (line.startsWith(tripleQuote, i)) {
        tripleQuote = null;
        i += 3;
        continue;
      }
      i++;
      continue;
    }

    if (singleQuote) {
      if (ch === '\\') { i += 2; continue; }
      if (ch === singleQuote) singleQuote = null;
      i++;
      continue;
    }

    if (ch === '#') {
      endedWithComment = true;
      break;
    }
    if (ch === '"' || ch === "'") {
      const tri = ch + ch + ch;
      if (line.startsWith(tri, i)) {
        tripleQuote = tri;
        i += 3;
      } else {
        singleQuote = ch;
        i++;
      }
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') {
      bracketDepth++;
    } else if (ch === ')' || ch === ']' || ch === '}') {
      if (bracketDepth > 0) bracketDepth--;
    }
    i++;
  }

  let lineContinuation = false;
  if (!tripleQuote && !endedWithComment) {
    const trimmedRight = line.replace(/[ \t]+$/, '');
    let bs = 0;
    for (let j = trimmedRight.length - 1; j >= 0 && trimmedRight[j] === '\\'; j--) bs++;
    lineContinuation = bs % 2 === 1;
  }

  if (!lineContinuation) singleQuote = null;

  return { tripleQuote, singleQuote, bracketDepth, lineContinuation };
}

function locatePythonTest(content, funcNames) {
  if (!content || !funcNames?.length) return null;
  const lines = content.split('\n');

  let defLine = -1;
  let matchedName = '';

  for (const fn of funcNames) {
    const re = new RegExp(`^[ \\t]*(?:async\\s+)?def\\s+${escapeRegExp(fn)}\\s*\\(`);
    const idx = lines.findIndex(l => re.test(l));
    if (idx >= 0) { defLine = idx; matchedName = fn; break; }
  }

  if (defLine < 0) {
    const idMatch = funcNames.join(' ').match(/(ac\d+_\d+[a-z]?)(?=_|$|\s)/i);
    if (idMatch) {
      const re = new RegExp(`^[ \\t]*(?:async\\s+)?def\\s+(test_[^(\\s]*${escapeRegExp(idMatch[1])}[^(\\s]*)\\s*\\(`, 'i');
      const idx = lines.findIndex(l => re.test(l));
      if (idx >= 0) {
        defLine = idx;
        matchedName = lines[idx].match(re)[1];
      }
    }
  }

  if (defLine < 0) return null;

  const baseIndent = indentLen(lines[defLine]);

  // Hacia atrás: incluir decoradores de una o varias líneas
  let startLine = defLine;
  let i = defLine - 1;
  while (i >= 0) {
    const t = lines[i].trim();
    if (!t) break;
    const ind = indentLen(lines[i]);
    if (t.startsWith('@') && ind === baseIndent) {
      startLine = i;
      i--;
    } else if (ind > baseIndent || (ind === baseIndent && t.startsWith(')'))) {
      let j = i - 1;
      while (j >= 0 && lines[j].trim() && (indentLen(lines[j]) > baseIndent || lines[j].trim().startsWith(')'))) j--;
      if (j >= 0 && lines[j].trim().startsWith('@') && indentLen(lines[j]) === baseIndent) {
        startLine = j;
        i = j - 1;
      } else {
        break;
      }
    } else {
      break;
    }
  }

  // Hacia adelante: respetar estado léxico multilínea antes de cortar por indentación
  let endLine = defLine;
  let lex = scanPythonLine(lines[defLine], {
    tripleQuote: null,
    singleQuote: null,
    bracketDepth: 0,
    lineContinuation: false
  });

  for (let k = defLine + 1; k < lines.length; k++) {
    const line = lines[k];
    const t = line.trim();
    const inContinuation = Boolean(
      lex.tripleQuote || lex.singleQuote || lex.bracketDepth > 0 || lex.lineContinuation
    );

    if (inContinuation) {
      if (t) endLine = k;
      lex = scanPythonLine(line, lex);
      continue;
    }

    if (!t) continue;

    const ind = indentLen(line);
    if (ind <= baseIndent && !t.startsWith('#')) break;
    if (ind <= baseIndent && t.startsWith('#')) {
      let nextCode = k + 1;
      while (nextCode < lines.length && (!lines[nextCode].trim() || lines[nextCode].trim().startsWith('#'))) nextCode++;
      if (nextCode >= lines.length || indentLen(lines[nextCode]) <= baseIndent) break;
    }

    endLine = k;
    lex = scanPythonLine(line, lex);
  }

  return { startLine, defLine, endLine, name: matchedName };
}

/* ══════════════════════════════════════════════════════════════════════
 * 4 · Carga automática del archivo para el test seleccionado
 * ══════════════════════════════════════════════════════════════════════ */

export async function autoLoadCodeForCurrentTest(forceReload = false, { preserveView = false } = {}) {
  const mySeq = ++loadSeq;
  const t = state.report.data?.tests?.[state.ui.testIdx];
  if (!t) {
    state.editor.activeKey = null;
    state.editor.range = null;
    state.editor.resolution = { ok: false, reason: 'No hay ningún test seleccionado.' };
    return renderEditorForCurrentTest();
  }

  if (!state.project.dirHandle) {
    state.editor.activeKey = null;
    state.editor.range = null;
    state.editor.resolution = {
      ok: false,
      reason: 'Selecciona la carpeta raíz del proyecto en el panel superior para ubicar automáticamente la función de cada test.'
    };
    return renderEditorForCurrentTest();
  }

  const candidates = getCandidatePaths(t);
  const funcNames = getCandidateFuncNames(t);

  const loadFileObj = async (item) => {
    const key = item.path;
    let fileObj = state.editor.files.get(key);
    if (!fileObj || (forceReload && fileObj.content === fileObj.savedContent)) {
      const text = (await (await item.handle.getFile()).text()).replace(/\r\n/g, '\n');
      if (mySeq !== loadSeq) return { stale: true };
      fileObj = { key, path: item.path, name: item.name, handle: item.handle, content: text, savedContent: text };
      state.editor.files.set(key, fileObj);
    } else {
      fileObj.handle = item.handle;
    }
    return { stale: false, fileObj, range: locatePythonTest(fileObj.content, funcNames) };
  };

  let chosen = null;
  let fallbackExisting = null;
  let readError = null;

  for (const cand of candidates) {
    const handle = await getFileHandleByPath(state.project.dirHandle, cand);
    if (mySeq !== loadSeq) return;
    if (!handle) continue;
    try {
      const loaded = await loadFileObj({ handle, path: cand, name: handle.name });
      if (loaded.stale) return;
      if (loaded.range) { chosen = loaded; break; }
      if (!fallbackExisting) fallbackExisting = loaded;
    } catch (e) {
      if (mySeq !== loadSeq) return;
      if (!readError) readError = { path: cand, message: e.message };
    }
  }

  if (!chosen) {
    const baseNames = fallbackExisting
      ? []
      : [...new Set(candidates.map(p => p.split('/').pop()).filter(Boolean))];
    const found = await findFileByNameOrFunc(state.project.dirHandle, baseNames, funcNames);
    if (mySeq !== loadSeq) return;
    if (found) {
      try {
        const loaded = await loadFileObj(found);
        if (loaded.stale) return;
        if (loaded.range || !fallbackExisting) chosen = loaded;
      } catch (e) {
        if (mySeq !== loadSeq) return;
        if (!readError) readError = { path: found.path, message: e.message };
      }
    }
  }

  const finalChoice = chosen || fallbackExisting;
  if (!finalChoice) {
    state.editor.activeKey = null;
    state.editor.range = null;
    const hint = readError
      ? `No se pudo leer ${readError.path}: ${readError.message}`
      : candidates.length
        ? `No se encontró el archivo del test en el proyecto. Rutas probadas: ${candidates.join(', ')}`
        : 'No se encontró una ruta de implementación ni en el .md ni en el CSV.';
    state.editor.resolution = { ok: false, reason: hint };
    return renderEditorForCurrentTest();
  }

  state.editor.activeKey = finalChoice.fileObj.key;
  state.editor.range = finalChoice.range;
  state.editor.resolution = { ok: true, path: finalChoice.fileObj.path };

  setTestResolvedPath(t, finalChoice.fileObj.path);

  renderEditorForCurrentTest();
  if (!preserveView && state.editor.range) irALaFuncionDelTest(false);
}

/* ══════════════════════════════════════════════════════════════════════
 * 5 · Sincronización con el componente <qa-editor> de código (.py)
 * ══════════════════════════════════════════════════════════════════════ */

function getActiveFile() {
  return state.editor.activeKey ? state.editor.files.get(state.editor.activeKey) || null : null;
}

function getDisplaySlice(f) {
  const range = state.editor.range;
  if (state.editor.mode === 'func' && range) {
    const lines = f.content.split('\n');
    const start = Math.max(0, Math.min(range.startLine, lines.length - 1));
    const end = Math.max(start, Math.min(range.endLine, lines.length - 1));
    return {
      text: lines.slice(start, end + 1).join('\n'),
      offset: start
    };
  }
  return { text: f.content, offset: 0 };
}

function buildCodeMetaState(f) {
  const hasFile = Boolean(f);
  const dirty = Boolean(f && f.content !== f.savedContent);
  const r = state.editor.range;
  const hasRange = Boolean(r);
  const effectiveMode = (hasFile && hasRange && state.editor.mode === 'func') ? 'func' : 'full';

  return {
    hasDocument: hasFile,
    dirty,
    fileTitle: hasFile ? `${f.path}${dirty ? ' *' : ''}` : 'Sin archivo cargado',
    mode: effectiveMode,
    modeDisabled: { full: !hasFile, func: !hasFile || !hasRange },
    highlightRange: r,
    rangeBadge: hasFile && hasRange
      ? { found: true, text: `Líneas ${r.startLine + 1}–${r.endLine + 1} · def ${r.name}` }
      : { found: false, text: hasFile ? 'Test no ubicado en este archivo' : 'Test no ubicado' }
  };
}

export function renderEditorForCurrentTest() {
  if (!codeEdCtrl) return;
  const f = getActiveFile();

  if (!f) {
    state.editor.offset = 0;
    codeEdCtrl.setState({
      ...buildCodeMetaState(null),
      emptyText: state.editor.resolution?.reason ||
        'Selecciona la carpeta raíz del proyecto en el panel superior para ubicar automáticamente la función de cada test.'
    });
    return;
  }

  const slice = getDisplaySlice(f);
  state.editor.offset = slice.offset;
  codeEdCtrl.setState({
    ...buildCodeMetaState(f),
    value: slice.text,
    lineOffset: slice.offset
  });
}

function syncCodeValueToFile(rawValue) {
  const f = getActiveFile();
  if (!f || !codeEdCtrl) return;
  const text = String(rawValue ?? '').replace(/\r\n/g, '\n');

  if (state.editor.mode === 'func' && state.editor.range) {
    const r = state.editor.range;
    const allLines = f.content.split('\n');
    const newLines = text.split('\n');
    const oldCount = r.endLine - r.startLine + 1;
    allLines.splice(r.startLine, oldCount, ...newLines);
    f.content = allLines.join('\n');
    r.endLine = r.startLine + newLines.length - 1;
    const relDef = newLines.findIndex(l => /^\s*(?:async\s+)?def\s+/.test(l));
    if (relDef >= 0) r.defLine = r.startLine + relDef;
    state.editor.offset = r.startLine;
  } else {
    f.content = text;
    const t = state.report.data?.tests?.[state.ui.testIdx];
    if (t) state.editor.range = locatePythonTest(f.content, getCandidateFuncNames(t));
    state.editor.offset = 0;
  }

  codeEdCtrl.setState({
    ...buildCodeMetaState(f),
    lineOffset: state.editor.offset
  });
}

export function irALaFuncionDelTest(focus = false) {
  const f = getActiveFile();
  const r = state.editor.range;
  if (!f || !r) {
    if (focus) showToast('No se ubicó la definición de este test en el archivo.', 'warn');
    return;
  }
  codeEdCtrl?.scrollToLine(r.defLine, { focus });
}

/* ══════════════════════════════════════════════════════════════════════
 * 6 · Integridad, guardado, alta y baja en archivos Python (.py)
 * ══════════════════════════════════════════════════════════════════════ */

/** Obtiene o crea un FileHandle dentro de la carpeta raíz del proyecto (creando subcarpetas). */
async function ensureFileHandleForWrite(rootDirHandle, relPath) {
  if (!rootDirHandle || !relPath) return null;
  const clean = String(relPath).replace(/\\/g, '/').replace(/^\/+|^\.\//g, '').trim();
  const parts = clean.split('/').filter(Boolean);
  if (!parts.length) return null;

  let dir = rootDirHandle;
  for (let i = 0; i < parts.length - 1; i++) {
    dir = await dir.getDirectoryHandle(parts[i], { create: true });
  }
  return await dir.getFileHandle(parts[parts.length - 1], { create: true });
}

/** Devuelve el índice de línea donde termina la firma `def ...:` (soporta firmas multilínea). */
function findDefHeaderEndLine(lines, defLine) {
  let lex = { tripleQuote: null, singleQuote: null, bracketDepth: 0, lineContinuation: false };
  for (let k = defLine; k < lines.length; k++) {
    const line = lines[k];
    lex = scanPythonLine(line, lex);
    if (!lex.tripleQuote && !lex.singleQuote && lex.bracketDepth === 0 && !lex.lineContinuation) {
      const noComment = line.replace(/#.*$/, '').trimEnd();
      if (noComment.endsWith(':')) return k;
    }
  }
  return defLine;
}

/** Verifica si una función ubicada por `locatePythonTest` tiene al menos una sentencia ejecutable. */
function pythonFuncHasBody(lines, range) {
  const headerEnd = findDefHeaderEndLine(lines, range.defLine);
  const baseIndent = indentLen(lines[range.defLine]);
  for (let k = headerEnd + 1; k <= range.endLine && k < lines.length; k++) {
    const t = lines[k].trim();
    if (!t || t.startsWith('#')) continue;
    if (indentLen(lines[k]) > baseIndent) return true;
  }
  return false;
}

function ensurePytestImport(content) {
  const text = String(content || '');
  if (/^\s*(?:import\s+pytest\b|from\s+pytest\s+import\b)/m.test(text)) return text;
  if (!text.trim()) return 'import pytest\n';
  return `import pytest\n\n${text.replace(/^\n+/, '')}`;
}

function fileHasModuleMarker(content, marker) {
  if (!marker) return false;
  const re = new RegExp(`pytestmark\\s*=[^\\n]*pytest\\.mark\\.${escapeRegExp(marker)}\\b`, 'i');
  return re.test(String(content || ''));
}

/**
 * Guardián de integridad del `.py`: garantiza que, aunque el usuario borre todo el archivo
 * o elimine la firma/cuerpo/marker de un test registrado, al guardar se restaure el formato
 * mínimo válido de cada test perteneciente a ese archivo.
 */
export function asegurarIntegridadPy(content, filePath) {
  const targetNorm = normalizeRelPath(filePath).toLowerCase();
  const globalNorm = normalizeRelPath(state.registry.ruta || state.md.ruta).toLowerCase();
  const specs = [...state.registry.tests.values()].filter(spec => {
    if (!spec?.testName) return false;
    const p1 = normalizeRelPath(spec.resolvedPath).toLowerCase();
    const p2 = normalizeRelPath(spec.rutaImpl).toLowerCase();
    return (p1 && p1 === targetNorm) || (p2 && p2 === targetNorm) || (!p1 && !p2 && globalNorm && globalNorm === targetNorm);
  });

  let out = String(content || '').replace(/\r\n/g, '\n');
  if (!specs.length) return { content: out, restored: false, reasons: [] };

  let restored = false;
  let needsPytestImport = false;
  const reasons = [];

  const orderedSpecs = [...specs].sort((a, b) =>
    (a.acNum - b.acNum) || (a.serial - b.serial) || a.testName.localeCompare(b.testName)
  );

  for (const spec of orderedSpecs) {
    let range = locatePythonTest(out, [spec.testName]);

    if (!range) {
      const block = buildDefaultPyTestBlock(spec);
      out = out.trim() ? `${out.trimEnd()}\n\n\n${block}\n` : `${block}\n`;
      needsPytestImport = true;
      restored = true;
      reasons.push(spec.testName);
      continue;
    }

    const lines = out.split('\n');
    const baseIndent = indentLen(lines[range.defLine]);
    const indentStr = ' '.repeat(baseIndent);
    let mutated = false;

    if (!pythonFuncHasBody(lines, range)) {
      const headerEnd = findDefHeaderEndLine(lines, range.defLine);
      lines.splice(headerEnd + 1, 0, `${indentStr}    pytest.skip("Pendiente de implementación")`);
      needsPytestImport = true;
      mutated = true;
    }

    const marker = String(spec.usMarker || '').trim().replace(/^@pytest\.mark\./i, '');
    if (marker && /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(marker) && !fileHasModuleMarker(out, marker)) {
      const decBlock = lines.slice(range.startLine, range.defLine).join('\n');
      const markerRe = new RegExp(`@pytest\\.mark\\.${escapeRegExp(marker)}\\b`, 'i');
      if (!markerRe.test(decBlock)) {
        lines.splice(range.defLine, 0, `${indentStr}@pytest.mark.${marker}`);
        needsPytestImport = true;
        mutated = true;
      }
    }

    if (mutated) {
      out = lines.join('\n');
      restored = true;
      reasons.push(spec.testName);
    }
  }

  if (needsPytestImport) {
    out = ensurePytestImport(out);
  }
  if (restored && out && !out.endsWith('\n')) {
    out += '\n';
  }

  return { content: out, restored, reasons };
}

export async function guardarCodigoActual() {
  const f = getActiveFile();
  if (!f || f.content === f.savedContent) return;

  const check = asegurarIntegridadPy(f.content, f.path);
  if (check.restored) {
    f.content = check.content;
    const t = state.report.data?.tests?.[state.ui.testIdx];
    state.editor.range = t ? locatePythonTest(f.content, getCandidateFuncNames(t)) : null;
  }

  try {
    if (f.handle && await ensurePermission(f.handle, true)) {
      const w = await f.handle.createWritable();
      await w.write(f.content);
      await w.close();
      f.savedContent = f.content;
      renderEditorForCurrentTest();
      if (check.restored) {
        return showToast(`🛡 Estructura mínima restaurada y guardada en ${f.path}`, 'warn');
      }
      return showToast(`✔ Guardado en ${f.path}`, 'ok');
    }
    throw new Error('sin permiso de escritura');
  } catch (e) {
    renderEditorForCurrentTest();
    showToast(`No se pudo guardar directo (${e.message}). Descargando copia...`, 'warn');
    descargarBlob(new Blob([f.content], { type: 'text/plain;charset=utf-8' }), f.name);
  }
}

/** Añade la plantilla por defecto de un nuevo test al archivo `.py` (creándolo si no existe). */
export async function addTestToPyFile(spec) {
  if (!state.project.dirHandle) {
    return { ok: false, error: 'No hay carpeta de proyecto conectada.' };
  }
  const relPath = String(spec?.rutaImpl || '').replace(/\\/g, '/').replace(/^\/+|^\.\//g, '').trim();
  if (!relPath) {
    return { ok: false, error: 'No se especificó la ruta del archivo .py.' };
  }

  let fileObj = state.editor.files.get(relPath) || null;
  let handle = fileObj?.handle || await getFileHandleByPath(state.project.dirHandle, relPath);
  let created = false;
  let content = '';

  if (fileObj) {
    content = fileObj.content;
  } else if (handle) {
    content = (await (await handle.getFile()).text()).replace(/\r\n/g, '\n');
  } else {
    handle = await ensureFileHandleForWrite(state.project.dirHandle, relPath);
    created = true;
    content = 'import pytest\n';
  }

  if (!handle) {
    return { ok: false, error: `No se pudo abrir ni crear ${relPath}.` };
  }

  const existingRange = locatePythonTest(content, [spec.testName]);
  if (!existingRange) {
    const block = buildDefaultPyTestBlock(spec);
    content = ensurePytestImport(content);
    content = content.trim() ? `${content.trimEnd()}\n\n\n${block}\n` : `${block}\n`;
  }

  if (!await ensurePermission(handle, true)) {
    return { ok: false, error: `Sin permiso de escritura sobre ${relPath}.` };
  }
  const w = await handle.createWritable();
  await w.write(content);
  await w.close();

  const fileName = relPath.split('/').pop() || relPath;
  if (fileObj) {
    fileObj.handle = handle;
    fileObj.content = content;
    fileObj.savedContent = content;
  } else {
    state.editor.files.set(relPath, {
      key: relPath,
      path: relPath,
      name: fileName,
      handle,
      content,
      savedContent: content
    });
  }

  return { ok: true, path: relPath, created, existed: Boolean(existingRange) };
}

/** Elimina la función del test (incluyendo decoradores) del archivo `.py` correspondiente. */
export async function removeTestFromPyFile(t) {
  if (!state.project.dirHandle || !t) return { ok: false, removed: false, path: '' };

  const candidates = getCandidatePaths(t);
  const funcNames = getCandidateFuncNames(t);
  let target = null;

  for (const cand of candidates) {
    const cached = state.editor.files.get(cand);
    if (cached) {
      const range = locatePythonTest(cached.content, funcNames);
      if (range) { target = { fileObj: cached, handle: cached.handle, path: cached.path, content: cached.content, range }; break; }
    }
    const handle = await getFileHandleByPath(state.project.dirHandle, cand);
    if (!handle) continue;
    try {
      const content = (await (await handle.getFile()).text()).replace(/\r\n/g, '\n');
      const range = locatePythonTest(content, funcNames);
      if (range) { target = { fileObj: cached || null, handle, path: cand, content, range }; break; }
    } catch (_) {}
  }

  if (!target) {
    const baseNames = [...new Set(candidates.map(p => p.split('/').pop()).filter(Boolean))];
    const found = await findFileByNameOrFunc(state.project.dirHandle, baseNames, funcNames);
    if (found) {
      const cached = state.editor.files.get(found.path) || null;
      const content = cached
        ? cached.content
        : (await (await found.handle.getFile()).text()).replace(/\r\n/g, '\n');
      const range = locatePythonTest(content, funcNames);
      if (range) target = { fileObj: cached, handle: found.handle, path: found.path, content, range };
    }
  }

  if (!target) return { ok: true, removed: false, path: '' };

  const lines = target.content.split('\n');
  lines.splice(target.range.startLine, target.range.endLine - target.range.startLine + 1);
  let updated = lines.join('\n').replace(/\n{4,}/g, '\n\n\n').replace(/^\n+/, '');
  if (updated.trim()) updated = updated.trimEnd() + '\n';
  else updated = '';

  if (!await ensurePermission(target.handle, true)) {
    return { ok: false, removed: false, path: target.path, error: 'Sin permiso de escritura' };
  }
  const w = await target.handle.createWritable();
  await w.write(updated);
  await w.close();

  if (target.fileObj) {
    target.fileObj.content = updated;
    target.fileObj.savedContent = updated;
  } else if (state.editor.files.has(target.path)) {
    const f = state.editor.files.get(target.path);
    f.content = updated;
    f.savedContent = updated;
  }

  return { ok: true, removed: true, path: target.path };
}

export async function reloadCleanEditorFiles() {
  if (!state.project.dirHandle) return;
  for (const [, f] of state.editor.files.entries()) {
    if (f.content !== f.savedContent) continue;
    try {
      const freshHandle = (await getFileHandleByPath(state.project.dirHandle, f.path)) || f.handle;
      if (!freshHandle) continue;
      const text = (await (await freshHandle.getFile()).text()).replace(/\r\n/g, '\n');
      f.handle = freshHandle;
      f.content = text;
      f.savedContent = text;
    } catch (_) {}
  }
}

/**
 * Extrae el bloque de código Python (incluyendo decoradores) de una lista de tests
 * sin alterar el estado visual del editor.
 * @param {object[]} tests
 * @returns {Promise>}
 */
export async function collectTestsCode(tests = []) {
  const result = new Map();
  if (!tests?.length) return result;

  const localFiles = new Map();
  const missingPaths = new Set();

  const readByPath = async (candPath) => {
    if (localFiles.has(candPath)) return localFiles.get(candPath);
    if (missingPaths.has(candPath)) return null;

    const cachedEd = state.editor.files.get(candPath);
    if (cachedEd) {
      const entry = { path: cachedEd.path, content: cachedEd.content };
      localFiles.set(candPath, entry);
      return entry;
    }

    if (!state.project.dirHandle) {
      missingPaths.add(candPath);
      return null;
    }

    const handle = await getFileHandleByPath(state.project.dirHandle, candPath);
    if (!handle) {
      missingPaths.add(candPath);
      return null;
    }
    try {
      const content = (await (await handle.getFile()).text()).replace(/\r\n/g, '\n');
      const entry = { path: candPath, content };
      localFiles.set(candPath, entry);
      return entry;
    } catch (_) {
      missingPaths.add(candPath);
      return null;
    }
  };

  for (const t of tests) {
    if (!t?.name) continue;
    const candidates = getCandidatePaths(t);
    const funcNames = getCandidateFuncNames(t);
    let found = null;

    for (const cand of candidates) {
      const fileEntry = await readByPath(cand);
      if (!fileEntry) continue;
      const range = locatePythonTest(fileEntry.content, funcNames);
      if (range) {
        found = { fileEntry, range };
        break;
      }
    }

    if (!found) {
      const pools = [localFiles.values(), state.editor.files.values()];
      for (const pool of pools) {
        for (const f of pool) {
          const range = locatePythonTest(f.content, funcNames);
          if (range) {
            found = { fileEntry: { path: f.path, content: f.content }, range };
            break;
          }
        }
        if (found) break;
      }
    }

    if (!found && state.project.dirHandle) {
      const baseNames = [...new Set(candidates.map(p => p.split('/').pop()).filter(Boolean))];
      const diskHit = await findFileByNameOrFunc(state.project.dirHandle, baseNames, funcNames);
      if (diskHit) {
        let entry = localFiles.get(diskHit.path) || state.editor.files.get(diskHit.path);
        if (!entry) {
          try {
            const content = (await (await diskHit.handle.getFile()).text()).replace(/\r\n/g, '\n');
            entry = { path: diskHit.path, content };
            localFiles.set(diskHit.path, entry);
          } catch (_) {
            entry = null;
          }
        }
        if (entry) {
          const range = locatePythonTest(entry.content, funcNames);
          if (range) found = { fileEntry: entry, range };
        }
      }
    }

    if (found) {
      const lines = found.fileEntry.content.split('\n');
      const start = Math.max(0, Math.min(found.range.startLine, lines.length - 1));
      const end = Math.max(start, Math.min(found.range.endLine, lines.length - 1));
      result.set(t.name, {
        path: found.fileEntry.path,
        startLine: start + 1,
        endLine: end + 1,
        funcName: found.range.name,
        code: lines.slice(start, end + 1).join('\n')
      });
    }
  }

  return result;
}

/* ══════════════════════════════════════════════════════════════════════
 * 7 · Editor directo de documentación Markdown (.md)
 * ══════════════════════════════════════════════════════════════════════ */

/**
 * Localiza el bloque "#### Caso de Prueba [ACx-yyy]" (incluyendo sus 7 secciones
 * y "##### Notas:") correspondiente al test actual dentro del .md.
 */
export function locateMdTestCase(content, t) {
  if (!content || !t) return null;
  const lines = String(content).split('\n');
  const md = mdInfoDe(t);

  let startLine = -1;
  let matchedLabel = '';

  if (md?.labelId) {
    const idPattern = md.labelId.split(/[-_]/).map(escapeRegExp).join('[-_]');
    const reId = new RegExp(`^[ \\t]*####\\s+Caso de Prueba\\s*\\[${idPattern}\\]`, 'i');
    const idx = lines.findIndex(l => reId.test(l));
    if (idx >= 0) {
      startLine = idx;
      matchedLabel = `[${md.labelId}]`;
    }
  }

  if (startLine < 0) {
    const funcNames = getCandidateFuncNames(t);
    for (const fn of funcNames) {
      const reFirma = new RegExp(
        `\\*\\*Firma Implementaci[oó]n:\\*\\*\\s*\`?${escapeRegExp(fn)}\`?(?:\\s|$|<)`,
        'i'
      );
      const fIdx = lines.findIndex(l => reFirma.test(l));
      if (fIdx >= 0) {
        let hIdx = fIdx;
        for (let i = fIdx - 1; i >= 0; i--) {
          const tr = lines[i].trim();
          if (/^####\s+Caso de Prueba\b/i.test(tr)) { hIdx = i; break; }
          if (/^#{2,3}\s/.test(tr) || /^---+$/.test(tr)) break;
        }
        startLine = hIdx;
        const mBracket = lines[hIdx].match(/\[([^\]]+)\]/);
        matchedLabel = mBracket ? `[${mBracket[1]}]` : fn;
        break;
      }
    }
  }

  if (startLine < 0) return null;

  let endLine = startLine;
  let inFence = false;
  for (let k = startLine + 1; k < lines.length; k++) {
    const trimmed = lines[k].trim();
    if (/^`{3,}|^~{3,}/.test(trimmed)) {
      inFence = !inFence;
      endLine = k;
      continue;
    }
    if (!inFence && (/^#{2,4}\s/.test(trimmed) || /^---+$/.test(trimmed))) break;
    if (trimmed) endLine = k;
  }

  return { startLine, defLine: startLine, endLine, label: matchedLabel };
}

function getMdDisplaySlice() {
  const range = state.mdEditor.range;
  const raw = state.md.raw || '';
  if (state.mdEditor.mode === 'func' && range) {
    const lines = raw.split('\n');
    const start = Math.max(0, Math.min(range.startLine, lines.length - 1));
    const end = Math.max(start, Math.min(range.endLine, lines.length - 1));
    return {
      text: lines.slice(start, end + 1).join('\n'),
      offset: start
    };
  }
  return { text: raw, offset: 0 };
}

function buildMdMetaState() {
  const hasDoc = Boolean(state.report.data && state.pairs.activeKey);
  const dirty = Boolean(hasDoc && (state.md.dirty || state.md.raw !== state.md.savedRaw));
  const r = state.mdEditor.range;
  const hasRange = Boolean(r);
  const fileName = state.md.fileName || `${state.pairs.activeKey || 'documentacion'}.md`;
  const effectiveMode = (hasDoc && hasRange && state.mdEditor.mode === 'func') ? 'func' : 'full';

  return {
    hasDocument: hasDoc,
    dirty,
    fileTitle: hasDoc ? `${fileName}${dirty ? ' *' : ''}` : 'Sin archivo .md',
    mode: effectiveMode,
    modeDisabled: { full: !hasDoc, func: !hasDoc || !hasRange },
    highlightRange: r,
    rangeBadge: hasDoc && hasRange
      ? { found: true, text: `Líneas ${r.startLine + 1}–${r.endLine + 1} · ${r.label}` }
      : { found: false, text: hasDoc ? 'Caso no ubicado en .md' : 'Sin archivo .md' }
  };
}

export function renderMdEditorForCurrentTest({
  jump = false,
  preserveScroll = false,
  preserveFocusRange = false
} = {}) {
  if (!mdEdCtrl) return;

  const hasDoc = Boolean(state.report.data && state.pairs.activeKey);
  if (!hasDoc) {
    state.mdEditor.range = null;
    state.mdEditor.offset = 0;
    mdEdCtrl.setState(buildMdMetaState());
    return;
  }

  const t = state.report.data?.tests?.[state.ui.testIdx] || null;
  const keepCurrentRange = preserveFocusRange
    && mdEdCtrl.hasFocus()
    && state.mdEditor.mode === 'func'
    && Boolean(state.mdEditor.range);

  if (!keepCurrentRange) {
    state.mdEditor.range = t ? locateMdTestCase(state.md.raw, t) : null;
  }

  const prevScroll = mdEdCtrl.getScrollTop();
  const slice = getMdDisplaySlice();
  state.mdEditor.offset = slice.offset;

  mdEdCtrl.setState({
    ...buildMdMetaState(),
    value: slice.text,
    lineOffset: slice.offset
  });

  if (jump && state.mdEditor.range) {
    irAlCasoEnMd(false);
  } else if (preserveScroll) {
    mdEdCtrl.setScrollTop(prevScroll);
  }
}

function syncMdValueToState(rawValue) {
  if (!mdEdCtrl || !state.pairs.activeKey) return;
  const text = String(rawValue ?? '').replace(/\r\n/g, '\n');

  if (state.mdEditor.mode === 'func' && state.mdEditor.range) {
    const r = state.mdEditor.range;
    const allLines = (state.md.raw || '').split('\n');
    const newLines = text.split('\n');
    const oldCount = r.endLine - r.startLine + 1;
    allLines.splice(r.startLine, oldCount, ...newLines);
    state.md.raw = allLines.join('\n');
    r.endLine = r.startLine + newLines.length - 1;
    const relDef = newLines.findIndex(l => /^[ \t]*####\s+Caso de Prueba\b/i.test(l));
    r.defLine = relDef >= 0 ? r.startLine + relDef : r.startLine;
    state.mdEditor.offset = r.startLine;
  } else {
    state.md.raw = text;
    const t = state.report.data?.tests?.[state.ui.testIdx] || null;
    state.mdEditor.range = t ? locateMdTestCase(state.md.raw, t) : null;
    state.mdEditor.offset = 0;
  }

  state.md.dirty = state.md.raw !== state.md.savedRaw;
  mdEdCtrl.setState({
    ...buildMdMetaState(),
    lineOffset: state.mdEditor.offset
  });
}

export function irAlCasoEnMd(focus = false) {
  const r = state.mdEditor.range;
  if (!r) {
    if (focus) showToast('No se ubicó el bloque de este test en el .md.', 'warn');
    return;
  }
  mdEdCtrl?.scrollToLine(r.defLine, { focus });
}

/**
 * Persiste `state.md.raw` en disco (con guardián de integridad) o descarga copia como respaldo.
 * Centraliza la escritura de archivos junto con la persistencia de `.py`.
 */
export async function writeMdToDisk({ skipIntegrity = false } = {}) {
  const pair = state.pairs.map.get(state.pairs.activeKey);
  let restored = false;

  if (!skipIntegrity) {
    const check = asegurarIntegridadMd(state.md.raw, state.registry);
    if (check.restored) {
      state.md.raw = check.content;
      parseMd(state.md.raw, undefined, { markClean: false });
      aplicarAlcanceMetricas();
      restored = true;
    }
  }

  let writeError = null;
  try {
    let targetHandle = pair?.mdHandle || null;
    let createdNow = false;
    if (!targetHandle && pair?.dirHandle && await ensurePermission(pair.dirHandle, true)) {
      targetHandle = await pair.dirHandle.getFileHandle(`${pair.label}.md`, { create: true });
      pair.mdHandle = targetHandle;
      pair.mdName = `${pair.label}.md`;
      createdNow = true;
    }
    if (targetHandle && await ensurePermission(targetHandle, true)) {
      const w = await targetHandle.createWritable();
      await w.write(state.md.raw);
      await w.close();
      state.md.savedRaw = state.md.raw;
      state.md.dirty = false;
      return { ok: true, createdNow, restored, downloaded: false, fileName: pair.mdName, pair };
    }
  } catch (e) {
    writeError = e.message;
  }

  const fileName = state.md.fileName || 'documentacion.md';
  descargarBlob(new Blob([state.md.raw], { type: 'text/markdown;charset=utf-8' }), fileName);
  state.md.savedRaw = state.md.raw;
  state.md.dirty = false;
  return { ok: false, createdNow: false, restored, downloaded: true, fileName, pair, error: writeError };
}
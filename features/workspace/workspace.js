// features/workspace/workspace.js — FEATURE: espacio de trabajo dividido del test (<qa-workspace>).
// Compone <qa-sheet> (ficha) + <qa-editor> (.md) + <qa-switch> flotante + divisor + <qa-editor> (.py).
//
// Reglas:
//   · Bebe solo de ../common.js, ../interactions.js y ../../components/index.js.
//   · Nunca importa de src/, de features/index.js ni de otras features.
//   · Administra el estado global `workspace` en ../interactions.js y reacciona a `projectRoute`.

import { ensurePermission, SKIP_DIRS, normalizeRelPath } from '../common.js';
import {
  WORKSPACE_INITIAL_STATE,
  registerFeatureState,
  getFeatureState,
  setFeatureState,
  bindFeatureController,
  unbindFeatureController
} from '../interactions.js';
import {
  escapeRegExp,
  createStyleManager,
  setupFactory,
  getThemeAttr,
  setThemeAttr,
  setElementVisible,
  createSheet,
  createEditor,
  createSegmentedSwitch,
  showToast,
  descargarBlob
} from '../../components/index.js';

const TAG_NAME = 'qa-workspace';
const FEATURE_NAME = 'workspace';
const CSS_URL = new URL('./workspace.css', import.meta.url).href;
const MD_SYNC_DEBOUNCE_MS = 180;
const controllers = new WeakMap();

registerFeatureState(FEATURE_NAME, WORKSPACE_INITIAL_STATE);

/* ══════════════════════════════════════════════════════════════════════
 * 1 · Utilidades puras de localización de código Python y casos Markdown
 * ══════════════════════════════════════════════════════════════════════ */

export function indentLen(line) {
  const m = String(line || '').match(/^[ \t]*/);
  return m ? m[0].replace(/\t/g, '    ').length : 0;
}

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

/** Localiza la función Python del test (incluyendo decoradores y firmas/cadenas multilínea). */
export function locatePythonTest(content, funcNames) {
  if (!content || !funcNames?.length) return null;
  const lines = String(content).split('\n');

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

/** Devuelve el índice de línea donde termina la firma `def ...:` (soporta firmas multilínea). */
export function findDefHeaderEndLine(lines, defLine) {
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
export function pythonFuncHasBody(lines, range) {
  const headerEnd = findDefHeaderEndLine(lines, range.defLine);
  const baseIndent = indentLen(lines[range.defLine]);
  for (let k = headerEnd + 1; k <= range.endLine && k < lines.length; k++) {
    const t = lines[k].trim();
    if (!t || t.startsWith('#')) continue;
    if (indentLen(lines[k]) > baseIndent) return true;
  }
  return false;
}

/** Localiza el bloque "### Caso de Prueba [ACx-yyy]" (o legacy "####") en el documento `.md`. */
export function locateMdTestCase(content, { labelId = '', funcNames = [] } = {}) {
  if (!content) return null;
  const lines = String(content).split('\n');
  let startLine = -1;

  if (labelId) {
    const idPattern = String(labelId).split(/[-_]/).map(escapeRegExp).join('[-_]');
    const reId = new RegExp(`^[ \\t]*#{3,4}\\s+Caso de Prueba\\s*\\[${idPattern}\\]`, 'i');
    const idx = lines.findIndex(l => reId.test(l));
    if (idx >= 0) startLine = idx;
  }

  if (startLine < 0 && funcNames?.length) {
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
          if (/^#{3,4}\s+Caso de Prueba\b/i.test(tr)) { hIdx = i; break; }
          if (/^#{2,3}\s/.test(tr) || /^---+$/.test(tr)) break;
        }
        startLine = hIdx;
        break;
      }
    }
  }

  if (startLine < 0) return null;

  let endLine = startLine;
  let inFence = false;
  const caseBoundaryRe = /^(?:#{2,3}\s|####\s+(?:Caso de Prueba\b|\[)|---+[ \t]*$)/i;
  for (let k = startLine + 1; k < lines.length; k++) {
    const trimmed = lines[k].trim();
    if (/^`{3,}|^~{3,}/.test(trimmed)) {
      inFence = !inFence;
      endLine = k;
      continue;
    }
    if (!inFence && caseBoundaryRe.test(trimmed)) break;
    if (trimmed) endLine = k;
  }

  return { startLine, defLine: startLine, endLine };
}

/** Localiza la cabecera, "Historia de Usuario" y "Criterios de Aceptación" (previo a Casos de Prueba). */
export function locateMdStoryHeader(content) {
  if (!content) return null;
  const lines = String(content).split('\n');
  const startLine = lines.findIndex(l => l.trim() !== '');
  if (startLine < 0) return null;

  const stopRe = /^[ \t]*(?:##\s+(?:Casos de Prueba|Descripciones de Implementaci[oó]n)\b|#{3,4}\s+Caso de Prueba\b)/i;
  const storyHeadingRe = /^[ \t]*##\s+Historia de Usuario\b/i;

  let stopLine = lines.length;
  let defLine = startLine;
  for (let i = startLine; i < lines.length; i++) {
    if (i > startLine && stopRe.test(lines[i])) {
      stopLine = i;
      break;
    }
    if (storyHeadingRe.test(lines[i])) {
      defLine = i;
    }
  }

  let endLine = startLine;
  for (let i = stopLine - 1; i >= startLine; i--) {
    if (lines[i].trim() !== '') {
      endLine = i;
      break;
    }
  }

  return { startLine, defLine, endLine };
}

function splitTrailingPyComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === '\\') { i++; continue; }
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '#') {
      return { code: line.slice(0, i).trimEnd(), comment: line.slice(i) };
    }
  }
  return { code: line.trimEnd(), comment: '' };
}

function inspectPythonModuleDocstring(lines) {
  let idx = 0;
  if (idx < lines.length && lines[idx].startsWith('#!')) idx++;
  while (idx < lines.length) {
    const t = lines[idx].trim();
    if (!t || /^#.*coding[:=]/.test(t)) { idx++; continue; }
    break;
  }
  if (idx >= lines.length) {
    return { hasDocstring: false, brokenDocstring: false, docStart: idx, docEnd: idx - 1 };
  }

  const first = lines[idx].trim();
  const triMatch = first.match(/^[rRuU]{0,2}("""|''')/);
  if (triMatch) {
    const quote = triMatch[1];
    const restSame = first.slice(triMatch[0].length);
    const closeSame = restSame.indexOf(quote);
    if (closeSame >= 0) {
      const inner = restSame.slice(0, closeSame).trim();
      const tail = restSame.slice(closeSame + 3).trim();
      const valid = Boolean(inner) && (!tail || tail.startsWith('#'));
      return { hasDocstring: valid, brokenDocstring: !valid, docStart: idx, docEnd: idx };
    }
    for (let k = idx + 1; k < lines.length; k++) {
      const closePos = lines[k].indexOf(quote);
      if (closePos >= 0) {
        const inner = [restSame, ...lines.slice(idx + 1, k), lines[k].slice(0, closePos)].join('\n').trim();
        return { hasDocstring: Boolean(inner), brokenDocstring: !inner, docStart: idx, docEnd: k };
      }
    }
    return { hasDocstring: false, brokenDocstring: true, docStart: idx, docEnd: idx };
  }

  if (/^[rRuU]{0,2}(?:""|'')\S/.test(first)) {
    return { hasDocstring: false, brokenDocstring: true, docStart: idx, docEnd: idx };
  }

  const singleMatch = first.match(/^[rRuU]{0,2}("|')/);
  if (singleMatch) {
    const q = singleMatch[1];
    const { code } = splitTrailingPyComment(first);
    const valid = code.length > singleMatch[0].length + 1 && code.endsWith(q);
    return { hasDocstring: valid, brokenDocstring: !valid, docStart: idx, docEnd: idx };
  }

  return { hasDocstring: false, brokenDocstring: false, docStart: idx, docEnd: idx - 1 };
}

function inspectDefHeader(lines, defLine, endLine) {
  let lex = { tripleQuote: null, singleQuote: null, bracketDepth: 0, lineContinuation: false };
  const limit = Math.min(lines.length - 1, Math.max(defLine, endLine));
  for (let k = defLine; k <= limit; k++) {
    const line = lines[k];
    lex = scanPythonLine(line, lex);
    if (!lex.tripleQuote && !lex.singleQuote && lex.bracketDepth === 0 && !lex.lineContinuation) {
      const { code } = splitTrailingPyComment(line);
      return { headerEnd: k, hasColon: code.endsWith(':'), unclosedParens: false };
    }
  }
  return { headerEnd: defLine, hasColon: false, unclosedParens: lex.bracketDepth > 0 };
}

export function ensurePytestImport(content) {
  const text = String(content || '').replace(/\r\n/g, '\n');
  if (/^\s*(?:import\s+pytest\b|from\s+pytest\s+import\b)/m.test(text)) return text;
  if (!text.trim()) return 'import pytest\n';

  const lines = text.split('\n');
  const doc = inspectPythonModuleDocstring(lines);
  let insertAt = doc.hasDocstring ? doc.docEnd + 1 : doc.docStart;
  while (insertAt < lines.length && (!lines[insertAt].trim() || /^\s*from\s+__future__\s+import\b/.test(lines[insertAt]))) {
    insertAt++;
  }

  const before = lines.slice(0, insertAt).join('\n').trimEnd();
  const after = lines.slice(insertAt).join('\n').replace(/^\n+/, '');
  if (!before) return `import pytest\n\n${after}`;
  return after ? `${before}\n\nimport pytest\n\n${after}` : `${before}\n\nimport pytest\n`;
}

function fileHasModuleMarker(content, marker) {
  if (!marker) return false;
  const re = new RegExp(`pytestmark\\s*=[^\\n]*pytest\\.mark\\.${escapeRegExp(marker)}\\b`, 'i');
  return re.test(String(content || ''));
}

function insertModulePytestMark(content, marker) {
  const markLine = `pytestmark = pytest.mark.${marker}`;
  const text = String(content || '').replace(/\r\n/g, '\n');
  const brokenMarkRe = /^[ \t]*pytestmark[ \t]*=[ \t]*(?:pytest\.mark\.?[ \t]*|[ \t]*)$/m;
  if (brokenMarkRe.test(text)) {
    return text.replace(brokenMarkRe, markLine);
  }

  const lines = text.split('\n');
  let insertAt = -1;
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*(?:import\s+pytest\b|from\s+pytest\s+import\b)/.test(lines[i])) {
      insertAt = i + 1;
      break;
    }
  }
  if (insertAt < 0) return `${markLine}\n\n${text.replace(/^\n+/, '')}`;
  const before = lines.slice(0, insertAt).join('\n').trimEnd();
  const after = lines.slice(insertAt).join('\n').replace(/^\n+/, '');
  return after ? `${before}\n\n${markLine}\n\n${after}` : `${before}\n\n${markLine}\n`;
}

/**
 * Garantiza que, aunque el usuario borre todo el archivo o altere/elimine la cabecera
 * estándar, los markers o la firma/cuerpo de alguno de los tests especificados, al
 * guardar se restaure el estado mínimo funcional y el formato estándar del archivo .py.
 */
export function ensurePythonTestsIntegrity(
  content,
  specs = [],
  { buildDefaultBlock = null, storyMeta = null, buildDefaultHeader = null } = {}
) {
  let out = String(content || '').replace(/\r\n/g, '\n');
  const validSpecs = (specs || []).filter(spec => spec?.testName);
  const storyMarker = String(storyMeta?.usMarker || '').trim().replace(/^@pytest\.mark\./i, '');
  const validStoryMarker = /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(storyMarker) ? storyMarker : '';
  const cleanTitle = String(storyMeta?.usTitle || '').replace(/"""/g, "'''").trim();
  const enforceStory = Boolean(storyMeta?.enforceStoryMinimum && (validStoryMarker || cleanTitle));

  if (!validSpecs.length && !enforceStory) {
    return { content: out, restored: false, reasons: [] };
  }

  let restored = false;
  let needsPytestImport = false;
  const reasons = [];

  // 1) Cabecera estándar del módulo (docstring, import pytest y pytestmark)
  if (!out.trim() && (enforceStory || validStoryMarker || cleanTitle)) {
    const defaultHdr = typeof buildDefaultHeader === 'function'
      ? buildDefaultHeader({ usTitle: cleanTitle, usMarker: validStoryMarker })
      : `import pytest\n${validStoryMarker ? `\npytestmark = pytest.mark.${validStoryMarker}\n` : ''}`;
    out = defaultHdr;
    restored = true;
    reasons.push('cabecera del módulo');
  } else if (enforceStory) {
    if (cleanTitle) {
      const lines = out.split('\n');
      const doc = inspectPythonModuleDocstring(lines);
      if (!doc.hasDocstring) {
        const docLine = `"""${cleanTitle}."""`;
        if (doc.brokenDocstring) {
          lines.splice(doc.docStart, doc.docEnd - doc.docStart + 1, docLine);
          out = lines.join('\n');
        } else {
          const before = lines.slice(0, doc.docStart).join('\n').trimEnd();
          const after = lines.slice(doc.docStart).join('\n').replace(/^\n+/, '');
          const head = before ? `${before}\n${docLine}` : docLine;
          out = after ? `${head}\n\n${after}` : `${head}\n`;
        }
        restored = true;
        reasons.push('docstring del módulo');
      }
    }

    if (!/^\s*(?:import\s+pytest\b|from\s+pytest\s+import\b)/m.test(out)) {
      out = ensurePytestImport(out);
      restored = true;
      reasons.push('import pytest');
    }

    if (validStoryMarker) {
      const hasModMark = fileHasModuleMarker(out, validStoryMarker);
      const hasPerTestMark = new RegExp(`@pytest\\.mark\\.${escapeRegExp(validStoryMarker)}\\b`, 'i').test(out);
      const hasBrokenMark = /^[ \t]*pytestmark[ \t]*=[ \t]*(?:pytest\.mark\.?[ \t]*|[ \t]*)$/m.test(out);
      if (hasBrokenMark || (!hasModMark && !hasPerTestMark)) {
        out = insertModulePytestMark(out, validStoryMarker);
        restored = true;
        reasons.push(`pytestmark (${validStoryMarker})`);
      }
    }
  }

  // 2) Restaurar cada test protegido (nombre, firma, cuerpo y marker)
  const orderedSpecs = [...validSpecs].sort((a, b) =>
    ((a.acNum || 0) - (b.acNum || 0)) ||
    ((a.serial || 0) - (b.serial || 0)) ||
    a.testName.localeCompare(b.testName)
  );

  for (const spec of orderedSpecs) {
    const range = locatePythonTest(out, [spec.testName]);
    const specMarker = String(spec.usMarker || validStoryMarker || '').trim().replace(/^@pytest\.mark\./i, '');
    const validMarker = /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(specMarker) ? specMarker : '';
    const hasModMark = Boolean(validMarker && fileHasModuleMarker(out, validMarker));

    if (!range) {
      const fallbackBlock = [
        ...(validMarker && !hasModMark ? [`@pytest.mark.${validMarker}`] : []),
        `def ${spec.testName}():`,
        `    pytest.skip("Pendiente de implementación")`
      ].join('\n');
      const block = typeof buildDefaultBlock === 'function'
        ? buildDefaultBlock(spec, { omitMarker: hasModMark })
        : fallbackBlock;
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

    if (range.name !== spec.testName) {
      lines[range.defLine] = lines[range.defLine].replace(
        /^([ \t]*(?:async\s+)?def\s+)[a-zA-Z0-9_]+/,
        `$1${spec.testName}`
      );
      mutated = true;
    }

    const hdr = inspectDefHeader(lines, range.defLine, range.endLine);
    if (hdr.unclosedParens) {
      const { code, comment } = splitTrailingPyComment(lines[range.defLine]);
      lines[range.defLine] = `${code}):${comment ? '  ' + comment : ''}`;
      mutated = true;
    } else if (!hdr.hasColon) {
      const { code, comment } = splitTrailingPyComment(lines[hdr.headerEnd]);
      lines[hdr.headerEnd] = `${code}:${comment ? '  ' + comment : ''}`;
      mutated = true;
    }

    const fixedHeaderEnd = hdr.unclosedParens ? range.defLine : hdr.headerEnd;
    if (!pythonFuncHasBody(lines, { ...range, endLine: Math.max(range.endLine, fixedHeaderEnd) })) {
      lines.splice(fixedHeaderEnd + 1, 0, `${indentStr}    pytest.skip("Pendiente de implementación")`);
      needsPytestImport = true;
      mutated = true;
    }

    if (validMarker && !hasModMark) {
      const decBlock = lines.slice(range.startLine, range.defLine).join('\n');
      const markerRe = new RegExp(`@pytest\\.mark\\.${escapeRegExp(validMarker)}\\b`, 'i');
      if (!markerRe.test(decBlock)) {
        lines.splice(range.defLine, 0, `${indentStr}@pytest.mark.${validMarker}`);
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

  // 3) Garantizar import pytest tras restaurar bloques de test
  if (needsPytestImport && !/^\s*(?:import\s+pytest\b|from\s+pytest\s+import\b)/m.test(out)) {
    out = ensurePytestImport(out);
    restored = true;
    reasons.push('import pytest');
  }

  if (restored && out && !out.endsWith('\n')) out += '\n';

  return { content: out, restored, reasons };
}

/* ══════════════════════════════════════════════════════════════════════
 * 2 · Helpers de acceso al árbol del proyecto
 * ══════════════════════════════════════════════════════════════════════ */

async function getFileHandleByPath(rootDirHandle, relPath) {
  if (!rootDirHandle || !relPath) return null;
  const clean = normalizeRelPath(relPath);
  if (!clean) return null;

  const trySegments = async parts => {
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

async function ensureFileHandleForWrite(rootDirHandle, relPath) {
  if (!rootDirHandle || !relPath) return null;
  const clean = normalizeRelPath(relPath);
  const parts = clean.split('/').filter(Boolean);
  if (!parts.length) return null;

  let dir = rootDirHandle;
  for (let i = 0; i < parts.length - 1; i++) {
    dir = await dir.getDirectoryHandle(parts[i], { create: true });
  }
  return await dir.getFileHandle(parts[parts.length - 1], { create: true });
}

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

  if (funcNames?.length) {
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
 * 3 · Custom Element <qa-workspace>
 * ══════════════════════════════════════════════════════════════════════ */

export class QaWorkspace extends HTMLElement {
  static get observedAttributes() {
    return ['theme', 'editor-theme', 'doc-view'];
  }

  constructor() {
    super();

    this._dirHandle = null;
    this._projectPath = '';
    this._docViewMode = 'vista';
    this._rightMode = 'code';
    this._splitPct = 46;
    this._dragging = false;
    this._loadSeq = 0;
    this._mdSyncTimer = null;

    // Estado interno del editor de código (.py)
    this._code = {
      mode: 'full',
      files: new Map(),
      activeKey: null,
      range: null,
      offset: 0,
      funcNames: [],
      resolution: null
    };

    // Estado interno del editor de documentación (.md)
    this._md = {
      hasDoc: false,
      scope: 'test',
      mode: 'full',
      raw: '',
      savedRaw: '',
      fileName: '',
      dirty: false,
      range: null,
      offset: 0,
      labelId: '',
      funcNames: [],
      pair: null
    };

    // Hooks de dominio opcionales (inyectados desde src/)
    this._hooks = {
      onValidatePySave: null,
      onValidateMdSave: null,
      onCodeResolved: null,
      onCodeSaved: null,
      onMdChange: null,
      onMdSync: null,
      onMdSaved: null,
      onDocViewChange: null,
      onFieldSave: null,
      onFieldToggle: null,
      onFieldAdd: null,
      onFieldDelete: null,
      onNoteSave: null,
      onNoteToggle: null,
      onTableToggle: null,
      onTableAction: null,
      onTableEditSave: null,
      onTableEditCancel: null,
      onTableSectionToggle: null,
      onTableInactiveToggle: null
    };

    const root = this.attachShadow({ mode: 'open' });
    this._styles = createStyleManager(root, CSS_URL);

    const split = document.createElement('div');
    split.className = 'ws-split';
    split.setAttribute('part', 'split');
    split.innerHTML = `
      <div class="ws-head ws-card" part="head">
        <div class="ws-head-title-wrap">
          <div class="ws-title-line">
            <span class="ws-title" data-ref="title">📋 Documentación:</span>
            <span class="ws-subtitle empty" data-ref="subtitle">Sin caso vinculado en .md</span>
          </div>
          <div class="ws-tertiary hidden" data-ref="tertiary"></div>
        </div>
        <div class="ws-doc-switch" data-ref="docSwitchWrap" part="doc-switch">
          <qa-switch data-ref="docSwitch" value="vista" aria-label="Vista de documentación del test">
            <option value="vista">Ficha</option>
            <option value="md">Editor .md</option>
          </qa-switch>
        </div>
      </div>

      <div class="ws-pane-left ws-card" data-ref="paneLeft" part="pane-left">
        <qa-sheet data-ref="sheet" part="sheet"></qa-sheet>
      </div>

      <div class="ws-handle" data-ref="handle" part="handle" title="Arrastra para ajustar el ancho"></div>

      <qa-editor
        data-ref="mdEditor"
        class="ws-md-editor hidden"
        part="md-editor"
        search-placeholder="Buscar en el .md..."
        empty-text="Carga un proyecto con una historia detectada para editar su documentación .md."
        empty-status="Sin archivo .md"
        aria-label="Editor de documentación Markdown"
      ></qa-editor>

      <qa-editor
        data-ref="codeEditor"
        class="ws-code-editor"
        part="code-editor"
        search-placeholder="Buscar en el código..."
        empty-text="Selecciona la carpeta raíz del proyecto en el panel superior para ubicar automáticamente la función de cada test."
        empty-status="Sin archivo"
        aria-label="Editor de código del test"
      ></qa-editor>
    `;

    root.append(split);
    this._split = split;

    const q = ref => split.querySelector(`[data-ref="${ref}"]`);
    this._titleEl = q('title');
    this._subtitleEl = q('subtitle');
    this._tertiaryEl = q('tertiary');
    this._docSwitchWrap = q('docSwitchWrap');
    this._paneLeft = q('paneLeft');
    this._handle = q('handle');

    this._sheetEl = createSheet(q('sheet'), {
      theme: this.theme,
      onFieldSave: detail => this._hooks.onFieldSave?.(detail),
      onFieldToggle: detail => this._hooks.onFieldToggle?.(detail),
      onFieldAdd: detail => this._hooks.onFieldAdd?.(detail),
      onFieldDelete: detail => this._hooks.onFieldDelete?.(detail),
      onNoteSave: detail => this._hooks.onNoteSave?.(detail),
      onNoteToggle: detail => this._hooks.onNoteToggle?.(detail),
      onTableToggle: detail => this._hooks.onTableToggle?.(detail),
      onTableAction: detail => this._hooks.onTableAction?.(detail),
      onTableEditSave: (rowId, colKey, value) => this._hooks.onTableEditSave?.(rowId, colKey, value),
      onTableEditCancel: (rowId, colKey) => this._hooks.onTableEditCancel?.(rowId, colKey),
      onTableSectionToggle: (sectionId, open) => this._hooks.onTableSectionToggle?.(sectionId, open),
      onTableInactiveToggle: (sectionId, open) => this._hooks.onTableInactiveToggle?.(sectionId, open)
    });

    this._docSwitch = createSegmentedSwitch(q('docSwitch'), {
      theme: this.theme,
      value: this._docViewMode,
      onChange: nextMode => {
        this.flushMdSync();
        this.setDocViewMode(nextMode);
      }
    });

    const edTheme = this._resolveEditorTheme();

    // En features/workspace/workspace.js — dentro de constructor() (instanciación de this._mdEd)
    this._mdEd = createEditor(q('mdEditor'), {
      theme: edTheme,
      rangeLabel: 'Rango del test',
      searchPlaceholder: 'Buscar en el .md...',
      emptyText: 'Carga un proyecto con una historia detectada para editar su documentación .md.',
      emptyStatus: 'Sin archivo .md',
      mode: this._md.mode,
      modeAriaLabel: 'Modo de vista del editor Markdown',
      modeOptions: [
        { value: 'full', label: 'Archivo' },
        { value: 'func', label: 'Solo test', title: 'Editar únicamente el bloque de este test en el .md' }
      ],
      modeDisabled: { full: true, func: true },
      onInput: value => this._onMdEditorInput(value),
      onBlur: () => this.flushMdSync(),
      onSave: () => {
        this.flushMdSync();
        this.saveMd({ source: 'editor' });
      },
      onModeChange: nextMode => {
        this.flushMdSync();
        this._md.mode = nextMode;
        this._publishState({ mdMode: nextMode });
        this._renderMdEditor({ jump: nextMode === 'full' });
      },
      onSearchMiss: qStr => showToast(`Sin coincidencias para "${qStr}"`, 'warn')
    });

    this._codeEd = createEditor(q('codeEditor'), {
      theme: edTheme,
      rangeLabel: 'Rango del test',
      searchPlaceholder: 'Buscar en el código...',
      emptyText: 'Selecciona la carpeta raíz del proyecto en el panel superior para ubicar automáticamente la función de cada test.',
      emptyStatus: 'Sin archivo',
      mode: this._code.mode,
      modeAriaLabel: 'Modo de vista del editor de código',
      modeOptions: [
        { value: 'full', label: 'Archivo' },
        { value: 'func', label: 'Solo test', title: 'Editar únicamente el bloque de este test' }
      ],
      modeDisabled: { full: true, func: true },
      onInput: value => this._onCodeEditorInput(value),
      onSave: () => this.saveCode(),
      onModeChange: nextMode => {
        this._code.mode = nextMode;
        this._publishState({ codeMode: nextMode });
        this._renderCodeEditor();
        if (nextMode === 'full' && this._code.range) this.jumpToCodeRange(false);
      },
      onSearchMiss: qStr => showToast(`Sin coincidencias para "${qStr}"`, 'warn')
    });

    this._onWindowMouseMove = e => this._handleSplitDragMove(e);
    this._onWindowMouseUp = () => this._handleSplitDragEnd();
    this._bindSplitEvents();
  }

  connectedCallback() {
    this._syncTheme();
    if (this.hasAttribute('doc-view')) {
      this._docViewMode = this.getAttribute('doc-view') === 'md' ? 'md' : 'vista';
    }
    this._applyLayoutVisual();
    window.addEventListener('mousemove', this._onWindowMouseMove);
    window.addEventListener('mouseup', this._onWindowMouseUp);
    bindFeatureController(FEATURE_NAME, this);
  }

  disconnectedCallback() {
    clearTimeout(this._mdSyncTimer);
    this._mdSyncTimer = null;
    this._handleSplitDragEnd();
    window.removeEventListener('mousemove', this._onWindowMouseMove);
    window.removeEventListener('mouseup', this._onWindowMouseUp);
    unbindFeatureController(FEATURE_NAME, this);
  }

  attributeChangedCallback(name, oldVal, newVal) {
    if (oldVal === newVal) return;
    if (name === 'theme' || name === 'editor-theme') return void this._syncTheme();
    if (name === 'doc-view') {
      this.setDocViewMode(newVal === 'md' ? 'md' : 'vista', { silent: true });
    }
  }

  /* ── Propiedades estándar ── */

  get theme() { return getThemeAttr(this); }
  set theme(val) { setThemeAttr(this, val); }

  get editorTheme() { return this.getAttribute('editor-theme') || ''; }
  set editorTheme(val) {
    if (val) this.setAttribute('editor-theme', val);
    else this.removeAttribute('editor-theme');
  }

  get docViewMode() { return this._docViewMode; }
  set docViewMode(val) { this.setDocViewMode(val, { silent: true }); }

  /* ── API pública de estado, configuración e interacción ── */

  getState() {
    return getFeatureState(FEATURE_NAME);
  }

  configure(cfg = {}) {
    if (cfg.theme !== undefined) this.theme = cfg.theme;
    if (cfg.editorTheme !== undefined) this.editorTheme = cfg.editorTheme;
    if (cfg.docViewMode !== undefined) this.setDocViewMode(cfg.docViewMode, { silent: true });

    for (const k of Object.keys(this._hooks)) {
      if (cfg[k] !== undefined) this._hooks[k] = cfg[k];
    }
    return this;
  }

  setVisible(visible) { setElementVisible(this, visible); }

  /** Invocado automáticamente desde `features/interactions.js` al conectar/desconectar `projectRoute`. */
  setProjectDir(dirHandle, fullPath = '') {
    const changed = this._dirHandle !== dirHandle;
    this._dirHandle = dirHandle || null;
    this._projectPath = fullPath || '';

    if (!this._dirHandle) {
      this.reset({ clearFiles: true });
    } else if (changed) {
      this.reset({ clearFiles: true });
    }
  }

  reset({ clearFiles = true } = {}) {
    clearTimeout(this._mdSyncTimer);
    this._mdSyncTimer = null;

    if (clearFiles) this._code.files.clear();
    this._code.activeKey = null;
    this._code.range = null;
    this._code.offset = 0;
    this._code.funcNames = [];
    this._code.resolution = null;

    this._md.range = null;
    this._md.offset = 0;

    if (clearFiles) {
      this._md.hasDoc = false;
      this._md.scope = 'test';
      this._md.raw = '';
      this._md.savedRaw = '';
      this._md.fileName = '';
      this._md.dirty = false;
      this._md.labelId = '';
      this._md.funcNames = [];
      this._md.pair = null;
    }

    this._sheetEl.closeEditors({ rerender: false, resetTable: true });
    this._renderCodeEditor();
    this._renderMdEditor();
    this._publishState({
      activeCodePath: '',
      activeMdFile: this._md.hasDoc ? this._md.fileName : '',
      codeDirty: this.hasUnsavedCode(),
      mdDirty: this._md.dirty,
      status: this._dirHandle ? 'ready' : 'idle'
    });
  }

  /* ── Cabecera y Ficha (<qa-sheet>) ── */

  setHeader({ title = '📋 Documentación:', subtitle = '', emptySubtitle = 'Sin caso vinculado en .md', tertiary = '' } = {}) {
    this._titleEl.textContent = title;
    const hasSub = Boolean(subtitle);
    this._subtitleEl.textContent = hasSub ? subtitle : emptySubtitle;
    this._subtitleEl.classList.toggle('empty', !hasSub);
    this._tertiaryEl.textContent = tertiary || '';
    this._tertiaryEl.classList.toggle('hidden', !tertiary);
  }

  setRightPaneMode(mode = 'code') {
    this._rightMode = mode === 'md' ? 'md' : 'code';
    this._applyLayoutVisual();
  }

  setSheetData(data = {}, opts = {}) {
    this._sheetEl.setData(data, opts);
  }

  closeSheetEditors(opts) { this._sheetEl.closeEditors(opts); }
  closeSheetInlineEditors(opts) { this._sheetEl.closeInlineEditors(opts); }
  closeSheetMenu() { this._sheetEl.closeMenu(); }
  focusSheetTableEditor() { this._sheetEl.focusTableEditor(); }
  setSheetTableEditorBusy(busy) { this._sheetEl.setTableEditorBusy(busy); }
  getSheetTableEditorValue() { return this._sheetEl.getTableEditorValue(); }
  hasActiveSheetTableEditor() { return this._sheetEl.hasActiveTableEditor(); }

  /* ── Switch Ficha / Editor .md ── */

  setDocViewMode(mode, { silent = false } = {}) {
    const next = mode === 'md' ? 'md' : 'vista';
    const prev = this._docViewMode;
    this._docViewMode = next;
    this._sheetEl.closeMenu();
    this._applyLayoutVisual();

    if (next === 'md' && this._rightMode !== 'md') {
      this._renderMdEditor({ jump: true });
    }

    this._publishState({ docViewMode: next });

    if (!silent && next !== prev) {
      this._hooks.onDocViewChange?.(next, prev);
      this._emit('workspace-doc-view-change', { mode: next, prev });
    }
  }

  /* ── Scroll compartido (para recargas sin reiniciar UI) ── */

  getScrollState() {
    return {
      sheet: this._sheetEl.getScrollTop(),
      code: this._codeEd.getScrollTop(),
      md: this._mdEd.getScrollTop()
    };
  }

  restoreScrollState({ sheet = 0, code = 0, md = 0 } = {}) {
    this._sheetEl.setScrollTop(sheet);
    this._codeEd.setScrollTop(code);
    this._mdEd.setScrollTop(md);
  }

  setSheetScrollTop(top) {
    this._sheetEl.setScrollTop(top);
  }

  /* ── Estado de cambios sin guardar ── */

  hasUnsavedCode() {
    return [...this._code.files.values()].some(f => f.content !== f.savedContent);
  }

  hasUnsavedMd() {
    return Boolean(this._md.dirty || this._md.raw !== this._md.savedRaw);
  }

  hasUnsavedChanges() {
    return this.hasUnsavedCode() || this.hasUnsavedMd();
  }

  /* ── Editor de documentación (.md) ── */

  setMdDocument({
    hasDoc = false,
    scope = 'test',
    raw = '',
    savedRaw = raw,
    fileName = '',
    dirty = false,
    labelId = '',
    funcNames = [],
    pair = null
  } = {}, {
    jump = false,
    preserveScroll = false,
    preserveFocusRange = false
  } = {}) {
    const nextScope = scope === 'story' ? 'story' : 'test';
    const scopeChanged = nextScope !== this._md.scope;
    this._md.hasDoc = Boolean(hasDoc);
    this._md.scope = nextScope;
    this._md.raw = String(raw ?? '').replace(/\r\n/g, '\n');
    this._md.savedRaw = String(savedRaw ?? '').replace(/\r\n/g, '\n');
    this._md.fileName = fileName || pair?.mdName || (pair?.csv?.stem ? `${pair.csv.stem}.md` : (pair?.storyId ? `${pair.storyId}.md` : (pair?.key ? `${pair.key}.md` : '')));
    this._md.dirty = Boolean(dirty || this._md.raw !== this._md.savedRaw);
    this._md.labelId = labelId || '';
    this._md.funcNames = Array.isArray(funcNames) ? [...funcNames] : [];
    this._md.pair = pair || null;

    this._renderMdEditor({ jump, preserveScroll, preserveFocusRange, updateModeOptions: scopeChanged });
    this._publishState({
      activeMdFile: this._md.hasDoc ? this._md.fileName : '',
      mdDirty: this._md.dirty
    });
  }

  flushMdSync(force = false) {
    const hadPending = this._mdSyncTimer !== null;
    clearTimeout(this._mdSyncTimer);
    this._mdSyncTimer = null;
    if (hadPending || force) {
      const payload = { raw: this._md.raw, dirty: this._md.dirty };
      this._hooks.onMdSync?.(payload);
      this._emit('workspace-md-sync', payload);
    }
  }

  jumpToMdRange(focus = false) {
    const r = this._md.range;
    if (!r) {
      if (focus) showToast('No se ubicó el bloque de este test en el .md.', 'warn');
      return;
    }
    this._mdEd.scrollToLine(r.defLine, { focus });
  }

  // En features/workspace/workspace.js — método saveMd() completo
  async saveMd({ skipIntegrity = false, source = 'api' } = {}) {
    const wasDirty = Boolean(this._md.dirty || this._md.raw !== this._md.savedRaw);
    let rawToSave = this._md.raw;
    let restored = false;

    if (!skipIntegrity && typeof this._hooks.onValidateMdSave === 'function') {
      const check = await this._hooks.onValidateMdSave({ content: rawToSave });
      if (check?.restored && typeof check.content === 'string') {
        rawToSave = check.content.replace(/\r\n/g, '\n');
        this._md.raw = rawToSave;
        restored = true;
      }
    }

    if (source === 'editor' && restored) {
      this._md.dirty = this._md.raw !== this._md.savedRaw;
      const result = {
        ok: false,
        saved: false,
        restoredOnly: true,
        source,
        createdNow: false,
        restored: true,
        downloaded: false,
        dirty: this._md.dirty,
        fileName: this._md.pair?.mdName || this._md.fileName || 'documentacion.md',
        content: rawToSave,
        pair: this._md.pair
      };
      this._renderMdEditor({ preserveScroll: true, preserveFocusRange: false });
      this._publishState({ mdDirty: this._md.dirty });
      this._hooks.onMdSaved?.(result);
      this._emit('workspace-md-restored', result);
      return result;
    }

    if (source === 'editor' && !wasDirty) return null;

    const pair = this._md.pair;
    let writeError = null;
    let result = null;

    try {
      let targetHandle = pair?.mdHandle || null;
      let createdNow = false;
      if (!targetHandle && pair?.dirHandle && await ensurePermission(pair.dirHandle, true)) {
        const newMdName = pair.mdName || `${pair.csv?.stem || pair.storyId || pair.key || 'historia'}.md`;
        targetHandle = await pair.dirHandle.getFileHandle(newMdName, { create: true });
        pair.mdHandle = targetHandle;
        pair.mdName = newMdName;
        pair.mdPath = pair.folder ? `${pair.folder}/${newMdName}` : newMdName;
        pair.mdStatus = 'ok';
        pair.mdReason = 'MD válido';
        createdNow = true;
      }
      if (targetHandle && await ensurePermission(targetHandle, true)) {
        const w = await targetHandle.createWritable();
        await w.write(rawToSave);
        await w.close();
        this._md.savedRaw = rawToSave;
        this._md.dirty = false;
        result = {
          ok: true,
          source,
          createdNow,
          restored,
          downloaded: false,
          fileName: pair?.mdName || this._md.fileName || 'documentacion.md',
          content: rawToSave,
          pair
        };
      }
    } catch (e) {
      writeError = e.message;
    }

    if (!result) {
      const fileName = this._md.fileName || 'documentacion.md';
      descargarBlob(new Blob([rawToSave], { type: 'text/markdown;charset=utf-8' }), fileName);
      this._md.savedRaw = rawToSave;
      this._md.dirty = false;
      result = {
        ok: false,
        source,
        createdNow: false,
        restored,
        downloaded: true,
        fileName,
        content: rawToSave,
        pair,
        error: writeError
      };
    }

    this._renderMdEditor({ preserveScroll: true, preserveFocusRange: !restored });
    this._publishState({ mdDirty: false });
    this._hooks.onMdSaved?.(result);
    this._emit('workspace-md-saved', result);
    return result;
  }

  /* ── Editor de código (.py) ── */

  clearCodeView(reason = '') {
    this._code.activeKey = null;
    this._code.range = null;
    this._code.offset = 0;
    this._code.resolution = { ok: false, reason };
    this._renderCodeEditor();
    this._publishState({ activeCodePath: '' });
  }

  async loadCodeForTest({
    candidatePaths = [],
    funcNames = [],
    forceReload = false,
    preserveView = false
  } = {}) {
    const mySeq = ++this._loadSeq;
    this._code.funcNames = Array.isArray(funcNames) ? [...funcNames] : [];

    if (!funcNames?.length && !candidatePaths?.length) {
      return this.clearCodeView('No hay ningún test seleccionado.');
    }

    if (!this._dirHandle) {
      return this.clearCodeView(
        'Selecciona la carpeta raíz del proyecto en el panel superior para ubicar automáticamente la función de cada test.'
      );
    }

    const loadFileObj = async item => {
      const key = item.path;
      let fileObj = this._code.files.get(key);
      if (!fileObj || (forceReload && fileObj.content === fileObj.savedContent)) {
        const text = (await (await item.handle.getFile()).text()).replace(/\r\n/g, '\n');
        if (mySeq !== this._loadSeq) return { stale: true };
        fileObj = {
          key,
          path: item.path,
          name: item.name,
          handle: item.handle,
          content: text,
          savedContent: text
        };
        this._code.files.set(key, fileObj);
      } else {
        fileObj.handle = item.handle;
      }
      return { stale: false, fileObj, range: locatePythonTest(fileObj.content, funcNames) };
    };

    let chosen = null;
    let fallbackExisting = null;
    let readError = null;

    for (const cand of candidatePaths) {
      const handle = await getFileHandleByPath(this._dirHandle, cand);
      if (mySeq !== this._loadSeq) return null;
      if (!handle) continue;
      try {
        const loaded = await loadFileObj({ handle, path: cand, name: handle.name });
        if (loaded.stale) return null;
        if (loaded.range) { chosen = loaded; break; }
        if (!fallbackExisting) fallbackExisting = loaded;
      } catch (e) {
        if (mySeq !== this._loadSeq) return null;
        if (!readError) readError = { path: cand, message: e.message };
      }
    }

    if (!chosen) {
      const baseNames = fallbackExisting
        ? []
        : [...new Set(candidatePaths.map(p => p.split('/').pop()).filter(Boolean))];
      const found = await findFileByNameOrFunc(this._dirHandle, baseNames, funcNames);
      if (mySeq !== this._loadSeq) return null;
      if (found) {
        try {
          const loaded = await loadFileObj(found);
          if (loaded.stale) return null;
          if (loaded.range || !fallbackExisting) chosen = loaded;
        } catch (e) {
          if (mySeq !== this._loadSeq) return null;
          if (!readError) readError = { path: found.path, message: e.message };
        }
      }
    }

    const finalChoice = chosen || fallbackExisting;
    if (!finalChoice) {
      const hint = readError
        ? `No se pudo leer ${readError.path}: ${readError.message}`
        : candidatePaths.length
          ? `No se encontró el archivo del test en el proyecto. Rutas probadas: ${candidatePaths.join(', ')}`
          : 'No se encontró una ruta de implementación ni en el .md ni en el CSV.';
      this.clearCodeView(hint);
      return null;
    }

    this._code.activeKey = finalChoice.fileObj.key;
    this._code.range = finalChoice.range;
    this._code.resolution = { ok: true, path: finalChoice.fileObj.path };

    this._renderCodeEditor();
    this._publishState({
      activeCodePath: finalChoice.fileObj.path,
      codeDirty: this.hasUnsavedCode(),
      status: 'ready'
    });

    if (!preserveView && this._code.range) this.jumpToCodeRange(false);

    this._hooks.onCodeResolved?.({ path: finalChoice.fileObj.path, range: finalChoice.range });
    return { path: finalChoice.fileObj.path, range: finalChoice.range };
  }

  jumpToCodeRange(focus = false) {
    const f = this._getActiveCodeFile();
    const r = this._code.range;
    if (!f || !r) {
      if (focus) showToast('No se ubicó la definición de este test en el archivo.', 'warn');
      return;
    }
    this._codeEd.scrollToLine(r.defLine, { focus });
  }

  async saveCode() {
    const f = this._getActiveCodeFile();
    if (!f) return;
    const wasDirty = f.content !== f.savedContent;

    let restored = false;
    if (typeof this._hooks.onValidatePySave === 'function') {
      const check = await this._hooks.onValidatePySave({ content: f.content, path: f.path });
      if (check?.restored && typeof check.content === 'string') {
        f.content = check.content.replace(/\r\n/g, '\n');
        this._code.range = locatePythonTest(f.content, this._code.funcNames);
        restored = true;
      }
    }

    if (restored) {
      const stillDirty = f.content !== f.savedContent;
      this._renderCodeEditor({ preserveScroll: true });
      this._publishState({ codeDirty: this.hasUnsavedCode() });
      this._emit('workspace-code-restored', {
        ok: false,
        saved: false,
        restoredOnly: true,
        path: f.path,
        restored: true,
        dirty: stillDirty
      });
      showToast(
        stillDirty
          ? `🛡 Formato restaurado en ${f.path}. Revisa los cambios y guarda nuevamente para confirmar.`
          : `🛡 Formato restaurado en ${f.path} (sin cambios pendientes por guardar).`,
        'warn'
      );
      return;
    }

    if (!wasDirty) return;

    try {
      if (f.handle && await ensurePermission(f.handle, true)) {
        const w = await f.handle.createWritable();
        await w.write(f.content);
        await w.close();
        f.savedContent = f.content;
        this._renderCodeEditor({ preserveScroll: true });
        this._publishState({ codeDirty: this.hasUnsavedCode() });
        this._hooks.onCodeSaved?.({ ok: true, path: f.path, restored });
        this._emit('workspace-code-saved', { ok: true, path: f.path, restored });
        showToast(
          restored
            ? `🛡 Estructura mínima restaurada y guardada en ${f.path}`
            : `✔ Guardado en ${f.path}`,
          restored ? 'warn' : 'ok'
        );
        return;
      }
      throw new Error('sin permiso de escritura');
    } catch (e) {
      this._renderCodeEditor();
      showToast(`No se pudo guardar directo (${e.message}). Descargando copia...`, 'warn');
      descargarBlob(new Blob([f.content], { type: 'text/plain;charset=utf-8' }), f.name);
      this._hooks.onCodeSaved?.({ ok: false, path: f.path, restored, downloaded: true, error: e.message });
    }
  }

  async reloadCleanFiles() {
    if (!this._dirHandle) return;
    for (const [, f] of this._code.files.entries()) {
      if (f.content !== f.savedContent) continue;
      try {
        const freshHandle = (await getFileHandleByPath(this._dirHandle, f.path)) || f.handle;
        if (!freshHandle) continue;
        const text = (await (await freshHandle.getFile()).text()).replace(/\r\n/g, '\n');
        f.handle = freshHandle;
        f.content = text;
        f.savedContent = text;
      } catch (_) {}
    }
  }

  async addTestBlockToFile({ relPath, testName, codeBlock }) {
    if (!this._dirHandle) {
      return { ok: false, error: 'No hay carpeta de proyecto conectada.' };
    }
    const cleanPath = normalizeRelPath(relPath);
    if (!cleanPath) {
      return { ok: false, error: 'No se especificó la ruta del archivo .py.' };
    }

    let fileObj = this._code.files.get(cleanPath) || null;
    let handle = fileObj?.handle || await getFileHandleByPath(this._dirHandle, cleanPath);
    let created = false;
    let content = '';

    if (fileObj) {
      content = fileObj.content;
    } else if (handle) {
      content = (await (await handle.getFile()).text()).replace(/\r\n/g, '\n');
    } else {
      handle = await ensureFileHandleForWrite(this._dirHandle, cleanPath);
      created = true;
      content = 'import pytest\n';
    }

    if (!handle) {
      return { ok: false, error: `No se pudo abrir ni crear ${cleanPath}.` };
    }

    const existingRange = locatePythonTest(content, [testName]);
    if (!existingRange) {
      content = ensurePytestImport(content);
      content = content.trim() ? `${content.trimEnd()}\n\n\n${codeBlock}\n` : `${codeBlock}\n`;
    }

    if (!await ensurePermission(handle, true)) {
      return { ok: false, error: `Sin permiso de escritura sobre ${cleanPath}.` };
    }
    const w = await handle.createWritable();
    await w.write(content);
    await w.close();

    const fileName = cleanPath.split('/').pop() || cleanPath;
    if (fileObj) {
      fileObj.handle = handle;
      fileObj.content = content;
      fileObj.savedContent = content;
    } else {
      this._code.files.set(cleanPath, {
        key: cleanPath,
        path: cleanPath,
        name: fileName,
        handle,
        content,
        savedContent: content
      });
    }

    return { ok: true, path: cleanPath, created, existed: Boolean(existingRange) };
  }

  async removeTestBlockFromFile({ candidatePaths = [], funcNames = [] } = {}) {
    if (!this._dirHandle || !funcNames.length) return { ok: false, removed: false, path: '' };

    let target = null;
    for (const cand of candidatePaths) {
      const cached = this._code.files.get(cand);
      if (cached) {
        const range = locatePythonTest(cached.content, funcNames);
        if (range) {
          target = { fileObj: cached, handle: cached.handle, path: cached.path, content: cached.content, range };
          break;
        }
      }
      const handle = await getFileHandleByPath(this._dirHandle, cand);
      if (!handle) continue;
      try {
        const content = (await (await handle.getFile()).text()).replace(/\r\n/g, '\n');
        const range = locatePythonTest(content, funcNames);
        if (range) {
          target = { fileObj: cached || null, handle, path: cand, content, range };
          break;
        }
      } catch (_) {}
    }

    if (!target) {
      const baseNames = [...new Set(candidatePaths.map(p => p.split('/').pop()).filter(Boolean))];
      const found = await findFileByNameOrFunc(this._dirHandle, baseNames, funcNames);
      if (found) {
        const cached = this._code.files.get(found.path) || null;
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
    updated = updated.trim() ? updated.trimEnd() + '\n' : '';

    if (typeof this._hooks.onValidatePySave === 'function') {
      const check = await this._hooks.onValidatePySave({ content: updated, path: target.path });
      if (check?.restored && typeof check.content === 'string') {
        updated = check.content.replace(/\r\n/g, '\n');
      }
    }

    if (!await ensurePermission(target.handle, true)) {
      return { ok: false, removed: false, path: target.path, error: 'Sin permiso de escritura' };
    }
    const w = await target.handle.createWritable();
    await w.write(updated);
    await w.close();

    if (target.fileObj) {
      target.fileObj.content = updated;
      target.fileObj.savedContent = updated;
    } else if (this._code.files.has(target.path)) {
      const f = this._code.files.get(target.path);
      f.content = updated;
      f.savedContent = updated;
    }

    return { ok: true, removed: true, path: target.path };
  }

  /**
   * Extrae los bloques de código Python de una lista de especificaciones
   * `[{ name, candidatePaths, funcNames }]` sin alterar el estado visual.
   */
  async collectTestsCode(specs = []) {
    const result = new Map();
    if (!specs?.length) return result;

    const localFiles = new Map();
    const missingPaths = new Set();

    const readByPath = async candPath => {
      if (localFiles.has(candPath)) return localFiles.get(candPath);
      if (missingPaths.has(candPath)) return null;

      const cachedEd = this._code.files.get(candPath);
      if (cachedEd) {
        const entry = { path: cachedEd.path, content: cachedEd.content };
        localFiles.set(candPath, entry);
        return entry;
      }

      if (!this._dirHandle) {
        missingPaths.add(candPath);
        return null;
      }

      const handle = await getFileHandleByPath(this._dirHandle, candPath);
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

    for (const sp of specs) {
      if (!sp?.name) continue;
      const candidates = sp.candidatePaths || [];
      const funcNames = sp.funcNames || [];
      let found = null;

      for (const cand of candidates) {
        const fileEntry = await readByPath(cand);
        if (!fileEntry) continue;
        const range = locatePythonTest(fileEntry.content, funcNames);
        if (range) { found = { fileEntry, range }; break; }
      }

      if (!found) {
        for (const pool of [localFiles.values(), this._code.files.values()]) {
          for (const f of pool) {
            const range = locatePythonTest(f.content, funcNames);
            if (range) { found = { fileEntry: { path: f.path, content: f.content }, range }; break; }
          }
          if (found) break;
        }
      }

      if (!found && this._dirHandle) {
        const baseNames = [...new Set(candidates.map(p => p.split('/').pop()).filter(Boolean))];
        const diskHit = await findFileByNameOrFunc(this._dirHandle, baseNames, funcNames);
        if (diskHit) {
          let entry = localFiles.get(diskHit.path) || this._code.files.get(diskHit.path);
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
        result.set(sp.name, {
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

  /* ── Internos: sincronización de editores y split ── */

  _getActiveCodeFile() {
    return this._code.activeKey ? this._code.files.get(this._code.activeKey) || null : null;
  }

  _buildCodeMeta(f) {
    const hasFile = Boolean(f);
    const dirty = Boolean(f && f.content !== f.savedContent);
    const r = this._code.range;
    const hasRange = Boolean(r);
    const effectiveMode = (hasFile && hasRange && this._code.mode === 'func') ? 'func' : 'full';
    return {
      hasDocument: hasFile,
      dirty,
      fileTitle: hasFile ? `${f.path}${dirty ? ' *' : ''}` : 'Sin archivo cargado',
      mode: effectiveMode,
      modeDisabled: { full: !hasFile, func: !hasFile || !hasRange },
      highlightRange: r
    };
  }

  _renderCodeEditor({ preserveScroll = false } = {}) {
    const f = this._getActiveCodeFile();
    if (!f) {
      this._code.offset = 0;
      this._codeEd.setState({
        ...this._buildCodeMeta(null),
        emptyText: this._code.resolution?.reason ||
          'Selecciona la carpeta raíz del proyecto en el panel superior para ubicar automáticamente la función de cada test.'
      });
      return;
    }

    const prevScroll = preserveScroll ? this._codeEd.getScrollTop() : 0;
    const r = this._code.range;
    let text = f.content;
    let offset = 0;
    if (this._code.mode === 'func' && r) {
      const lines = f.content.split('\n');
      const start = Math.max(0, Math.min(r.startLine, lines.length - 1));
      const end = Math.max(start, Math.min(r.endLine, lines.length - 1));
      text = lines.slice(start, end + 1).join('\n');
      offset = start;
    }
    this._code.offset = offset;
    this._codeEd.setState({
      ...this._buildCodeMeta(f),
      value: text,
      lineOffset: offset
    });
    if (preserveScroll) {
      this._codeEd.setScrollTop(prevScroll);
    }
  }

  _onCodeEditorInput(rawValue) {
    const f = this._getActiveCodeFile();
    if (!f) return;
    const text = String(rawValue ?? '').replace(/\r\n/g, '\n');

    if (this._code.mode === 'func' && this._code.range) {
      const r = this._code.range;
      const allLines = f.content.split('\n');
      const newLines = text.split('\n');
      const oldCount = r.endLine - r.startLine + 1;
      allLines.splice(r.startLine, oldCount, ...newLines);
      f.content = allLines.join('\n');
      r.endLine = r.startLine + newLines.length - 1;
      const relDef = newLines.findIndex(l => /^\s*(?:async\s+)?def\s+/.test(l));
      if (relDef >= 0) r.defLine = r.startLine + relDef;
      this._code.offset = r.startLine;
    } else {
      f.content = text;
      this._code.range = locatePythonTest(f.content, this._code.funcNames);
      this._code.offset = 0;
    }

    this._codeEd.setState({
      ...this._buildCodeMeta(f),
      lineOffset: this._code.offset
    });
    this._publishState({ codeDirty: this.hasUnsavedCode() });
  }

  _locateCurrentMdRange() {
    if (this._md.scope === 'story') {
      return locateMdStoryHeader(this._md.raw);
    }
    return locateMdTestCase(this._md.raw, {
      labelId: this._md.labelId,
      funcNames: this._md.funcNames
    });
  }

  _buildMdMeta({ updateModeOptions = false } = {}) {
    const hasDoc = this._md.hasDoc;
    const dirty = Boolean(hasDoc && (this._md.dirty || this._md.raw !== this._md.savedRaw));
    const r = this._md.range;
    const hasRange = Boolean(r);
    const isStory = this._md.scope === 'story';
    const fileName = this._md.fileName || 'documentacion.md';
    const effectiveMode = (hasDoc && hasRange && this._md.mode === 'func') ? 'func' : 'full';
    const meta = {
      hasDocument: hasDoc,
      dirty,
      fileTitle: hasDoc ? `${fileName}${dirty ? ' *' : ''}` : 'Sin archivo .md',
      rangeLabel: isStory ? 'Rango de historia y criterios' : 'Rango del test',
      mode: effectiveMode,
      modeDisabled: { full: !hasDoc, func: !hasDoc || !hasRange },
      highlightRange: r
    };
    if (updateModeOptions) {
      meta.modeOptions = [
        { value: 'full', label: 'Archivo' },
        {
          value: 'func',
          label: isStory ? 'Solo historia' : 'Solo test',
          title: isStory
            ? 'Editar únicamente la Historia de Usuario y Criterios de Aceptación en el .md'
            : 'Editar únicamente el bloque de este test en el .md'
        }
      ];
    }
    return meta;
  }

  _renderMdEditor({ jump = false, preserveScroll = false, preserveFocusRange = false, updateModeOptions = false } = {}) {
    if (!this._md.hasDoc) {
      this._md.range = null;
      this._md.offset = 0;
      this._mdEd.setState(this._buildMdMeta({ updateModeOptions }));
      return;
    }

    const keepCurrentRange = preserveFocusRange
      && this._mdEd.hasFocus()
      && this._md.mode === 'func'
      && Boolean(this._md.range);

    if (!keepCurrentRange) {
      this._md.range = this._locateCurrentMdRange();
    }

    const prevScroll = this._mdEd.getScrollTop();
    const r = this._md.range;
    let text = this._md.raw;
    let offset = 0;
    if (this._md.mode === 'func' && r) {
      const lines = this._md.raw.split('\n');
      const start = Math.max(0, Math.min(r.startLine, lines.length - 1));
      const end = Math.max(start, Math.min(r.endLine, lines.length - 1));
      text = lines.slice(start, end + 1).join('\n');
      offset = start;
    }
    this._md.offset = offset;

    this._mdEd.setState({
      ...this._buildMdMeta({ updateModeOptions }),
      value: text,
      lineOffset: offset
    });

    if (jump && this._md.range) {
      this.jumpToMdRange(false);
    } else if (preserveScroll) {
      this._mdEd.setScrollTop(prevScroll);
    }
  }

  _onMdEditorInput(rawValue) {
    if (!this._md.hasDoc) return;
    const text = String(rawValue ?? '').replace(/\r\n/g, '\n');

    if (this._md.mode === 'func' && this._md.range) {
      const r = this._md.range;
      const allLines = (this._md.raw || '').split('\n');
      const newLines = text.split('\n');
      const oldCount = r.endLine - r.startLine + 1;
      allLines.splice(r.startLine, oldCount, ...newLines);
      this._md.raw = allLines.join('\n');
      r.endLine = r.startLine + newLines.length - 1;
      const defRe = this._md.scope === 'story'
        ? /^[ \t]*##\s+Historia de Usuario\b/i
        : /^[ \t]*#{3,4}\s+Caso de Prueba\b/i;
      const relDef = newLines.findIndex(l => defRe.test(l));
      r.defLine = relDef >= 0 ? r.startLine + relDef : r.startLine;
      this._md.offset = r.startLine;
    } else {
      this._md.raw = text;
      this._md.range = this._locateCurrentMdRange();
      this._md.offset = 0;
    }

    this._md.dirty = this._md.raw !== this._md.savedRaw;
    this._mdEd.setState({
      ...this._buildMdMeta(),
      lineOffset: this._md.offset
    });
    this._publishState({ mdDirty: this._md.dirty });

    const detail = { raw: this._md.raw, dirty: this._md.dirty };
    this._hooks.onMdChange?.(detail);
    this._emit('workspace-md-change', detail);

    clearTimeout(this._mdSyncTimer);
    this._mdSyncTimer = setTimeout(() => {
      this._mdSyncTimer = null;
      const syncPayload = { raw: this._md.raw, dirty: this._md.dirty };
      this._hooks.onMdSync?.(syncPayload);
      this._emit('workspace-md-sync', syncPayload);
    }, MD_SYNC_DEBOUNCE_MS);
  }

  _applyLayoutVisual() {
    const isMdRight = this._rightMode === 'md';
    const isMdLeft = !isMdRight && this._docViewMode === 'md';

    this._split.classList.toggle('is-md-right', isMdRight);
    this._docSwitchWrap.classList.toggle('hidden', isMdRight);

    this._paneLeft.classList.toggle('hidden', isMdLeft);
    this._sheetEl.setVisible(!isMdLeft);
    this._mdEd.setVisible(isMdRight || isMdLeft);
    this._codeEd.setVisible(!isMdRight);
    this._docSwitch.setValue(this._docViewMode, { silent: true });
  }

  _resolveEditorTheme() {
    const explicit = this.editorTheme;
    if (explicit) return explicit;
    return this.theme === 'default' ? 'default' : 'dark';
  }

  _syncTheme() {
    const t = this.theme;
    const edTheme = this._resolveEditorTheme();
    this._styles.setTheme(t);
    this._sheetEl.theme = t;
    this._docSwitch.theme = t;
    this._mdEd.theme = edTheme;
    this._codeEd.theme = edTheme;
  }

  _bindSplitEvents() {
    this._handle.addEventListener('mousedown', () => {
      this._dragging = true;
      this._handle.classList.add('dragging');
      document.body.style.cursor = 'col-resize';
      document.body.style.userSelect = 'none';
    });
  }

  _handleSplitDragMove(e) {
    if (!this._dragging) return;
    const rect = this._split.getBoundingClientRect();
    if (!rect.width) return;
    const pct = Math.max(25, Math.min(72, ((e.clientX - rect.left) / rect.width) * 100));
    this._splitPct = Number(pct.toFixed(1));
    this._split.style.gridTemplateColumns = `minmax(300px, ${this._splitPct}%) 8px minmax(320px, 1fr)`;
  }

  _handleSplitDragEnd() {
    if (!this._dragging) return;
    this._dragging = false;
    this._handle.classList.remove('dragging');
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
    this._publishState({ splitPct: this._splitPct });
  }

  _publishState(patch) {
    setFeatureState(FEATURE_NAME, patch);
  }

  _emit(name, detail = {}) {
    this.dispatchEvent(new CustomEvent(name, { bubbles: true, composed: true, detail }));
  }
}

if (!customElements.get(TAG_NAME)) {
  customElements.define(TAG_NAME, QaWorkspace);
}

/** Estado global actual de la feature de espacio de trabajo. */
export function getWorkspaceState() {
  return getFeatureState(FEATURE_NAME);
}

export function createWorkspace(target = null, cfg = {}) {
  const el = setupFactory(target, TAG_NAME, {}, controllers);
  if (!el) return null;
  el.configure(cfg);
  return el;
}
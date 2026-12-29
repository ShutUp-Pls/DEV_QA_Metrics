// features/workspace/workspace.js — FEATURE: espacio de trabajo dividido del test (<qa-workspace>).
// Compone <qa-sheet> (ficha) + <qa-editor> (.md) + <qa-switch> flotante + divisor + <qa-editor> (.py).
//
// Reglas:
//   · Bebe solo de ../common.js, ../interactions.js y ../../components/index.js.
//   · Nunca importa de src/, de features/index.js ni de otras features.
//   · Administra el estado global `workspace` en ../interactions.js y reacciona a `projectRoute`.

import { ensurePermission, normalizeRelPath, QA_PRIORIDADES } from '../common.js';
import {
  WORKSPACE_INITIAL_STATE,
  registerFeatureState,
  getFeatureState,
  setFeatureState,
  bindFeatureController,
  unbindFeatureController
} from '../interactions.js';
import {
  escapeHtml,
  escapeRegExp,
  createStyleManager,
  setupFactory,
  getThemeAttr,
  setThemeAttr,
  setElementVisible,
  createSheet,
  createEditor,
  createSegmentedSwitch,
  createModal,
  renderBadge,
  showToast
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

/**
 * Añade (`skip = true`) o retira (`skip = false`) el decorador `@pytest.mark.skip` de un test.
 * No toca `skipif` ni otros markers. Devuelve `{ content, found, changed }`.
 */
export function setPythonTestSkip(content, funcNames, skip, reason = 'Omitido por QA') {
  const text = String(content || '').replace(/\r\n/g, '\n');
  const range = locatePythonTest(text, funcNames);
  if (!range) return { content: text, found: false, changed: false };

  const lines = text.split('\n');
  const skipRe = /^[ \t]*@pytest\.mark\.skip\b/;
  let at = -1;
  for (let i = range.startLine; i < range.defLine; i++) {
    if (skipRe.test(lines[i])) { at = i; break; }
  }

  if (skip) {
    if (at >= 0) return { content: text, found: true, changed: false };
    const indent = (lines[range.defLine].match(/^[ \t]*/) || [''])[0];
    const safe = String(reason).replace(/\\/g, '/').replace(/"/g, "'");
    lines.splice(range.defLine, 0, `${indent}@pytest.mark.skip(reason="${safe}")`);
    return { content: ensurePytestImport(lines.join('\n')), found: true, changed: true };
  }

  if (at < 0) return { content: text, found: true, changed: false };
  let end = at;
  let depth = 0;
  for (let i = at; i < range.defLine; i++) {
    for (const ch of lines[i]) {
      if (ch === '(') depth++;
      else if (ch === ')') depth--;
    }
    end = i;
    if (depth <= 0) break;
  }
  lines.splice(at, end - at + 1);
  return { content: lines.join('\n'), found: true, changed: true };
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

/** Localiza el bloque "### [ACx-yyy]" en el documento `.md`. */
export function locateMdTestCase(content, { labelId = '', funcNames = [] } = {}) {
  if (!content) return null;
  const lines = String(content).split('\n');
  let startLine = -1;

  if (labelId) {
    const idPattern = String(labelId).split(/[-_]/).map(escapeRegExp).join('[-_]');
    const reId = new RegExp(`^[ \\t]*###\\s+\\[${idPattern}\\]`, 'i');
    startLine = lines.findIndex(l => reId.test(l));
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
          if (/^###\s+\[[^\]]+\]/i.test(tr)) { hIdx = i; break; }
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
  const caseBoundaryRe = /^(?:#{2,3}\s|---+[ \t]*$)/;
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

  const stopRe = /^[ \t]*(?:##\s+Casos de Prueba\b|###\s+\[AC\d+[-_]\d+[a-z]?\])/i;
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

const PHASE_SETUP_RE = /^(?:async\s+)?with\b[^\n#]*\bfases\.setup\s*\(/;
const PHASE_EJECUCION_RE = /^(?:async\s+)?with\b[^\n#]*\bfases\.ejecucion\s*\(/;
const PHASE_VERIFICACION_RE = /^(?:async\s+)?with\b[^\n#]*\bfases\.verificacion\s*\(/;
const PHASE_TEARDOWN_RE = /^(?:async\s+)?with\b[^\n#]*\bfases\.teardown\s*\(/;
const TRY_STMT_RE = /^try\s*:/;
const TRY_CLAUSE_RE = /^(?:except\b|else\s*:)/;
const FINALLY_STMT_RE = /^finally\s*:/;
const DEFAULT_EJECUCION_SKIP = 'pytest.skip("Pendiente de implementación")';

function buildDefaultTestPhasesLines(ind1Len) {
  const ind1 = ' '.repeat(ind1Len);
  const ind2 = ' '.repeat(ind1Len + 4);
  const ind3 = ' '.repeat(ind1Len + 8);
  return [
    `${ind1}with fases.setup():`,
    `${ind2}pass`,
    '',
    `${ind1}try:`,
    `${ind2}with fases.ejecucion():`,
    `${ind3}${DEFAULT_EJECUCION_SKIP}`,
    '',
    `${ind2}with fases.verificacion():`,
    `${ind3}pass`,
    `${ind1}finally:`,
    `${ind2}with fases.teardown():`,
    `${ind3}pass`
  ];
}

function findDefParamBounds(lines, defLine, headerEnd) {
  const first = lines[defLine];
  const openMatch = first.match(/^[ \t]*(?:async\s+)?def\s+[A-Za-z_][A-Za-z0-9_]*\s*\(/);
  if (!openMatch) return null;
  const openCol = openMatch[0].length - 1;

  let quote = null;
  let tripleQuote = null;
  let depth = 0;

  for (let k = defLine; k <= headerEnd; k++) {
    const line = lines[k];
    const startCol = k === defLine ? openCol : 0;
    for (let i = startCol; i < line.length; i++) {
      const ch = line[i];
      if (tripleQuote) {
        if (ch === '\\') { i++; continue; }
        if (line.startsWith(tripleQuote, i)) { tripleQuote = null; i += 2; }
        continue;
      }
      if (quote) {
        if (ch === '\\') { i++; continue; }
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === '#') break;
      if (ch === '"' || ch === "'") {
        const tri = ch + ch + ch;
        if (line.startsWith(tri, i)) { tripleQuote = tri; i += 2; }
        else quote = ch;
        continue;
      }
      if (ch === '(' || ch === '[' || ch === '{') {
        depth++;
      } else if (ch === ')' || ch === ']' || ch === '}') {
        depth--;
        if (depth === 0 && ch === ')') {
          return { openLine: defLine, openCol, closeLine: k, closeCol: i };
        }
      }
    }
  }
  return null;
}

function parseTopLevelParamNames(lines, bounds) {
  const chunks = [];
  let cur = '';
  let quote = null;
  let tripleQuote = null;
  let depth = 0;

  for (let k = bounds.openLine; k <= bounds.closeLine; k++) {
    const line = lines[k];
    const from = k === bounds.openLine ? bounds.openCol + 1 : 0;
    const to = k === bounds.closeLine ? bounds.closeCol : line.length;
    for (let i = from; i < to; i++) {
      const ch = line[i];
      if (tripleQuote) {
        cur += ch;
        if (ch === '\\' && i + 1 < to) { cur += line[++i]; continue; }
        if (line.slice(i, to).startsWith(tripleQuote)) {
          cur += tripleQuote.slice(1);
          i += 2;
          tripleQuote = null;
        }
        continue;
      }
      if (quote) {
        cur += ch;
        if (ch === '\\' && i + 1 < to) { cur += line[++i]; continue; }
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === '#') break;
      if (ch === '"' || ch === "'") {
        const tri = ch + ch + ch;
        if (line.slice(i, to).startsWith(tri)) {
          tripleQuote = tri;
          cur += tri;
          i += 2;
        } else {
          quote = ch;
          cur += ch;
        }
        continue;
      }
      if (ch === '(' || ch === '[' || ch === '{') {
        depth++;
        cur += ch;
      } else if (ch === ')' || ch === ']' || ch === '}') {
        if (depth > 0) depth--;
        cur += ch;
      } else if (ch === ',' && depth === 0) {
        if (cur.trim()) chunks.push(cur.trim());
        cur = '';
      } else {
        cur += ch;
      }
    }
    if (k < bounds.closeLine) cur += ' ';
  }
  if (cur.trim()) chunks.push(cur.trim());

  return chunks
    .map(c => c.split(/[=:]/)[0].replace(/^\s*\*+/, '').trim())
    .filter(Boolean);
}

function ensureDefHasParam(lines, defLine, headerEnd, paramName = 'fases') {
  const bounds = findDefParamBounds(lines, defLine, headerEnd);
  if (!bounds) return { mutated: false, deltaLines: 0 };

  const names = parseTopLevelParamNames(lines, bounds);
  if (names.includes(paramName)) return { mutated: false, deltaLines: 0 };

  if (bounds.openLine === bounds.closeLine) {
    const line = lines[bounds.closeLine];
    const inside = line.slice(bounds.openCol + 1, bounds.closeCol);
    const trimmed = inside.trim();
    const replacement = !trimmed
      ? paramName
      : (trimmed.endsWith(',') ? `${inside.trimEnd()} ${paramName}` : `${inside.trimEnd()}, ${paramName}`);
    lines[bounds.closeLine] = line.slice(0, bounds.openCol + 1) + replacement + line.slice(bounds.closeCol);
    return { mutated: true, deltaLines: 0 };
  }

  const closeLineText = lines[bounds.closeLine];
  const beforeClose = closeLineText.slice(0, bounds.closeCol);
  if (beforeClose.trim() === '') {
    let lastParamIdx = -1;
    for (let k = bounds.closeLine - 1; k >= bounds.openLine; k--) {
      const seg = k === bounds.openLine ? lines[k].slice(bounds.openCol + 1) : lines[k];
      const { code } = splitTrailingPyComment(seg);
      if (code.trim()) { lastParamIdx = k; break; }
    }
    if (lastParamIdx >= 0 && names.length > 0) {
      const { code, comment } = splitTrailingPyComment(lines[lastParamIdx]);
      if (!code.trimEnd().endsWith(',')) {
        lines[lastParamIdx] = `${code.trimEnd()},${comment ? '  ' + comment : ''}`;
      }
    }
    const paramIndent = lastParamIdx > bounds.openLine
      ? ' '.repeat(indentLen(lines[lastParamIdx]))
      : ' '.repeat(indentLen(lines[defLine]) + 4);
    lines.splice(bounds.closeLine, 0, `${paramIndent}${paramName},`);
    return { mutated: true, deltaLines: 1 };
  }

  const trimmed = beforeClose.trimEnd();
  const suffix = trimmed.endsWith(',') ? ` ${paramName}` : `, ${paramName}`;
  lines[bounds.closeLine] = trimmed + suffix + closeLineText.slice(bounds.closeCol);
  return { mutated: true, deltaLines: 0 };
}

function inspectFunctionDocstring(lines, bodyStart, bodyEnd, baseIndent) {
  let idx = bodyStart;
  while (idx <= bodyEnd) {
    const t = lines[idx].trim();
    if (!t || t.startsWith('#')) { idx++; continue; }
    break;
  }
  if (idx > bodyEnd || indentLen(lines[idx]) <= baseIndent) {
    return { hasDocstring: false, docEnd: bodyStart - 1 };
  }

  const first = lines[idx].trim();
  const triMatch = first.match(/^[rRuUfFbB]{0,2}("""|''')/);
  if (triMatch) {
    const quote = triMatch[1];
    const restSame = first.slice(triMatch[0].length);
    const closeSame = restSame.indexOf(quote);
    if (closeSame >= 0) {
      const tail = restSame.slice(closeSame + 3).trim();
      if (!tail || tail.startsWith('#')) {
        return { hasDocstring: true, docStart: idx, docEnd: idx };
      }
      return { hasDocstring: false, docEnd: bodyStart - 1 };
    }
    for (let k = idx + 1; k <= bodyEnd; k++) {
      if (lines[k].indexOf(quote) >= 0) {
        return { hasDocstring: true, docStart: idx, docEnd: k };
      }
    }
  }
  return { hasDocstring: false, docEnd: bodyStart - 1 };
}

function inspectCompoundHeader(lines, startIdx, limitIdx) {
  let lex = { tripleQuote: null, singleQuote: null, bracketDepth: 0, lineContinuation: false };
  for (let k = startIdx; k <= limitIdx; k++) {
    const line = lines[k];
    lex = scanPythonLine(line, lex);
    if (!lex.tripleQuote && !lex.singleQuote && lex.bracketDepth === 0 && !lex.lineContinuation) {
      const { code, comment } = splitTrailingPyComment(line);
      let quote = null;
      let depth = 0;
      let colonIdx = -1;
      for (let i = 0; i < code.length; i++) {
        const ch = code[i];
        if (quote) {
          if (ch === '\\') { i++; continue; }
          if (ch === quote) quote = null;
        } else if (ch === '"' || ch === "'") {
          quote = ch;
        } else if (ch === '(' || ch === '[' || ch === '{') {
          depth++;
        } else if (ch === ')' || ch === ']' || ch === '}') {
          if (depth > 0) depth--;
        } else if (ch === ':' && depth === 0) {
          colonIdx = i;
          break;
        }
      }
      const hasColon = colonIdx >= 0;
      const inlineBody = hasColon && code.slice(colonIdx + 1).trim().length > 0;
      return { headerEnd: k, hasColon, inlineBody, code, comment };
    }
  }
  const { code, comment } = splitTrailingPyComment(lines[startIdx]);
  return { headerEnd: startIdx, hasColon: false, inlineBody: false, code, comment };
}

function findBlockBounds(lines, startIdx, limitIdx, blockIndent) {
  const hdr = inspectCompoundHeader(lines, startIdx, limitIdx);
  if (hdr.inlineBody) {
    return {
      start: startIdx,
      headerEnd: hdr.headerEnd,
      end: hdr.headerEnd,
      indent: blockIndent,
      hasStmt: true,
      inlineBody: true,
      hasColon: hdr.hasColon
    };
  }

  let end = hdr.headerEnd;
  let hasStmt = false;
  let lex = { tripleQuote: null, singleQuote: null, bracketDepth: 0, lineContinuation: false };

  for (let k = hdr.headerEnd + 1; k <= limitIdx; k++) {
    const line = lines[k];
    const t = line.trim();
    const inCont = Boolean(lex.tripleQuote || lex.singleQuote || lex.bracketDepth > 0 || lex.lineContinuation);
    if (inCont) {
      if (t) end = k;
      lex = scanPythonLine(line, lex);
      continue;
    }
    if (!t) continue;
    const ind = indentLen(line);
    if (ind <= blockIndent) {
      if (!t.startsWith('#')) break;
      let nextCode = k + 1;
      while (nextCode <= limitIdx && (!lines[nextCode].trim() || lines[nextCode].trim().startsWith('#'))) nextCode++;
      if (nextCode > limitIdx || indentLen(lines[nextCode]) <= blockIndent) break;
    }
    end = k;
    if (!t.startsWith('#')) hasStmt = true;
    lex = scanPythonLine(line, lex);
  }

  return {
    start: startIdx,
    headerEnd: hdr.headerEnd,
    end,
    indent: blockIndent,
    hasStmt,
    inlineBody: false,
    hasColon: hdr.hasColon
  };
}

function findChildPhaseBlock(lines, startIdx, endIdx, parentIndent, patternRe) {
  let lex = { tripleQuote: null, singleQuote: null, bracketDepth: 0, lineContinuation: false };
  let childIndent = null;

  for (let k = startIdx; k <= endIdx; k++) {
    const line = lines[k];
    const inCont = Boolean(lex.tripleQuote || lex.singleQuote || lex.bracketDepth > 0 || lex.lineContinuation);
    if (inCont) {
      lex = scanPythonLine(line, lex);
      continue;
    }
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const ind = indentLen(line);
    if (ind <= parentIndent) break;
    if (childIndent === null || ind < childIndent) childIndent = ind;
    lex = scanPythonLine(line, lex);
  }
  if (childIndent === null) return null;

  lex = { tripleQuote: null, singleQuote: null, bracketDepth: 0, lineContinuation: false };
  for (let k = startIdx; k <= endIdx; k++) {
    const line = lines[k];
    const inCont = Boolean(lex.tripleQuote || lex.singleQuote || lex.bracketDepth > 0 || lex.lineContinuation);
    if (inCont) {
      lex = scanPythonLine(line, lex);
      continue;
    }
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const ind = indentLen(line);
    if (ind <= parentIndent) break;
    if (ind === childIndent) {
      const { code } = splitTrailingPyComment(t);
      if (patternRe.test(code)) {
        return findBlockBounds(lines, k, endIdx, ind);
      }
    }
    lex = scanPythonLine(line, lex);
  }
  return null;
}

function scanTopLevelBlocks(lines, startIdx, endIdx, baseIndent) {
  let lex = { tripleQuote: null, singleQuote: null, bracketDepth: 0, lineContinuation: false };
  let topIndent = null;

  for (let k = startIdx; k <= endIdx; k++) {
    const line = lines[k];
    const inCont = Boolean(lex.tripleQuote || lex.singleQuote || lex.bracketDepth > 0 || lex.lineContinuation);
    if (inCont) {
      lex = scanPythonLine(line, lex);
      continue;
    }
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const ind = indentLen(line);
    if (ind <= baseIndent) break;
    if (topIndent === null || ind < topIndent) topIndent = ind;
    lex = scanPythonLine(line, lex);
  }

  const effectiveTop = topIndent ?? (baseIndent + 4);
  const blocks = [];
  lex = { tripleQuote: null, singleQuote: null, bracketDepth: 0, lineContinuation: false };

  for (let k = startIdx; k <= endIdx; k++) {
    const line = lines[k];
    const inCont = Boolean(lex.tripleQuote || lex.singleQuote || lex.bracketDepth > 0 || lex.lineContinuation);
    if (inCont) {
      lex = scanPythonLine(line, lex);
      continue;
    }
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const ind = indentLen(line);
    if (ind <= baseIndent) break;
    if (ind !== effectiveTop) {
      lex = scanPythonLine(line, lex);
      continue;
    }

    const { code } = splitTrailingPyComment(t);
    let kind = 'other';
    if (PHASE_SETUP_RE.test(code)) kind = 'setup';
    else if (TRY_STMT_RE.test(code)) kind = 'try';
    else if (TRY_CLAUSE_RE.test(code)) kind = 'try-clause';
    else if (FINALLY_STMT_RE.test(code)) kind = 'finally';
    else if (PHASE_EJECUCION_RE.test(code)) kind = 'ejecucion';
    else if (PHASE_VERIFICACION_RE.test(code)) kind = 'verificacion';
    else if (PHASE_TEARDOWN_RE.test(code)) kind = 'teardown';

    if (kind !== 'other') {
      const bounds = findBlockBounds(lines, k, endIdx, ind);
      blocks.push({ kind, ...bounds });
      k = bounds.end;
      lex = { tripleQuote: null, singleQuote: null, bracketDepth: 0, lineContinuation: false };
      continue;
    }
    lex = scanPythonLine(line, lex);
  }

  return { blocks, topIndent: effectiveTop };
}

function hasExecutableCode(rawLines) {
  let lex = { tripleQuote: null, singleQuote: null, bracketDepth: 0, lineContinuation: false };
  for (const line of rawLines) {
    const inCont = Boolean(lex.tripleQuote || lex.singleQuote || lex.bracketDepth > 0 || lex.lineContinuation);
    const t = line.trim();
    if (!inCont && t && !t.startsWith('#')) return true;
    lex = scanPythonLine(line, lex);
  }
  return false;
}

function trimBlankEdgeLines(rawLines) {
  let s = 0;
  let e = rawLines.length - 1;
  while (s <= e && !rawLines[s].trim()) s++;
  while (e >= s && !rawLines[e].trim()) e--;
  return s <= e ? rawLines.slice(s, e + 1) : [];
}

function reindentBlock(rawLines, targetIndent) {
  let lex = { tripleQuote: null, singleQuote: null, bracketDepth: 0, lineContinuation: false };
  const outsideTri = [];
  let minInd = Infinity;

  for (let i = 0; i < rawLines.length; i++) {
    const inTri = Boolean(lex.tripleQuote);
    outsideTri.push(!inTri);
    if (!inTri && rawLines[i].trim()) {
      const ind = indentLen(rawLines[i]);
      if (ind < minInd) minInd = ind;
    }
    lex = scanPythonLine(rawLines[i], lex);
  }

  if (!Number.isFinite(minInd)) return rawLines.map(l => (l.trim() ? l : ''));
  const delta = targetIndent - minInd;
  if (delta === 0) return [...rawLines];

  return rawLines.map((line, i) => {
    if (!outsideTri[i]) return line;
    if (!line.trim()) return '';
    if (delta > 0) return ' '.repeat(delta) + line;
    const expanded = line.replace(/^[ \t]*/, m => m.replace(/\t/g, '    '));
    const curInd = indentLen(expanded);
    return ' '.repeat(Math.max(0, curInd + delta)) + expanded.trimStart();
  });
}

function fixPhaseBlockLines(rawBlockLines, targetIndent, defaultStmt) {
  const out = reindentBlock(rawBlockLines, targetIndent);
  if (!out.length) return out;
  const hdr = inspectCompoundHeader(out, 0, out.length - 1);
  if (!hdr.hasColon) {
    out[hdr.headerEnd] = `${hdr.code}:${hdr.comment ? '  ' + hdr.comment : ''}`;
  }
  if (!hdr.inlineBody && !hasExecutableCode(out.slice(hdr.headerEnd + 1))) {
    out.splice(hdr.headerEnd + 1, 0, `${' '.repeat(targetIndent + 4)}${defaultStmt}`);
  }
  return out;
}

function ensureTestPhasesStructure(lines, defLine, headerEnd, endLine) {
  const baseIndent = indentLen(lines[defLine]);
  const bodyStart = headerEnd + 1;
  const bodyEnd = endLine;
  const ind1Len = baseIndent + 4;
  const ind1 = ' '.repeat(ind1Len);
  const ind2 = ' '.repeat(ind1Len + 4);
  const ind3 = ' '.repeat(ind1Len + 8);

  const doc = inspectFunctionDocstring(lines, bodyStart, bodyEnd, baseIndent);
  const afterDoc = doc.hasDocstring ? doc.docEnd + 1 : bodyStart;
  const rawAfterDoc = afterDoc <= bodyEnd ? lines.slice(afterDoc, bodyEnd + 1) : [];

  // 1) Sin sentencias ejecutables tras la firma/docstring: insertar plantilla completa de fases
  if (!hasExecutableCode(rawAfterDoc)) {
    const template = buildDefaultTestPhasesLines(ind1Len);
    lines.splice(afterDoc, Math.max(0, bodyEnd - afterDoc + 1), ...template);
    return { mutated: true, needsPytestImport: true };
  }

  const { blocks } = scanTopLevelBlocks(lines, afterDoc, bodyEnd, baseIndent);

  // Emparejar cada try con sus except/else y finally hermanos
  const tryGroups = [];
  for (let i = 0; i < blocks.length; i++) {
    if (blocks[i].kind !== 'try') continue;
    const tryBlock = blocks[i];
    let clausesEnd = tryBlock.end;
    let finallyBlock = null;
    let j = i + 1;
    while (j < blocks.length && blocks[j].kind === 'try-clause') {
      clausesEnd = blocks[j].end;
      j++;
    }
    if (j < blocks.length && blocks[j].kind === 'finally') {
      finallyBlock = blocks[j];
    }
    const ejecucionBlock = findChildPhaseBlock(
      lines,
      tryBlock.headerEnd + 1,
      tryBlock.end,
      tryBlock.indent,
      PHASE_EJECUCION_RE
    );
    const verificacionBlock = findChildPhaseBlock(
      lines,
      tryBlock.headerEnd + 1,
      tryBlock.end,
      tryBlock.indent,
      PHASE_VERIFICACION_RE
    );
    const teardownBlock = finallyBlock
      ? findChildPhaseBlock(lines, finallyBlock.headerEnd + 1, finallyBlock.end, finallyBlock.indent, PHASE_TEARDOWN_RE)
      : null;
    tryGroups.push({
      tryBlock,
      clausesEnd,
      finallyBlock,
      groupEnd: finallyBlock ? finallyBlock.end : clausesEnd,
      ejecucionBlock,
      verificacionBlock,
      teardownBlock
    });
  }

  const setupBlock = blocks.find(b => b.kind === 'setup') || null;
  const primaryTry = tryGroups.find(g => g.ejecucionBlock && g.verificacionBlock && g.teardownBlock)
    || tryGroups.find(g => (g.ejecucionBlock || g.verificacionBlock) && g.teardownBlock)
    || tryGroups.find(g => g.ejecucionBlock || g.verificacionBlock || g.finallyBlock)
    || tryGroups[0]
    || null;

  const isAlreadyValid = Boolean(
    setupBlock?.hasColon && setupBlock.hasStmt &&
    primaryTry?.ejecucionBlock?.hasColon && primaryTry.ejecucionBlock.hasStmt &&
    primaryTry?.verificacionBlock?.hasColon && primaryTry.verificacionBlock.hasStmt &&
    primaryTry.finallyBlock &&
    primaryTry.teardownBlock?.hasColon && primaryTry.teardownBlock.hasStmt
  );
  if (isAlreadyValid) {
    return { mutated: false, needsPytestImport: false };
  }

  let needsPytestImport = false;
  const newSection = [];

  if (primaryTry) {
    const {
      tryBlock,
      clausesEnd,
      finallyBlock,
      groupEnd,
      ejecucionBlock,
      verificacionBlock,
      teardownBlock
    } = primaryTry;
    const tryIndLen = tryBlock.indent;
    const tryInd = ' '.repeat(tryIndLen);
    const tryInd2 = ' '.repeat(tryIndLen + 4);
    const tryInd3 = ' '.repeat(tryIndLen + 8);
    const consumedTrailing = [];

    // 2a) Región previa al try (setup obligatorio)
    if (setupBlock && setupBlock.end < tryBlock.start) {
      if (setupBlock.start > afterDoc) {
        newSection.push(...lines.slice(afterDoc, setupBlock.start));
      }
      const fixedSetup = fixPhaseBlockLines(
        lines.slice(setupBlock.start, setupBlock.end + 1),
        setupBlock.indent,
        'pass'
      );
      newSection.push(...fixedSetup);
      if (setupBlock.end + 1 < tryBlock.start) {
        newSection.push(...lines.slice(setupBlock.end + 1, tryBlock.start));
      }
    } else {
      const preLines = lines.slice(afterDoc, tryBlock.start);
      const trimmedPre = trimBlankEdgeLines(preLines);
      if (hasExecutableCode(trimmedPre)) {
        newSection.push(`${tryInd}with fases.setup():`);
        newSection.push(...reindentBlock(trimmedPre, tryIndLen + 4));
        newSection.push('');
      } else {
        if (trimmedPre.length) newSection.push(...trimmedPre);
        newSection.push(`${tryInd}with fases.setup():`, `${tryInd2}pass`, '');
      }
    }

    // 2b) Cuerpo del try (extraer teardown huérfano si quedó dentro del try sin finally)
    let tryEndEff = tryBlock.end;
    let extractedTeardownLines = null;
    if (!finallyBlock) {
      const nestedTeardown = findChildPhaseBlock(
        lines,
        tryBlock.headerEnd + 1,
        tryBlock.end,
        tryBlock.indent,
        PHASE_TEARDOWN_RE
      );
      if (nestedTeardown) {
        extractedTeardownLines = fixPhaseBlockLines(
          lines.slice(nestedTeardown.start, nestedTeardown.end + 1),
          tryIndLen + 4,
          'pass'
        );
        tryEndEff = nestedTeardown.start - 1;
        while (tryEndEff > tryBlock.headerEnd && !lines[tryEndEff].trim()) tryEndEff--;
      }
    }

    newSection.push(...lines.slice(tryBlock.start, tryBlock.headerEnd + 1));
    const ejInTry = ejecucionBlock && ejecucionBlock.end <= tryEndEff ? ejecucionBlock : null;
    const verInTry = verificacionBlock && verificacionBlock.end <= tryEndEff ? verificacionBlock : null;

    const standaloneEj = !ejInTry
      ? (blocks.find(b => b.kind === 'ejecucion' && b.start > groupEnd) || null)
      : null;
    const standaloneVer = !verInTry
      ? (blocks.find(b => b.kind === 'verificacion' && b.start > groupEnd) || null)
      : null;

    const formatEj = (blk, targetIndent) => {
      if (!blk.hasStmt) needsPytestImport = true;
      const raw = lines.slice(blk.start, blk.end + 1);
      return fixPhaseBlockLines(raw, targetIndent, DEFAULT_EJECUCION_SKIP);
    };

    if (ejInTry && verInTry) {
      const ordered = ejInTry.start <= verInTry.start
        ? [{ blk: ejInTry, role: 'ej' }, { blk: verInTry, role: 'ver' }]
        : [{ blk: verInTry, role: 'ver' }, { blk: ejInTry, role: 'ej' }];
      if (ordered[0].blk.start > tryBlock.headerEnd + 1) {
        newSection.push(...lines.slice(tryBlock.headerEnd + 1, ordered[0].blk.start));
      }
      newSection.push(
        ...(ordered[0].role === 'ej'
          ? formatEj(ejInTry, ejInTry.indent)
          : fixPhaseBlockLines(lines.slice(verInTry.start, verInTry.end + 1), verInTry.indent, 'pass'))
      );
      if (ordered[1].blk.start > ordered[0].blk.end + 1) {
        newSection.push(...lines.slice(ordered[0].blk.end + 1, ordered[1].blk.start));
      } else {
        newSection.push('');
      }
      newSection.push(
        ...(ordered[1].role === 'ej'
          ? formatEj(ejInTry, ejInTry.indent)
          : fixPhaseBlockLines(lines.slice(verInTry.start, verInTry.end + 1), verInTry.indent, 'pass'))
      );
      if (ordered[1].blk.end < tryEndEff) {
        newSection.push(...lines.slice(ordered[1].blk.end + 1, tryEndEff + 1));
      }
    } else if (ejInTry) {
      if (ejInTry.start > tryBlock.headerEnd + 1) {
        newSection.push(...lines.slice(tryBlock.headerEnd + 1, ejInTry.start));
      }
      newSection.push(...formatEj(ejInTry, ejInTry.indent));
      const afterEj = ejInTry.end < tryEndEff ? lines.slice(ejInTry.end + 1, tryEndEff + 1) : [];
      const trimmedAfterEj = trimBlankEdgeLines(afterEj);
      if (standaloneVer) {
        consumedTrailing.push(standaloneVer);
        if (trimmedAfterEj.length) newSection.push(...afterEj);
        else newSection.push('');
        newSection.push(...fixPhaseBlockLines(
          lines.slice(standaloneVer.start, standaloneVer.end + 1),
          tryIndLen + 4,
          'pass'
        ));
      } else if (hasExecutableCode(trimmedAfterEj)) {
        newSection.push('', `${tryInd2}with fases.verificacion():`, ...reindentBlock(trimmedAfterEj, tryIndLen + 8));
      } else {
        newSection.push('', `${tryInd2}with fases.verificacion():`);
        if (trimmedAfterEj.length) newSection.push(...reindentBlock(trimmedAfterEj, tryIndLen + 8));
        newSection.push(`${tryInd3}pass`);
      }
    } else if (verInTry) {
      const beforeVer = verInTry.start > tryBlock.headerEnd + 1
        ? lines.slice(tryBlock.headerEnd + 1, verInTry.start)
        : [];
      const trimmedBeforeVer = trimBlankEdgeLines(beforeVer);
      if (standaloneEj) {
        consumedTrailing.push(standaloneEj);
        if (trimmedBeforeVer.length) newSection.push(...beforeVer);
        newSection.push(...formatEj(standaloneEj, tryIndLen + 4), '');
      } else if (hasExecutableCode(trimmedBeforeVer)) {
        newSection.push(`${tryInd2}with fases.ejecucion():`, ...reindentBlock(trimmedBeforeVer, tryIndLen + 8), '');
      } else {
        newSection.push(`${tryInd2}with fases.ejecucion():`);
        if (trimmedBeforeVer.length) newSection.push(...reindentBlock(trimmedBeforeVer, tryIndLen + 8));
        newSection.push(`${tryInd3}${DEFAULT_EJECUCION_SKIP}`, '');
        needsPytestImport = true;
      }
      newSection.push(...fixPhaseBlockLines(
        lines.slice(verInTry.start, verInTry.end + 1),
        verInTry.indent,
        'pass'
      ));
      if (verInTry.end < tryEndEff) {
        newSection.push(...lines.slice(verInTry.end + 1, tryEndEff + 1));
      }
    } else {
      const innerTryLines = tryEndEff > tryBlock.headerEnd
        ? lines.slice(tryBlock.headerEnd + 1, tryEndEff + 1)
        : [];
      const trimmedTry = trimBlankEdgeLines(innerTryLines);
      if (standaloneEj) {
        consumedTrailing.push(standaloneEj);
        newSection.push(...formatEj(standaloneEj, tryIndLen + 4));
      } else if (hasExecutableCode(trimmedTry)) {
        newSection.push(`${tryInd2}with fases.ejecucion():`, ...reindentBlock(trimmedTry, tryIndLen + 8));
      } else {
        newSection.push(`${tryInd2}with fases.ejecucion():`, `${tryInd3}${DEFAULT_EJECUCION_SKIP}`);
        needsPytestImport = true;
      }
      if (standaloneVer) {
        consumedTrailing.push(standaloneVer);
        newSection.push('', ...fixPhaseBlockLines(
          lines.slice(standaloneVer.start, standaloneVer.end + 1),
          tryIndLen + 4,
          'pass'
        ));
      } else {
        newSection.push('', `${tryInd2}with fases.verificacion():`, `${tryInd3}pass`);
      }
    }

    // 2c) Cláusulas except/else originales
    if (clausesEnd > tryBlock.end) {
      newSection.push(...lines.slice(tryBlock.end + 1, clausesEnd + 1));
    }

    // 2d) Bloque finally + with fases.teardown()
    if (finallyBlock) {
      newSection.push(...lines.slice(finallyBlock.start, finallyBlock.headerEnd + 1));
      if (teardownBlock) {
        if (teardownBlock.start > finallyBlock.headerEnd + 1) {
          newSection.push(...lines.slice(finallyBlock.headerEnd + 1, teardownBlock.start));
        }
        newSection.push(...fixPhaseBlockLines(
          lines.slice(teardownBlock.start, teardownBlock.end + 1),
          teardownBlock.indent,
          'pass'
        ));
        if (teardownBlock.end < finallyBlock.end) {
          newSection.push(...lines.slice(teardownBlock.end + 1, finallyBlock.end + 1));
        }
      } else {
        const innerFin = trimBlankEdgeLines(lines.slice(finallyBlock.headerEnd + 1, finallyBlock.end + 1));
        if (hasExecutableCode(innerFin)) {
          newSection.push(`${tryInd2}with fases.teardown():`);
          newSection.push(...reindentBlock(innerFin, tryIndLen + 8));
        } else {
          newSection.push(`${tryInd2}with fases.teardown():`, `${tryInd3}pass`);
        }
      }
    } else {
      const standaloneTeardown = blocks.find(b => b.kind === 'teardown' && b.start > groupEnd) || null;
      if (extractedTeardownLines) {
        newSection.push(`${tryInd}finally:`, ...extractedTeardownLines);
      } else if (standaloneTeardown) {
        consumedTrailing.push(standaloneTeardown);
        newSection.push(
          `${tryInd}finally:`,
          ...fixPhaseBlockLines(
            lines.slice(standaloneTeardown.start, standaloneTeardown.end + 1),
            tryIndLen + 4,
            'pass'
          )
        );
      } else {
        newSection.push(`${tryInd}finally:`, `${tryInd2}with fases.teardown():`, `${tryInd3}pass`);
      }
    }

    // 2e) Líneas restantes posteriores al bloque try/finally
    if (groupEnd < bodyEnd) {
      const trailing = [];
      for (let k = groupEnd + 1; k <= bodyEnd; k++) {
        if (consumedTrailing.some(b => k >= b.start && k <= b.end)) continue;
        trailing.push(lines[k]);
      }
      if (trailing.some(l => l.trim())) {
        newSection.push(...trailing);
      }
    }
  } else {
    // 3) No existe bloque try: reconstruir setup + try/(ejecucion + verificacion) + finally/teardown
    const consumedRanges = [];
    let setupOut = [`${ind1}with fases.setup():`, `${ind2}pass`];
    let extractedEj = null;
    let extractedVer = null;

    if (setupBlock) {
      let setupEndEff = setupBlock.end;
      const nestedEj = findChildPhaseBlock(
        lines,
        setupBlock.headerEnd + 1,
        setupBlock.end,
        setupBlock.indent,
        PHASE_EJECUCION_RE
      );
      const nestedVer = findChildPhaseBlock(
        lines,
        setupBlock.headerEnd + 1,
        setupBlock.end,
        setupBlock.indent,
        PHASE_VERIFICACION_RE
      );
      if (nestedEj) {
        extractedEj = lines.slice(nestedEj.start, nestedEj.end + 1);
        setupEndEff = Math.min(setupEndEff, nestedEj.start - 1);
      }
      if (nestedVer) {
        extractedVer = lines.slice(nestedVer.start, nestedVer.end + 1);
        setupEndEff = Math.min(setupEndEff, nestedVer.start - 1);
      }
      while (setupEndEff > setupBlock.headerEnd && !lines[setupEndEff].trim()) setupEndEff--;
      setupOut = fixPhaseBlockLines(
        lines.slice(setupBlock.start, setupEndEff + 1),
        ind1Len,
        'pass'
      );
      consumedRanges.push([setupBlock.start, setupBlock.end]);
    }

    let finallyOut = [`${ind1}finally:`, `${ind2}with fases.teardown():`, `${ind3}pass`];
    const orphanFinally = blocks.find(b => b.kind === 'finally') || null;
    const standaloneTeardown = blocks.find(b => b.kind === 'teardown') || null;
    if (orphanFinally) {
      const tdChild = findChildPhaseBlock(
        lines,
        orphanFinally.headerEnd + 1,
        orphanFinally.end,
        orphanFinally.indent,
        PHASE_TEARDOWN_RE
      );
      if (tdChild) {
        finallyOut = [
          `${ind1}finally:`,
          ...fixPhaseBlockLines(lines.slice(tdChild.start, tdChild.end + 1), ind1Len + 4, 'pass')
        ];
      } else {
        const innerFin = trimBlankEdgeLines(lines.slice(orphanFinally.headerEnd + 1, orphanFinally.end + 1));
        finallyOut = hasExecutableCode(innerFin)
          ? [`${ind1}finally:`, `${ind2}with fases.teardown():`, ...reindentBlock(innerFin, ind1Len + 8)]
          : [`${ind1}finally:`, `${ind2}with fases.teardown():`, `${ind3}pass`];
      }
      consumedRanges.push([orphanFinally.start, orphanFinally.end]);
    } else if (standaloneTeardown) {
      finallyOut = [
        `${ind1}finally:`,
        ...fixPhaseBlockLines(lines.slice(standaloneTeardown.start, standaloneTeardown.end + 1), ind1Len + 4, 'pass')
      ];
      consumedRanges.push([standaloneTeardown.start, standaloneTeardown.end]);
    }

    const standaloneEj = blocks.find(b => b.kind === 'ejecucion') || null;
    if (standaloneEj) consumedRanges.push([standaloneEj.start, standaloneEj.end]);

    const standaloneVer = blocks.find(b => b.kind === 'verificacion') || null;
    if (standaloneVer) consumedRanges.push([standaloneVer.start, standaloneVer.end]);

    const remainingLines = [];
    for (let k = afterDoc; k <= bodyEnd; k++) {
      if (consumedRanges.some(([a, b]) => k >= a && k <= b)) continue;
      remainingLines.push(lines[k]);
    }
    const trimmedRemaining = trimBlankEdgeLines(remainingLines);
    let remainingConsumed = false;

    let ejecucionOut;
    if (extractedEj) {
      if (!hasExecutableCode(extractedEj.slice(1))) needsPytestImport = true;
      ejecucionOut = fixPhaseBlockLines(extractedEj, ind1Len + 4, DEFAULT_EJECUCION_SKIP);
    } else if (standaloneEj) {
      if (!standaloneEj.hasStmt) needsPytestImport = true;
      const rawEj = lines.slice(standaloneEj.start, standaloneEj.end + 1);
      ejecucionOut = fixPhaseBlockLines(rawEj, ind1Len + 4, DEFAULT_EJECUCION_SKIP);
    } else if (hasExecutableCode(trimmedRemaining)) {
      ejecucionOut = [`${ind2}with fases.ejecucion():`, ...reindentBlock(trimmedRemaining, ind1Len + 8)];
      remainingConsumed = true;
    } else {
      ejecucionOut = [`${ind2}with fases.ejecucion():`, `${ind3}${DEFAULT_EJECUCION_SKIP}`];
      needsPytestImport = true;
    }

    let verificacionOut;
    if (extractedVer) {
      verificacionOut = fixPhaseBlockLines(extractedVer, ind1Len + 4, 'pass');
    } else if (standaloneVer) {
      verificacionOut = fixPhaseBlockLines(
        lines.slice(standaloneVer.start, standaloneVer.end + 1),
        ind1Len + 4,
        'pass'
      );
    } else if (!remainingConsumed && hasExecutableCode(trimmedRemaining)) {
      verificacionOut = [`${ind2}with fases.verificacion():`, ...reindentBlock(trimmedRemaining, ind1Len + 8)];
      remainingConsumed = true;
    } else {
      verificacionOut = [`${ind2}with fases.verificacion():`, `${ind3}pass`];
    }

    const tryOut = [`${ind1}try:`, ...ejecucionOut, '', ...verificacionOut];
    if (!remainingConsumed && hasExecutableCode(trimmedRemaining)) {
      tryOut.push(...reindentBlock(trimmedRemaining, ind1Len + 4));
    }

    newSection.push(...setupOut, '', ...tryOut, ...finallyOut);
  }

  const prevSlice = lines.slice(afterDoc, bodyEnd + 1);
  if (prevSlice.length === newSection.length && prevSlice.every((l, i) => l === newSection[i])) {
    return { mutated: false, needsPytestImport: false };
  }

  lines.splice(afterDoc, Math.max(0, bodyEnd - afterDoc + 1), ...newSection);
  return { mutated: true, needsPytestImport };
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
  const text = String(content || '');
  const singleRe = new RegExp(`pytestmark\\s*=[^\\n]*pytest\\.mark\\.${escapeRegExp(marker)}\\b`, 'i');
  if (singleRe.test(text)) return true;
  const multiRe = new RegExp(`pytestmark\\s*=\\s*\\[[\\s\\S]*?pytest\\.mark\\.${escapeRegExp(marker)}\\b[\\s\\S]*?\\]`, 'i');
  return multiRe.test(text);
}

function insertModulePytestMark(content, marker) {
  const markLine = `pytestmark = [pytest.mark.django_db, pytest.mark.${marker}]`;
  const text = String(content || '').replace(/\r\n/g, '\n');
  const brokenMarkRe = /^[ \t]*pytestmark[ \t]*=[ \t]*(?:\[[ \t]*\]|pytest\.mark\.?[ \t]*|[ \t]*)$/m;
  if (brokenMarkRe.test(text)) {
    return text.replace(brokenMarkRe, markLine);
  }
  const existingListRe = /^([ \t]*pytestmark[ \t]*=[ \t]*\[)([^\]\n]*)(\][ \t]*)$/m;
  if (existingListRe.test(text)) {
    return text.replace(existingListRe, (_, open, inner, close) => {
      const cleanInner = inner.trim().replace(/,\s*$/, '');
      const nextInner = cleanInner
        ? `${cleanInner}, pytest.mark.${marker}`
        : `pytest.mark.django_db, pytest.mark.${marker}`;
      return `${open}${nextInner}${close}`;
    });
  }
  const existingSingleRe = /^([ \t]*pytestmark[ \t]*=[ \t]*)(pytest\.mark\.[a-zA-Z_][a-zA-Z0-9_]*)([ \t]*)$/m;
  if (existingSingleRe.test(text)) {
    return text.replace(existingSingleRe, (_, prefix, existingMark, suffix) =>
      `${prefix}[${existingMark}, pytest.mark.${marker}]${suffix}`
    );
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
      : `import pytest\n\npytestmark = ${validStoryMarker ? `[pytest.mark.django_db, pytest.mark.${validStoryMarker}]` : '[pytest.mark.django_db]'}\n`;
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
      const hasBrokenMark = /^[ \t]*pytestmark[ \t]*=[ \t]*(?:\[[ \t]*\]|pytest\.mark\.?[ \t]*|[ \t]*)$/m.test(out);
      if (hasBrokenMark || !hasModMark) {
        out = insertModulePytestMark(out, validStoryMarker);
        restored = true;
        reasons.push(`pytestmark (${validStoryMarker})`);
      }
    }
  }

  // 2) Restaurar cada test protegido (firma y cuerpo)
  const orderedSpecs = [...validSpecs].sort((a, b) =>
    ((a.acNum || 0) - (b.acNum || 0)) ||
    ((a.serial || 0) - (b.serial || 0)) ||
    a.testName.localeCompare(b.testName)
  );

  for (const spec of orderedSpecs) {
    const range = locatePythonTest(out, [spec.testName]);

    if (!range) {
      const labelId = spec.labelId || '';
      const titulo = String(spec.titulo || spec.testName).replace(/"""/g, "'''").trim();
      const docRaw = labelId ? `[${labelId}] ${titulo}` : titulo;
      const doc = docRaw.endsWith('.') ? docRaw : `${docRaw}.`;
      const fallbackBlock = [
        `def ${spec.testName}(fases):`,
        `    """${doc}"""`,
        ...buildDefaultTestPhasesLines(4)
      ].join('\n');
      const block = typeof buildDefaultBlock === 'function'
        ? buildDefaultBlock(spec)
        : fallbackBlock;
      out = out.trim() ? `${out.trimEnd()}\n\n\n${block}\n` : `${block}\n`;
      needsPytestImport = true;
      restored = true;
      reasons.push(spec.testName);
      continue;
    }

    const lines = out.split('\n');
    let mutated = false;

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

    let curHeaderEnd = hdr.unclosedParens ? range.defLine : hdr.headerEnd;
    let curEndLine = Math.max(range.endLine, curHeaderEnd);

    const paramRes = ensureDefHasParam(lines, range.defLine, curHeaderEnd, 'fases');
    if (paramRes.mutated) {
      curHeaderEnd += paramRes.deltaLines;
      curEndLine += paramRes.deltaLines;
      mutated = true;
    }

    const phaseRes = ensureTestPhasesStructure(lines, range.defLine, curHeaderEnd, curEndLine);
    if (phaseRes.mutated) {
      mutated = true;
      if (phaseRes.needsPytestImport) needsPytestImport = true;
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

const TEST_STEP_FIELD_PHASES = Object.freeze({
  setup: 'setup',
  pasos: 'ejecucion',
  oraculo: 'verificacion',
  teardown: 'teardown'
});
const STEP_LINE_RE = /^[ \t]*(?:•|[-*])[ \t]+(.*)$/;
const NON_CODE_PLACEHOLDER_RE = /^(?:pass|\.\.\.|pytest\.skip\(\s*(?:reason\s*=\s*)?["']pendiente[^"']*["']\s*\))$/i;
const SIBLING_CLAUSE_RE = /^(?:except\b|else\s*:|elif\b|finally\s*:)/;
const CLOSING_ONLY_RE = /^[)\]},;]+$/;

function isSingleCharDivider(text) {
  const compact = String(text || '').replace(/\s+/g, '');
  if (!compact) return true;
  return new Set([...compact]).size === 1;
}

function normalizeStepText(raw) {
  return String(raw || '')
    .replace(/\r\n/g, '\n')
    .trim()
    .replace(/^(?:[-*•]\s+)+/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function normalizeStepTextLoose(raw) {
  return normalizeStepText(raw)
    .replace(/[*_`]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/[.:;]+$/, '')
    .trim();
}

function isPhaseWrapperHeader(code) {
  return PHASE_SETUP_RE.test(code)
    || PHASE_EJECUCION_RE.test(code)
    || PHASE_VERIFICACION_RE.test(code)
    || PHASE_TEARDOWN_RE.test(code)
    || TRY_STMT_RE.test(code);
}

function collectTestFunctionLines(pyContent, range) {
  if (!pyContent || !range) return null;
  const lines = String(pyContent).replace(/\r\n/g, '\n').split('\n');
  if (range.defLine < 0 || range.defLine >= lines.length) return null;

  const endLine = Math.min(lines.length - 1, Math.max(range.defLine, range.endLine));
  const headerEnd = findDefHeaderEndLine(lines, range.defLine);
  const bodyStart = headerEnd + 1;
  if (bodyStart > endLine) {
    return { lines, bodyStart, endLine, comments: [], lineMeta: new Map() };
  }

  let lex = { tripleQuote: null, singleQuote: null, bracketDepth: 0, lineContinuation: false };
  for (let k = range.defLine; k <= headerEnd && k < lines.length; k++) {
    lex = scanPythonLine(lines[k], lex);
  }

  const phaseStack = [];
  const comments = [];
  const lineMeta = new Map();

  for (let k = bodyStart; k <= endLine; k++) {
    const line = lines[k];
    const inTripleBefore = Boolean(lex.tripleQuote);
    const inStringBefore = Boolean(lex.tripleQuote || lex.singleQuote);
    const inContBefore = Boolean(
      inStringBefore || lex.bracketDepth > 0 || lex.lineContinuation
    );
    const trimmed = line.trim();
    const ind = indentLen(line);

    if (!inStringBefore && trimmed) {
      if (trimmed.startsWith('#')) {
        let phase = 'other';
        for (let s = phaseStack.length - 1; s >= 0; s--) {
          if (ind > phaseStack[s].indent) {
            phase = phaseStack[s].phase;
            break;
          }
        }
        if (phase === 'other' && inContBefore && phaseStack.length) {
          phase = phaseStack[phaseStack.length - 1].phase;
        }
        const rawComment = trimmed.replace(/^#+\s*/, '');
        comments.push({
          line: k,
          indent: ind,
          phase,
          norm: normalizeStepText(rawComment),
          loose: normalizeStepTextLoose(rawComment),
          used: false
        });
        lineMeta.set(k, { kind: 'comment', indent: ind, code: '' });
      } else if (!inContBefore) {
        while (phaseStack.length && ind <= phaseStack[phaseStack.length - 1].indent) {
          phaseStack.pop();
        }
        const { code } = splitTrailingPyComment(trimmed);
        if (PHASE_SETUP_RE.test(code)) phaseStack.push({ phase: 'setup', indent: ind });
        else if (PHASE_EJECUCION_RE.test(code)) phaseStack.push({ phase: 'ejecucion', indent: ind });
        else if (PHASE_VERIFICACION_RE.test(code)) phaseStack.push({ phase: 'verificacion', indent: ind });
        else if (PHASE_TEARDOWN_RE.test(code)) phaseStack.push({ phase: 'teardown', indent: ind });
        lineMeta.set(k, { kind: 'code', indent: ind, code });
      } else {
        const { code } = splitTrailingPyComment(trimmed);
        lineMeta.set(k, { kind: 'continuation', indent: ind, code });
      }
    } else if (inTripleBefore) {
      lineMeta.set(k, { kind: 'string', indent: ind, code: trimmed });
    }

    lex = scanPythonLine(line, lex);
  }

  return { lines, bodyStart, endLine, comments, lineMeta };
}

function commentHasCodeBelow(info, comment, stepCommentLines) {
  let enteredWrapperIndent = null;

  for (let k = comment.line + 1; k <= info.endLine; k++) {
    const meta = info.lineMeta.get(k);
    if (!meta) continue;

    if (meta.kind === 'comment') {
      if (meta.indent < comment.indent) break;
      if (enteredWrapperIndent !== null && meta.indent <= enteredWrapperIndent) break;
      if (stepCommentLines.has(k)) break;
      continue;
    }

    if (meta.kind !== 'code' && meta.kind !== 'continuation') continue;

    if (meta.indent < comment.indent) break;
    if (enteredWrapperIndent !== null && meta.indent <= enteredWrapperIndent) break;

    const code = meta.code;
    if (!code) continue;
    if (meta.kind === 'continuation' && CLOSING_ONLY_RE.test(code)) break;
    if (meta.indent === comment.indent && SIBLING_CLAUSE_RE.test(code)) break;
    if (NON_CODE_PLACEHOLDER_RE.test(code)) continue;

    if (meta.kind === 'code' && isPhaseWrapperHeader(code)) {
      if (enteredWrapperIndent !== null && meta.indent <= enteredWrapperIndent) break;
      if (enteredWrapperIndent === null) enteredWrapperIndent = meta.indent;
      continue;
    }

    return true;
  }

  return false;
}

/**
 * Verifica, para los campos de documentación de un test (Setup, Ejecución,
 * Verificación y Teardown), si cada guion (`-` / `•`) está escrito como comentario
 * en el código del test y si existe código ejecutable debajo de él.
 *
 * Estados posibles por paso:
 *   - `missing`     (✕): no está escrito como comentario en el test.
 *   - `empty`       (?): está escrito como comentario, pero sin código debajo.
 *   - `implemented` (✓): está escrito como comentario y tiene código debajo.
 */
export function verifyTestStepsInPython(fields = [], pyContent = '', range = null) {
  const info = collectTestFunctionLines(pyContent, range);
  const byField = new Map();
  const allSteps = [];

  for (const f of (fields || [])) {
    if (!f || !(f.id in TEST_STEP_FIELD_PHASES)) continue;
    const rawVal = String(f.value ?? '');
    if (!rawVal.trim()) continue;

    const preferredPhase = TEST_STEP_FIELD_PHASES[f.id] || 'other';
    const rawLines = rawVal.replace(/\r\n/g, '\n').split('\n');
    const entries = [];

    for (const rawLine of rawLines) {
      if (!rawLine.trim()) continue;
      const m = rawLine.match(STEP_LINE_RE);
      if (!m) {
        entries.push({ isStep: false, text: rawLine });
        continue;
      }
      const text = m[1].trim();
      if (!text) continue;
      if (isSingleCharDivider(text)) {
        entries.push({ isStep: false, text });
        continue;
      }
      const step = {
        isStep: true,
        fieldId: f.id,
        preferredPhase,
        text,
        norm: normalizeStepText(text),
        loose: normalizeStepTextLoose(text),
        status: 'missing',
        line: null,
        _comment: null
      };
      entries.push(step);
      allSteps.push(step);
    }

    if (entries.length) byField.set(f.id, entries);
  }

  const pickComment = (step, { preferPhase }) => {
    if (!info?.comments?.length || !step.norm) return null;
    const candidates = info.comments.filter(c => !c.used && (!preferPhase || c.phase === step.preferredPhase));
    return candidates.find(c => c.norm === step.norm)
      || (step.loose ? candidates.find(c => c.loose === step.loose) : null)
      || null;
  };

  if (info?.comments?.length) {
    for (const step of allSteps) {
      const hit = pickComment(step, { preferPhase: true });
      if (hit) {
        hit.used = true;
        step._comment = hit;
        step.line = hit.line;
      }
    }
    for (const step of allSteps) {
      if (step._comment) continue;
      const hit = pickComment(step, { preferPhase: false });
      if (hit) {
        hit.used = true;
        step._comment = hit;
        step.line = hit.line;
      }
    }

    const stepCommentLines = new Set(
      allSteps.filter(s => s._comment).map(s => s._comment.line)
    );

    for (const step of allSteps) {
      if (!step._comment) {
        step.status = 'missing';
        continue;
      }
      step.status = commentHasCodeBelow(info, step._comment, stepCommentLines)
        ? 'implemented'
        : 'empty';
    }
  }

  let implemented = 0;
  let empty = 0;
  let missing = 0;
  for (const step of allSteps) {
    delete step._comment;
    if (step.status === 'implemented') implemented++;
    else if (step.status === 'empty') empty++;
    else missing++;
  }

  return {
    total: allSteps.length,
    implemented,
    empty,
    missing,
    hasCode: Boolean(info),
    byField
  };
}

/* ══════════════════════════════════════════════════════════════════════
 * 2 · Helpers de acceso al árbol del proyecto
 * ══════════════════════════════════════════════════════════════════════ */

async function getFileHandleByPath(rootDirHandle, relPath) {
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
    return await dir.getFileHandle(parts[parts.length - 1]);
  } catch (_) {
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
    this._activePyRoute = null;
    this._docViewMode = 'vista';
    this._rightMode = 'code';
    this._splitPct = 46;
    this._dragging = false;
    this._loadSeq = 0;
    this._mdSyncTimer = null;
    this._rawSheetData = null;
    this._stepVerification = null;
    this._stepVerifySig = '';
    this._obs = { visible: false, enabled: false, observations: [], tags: [], adjust: null, testName: '', reason: '' };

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
      onBeforePySave: null,
      onBeforeMdSave: null,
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
      onObservationAdd: null,
      onObservationDelete: null,
      onSystemTagChange: null,
      onMetricAdjustChange: null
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
        <div class="ws-head-actions">
          <div class="ws-step-summary hidden" data-ref="stepSummary" part="step-summary"></div>
          <div class="ws-doc-switch" data-ref="docSwitchWrap" part="doc-switch">
            <qa-switch data-ref="docSwitch" value="vista" aria-label="Vista de documentación del test">
              <option value="vista">Ficha</option>
              <option value="md">Editor .md</option>
            </qa-switch>
          </div>
          <qa-button data-ref="obsBtn" class="ws-obs-btn" size="sm" part="obs-button" hidden>🗒 Observación QA</qa-button>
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

    const obsModalEl = document.createElement('qa-modal');
    obsModalEl.setAttribute('part', 'obs-modal');
    obsModalEl.innerHTML = `
      <div class="ws-obs-form">
        <div class="ws-obs-field">
          <span>Etiquetas del sistema</span>
          <div class="ws-tags" data-ref="tagsPanel"></div>
        </div>
        <div class="ws-obs-field" data-ref="adjustField" hidden>
          <span>Ajustes de salud por métrica</span>
          <div class="ws-tags" data-ref="adjustPanel"></div>
        </div>
        <label class="ws-obs-field">
          <span>Prioridad e importancia</span>
          <select data-ref="obsPriority">
            ${QA_PRIORIDADES.map(p => `<option value="${escapeHtml(p.value)}"${p.value === 'Media' ? ' selected' : ''}>${escapeHtml(p.value)}</option>`).join('')}
          </select>
        </label>
        <label class="ws-obs-field">
          <span>Comentario</span>
          <textarea data-ref="obsComment" rows="4" placeholder="Describe la observación QA (se guarda en el .md, en el caso de prueba)..."></textarea>
        </label>
        <div class="ws-obs-err hidden" data-ref="obsErr" role="alert"></div>
      </div>
      <div class="ws-row" slot="footer">
        <qa-button variant="danger" size="sm" data-ref="obsDelete" title="Eliminar la prioridad y la observación QA del test" hidden>🗑️ Eliminar observación</qa-button>
        <qa-button variant="ghost" size="sm" data-modal-close>Cerrar</qa-button>
        <qa-button variant="primary" size="sm" data-ref="obsSave" title="Guardar prioridad y observación (Ctrl+Enter)">💾 Guardar observación</qa-button>
      </div>
    `;
    root.append(split, obsModalEl);
    this._split = split;

    const qm = ref => obsModalEl.querySelector(`[data-ref="${ref}"]`);
    this._obsPriority = qm('obsPriority');
    this._obsComment = qm('obsComment');
    this._obsErr = qm('obsErr');
    this._obsSave = qm('obsSave');
    this._obsDelete = qm('obsDelete');
    this._tagsPanel = qm('tagsPanel');
    this._adjustField = qm('adjustField');
    this._adjustPanel = qm('adjustPanel');
    this._obsModal = createModal(obsModalEl, {
      heading: '🗒 Observación QA',
      initialFocus: '[data-ref="obsComment"]'
    });

    const q = ref => split.querySelector(`[data-ref="${ref}"]`);
    this._titleEl = q('title');
    this._subtitleEl = q('subtitle');
    this._tertiaryEl = q('tertiary');
    this._stepSummaryEl = q('stepSummary');
    this._docSwitchWrap = q('docSwitchWrap');
    this._paneLeft = q('paneLeft');
    this._handle = q('handle');
    this._obsBtn = q('obsBtn');
    this._bindObservationEvents();

    this._sheetEl = createSheet(q('sheet'), {
      theme: this.theme,
      onFieldSave: detail => this._hooks.onFieldSave?.(detail),
      onFieldToggle: detail => this._hooks.onFieldToggle?.(detail),
      onFieldAdd: detail => this._hooks.onFieldAdd?.(detail),
      onFieldDelete: detail => this._hooks.onFieldDelete?.(detail),
      onLineAction: detail => this._onSheetLineAction(detail),
      onNoteSave: detail => this._hooks.onNoteSave?.(detail),
      onNoteToggle: detail => this._hooks.onNoteToggle?.(detail)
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
      this._activePyRoute = null;
      this.reset({ clearFiles: true });
    } else if (changed) {
      this.reset({ clearFiles: true });
    }
  }

  /** Invocado automáticamente desde `features/interactions.js` al cambiar la ruta `.py` en `projectRoute`. */
  setActivePyRoute(pyRoute = null) {
    this._activePyRoute = pyRoute ? { ...pyRoute } : null;
    if (!this._activePyRoute || this._activePyRoute.status !== 'ok' || !this._activePyRoute.path) {
      if (this._code.activeKey || this._code.resolution) {
        this.clearCodeView(this._getMissingPyMessage(this._activePyRoute));
      }
    }
  }

  _getMissingPyMessage(route = this._activePyRoute) {
    if (!this._dirHandle) {
      return 'Selecciona la carpeta raíz del proyecto en el panel superior para cargar el archivo .py de la historia.';
    }
    if (route?.status === 'invalid') {
      return route.reason || 'El archivo .py seleccionado en la barra de rutas del proyecto no tiene un formato válido.';
    }
    if (route?.rawPath) {
      return route.reason || `No se encontró el archivo .py seleccionado: ${route.rawPath}`;
    }
    return 'No hay un archivo .py seleccionado para esta historia en la barra de rutas del proyecto.';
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

    this._rawSheetData = null;
    this._stepVerification = null;
    this._stepVerifySig = '';
    this._renderStepSummary(null);
    this.setObservationState({ visible: false });
    this._sheetEl.closeEditors({ rerender: false });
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
    this._syncStepVerification();
  }

  setSheetData(data = {}, opts = {}) {
    this._rawSheetData = data ? { ...data } : null;
    this._syncStepVerification({ forceSheetRender: true, sheetOpts: opts });
  }

  getStepVerification() {
    return this._stepVerification;
  }

  closeSheetEditors(opts) { this._sheetEl.closeEditors(opts); }
  closeSheetInlineEditors(opts) { this._sheetEl.closeInlineEditors(opts); }

  /* ── Observaciones QA (botón junto al switch Ficha / Editor .md) ── */

  /** Actualiza la disponibilidad y la lista de observaciones QA del test activo (datos entregados desde src/). */
  setObservationState({ visible = false, enabled = true, observations = [], tags = [], metricAdjust = null, testName = '', reason = '' } = {}) {
    this._obs = {
      visible: Boolean(visible),
      enabled: Boolean(enabled),
      observations: (Array.isArray(observations) ? observations : []).map(o => ({
        priority: String(o?.priority ?? ''),
        comment: String(o?.comment ?? '')
      })),
      tags: (Array.isArray(tags) ? tags : []).filter(g => g?.id).map(g => ({
        id: String(g.id),
        estado: g.estado === 'on' || g.estado === 'off' ? g.estado : '',
        motivo: String(g.motivo ?? ''),
        definida: g.definida !== false
      })),
      adjust: metricAdjust
        ? {
            motivo: String(metricAdjust.motivo ?? ''),
            metrics: (Array.isArray(metricAdjust.metrics) ? metricAdjust.metrics : []).filter(m => m?.id).map(m => ({
              id: String(m.id),
              label: String(m.label ?? m.id),
              score: Number.isFinite(m.score) ? m.score : null
            })),
            items: (Array.isArray(metricAdjust.items) ? metricAdjust.items : []).filter(a => a?.id).map(a => ({
              id: String(a.id),
              estado: a.estado === 'off' ? 'off' : 'on',
              metrica: String(a.metrica ?? ''),
              modo: a.modo === 'res' ? 'res' : 'sum',
              pct: Math.max(0, Math.min(100, Math.round(Number(a.pct) || 0))),
              valida: a.valida !== false
            }))
          }
        : null,
      testName: String(testName || ''),
      reason: String(reason || '')
    };
    this._syncObservationButton();
    if (!this._obs.visible || !this._obs.enabled) this._obsModal.close('state');
    else if (this._obsModal.open) this._renderObservationModal();
    return this;
  }

  /** Abre el editor de la observación QA y las etiquetas del test activo (p. ej. desde el mapa de calor). */
  openObservationEditor() {
    if (!this._obs.visible || !this._obs.enabled) return false;
    this._openObservationModal();
    return true;
  }

  _syncObservationButton() {
    if (!this._obsBtn) return;
    const show = this._rightMode === 'code' && this._obs.visible;
    this._obsBtn.setVisible(show);
    const n = this._obs.observations.length;
    this._obsBtn.textContent = n ? `🗒 Observación QA (${n})` : '🗒 Observación QA';
    this._obsBtn.disabled = !this._obs.enabled;
    this._obsBtn.title = this._obs.enabled
      ? 'Asignar o revisar la prioridad, las etiquetas del sistema y la observación QA del test (se guardan en el .md)'
      : (this._obs.reason || 'Observaciones QA no disponibles');
  }

  _renderObservationModal() {
    const cur = this._obs.observations[0] || null;
    const key = cur ? `${cur.priority}\u0000${cur.comment}` : '';
    // El formulario muestra el estado guardado; solo se rellena al abrir o cuando ese estado cambia,
    // para no pisar lo que se está escribiendo cuando otra acción (p. ej. una etiqueta) vuelve a pintar.
    if (key !== this._obsFormKey) {
      this._obsFormKey = key;
      this._obsPriority.value = cur?.priority && QA_PRIORIDADES.some(p => p.value === cur.priority) ? cur.priority : 'Media';
      this._obsComment.value = cur?.comment || '';
    }
    this._obsDelete.setVisible(Boolean(cur));
    this._renderSystemTags();
    this._renderMetricAdjust();
  }

  /**
   * Ajustes de salud por métrica (etiqueta dinámica `<metrica>:sum_N` / `<metrica>:res_N`): una fila por ajuste,
   * con el switch de estado y la métrica arriba, y debajo el porcentaje, el switch sum/res y el botón para quitarlo.
   */
  _renderMetricAdjust() {
    const adj = this._obs.adjust;
    this._adjustField.hidden = !adj;
    if (!adj) { this._adjustPanel.innerHTML = ''; return; }
    const theme = escapeHtml(this.theme);
    const opciones = sel => adj.metrics.map(m =>
      `<option value="${escapeHtml(m.id)}"${m.id === sel ? ' selected' : ''}>${escapeHtml(m.label)}${m.score != null ? ` (${m.score} pts)` : ''}</option>`).join('');
    const filas = adj.items.map((a, i) => {
      const conocida = adj.metrics.some(m => m.id === a.metrica);
      return `<div class="ws-tag-row ws-adj-row${a.valida ? '' : ' is-undefined'}" data-adj="${i}">
        <div class="ws-adj-line">
          <qa-switch class="ws-tag-switch" size="sm" theme="${theme}" data-adj-state value="${a.estado}" aria-label="Estado del ajuste ${escapeHtml(a.id)}">
            <option value="none" title="Quitar el ajuste del .md">—</option>
            <option value="on" title="Escrito: la herramienta lo aplica">${escapeHtml(a.id)}</option>
            <option value="off" title="Negado: queda escrito pero no se aplica">!${escapeHtml(a.id)}</option>
          </qa-switch>
          <select class="ws-adj-metric" data-adj-metric aria-label="Métrica del ajuste">
            ${conocida ? '' : `<option value="${escapeHtml(a.metrica)}" selected>${escapeHtml(a.metrica)} (sin coincidencia)</option>`}
            ${opciones(a.metrica)}
          </select>
        </div>
        <div class="ws-adj-line">
          <label class="ws-adj-pct"><input type="number" min="0" max="100" step="1" value="${a.pct}" data-adj-pct aria-label="Porcentaje del ajuste"> %</label>
          <qa-switch size="sm" theme="${theme}" data-adj-mode value="${a.modo}" aria-label="Sentido del ajuste">
            <option value="sum" title="Sube la salud un N % de lo que le falta para 100 (métrica penalizada injustamente)">sum</option>
            <option value="res" title="Baja la salud un N % de lo que tiene (métrica favorecida injustamente)">res</option>
          </qa-switch>
          <qa-button size="sm" variant="ghost" data-adj-del title="Quitar este ajuste del .md">🗑️</qa-button>
        </div>
      </div>`;
    }).join('');
    this._adjustPanel.innerHTML = `${filas || '<div class="ws-obs-empty">Sin ajustes de salud en este caso.</div>'}
      ${adj.motivo ? `<span class="ws-tag-desc">${escapeHtml(adj.motivo)}</span>` : ''}
      <div><qa-button size="sm" data-adj-add${adj.metrics.length ? '' : ' disabled'} title="Agregar un ajuste de salud (empieza en sum_0, sin efecto)">➕ Agregar ajuste</qa-button></div>`;
  }

  /** Id de etiqueta de un ajuste según los controles de su fila. */
  _adjustIdFromRow(row) {
    const metrica = String(row.querySelector('[data-adj-metric]')?.value || '').trim().toLowerCase();
    const modo = row.querySelector('[data-adj-mode]')?.value === 'res' ? 'res' : 'sum';
    const pct = Math.max(0, Math.min(100, Math.round(Number(row.querySelector('[data-adj-pct]')?.value) || 0)));
    return metrica ? `${metrica}:${modo}_${pct}` : '';
  }

  async _emitMetricAdjust(payload, failMsg) {
    let res = false;
    try {
      res = await this._hooks.onMetricAdjustChange?.(payload);
    } catch (_) {
      res = false;
    }
    if (res === false) {
      this._obsErr.textContent = failMsg;
      this._obsErr.classList.remove('hidden');
    }
    // Si el .md cambió, la app ya envió el estado nuevo; si no, esto vuelve a habilitar la fila
    this._renderMetricAdjust();
  }

  _onMetricAdjustEdit(row, { estado: estadoForzado = null } = {}) {
    const i = Number(row?.dataset?.adj);
    const item = this._obs.adjust?.items?.[i];
    if (!item) return;
    const sw = row.querySelector('[data-adj-state]');
    const valor = estadoForzado ?? sw?.value;
    const estado = valor === 'on' || valor === 'off' ? valor : '';
    const next = estado ? this._adjustIdFromRow(row) : '';
    if (next === item.id && estado === item.estado) return;
    row.querySelectorAll('qa-switch, select, input, qa-button').forEach(el => { el.disabled = true; });
    this._emitMetricAdjust({ prev: item.id, next, estado }, `No se pudo guardar el ajuste ${next || item.id} en el .md.`);
  }

  _onMetricAdjustAdd() {
    const adj = this._obs.adjust;
    if (!adj?.metrics.length) return;
    // Por defecto, la métrica con menos salud que todavía no tiene ajuste; sum_0 no cambia nada hasta editarlo
    const usadas = new Set(adj.items.map(a => a.metrica));
    const candidatas = adj.metrics.filter(m => !usadas.has(m.id));
    const base = (candidatas.length ? candidatas : adj.metrics)
      .slice().sort((a, b) => (a.score ?? 101) - (b.score ?? 101))[0];
    this._emitMetricAdjust({ prev: '', next: `${base.id}:sum_0`, estado: 'on' }, 'No se pudo agregar el ajuste en el .md.');
  }

  /** Etiquetas del sistema, siempre visibles: un switch por etiqueta (sin escribir, escrita o negada `!id`) y su descripción. */
  _renderSystemTags() {
    const { tags } = this._obs;
    const theme = this.theme;
    this._tagsPanel.innerHTML = tags.length
      ? tags.map(g => `<div class="ws-tag-row${g.definida ? '' : ' is-undefined'}">
          <qa-switch class="ws-tag-switch" size="sm" theme="${escapeHtml(theme)}" data-tag="${escapeHtml(g.id)}" value="${g.estado || 'none'}" aria-label="Estado de la etiqueta ${escapeHtml(g.id)}">
            <option value="none" title="Sin escribir: la herramienta la verifica sola si sabe hacerlo">—</option>
            <option value="on" title="Escrita: la herramienta la aplica">${escapeHtml(g.id)}</option>
            <option value="off" title="Negada: la herramienta no la verifica ni la aplica">!${escapeHtml(g.id)}</option>
          </qa-switch>
          ${g.motivo ? `<span class="ws-tag-desc">${escapeHtml(g.motivo)}</span>` : ''}
        </div>`).join('')
      : '<div class="ws-obs-empty">No hay etiquetas del sistema definidas en config.json.</div>';
  }

  async _onSystemTagChange(sw, value, prev) {
    const id = sw?.dataset?.tag;
    if (!id) return;
    const estado = value === 'on' || value === 'off' ? value : '';
    sw.disabled = true;
    let res = false;
    try {
      res = await this._hooks.onSystemTagChange?.({ id, estado });
    } finally {
      if (sw.isConnected) sw.disabled = false;
    }
    if (res === false) {
      if (sw.isConnected) sw.setValue(prev, { silent: true });
      this._obsErr.textContent = `No se pudo guardar la etiqueta ${id} en el .md.`;
      this._obsErr.classList.remove('hidden');
    }
  }

  _openObservationModal() {
    if (!this._obs.enabled) return;
    this._obsErr.classList.add('hidden');
    this._obsFormKey = null;
    this._renderObservationModal();
    this._obsModal.show({ focus: this._obsComment });
  }

  async _submitObservation() {
    const comment = this._obsComment.value.trim();
    if (!comment) {
      this._obsErr.textContent = 'Escribe un comentario para la observación.';
      this._obsErr.classList.remove('hidden');
      this._obsComment.focus();
      return;
    }
    this._obsSave.disabled = true;
    try {
      const res = await this._hooks.onObservationAdd?.({ priority: this._obsPriority.value, comment });
      if (res === false) {
        this._obsErr.textContent = 'No se pudo guardar la prioridad y la observación en el .md.';
        this._obsErr.classList.remove('hidden');
        return;
      }
      this._obsErr.classList.add('hidden');
    } finally {
      this._obsSave.disabled = false;
    }
  }

  _bindObservationEvents() {
    this._obsBtn.addEventListener('click', () => this._openObservationModal());
    this._tagsPanel.addEventListener('change', e => {
      const sw = e.target.closest?.('qa-switch[data-tag]');
      if (!sw) return;
      e.stopPropagation();
      this._onSystemTagChange(sw, e.detail?.value, e.detail?.prev);
    });
    this._adjustPanel.addEventListener('change', e => {
      const row = e.target.closest?.('[data-adj]');
      if (!row) return;
      e.stopPropagation();
      this._obsErr.classList.add('hidden');
      this._onMetricAdjustEdit(row);
    });
    this._adjustPanel.addEventListener('click', e => {
      const add = e.target.closest?.('[data-adj-add]');
      if (add && !add.disabled) { this._obsErr.classList.add('hidden'); this._onMetricAdjustAdd(); return; }
      const del = e.target.closest?.('[data-adj-del]');
      if (del && !del.disabled) {
        this._obsErr.classList.add('hidden');
        this._onMetricAdjustEdit(del.closest('[data-adj]'), { estado: 'none' });
      }
    });
    this._obsSave.addEventListener('click', () => this._submitObservation());
    this._obsComment.addEventListener('input', () => this._obsErr.classList.add('hidden'));
    this._obsComment.addEventListener('keydown', e => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        this._submitObservation();
      }
    });
    this._obsDelete.addEventListener('click', async () => {
      if (this._obsDelete.disabled || !this._obs.observations.length) return;
      this._obsDelete.disabled = true;
      try {
        await this._hooks.onObservationDelete?.({ index: 0 });
      } finally {
        this._obsDelete.disabled = false;
      }
    });
  }

  /* ── Switch Ficha / Editor .md ── */

  setDocViewMode(mode, { silent = false } = {}) {
    const next = mode === 'md' ? 'md' : 'vista';
    const prev = this._docViewMode;
    this._docViewMode = next;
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

    if (source === 'editor' && !skipIntegrity && typeof this._hooks.onBeforeMdSave === 'function') {
      const pre = await this._hooks.onBeforeMdSave({
        content: rawToSave,
        savedContent: this._md.savedRaw,
        mode: this._md.mode
      });
      if (pre?.handled) return pre.result ?? null;
      if (typeof pre?.content === 'string') {
        rawToSave = pre.content.replace(/\r\n/g, '\n');
        this._md.raw = rawToSave;
        if (pre.restored) restored = true;
      }
    }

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
    const fileName = pair?.mdName || this._md.fileName || 'documentacion.md';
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
      if (!targetHandle || !await ensurePermission(targetHandle, true)) {
        throw new Error('sin permiso de escritura o archivo .md no conectado');
      }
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
        fileName: pair?.mdName || fileName,
        content: rawToSave,
        pair
      };
    } catch (e) {
      this._md.dirty = this._md.raw !== this._md.savedRaw;
      result = {
        ok: false,
        source,
        createdNow: false,
        restored,
        dirty: this._md.dirty,
        fileName,
        content: rawToSave,
        pair,
        error: e.message || 'No se pudo escribir el archivo .md'
      };
    }

    this._renderMdEditor({ preserveScroll: true, preserveFocusRange: !restored });
    this._publishState({ mdDirty: this._md.dirty });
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
    pyRoute = undefined,
    funcNames = [],
    forceReload = false,
    preserveView = false
  } = {}) {
    const mySeq = ++this._loadSeq;
    this._code.funcNames = Array.isArray(funcNames) ? [...funcNames] : [];

    if (pyRoute !== undefined) {
      this._activePyRoute = pyRoute ? { ...pyRoute } : null;
    }

    if (!this._dirHandle) {
      return this.clearCodeView(this._getMissingPyMessage(this._activePyRoute));
    }

    const route = this._activePyRoute;
    const targetPath = route?.status === 'ok' ? normalizeRelPath(route.path) : '';
    if (!targetPath) {
      return this.clearCodeView(this._getMissingPyMessage(route));
    }

    let handle = route.handle || null;
    if (!handle || forceReload) {
      const freshHandle = await getFileHandleByPath(this._dirHandle, targetPath);
      if (mySeq !== this._loadSeq) return null;
      if (freshHandle) handle = freshHandle;
    }

    if (!handle) {
      return this.clearCodeView(`No se encontró el archivo .py seleccionado: ${targetPath}`);
    }

    let fileObj = this._code.files.get(targetPath);
    try {
      if (!fileObj || (forceReload && fileObj.content === fileObj.savedContent)) {
        const text = (await (await handle.getFile()).text()).replace(/\r\n/g, '\n');
        if (mySeq !== this._loadSeq) return null;
        fileObj = {
          key: targetPath,
          path: targetPath,
          name: route.name || handle.name || targetPath.split('/').pop() || targetPath,
          handle,
          content: text,
          savedContent: text
        };
        this._code.files.set(targetPath, fileObj);
      } else {
        fileObj.handle = handle;
      }
    } catch (e) {
      if (mySeq !== this._loadSeq) return null;
      return this.clearCodeView(`No se pudo leer ${targetPath}: ${e.message}`);
    }

    const switchedFile = this._code.activeKey !== fileObj.key;
    const range = locatePythonTest(fileObj.content, this._code.funcNames);

    this._code.activeKey = fileObj.key;
    this._code.range = range;
    this._code.resolution = { ok: true, path: fileObj.path };

    this._renderCodeEditor({ preserveScroll: preserveView && !switchedFile });
    this._publishState({
      activeCodePath: fileObj.path,
      codeDirty: this.hasUnsavedCode(),
      status: 'ready'
    });

    if (!preserveView || switchedFile) {
      if (this._code.range) this.jumpToCodeRange(false);
      else this._codeEd.setScrollTop(0);
    }

    this._hooks.onCodeResolved?.({ path: fileObj.path, range: this._code.range });
    return { path: fileObj.path, range: this._code.range };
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
    if (typeof this._hooks.onBeforePySave === 'function') {
      const pre = await this._hooks.onBeforePySave({
        content: f.content,
        savedContent: f.savedContent,
        path: f.path,
        mode: this._code.mode
      });
      if (pre?.handled) return;
      if (typeof pre?.content === 'string') {
        f.content = pre.content.replace(/\r\n/g, '\n');
        this._code.range = locatePythonTest(f.content, this._code.funcNames);
        if (pre.restored) restored = true;
      }
    }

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
      if (!f.handle || !await ensurePermission(f.handle, true)) {
        throw new Error('sin permiso de escritura');
      }
      const w = await f.handle.createWritable();
      await w.write(f.content);
      await w.close();
      f.savedContent = f.content;
      this._renderCodeEditor({ preserveScroll: true });
      this._publishState({ codeDirty: this.hasUnsavedCode() });
      this._hooks.onCodeSaved?.({ ok: true, path: f.path, restored });
      this._emit('workspace-code-saved', { ok: true, path: f.path, restored });
      showToast(`✔ Guardado en ${f.path}`, 'ok');
    } catch (e) {
      this._renderCodeEditor({ preserveScroll: true });
      showToast(`No se pudo guardar ${f.path}: ${e.message}`, 'err');
      this._hooks.onCodeSaved?.({ ok: false, path: f.path, restored, error: e.message });
    }
  }

  async writeCodeFileContent(relPath, content) {
    const targetPath = normalizeRelPath(relPath || this._code.activeKey || '');
    const f = targetPath ? this._code.files.get(targetPath) : this._getActiveCodeFile();
    if (!f) return { ok: false, error: 'Archivo .py no cargado en el editor.' };

    const normalized = String(content ?? '').replace(/\r\n/g, '\n');
    try {
      if (!f.handle || !await ensurePermission(f.handle, true)) {
        throw new Error('sin permiso de escritura');
      }
      const w = await f.handle.createWritable();
      await w.write(normalized);
      await w.close();
      f.content = normalized;
      f.savedContent = normalized;
      if (this._code.activeKey === f.key) {
        this._code.range = locatePythonTest(f.content, this._code.funcNames);
        this._renderCodeEditor({ preserveScroll: true });
      }
      this._publishState({ codeDirty: this.hasUnsavedCode() });
      return { ok: true, path: f.path };
    } catch (e) {
      return { ok: false, path: f.path, error: e.message || 'No se pudo escribir el archivo .py' };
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
        if (this._code.activeKey === f.key) {
          this._code.range = locatePythonTest(f.content, this._code.funcNames);
        }
      } catch (_) {}
    }
    this._syncStepVerification();
  }

  async addTestBlockToFile({ relPath, handle: explicitHandle = null, testName, codeBlock }) {
    if (!this._dirHandle) {
      return { ok: false, error: 'No hay carpeta de proyecto conectada.' };
    }
    const cleanPath = normalizeRelPath(
      relPath || (this._activePyRoute?.status === 'ok' ? this._activePyRoute.path : '')
    );
    if (!cleanPath) {
      return { ok: false, error: 'No hay un archivo .py seleccionado en la barra de rutas del proyecto.' };
    }

    let fileObj = this._code.files.get(cleanPath) || null;
    let handle = fileObj?.handle
      || explicitHandle
      || (this._activePyRoute?.path === cleanPath ? this._activePyRoute.handle : null)
      || await getFileHandleByPath(this._dirHandle, cleanPath);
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

  async removeTestBlockFromFile({ pyRoute = undefined, funcNames = [] } = {}) {
    if (!this._dirHandle || !funcNames.length) return { ok: false, removed: false, path: '' };

    const route = pyRoute !== undefined ? pyRoute : this._activePyRoute;
    const targetPath = route?.status === 'ok' ? normalizeRelPath(route.path) : '';
    if (!targetPath) return { ok: true, removed: false, path: '' };

    let target = null;
    const cached = this._code.files.get(targetPath) || null;
    if (cached) {
      const range = locatePythonTest(cached.content, funcNames);
      if (range) {
        target = { fileObj: cached, handle: cached.handle, path: cached.path, content: cached.content, range };
      }
    } else {
      const handle = route.handle || await getFileHandleByPath(this._dirHandle, targetPath);
      if (handle) {
        try {
          const content = (await (await handle.getFile()).text()).replace(/\r\n/g, '\n');
          const range = locatePythonTest(content, funcNames);
          if (range) {
            target = { fileObj: null, handle, path: targetPath, content, range };
          }
        } catch (_) {}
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

  /** Añade o retira `@pytest.mark.skip` en la función del test dentro de la ruta `.py` activa y guarda el archivo. */
  async setTestSkipMark({ pyRoute = undefined, funcNames = [], skip = true, reason = '' } = {}) {
    if (!this._dirHandle || !funcNames.length) {
      return { ok: false, found: false, changed: false, path: '', error: 'No hay carpeta de proyecto conectada.' };
    }

    const route = pyRoute !== undefined ? pyRoute : this._activePyRoute;
    const targetPath = route?.status === 'ok' ? normalizeRelPath(route.path) : '';
    if (!targetPath) {
      return { ok: false, found: false, changed: false, path: '', error: 'No hay un archivo .py válido seleccionado.' };
    }

    const cached = this._code.files.get(targetPath) || null;
    const handle = cached?.handle || route.handle || await getFileHandleByPath(this._dirHandle, targetPath);
    let content = '';
    if (cached) {
      content = cached.content;
    } else if (handle) {
      try {
        content = (await (await handle.getFile()).text()).replace(/\r\n/g, '\n');
      } catch (e) {
        return { ok: false, found: false, changed: false, path: targetPath, error: e.message || 'No se pudo leer el .py' };
      }
    } else {
      return { ok: false, found: false, changed: false, path: targetPath, error: `No se pudo abrir ${targetPath}.` };
    }

    const res = setPythonTestSkip(content, funcNames, skip, reason || undefined);
    if (!res.found || !res.changed) {
      return { ok: true, found: res.found, changed: false, path: targetPath };
    }

    let updated = res.content;
    if (typeof this._hooks.onValidatePySave === 'function') {
      const check = await this._hooks.onValidatePySave({ content: updated, path: targetPath });
      if (check?.restored && typeof check.content === 'string') {
        updated = check.content.replace(/\r\n/g, '\n');
      }
    }

    try {
      if (!await ensurePermission(handle, true)) {
        return { ok: false, found: true, changed: false, path: targetPath, error: 'Sin permiso de escritura' };
      }
      const w = await handle.createWritable();
      await w.write(updated);
      await w.close();
    } catch (e) {
      return { ok: false, found: true, changed: false, path: targetPath, error: e.message || 'No se pudo escribir el .py' };
    }

    if (cached) {
      cached.content = updated;
      cached.savedContent = updated;
      if (this._code.activeKey === cached.key) {
        this._code.range = locatePythonTest(cached.content, this._code.funcNames);
        this._renderCodeEditor({ preserveScroll: true });
      }
    }
    this._publishState({ codeDirty: this.hasUnsavedCode() });
    return { ok: true, found: true, changed: true, path: targetPath };
  }

  /**
   * Extrae los bloques de código Python de una lista de especificaciones
   * `[{ name, funcNames }]` desde la ruta `.py` activa de `project-route`, sin alterar el estado visual.
   */
  async collectTestsCode(specs = [], { pyRoute = undefined } = {}) {
    const result = new Map();
    if (!specs?.length) return result;

    const route = pyRoute !== undefined ? pyRoute : this._activePyRoute;
    const targetPath = route?.status === 'ok' ? normalizeRelPath(route.path) : '';
    if (!targetPath) return result;

    let fileEntry = null;
    const cachedEd = this._code.files.get(targetPath);
    if (cachedEd) {
      fileEntry = { path: cachedEd.path, content: cachedEd.content };
    } else if (this._dirHandle) {
      const handle = route.handle || await getFileHandleByPath(this._dirHandle, targetPath);
      if (handle) {
        try {
          const content = (await (await handle.getFile()).text()).replace(/\r\n/g, '\n');
          fileEntry = { path: targetPath, content };
        } catch (_) {}
      }
    }
    if (!fileEntry) return result;

    const lines = fileEntry.content.split('\n');
    for (const sp of specs) {
      if (!sp?.name) continue;
      const range = locatePythonTest(fileEntry.content, sp.funcNames || []);
      if (!range) continue;
      const start = Math.max(0, Math.min(range.startLine, lines.length - 1));
      const end = Math.max(start, Math.min(range.endLine, lines.length - 1));
      result.set(sp.name, {
        path: fileEntry.path,
        startLine: start + 1,
        endLine: end + 1,
        funcName: range.name,
        code: lines.slice(start, end + 1).join('\n')
      });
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
      this._syncStepVerification();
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
    this._syncStepVerification();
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
    this._syncStepVerification();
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
        : /^[ \t]*###\s+\[[^\]]+\]/i;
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
    this._syncObservationButton();
  }

  _resolveEditorTheme() {
    const explicit = this.editorTheme;
    if (explicit) return explicit;
    return this.theme === 'default' ? 'default' : 'dark';
  }

  _onSheetLineAction(detail) {
    const targetLine = detail?.line?.payload?.line;
    if (!Number.isInteger(targetLine)) return;
    if (this._rightMode !== 'code' || !this._getActiveCodeFile()) return;
    this._codeEd.scrollToLine(targetLine, { focus: false });
  }

  _syncStepVerification({ forceSheetRender = false, sheetOpts = {} } = {}) {
    const raw = this._rawSheetData;
    const isTestMode = this._rightMode === 'code' && Boolean(raw?.hasData);

    if (!isTestMode) {
      this._stepVerification = null;
      this._stepVerifySig = '';
      this._renderStepSummary(null);
      if (forceSheetRender && raw) {
        this._sheetEl.setData(raw, sheetOpts);
      }
      return;
    }

    const f = this._getActiveCodeFile();
    const report = verifyTestStepsInPython(raw.fields || [], f?.content || '', this._code.range);
    this._stepVerification = report;

    const sigParts = [String(report.hasCode)];
    for (const [fid, entries] of report.byField.entries()) {
      sigParts.push(`${fid}:${entries.map(e => (e.isStep ? `${e.status}@${e.line ?? ''}:${e.text}` : `p:${e.text}`)).join('|')}`);
    }
    const nextSig = sigParts.join('||');
    const changed = nextSig !== this._stepVerifySig;
    this._stepVerifySig = nextSig;

    if (changed || forceSheetRender) {
      this._renderStepSummary(report);
      const decorated = this._decorateSheetDataWithSteps(raw, report);
      this._sheetEl.setData(decorated, sheetOpts);
    }
  }

  _decorateSheetDataWithSteps(raw, report) {
    if (!raw || !Array.isArray(raw.fields) || !report?.byField?.size) return raw;

    const fields = raw.fields.map(f => {
      const entries = report.byField.get(f.id);
      if (!entries?.length) return f;

      let okCount = 0;
      let stepTotal = 0;
      const lines = entries.map(entry => {
        if (!entry.isStep) {
          return { text: entry.text };
        }
        stepTotal++;
        if (entry.status === 'implemented') {
          okCount++;
          return {
            text: entry.text,
            icon: '✓',
            tone: 'ok',
            title: `Escrito como comentario en línea ${entry.line + 1} con código debajo (clic para ir al código)`,
            clickable: true,
            payload: { line: entry.line, status: entry.status }
          };
        }
        if (entry.status === 'empty') {
          return {
            text: entry.text,
            icon: '?',
            tone: 'warn',
            title: `Escrito como comentario en línea ${entry.line + 1}, pero sin código debajo (clic para ir al código)`,
            clickable: true,
            payload: { line: entry.line, status: entry.status }
          };
        }
        return {
          text: entry.text,
          icon: '✕',
          tone: 'danger',
          title: report.hasCode
            ? 'No encontrado como comentario en el código del test'
            : 'No se encontró la función del test en el archivo .py',
          clickable: false,
          payload: { line: null, status: entry.status }
        };
      });

      const stepMeta = stepTotal > 0 ? `(${okCount}/${stepTotal})` : '';
      const meta = [f.meta, stepMeta].filter(Boolean).join(' ');
      return { ...f, meta, lines };
    });

    return { ...raw, fields };
  }

  _renderStepSummary(report) {
    if (!this._stepSummaryEl) return;
    if (!report || !report.total) {
      this._stepSummaryEl.innerHTML = '';
      this._stepSummaryEl.classList.add('hidden');
      return;
    }

    const t = this.theme;
    const parts = [];
    if (report.implemented > 0) {
      parts.push(renderBadge({
        label: `✓ ${report.implemented}`,
        tone: 'ok',
        size: 'sm',
        pill: true,
        bordered: true,
        theme: t,
        title: `${report.implemented} de ${report.total} paso(s) escritos como comentario con código debajo`
      }));
    }
    if (report.empty > 0) {
      parts.push(renderBadge({
        label: `? ${report.empty}`,
        tone: 'warn',
        size: 'sm',
        pill: true,
        bordered: true,
        theme: t,
        title: `${report.empty} de ${report.total} paso(s) escritos como comentario sin código debajo`
      }));
    }
    if (report.missing > 0) {
      parts.push(renderBadge({
        label: `✕ ${report.missing}`,
        tone: 'danger',
        size: 'sm',
        pill: true,
        bordered: true,
        theme: t,
        title: `${report.missing} de ${report.total} paso(s) no escritos como comentario en el test`
      }));
    }

    this._stepSummaryEl.innerHTML = parts.join('');
    this._stepSummaryEl.classList.remove('hidden');
  }

  _syncTheme() {
    const t = this.theme;
    const edTheme = this._resolveEditorTheme();
    this._styles.setTheme(t);
    this._sheetEl.theme = t;
    this._docSwitch.theme = t;
    this._mdEd.theme = edTheme;
    this._codeEd.theme = edTheme;
    this._stepSummaryEl?.querySelectorAll('qa-badge').forEach(b => { b.theme = t; });
    if (this._obsBtn) this._obsBtn.theme = t;
    if (this._obsModal) {
      this._obsModal.theme = t;
      this._obsModal.querySelectorAll('qa-button').forEach(b => { b.theme = t; });
      if (this._obsModal.open) this._renderObservationModal();
    }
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
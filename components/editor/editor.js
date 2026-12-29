// components/editor/editor.js — COMPONENTE NIVEL 1: editor de texto/código (<qa-editor>).
// Hereda <qa-switch> y <qa-button> (Nivel 0).

import {
  escapeHtml,
  createStyleManager,
  setupFactory,
  getThemeAttr,
  setThemeAttr,
  setElementVisible
} from '../common.js';
import { createSegmentedSwitch } from '../switch/switch.js';
import '../button/button.js';

const TAG_NAME = 'qa-editor';
const CSS_URL = new URL('./editor.css', import.meta.url).href;
const LINE_HEIGHT = 20;
const controllers = new WeakMap();

const PY_CONTROL_KEYWORDS = new Set([
  'as', 'assert', 'await', 'break', 'case', 'continue', 'del', 'elif',
  'else', 'except', 'finally', 'for', 'from', 'if', 'import', 'match',
  'pass', 'raise', 'return', 'try', 'while', 'with', 'yield'
]);

const PY_STORAGE_KEYWORDS = new Set([
  'and', 'async', 'class', 'def', 'global', 'in', 'is', 'lambda',
  'nonlocal', 'not', 'or', 'True', 'False', 'None', 'self', 'cls'
]);

const PY_BUILTIN_TYPES = new Set([
  'bool', 'bytearray', 'bytes', 'classmethod', 'complex', 'dict', 'float',
  'frozenset', 'int', 'list', 'memoryview', 'object', 'property', 'set',
  'slice', 'staticmethod', 'str', 'super', 'tuple', 'type',
  'BaseException', 'Exception', 'AssertionError', 'AttributeError',
  'FileNotFoundError', 'ImportError', 'IndexError', 'KeyError',
  'NotImplementedError', 'OSError', 'RuntimeError', 'StopIteration',
  'TimeoutError', 'TypeError', 'ValueError', 'ZeroDivisionError'
]);

const PY_BUILTIN_FUNCS = new Set([
  'abs', 'all', 'any', 'ascii', 'bin', 'breakpoint', 'callable', 'chr',
  'compile', 'delattr', 'dir', 'divmod', 'enumerate', 'eval', 'exec',
  'filter', 'format', 'getattr', 'globals', 'hasattr', 'hash', 'help',
  'hex', 'id', 'input', 'isinstance', 'issubclass', 'iter', 'len',
  'locals', 'map', 'max', 'min', 'next', 'oct', 'open', 'ord', 'pow',
  'print', 'range', 'repr', 'reversed', 'round', 'setattr', 'sorted',
  'sum', 'vars', 'zip'
]);

const PY_KNOWN_MODULES = new Set([
  'pytest', 'django', 're', 'os', 'sys', 'json', 'math', 'time', 'datetime',
  'pathlib', 'typing', 'unittest', 'logging', 'subprocess', 'shutil',
  'tempfile', 'collections', 'itertools', 'functools', 'copy', 'enum',
  'dataclasses', 'io', 'csv', 'urllib', 'http', 'threading', 'asyncio',
  'hashlib', 'uuid', 'random', 'string', 'inspect', 'contextlib', 'decimal',
  'argparse', 'mock'
]);

const PY_CONSTANT_RE = /^[A-Z][A-Z0-9_]+$/;
const PY_PASCAL_RE = /^[A-Z][A-Za-z0-9_]*[a-z][A-Za-z0-9_]*$/;
const PY_REGEX_BODY_RE = /(\\[\s\S])|(\[\^?|\])|(\(\?(?:<=|<!|[:=!]|P<[^>\n]*>)?|[()])|([*+?|^$]|\{\d+(?:,\d*)?\})|([^\\[\]()*+?|^${}]+|[\s\S])/g;
const PY_STR_ESC_RE = /(\\(?:x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8}|N\{[^}\n]+\}|[0-7]{1,3}|[\s\S]))|([^\\]+|\\)/g;
const PY_TOKEN_RE = /(#[^\n]*)|((?:[rR][bBfF]|[bBfF][rR]|[rRuUbBfF])?(?:"""(?:\\[\s\S]|[^\\])*?(?:"""|$)|'''(?:\\[\s\S]|[^\\])*?(?:'''|$)|"(?:\\[\s\S]|[^"\\\n])*"?|'(?:\\[\s\S]|[^'\\\n])*'?))|((?:0[xX][0-9a-fA-F_]+|0[oO][0-7_]+|0[bB][01_]+|(?:\d[\d_]*\.(?:\d[\d_]*)?|\.\d[\d_]*)(?:[eE][+-]?\d[\d_]*)?[jJ]?|\d[\d_]*(?:[eE][+-]?\d[\d_]*)?[jJ]?))|([A-Za-z_][A-Za-z0-9_]*)|([()[\]{}])|([+\-*/%=<>!&|^~@.,:;]+)|(\s+|.)/g;

function highlightPythonString(raw) {
  const m = raw.match(/^([rRuUbBfF]{0,2})("""|'''|"|')([\s\S]*)$/);
  if (!m) return `<span class="tok-string">${escapeHtml(raw)}</span>`;

  const [, prefix, quote, rest] = m;
  let body = rest;
  let closeQuote = '';
  if (rest.length >= quote.length && rest.endsWith(quote)) {
    const before = rest.slice(0, -quote.length);
    let bs = 0;
    for (let i = before.length - 1; i >= 0 && before[i] === '\\'; i--) bs++;
    if (bs % 2 === 0) {
      body = before;
      closeQuote = quote;
    }
  }

  const out = [];
  if (prefix) out.push(`<span class="tok-str-prefix">${escapeHtml(prefix)}</span>`);
  out.push(`<span class="tok-string">${escapeHtml(quote)}</span>`);

  const isRaw = /[rR]/.test(prefix);
  if (isRaw && quote.length === 1) {
    for (const rm of body.matchAll(PY_REGEX_BODY_RE)) {
      if (rm[1] || rm[4]) out.push(`<span class="tok-escape">${escapeHtml(rm[0])}</span>`);
      else if (rm[2]) out.push(`<span class="tok-regex-class">${escapeHtml(rm[2])}</span>`);
      else if (rm[3]) out.push(`<span class="tok-regex-group">${escapeHtml(rm[3])}</span>`);
      else out.push(`<span class="tok-string">${escapeHtml(rm[5])}</span>`);
    }
  } else if (!isRaw) {
    for (const sm of body.matchAll(PY_STR_ESC_RE)) {
      if (sm[1]) out.push(`<span class="tok-escape">${escapeHtml(sm[1])}</span>`);
      else out.push(`<span class="tok-string">${escapeHtml(sm[2])}</span>`);
    }
  } else if (body) {
    out.push(`<span class="tok-string">${escapeHtml(body)}</span>`);
  }

  if (closeQuote) out.push(`<span class="tok-string">${escapeHtml(closeQuote)}</span>`);
  return out.join('');
}

function collectPythonSymbols(code) {
  const modules = new Set(PY_KNOWN_MODULES);
  const called = new Set();

  for (const m of code.matchAll(/^[ \t]*import[ \t]+([^\n#]+)/gm)) {
    for (const part of m[1].split(',')) {
      const asMatch = part.trim().match(/^([A-Za-z_][A-Za-z0-9_.]*)(?:[ \t]+as[ \t]+([A-Za-z_][A-Za-z0-9_]*))?/);
      if (!asMatch) continue;
      if (asMatch[2]) modules.add(asMatch[2]);
      else modules.add(asMatch[1].split('.')[0]);
    }
  }

  for (const m of code.matchAll(/\b([a-z_][A-Za-z0-9_]*)[ \t]*\(/g)) {
    called.add(m[1]);
  }

  return { modules, called };
}

function highlightPython(code) {
  if (!code) return '';
  const { modules, called } = collectPythonSymbols(code);
  const out = [];
  let lineStart = true;
  let afterDot = false;
  let expectName = null;
  let importPhase = null;
  let importParenDepth = 0;
  let inDecorator = false;
  let bracketDepth = 0;

  for (const m of code.matchAll(PY_TOKEN_RE)) {
    if (m[1]) {
      out.push(`<span class="tok-comment">${escapeHtml(m[1])}</span>`);
      lineStart = false;
      afterDot = false;
    } else if (m[2]) {
      out.push(highlightPythonString(m[2]));
      lineStart = false;
      afterDot = false;
      expectName = null;
    } else if (m[3]) {
      out.push(`<span class="tok-number">${escapeHtml(m[3])}</span>`);
      lineStart = false;
      afterDot = false;
      expectName = null;
    } else if (m[4]) {
      const id = m[4];
      let nextIdx = m.index + id.length;
      while (nextIdx < code.length && (code[nextIdx] === ' ' || code[nextIdx] === '\t')) nextIdx++;
      const nextCh = code[nextIdx] || '';
      let cls = 'tok-var';

      if (expectName === 'func') {
        cls = 'tok-func';
        expectName = null;
      } else if (expectName === 'class') {
        cls = 'tok-class';
        expectName = null;
      } else if (!afterDot && PY_CONTROL_KEYWORDS.has(id)) {
        cls = 'tok-keyword';
        if (id === 'from') importPhase = 'from_mod';
        else if (id === 'import') importPhase = importPhase === 'from_mod' ? 'from_items' : 'import_mod';
      } else if (!afterDot && PY_STORAGE_KEYWORDS.has(id)) {
        cls = 'tok-const';
        if (id === 'def') expectName = 'func';
        else if (id === 'class') expectName = 'class';
      } else if (importPhase === 'from_mod' || importPhase === 'import_mod') {
        cls = 'tok-module';
      } else if (importPhase === 'from_items') {
        if (PY_CONSTANT_RE.test(id)) cls = 'tok-constant';
        else if (PY_PASCAL_RE.test(id) || PY_BUILTIN_TYPES.has(id)) cls = 'tok-class';
        else if (called.has(id) || PY_BUILTIN_FUNCS.has(id)) cls = 'tok-func';
        else if (modules.has(id)) cls = 'tok-module';
        else cls = 'tok-var';
      } else if (afterDot) {
        if (nextCh === '(') cls = PY_PASCAL_RE.test(id) ? 'tok-class' : 'tok-func';
        else if (PY_CONSTANT_RE.test(id)) cls = 'tok-constant';
        else if (PY_PASCAL_RE.test(id)) cls = 'tok-class';
        else cls = 'tok-var';
      } else if (inDecorator && nextCh !== '.') {
        cls = PY_PASCAL_RE.test(id) || PY_BUILTIN_TYPES.has(id) ? 'tok-class' : 'tok-func';
      } else if (PY_CONSTANT_RE.test(id)) {
        cls = 'tok-constant';
      } else if (PY_BUILTIN_TYPES.has(id) || PY_PASCAL_RE.test(id)) {
        cls = 'tok-class';
      } else if (nextCh === '(' || PY_BUILTIN_FUNCS.has(id)) {
        cls = 'tok-func';
      } else if (modules.has(id)) {
        cls = 'tok-module';
      }

      out.push(`<span class="${cls}">${escapeHtml(id)}</span>`);
      lineStart = false;
      afterDot = false;
    } else if (m[5]) {
      const ch = m[5];
      if (ch === '(' || ch === '[' || ch === '{') {
        out.push(`<span class="tok-bracket-${bracketDepth % 3}">${escapeHtml(ch)}</span>`);
        bracketDepth++;
        if (importPhase === 'from_items' && ch === '(') importParenDepth++;
      } else {
        bracketDepth = Math.max(0, bracketDepth - 1);
        out.push(`<span class="tok-bracket-${bracketDepth % 3}">${escapeHtml(ch)}</span>`);
        if (importPhase === 'from_items' && ch === ')' && importParenDepth > 0) importParenDepth--;
      }
      lineStart = false;
      afterDot = false;
      expectName = null;
    } else if (m[6]) {
      const op = m[6];
      if (lineStart && op === '@') {
        out.push(`<span class="tok-decorator">@</span>`);
        inDecorator = true;
      } else {
        out.push(`<span class="tok-operator">${escapeHtml(op)}</span>`);
      }
      lineStart = false;
      afterDot = op.endsWith('.');
      expectName = null;
    } else {
      const raw = m[7];
      out.push(escapeHtml(raw));
      if (raw.includes('\n')) {
        lineStart = true;
        afterDot = false;
        expectName = null;
        inDecorator = false;
        if (importParenDepth === 0) importPhase = null;
      } else if (raw.trim() !== '') {
        lineStart = false;
        afterDot = false;
        expectName = null;
      }
    }
  }

  if (code.endsWith('\n')) out.push('\u200b');
  return out.join('');
}

const MD_INLINE_RE = /(`[^`\n]+`)|(!?\[[^\]\n]*\]\([^)\n]*\))|(\*\*[^*\n]+?\*\*|__[^_\n]+?__)|(~~[^~\n]+?~~)|((?<![\w\\])(?:\*[^\s*](?:[^*\n]*?[^\s*])?\*|_[^\s_](?:[^_\n]*?[^\s_])?_)(?!\w))|(<\/?[A-Za-z][A-Za-z0-9-]*(?:\s[^>\n]*)?\/?>)/g;

function highlightMarkdownInline(text) {
  if (!text) return '';
  const out = [];
  let last = 0;

  for (const m of text.matchAll(MD_INLINE_RE)) {
    if (m.index > last) out.push(escapeHtml(text.slice(last, m.index)));
    if (m[1]) {
      out.push(`<span class="tok-md-code">${escapeHtml(m[1])}</span>`);
    } else if (m[2]) {
      const linkMatch = m[2].match(/^(!?\[)([^\]]*)(\]\()([^)]*)(\))$/);
      if (linkMatch) {
        out.push(
          `<span class="tok-md-punct">${escapeHtml(linkMatch[1])}</span>` +
          `<span class="tok-md-link">${escapeHtml(linkMatch[2])}</span>` +
          `<span class="tok-md-punct">${escapeHtml(linkMatch[3])}</span>` +
          `<span class="tok-md-url">${escapeHtml(linkMatch[4])}</span>` +
          `<span class="tok-md-punct">${escapeHtml(linkMatch[5])}</span>`
        );
      } else {
        out.push(`<span class="tok-md-link">${escapeHtml(m[2])}</span>`);
      }
    } else if (m[3]) {
      const delim = m[3].slice(0, 2);
      const inner = m[3].slice(2, -2);
      out.push(
        `<span class="tok-md-punct">${escapeHtml(delim)}</span>` +
        `<span class="tok-md-strong">${escapeHtml(inner)}</span>` +
        `<span class="tok-md-punct">${escapeHtml(delim)}</span>`
      );
    } else if (m[4]) {
      out.push(`<span class="tok-md-strike">${escapeHtml(m[4])}</span>`);
    } else if (m[5]) {
      const delim = m[5][0];
      const inner = m[5].slice(1, -1);
      out.push(
        `<span class="tok-md-punct">${escapeHtml(delim)}</span>` +
        `<span class="tok-md-em">${escapeHtml(inner)}</span>` +
        `<span class="tok-md-punct">${escapeHtml(delim)}</span>`
      );
    } else if (m[6]) {
      out.push(`<span class="tok-md-tag">${escapeHtml(m[6])}</span>`);
    }
    last = m.index + m[0].length;
  }

  if (last < text.length) out.push(escapeHtml(text.slice(last)));
  return out.join('');
}

function highlightMarkdown(code) {
  if (!code) return '';
  const lines = code.split('\n');
  const out = [];
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;
  let fenceLang = '';

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fenceMatch = line.match(/^([ \t]*)(`{3,}|~{3,})(.*)$/);

    if (!inFence && fenceMatch) {
      inFence = true;
      fenceChar = fenceMatch[2][0];
      fenceLen = fenceMatch[2].length;
      fenceLang = fenceMatch[3].trim().split(/\s+/)[0].toLowerCase();
      out.push(
        escapeHtml(fenceMatch[1]) +
        `<span class="tok-md-fence">${escapeHtml(fenceMatch[2])}</span>` +
        `<span class="tok-md-lang">${escapeHtml(fenceMatch[3])}</span>`
      );
      continue;
    }

    if (inFence) {
      const closeRe = new RegExp(`^([ \\t]*)(${fenceChar}{${fenceLen},})([ \\t]*)$`);
      const closeMatch = line.match(closeRe);
      if (closeMatch) {
        inFence = false;
        fenceLang = '';
        out.push(
          escapeHtml(closeMatch[1]) +
          `<span class="tok-md-fence">${escapeHtml(closeMatch[2])}</span>` +
          escapeHtml(closeMatch[3])
        );
      } else if (fenceLang === 'py' || fenceLang === 'python') {
        out.push(highlightPython(line));
      } else {
        out.push(`<span class="tok-md-codeblock">${escapeHtml(line)}</span>`);
      }
      continue;
    }

    if (/^[ \t]*(?:---+|\*\*\*+|___+)[ \t]*$/.test(line)) {
      out.push(`<span class="tok-md-hr">${escapeHtml(line)}</span>`);
      continue;
    }

    const headingMatch = line.match(/^([ \t]*)(#{1,6})([ \t]+.*|[ \t]*)$/);
    if (headingMatch) {
      out.push(
        escapeHtml(headingMatch[1]) +
        `<span class="tok-md-punct">${escapeHtml(headingMatch[2])}</span>` +
        `<span class="tok-md-heading">${escapeHtml(headingMatch[3])}</span>`
      );
      continue;
    }

    const quoteMatch = line.match(/^([ \t]*)(>+[ \t]?)(.*)$/);
    if (quoteMatch) {
      out.push(
        escapeHtml(quoteMatch[1]) +
        `<span class="tok-md-quote-mark">${escapeHtml(quoteMatch[2])}</span>` +
        `<span class="tok-md-quote">${highlightMarkdownInline(quoteMatch[3])}</span>`
      );
      continue;
    }

    const listMatch = line.match(/^([ \t]*)([-*+]|\d+\.)([ \t]+(?:\[[ xX]\][ \t]+)?)(.*)$/);
    if (listMatch) {
      out.push(
        escapeHtml(listMatch[1]) +
        `<span class="tok-md-list">${escapeHtml(listMatch[2] + listMatch[3])}</span>` +
        highlightMarkdownInline(listMatch[4])
      );
      continue;
    }

    out.push(highlightMarkdownInline(line));
  }

  const html = out.join('\n');
  return code.endsWith('\n') ? `${html}\u200b` : html;
}

function normalizeLanguage(raw) {
  const s = String(raw ?? '').trim().toLowerCase();
  if (!s || s === 'auto') return 'auto';
  if (s === 'py' || s === 'python') return 'python';
  if (s === 'md' || s === 'markdown') return 'markdown';
  if (s === 'plain' || s === 'text' || s === 'txt' || s === 'none') return 'plain';
  return 'plain';
}

function detectLanguageFromTitle(fileTitle) {
  const m = String(fileTitle || '').match(/\.(pyw?|md|markdown)(?=$|[\s·:)\]"',;])/i);
  if (!m) return 'plain';
  return m[1].toLowerCase().startsWith('py') ? 'python' : 'markdown';
}

function highlightCode(code, lang) {
  if (!code) return '';
  if (lang === 'python') return highlightPython(code);
  if (lang === 'markdown') return highlightMarkdown(code);
  const html = escapeHtml(code);
  return code.endsWith('\n') ? `${html}\u200b` : html;
}

export class QaEditor extends HTMLElement {
  static get observedAttributes() {
    return ['search-placeholder', 'empty-text', 'empty-status', 'aria-label', 'theme', 'flat', 'readonly', 'language'];
  }

  constructor() {
    super();
    this._searchOpen = false;
    this._gutterSig = '';
    this._highlightText = null;
    this._highlightLang = '';
    this._state = {
      hasDocument: false,
      fileTitle: 'Sin archivo cargado',
      language: 'auto',
      dirty: false,
      value: '',
      lineOffset: 0,
      highlightRange: null,
      rangeLabel: 'Rango',
      emptyText: 'Sin archivo cargado.',
      emptyStatus: 'Sin archivo',
      searchPlaceholder: 'Buscar',
      tabSpaces: '    ',
      mode: '',
      modeOptions: [],
      modeDisabled: {},
      modeAriaLabel: 'Modo de vista del editor'
    };

    const root = this.attachShadow({ mode: 'open' });
    this._styles = createStyleManager(root, CSS_URL);

    const shell = document.createElement('div');
    shell.className = 'ed-shell';
    shell.setAttribute('part', 'shell');
    shell.innerHTML = `
      <div class="ed-toolbar" part="toolbar">
        <div class="ed-file-info">
          <span class="ed-dot" data-ref="dot"></span>
          <span class="ed-file-title" data-ref="title">Sin archivo cargado</span>
        </div>
        <div class="ed-toolbar-actions">
          <div class="ed-mode-wrap" data-ref="modeWrap"></div>
          <qa-button
            size="xs"
            variant="ghost"
            class="ed-search-toggle"
            data-ref="searchToggle"
            title="Buscar (Ctrl+F)"
            aria-label="Buscar"
            aria-expanded="false"
            icon="lupa"
            disabled
          ></qa-button>
        </div>
      </div>
      <div class="ed-subbar hidden" data-ref="searchBar" part="subbar">
        <input type="text" class="ed-search-input" data-ref="searchInput" placeholder="Buscar" autocomplete="off" spellcheck="false">
        <qa-button size="xs" data-ref="searchPrev" variant="ghost" icon="izquierda" title="Anterior (Mayús+Intro)" aria-label="Coincidencia anterior"></qa-button>
        <qa-button size="xs" data-ref="searchNext" variant="ghost" icon="derecha" title="Siguiente (Intro)" aria-label="Coincidencia siguiente"></qa-button>
        <qa-button size="xs" variant="ghost" data-ref="searchClose" icon="cerrar" title="Cerrar la búsqueda (Esc)" aria-label="Cerrar la búsqueda"></qa-button>
      </div>
      <div class="ed-body" part="body">
        <div class="ed-empty-hint" data-ref="emptyHint">Sin archivo cargado.</div>
        <div class="ed-gutter hidden" data-ref="gutter" part="gutter"></div>
        <div class="ed-stage hidden" data-ref="stage" part="stage">
          <pre class="ed-highlight" data-ref="highlight" part="highlight" aria-hidden="true"></pre>
          <textarea class="ed-textarea" data-ref="textarea" part="textarea" spellcheck="false" wrap="off"></textarea>
        </div>
      </div>
      <div class="ed-status" part="status">
        <span data-ref="statusLeft">Listo</span>
        <span class="ed-status-sep hidden" data-ref="statusSep">·</span>
        <qa-button size="xs" variant="ghost" class="ed-save-status hidden" data-ref="saveBtn" disabled>Guardado</qa-button>
      </div>
    `;

    root.append(shell);
    this._shell = shell;

    const q = ref => shell.querySelector(`[data-ref="${ref}"]`);
    this._dot = q('dot');
    this._title = q('title');
    this._modeWrap = q('modeWrap');
    this._searchToggle = q('searchToggle');
    this._searchBar = q('searchBar');
    this._searchInput = q('searchInput');
    this._searchPrev = q('searchPrev');
    this._searchNext = q('searchNext');
    this._searchClose = q('searchClose');
    this._emptyHint = q('emptyHint');
    this._gutter = q('gutter');
    this._stage = q('stage');
    this._highlight = q('highlight');
    this._ta = q('textarea');
    this._statusLeft = q('statusLeft');
    this._statusSep = q('statusSep');
    this._saveBtn = q('saveBtn');

    // Herencia directa de <qa-switch> (Nivel 0)
    this._modeSwitch = createSegmentedSwitch(this._modeWrap, {
      size: 'sm',
      theme: this.theme,
      ariaLabel: this._state.modeAriaLabel,
      onChange: (next, prev) => {
        if (next != null && String(next) !== this._state.mode) {
          this._state.mode = String(next);
          this._emit('editor-mode-change', { value: this._state.mode, prev });
        }
      }
    });
    this._modeSwitch.setVisible(false);

    this._bindInternalEvents();
  }

  connectedCallback() {
    this._syncTheme();
    this._syncAriaLabel();
    if (this.hasAttribute('search-placeholder')) {
      this._state.searchPlaceholder = this.getAttribute('search-placeholder') || 'Buscar';
    }
    if (this.hasAttribute('empty-text')) {
      this._state.emptyText = this.getAttribute('empty-text') || '';
    }
    if (this.hasAttribute('empty-status')) {
      this._state.emptyStatus = this.getAttribute('empty-status') || 'Sin archivo';
    }
    if (this.hasAttribute('language')) {
      this._state.language = normalizeLanguage(this.getAttribute('language'));
    }
    this._ta.readOnly = this.hasAttribute('readonly');
    this._renderAll({ updateModeOptions: true });
  }

  attributeChangedCallback(name, oldVal, newVal) {
    if (oldVal === newVal) return;
    if (name === 'theme') return void this._syncTheme();
    if (name === 'aria-label') return void this._syncAriaLabel();
    if (name === 'language') {
      this._state.language = normalizeLanguage(newVal);
      if (this._state.hasDocument) this._renderHighlight(this._ta.value);
      return;
    }
    if (name === 'search-placeholder') {
      this._state.searchPlaceholder = newVal || 'Buscar';
      this._searchInput.placeholder = this._state.searchPlaceholder;
      return;
    }
    if (name === 'empty-text') {
      this._state.emptyText = newVal || '';
      this._emptyHint.textContent = this._state.emptyText;
      return;
    }
    if (name === 'empty-status') {
      this._state.emptyStatus = newVal || 'Sin archivo';
      if (!this._state.hasDocument) this._statusLeft.textContent = this._state.emptyStatus;
      return;
    }
    if (name === 'readonly') this._ta.readOnly = this.hasAttribute('readonly');
  }

  /* ── Propiedades reflejadas ── */

  get value() { return this._ta.value; }
  set value(v) { this.setState({ value: String(v ?? '') }); }

  get theme() { return getThemeAttr(this); }
  set theme(val) { setThemeAttr(this, val); }

  get flat() { return this.hasAttribute('flat'); }
  set flat(flag) { this.toggleAttribute('flat', Boolean(flag)); }

  get readOnly() { return this.hasAttribute('readonly'); }
  set readOnly(flag) {
    this.toggleAttribute('readonly', Boolean(flag));
    this._ta.readOnly = Boolean(flag);
  }

  get language() { return this._state.language || 'auto'; }
  set language(val) {
    const next = normalizeLanguage(val);
    this._state.language = next;
    if (next === 'auto') this.removeAttribute('language');
    else this.setAttribute('language', next);
    if (this._state.hasDocument) this._renderHighlight(this._ta.value);
  }

  /* ── API pública del elemento ── */

  setState(patch = {}) {
    if (!patch || typeof patch !== 'object') return;
    const prev = this._state;
    const next = { ...prev, ...patch };
    if ('language' in patch) {
      next.language = normalizeLanguage(patch.language);
    }
    if (patch.modeDisabled) {
      next.modeDisabled = { ...patch.modeDisabled };
    }
    this._state = next;

    this._renderAll({
      updateTextareaValue: 'value' in patch,
      updateModeOptions: 'modeOptions' in patch || 'modeAriaLabel' in patch
    });
  }

  getValue() { return this._ta.value; }
  getScrollTop() { return this._ta.scrollTop || 0; }

  setScrollTop(top) {
    if (!this._state.hasDocument) return;
    const val = Math.max(0, Number(top) || 0);
    this._ta.scrollTop = val;
    this._syncScroll();
  }

  focus(options) {
    if (this._state.hasDocument) this._ta.focus(options);
  }

  hasFocus() { return this.shadowRoot.activeElement === this._ta; }

  setSearchOpen(open, { focusEditor = false } = {}) {
    const next = Boolean(open) && this._state.hasDocument;
    this._searchOpen = next;
    this._syncSearchUI();
    if (next) {
      this._searchInput.focus();
      this._searchInput.select();
    } else if (focusEditor && this._state.hasDocument) {
      this._ta.focus();
    }
  }

  focusSearch() {
    if (!this._state.hasDocument) return;
    this.setSearchOpen(true);
  }

  scrollToLine(absLine, { focus = false, contextLines = 3 } = {}) {
    if (!this._state.hasDocument) return;
    const offset = this._state.lineOffset || 0;
    const relLine = Math.max(0, Number(absLine) - offset);
    const targetTop = Math.max(0, (relLine - contextLines) * LINE_HEIGHT);
    this._ta.scrollTop = targetTop;
    this._syncScroll();

    if (focus) {
      const lines = this._ta.value.split('\n');
      let pos = 0;
      for (let i = 0; i < relLine && i < lines.length; i++) pos += lines[i].length + 1;
      this._ta.focus();
      this._ta.setSelectionRange(pos, pos + (lines[relLine]?.length || 0));
      this._syncScroll();
      this._updateCursorStatus();
    }
  }

  search(dir = 1, explicitQuery = null) {
    if (!this._state.hasDocument) return false;
    const q = explicitQuery !== null ? String(explicitQuery) : (this._searchInput.value || '');
    if (!q) return false;

    const hay = this._ta.value.toLowerCase();
    const needle = q.toLowerCase();
    let idx = -1;

    if (dir >= 0) {
      idx = hay.indexOf(needle, this._ta.selectionEnd || 0);
      if (idx < 0) idx = hay.indexOf(needle, 0);
    } else {
      const from = Math.max(0, (this._ta.selectionStart || 0) - 1);
      idx = hay.lastIndexOf(needle, from);
      if (idx < 0) idx = hay.lastIndexOf(needle);
    }

    if (idx < 0) {
      this._emit('editor-search-miss', { query: q });
      return false;
    }

    const lineIdx = this._ta.value.slice(0, idx).split('\n').length - 1;
    this._ta.focus();
    this._ta.setSelectionRange(idx, idx + q.length);
    const top = Math.max(0, (lineIdx - 4) * LINE_HEIGHT);
    this._ta.scrollTop = top;
    this._syncScroll();
    this._updateCursorStatus();
    return true;
  }

  setVisible(visible) { setElementVisible(this, visible); }

  /* ── Internos ── */

  _onDestroy() {
    this._modeSwitch?.destroy?.();
  }

  _syncTheme() {
    const t = this.theme;
    this._styles.setTheme(t);
    if (this._modeSwitch) this._modeSwitch.theme = t;
    this._searchToggle.theme = t;
    this._searchPrev.theme = t;
    this._searchNext.theme = t;
    this._searchClose.theme = t;
    this._saveBtn.theme = t;
  }

  _syncSearchUI() {
    const hasDoc = this._state.hasDocument;
    const open = hasDoc && this._searchOpen;
    this._searchBar.classList.toggle('hidden', !open);
    this._searchToggle.disabled = !hasDoc;
    this._searchToggle.variant = open ? 'primary' : 'ghost';
    this._searchToggle.active = open;
    this._searchToggle.setAttribute('aria-expanded', String(open));
    this._searchToggle.title = open ? 'Ocultar búsqueda (Esc)' : 'Buscar (Ctrl+F)';
  }

  _syncAriaLabel() {
    const lbl = this.getAttribute('aria-label');
    if (lbl) this._ta.setAttribute('aria-label', lbl);
    else this._ta.removeAttribute('aria-label');
  }

  _emit(name, detail = {}) {
    this.dispatchEvent(new CustomEvent(name, { bubbles: true, composed: true, detail }));
  }

  _syncScroll() {
    const top = this._ta.scrollTop;
    this._gutter.scrollTop = top;
    this._highlight.scrollTop = top;
    this._highlight.scrollLeft = this._ta.scrollLeft;
  }

  _resolveLanguage() {
    const explicit = normalizeLanguage(this._state.language);
    if (explicit !== 'auto') return explicit;
    return detectLanguageFromTitle(this._state.fileTitle);
  }

  _renderHighlight(code) {
    const src = String(code ?? '');
    const lang = this._resolveLanguage();
    if (src === this._highlightText && lang === this._highlightLang) return;
    this._highlightText = src;
    this._highlightLang = lang;
    this._highlight.dataset.lang = lang;
    this._highlight.innerHTML = highlightCode(src, lang);
  }

  _renderGutter(lineCount, offset) {
    const range = this._state.highlightRange;
    const sig = `${lineCount}|${offset}|${range ? `${range.startLine},${range.defLine},${range.endLine}` : ''}`;
    if (sig === this._gutterSig) return;
    this._gutterSig = sig;

    const html = [];
    for (let i = 0; i < lineCount; i++) {
      const absIdx = offset + i;
      let cls = 'ln';
      if (range) {
        if (absIdx === range.defLine) cls += ' def-line';
        else if (absIdx >= range.startLine && absIdx <= range.endLine) cls += ' in-range';
      }
      html.push(`<div class="${cls}">${absIdx + 1}</div>`);
    }
    this._gutter.innerHTML = html.join('');
  }

  _syncSaveBtn() {
    const { hasDocument, dirty } = this._state;
    if (!hasDocument) {
      this._statusSep.classList.add('hidden');
      this._saveBtn.setVisible(false);
      this._saveBtn.disabled = true;
      return;
    }
    this._statusSep.classList.remove('hidden');
    this._saveBtn.setVisible(true);
    this._saveBtn.disabled = !dirty;
    this._saveBtn.variant = dirty ? 'warning' : 'ghost';
    this._saveBtn.classList.toggle('is-dirty', dirty);
    this._saveBtn.textContent = dirty ? 'Guardar cambios' : 'Guardado';
    this._saveBtn.title = dirty
      ? 'Haz clic para guardar los cambios (Ctrl+S)'
      : 'Todos los cambios están guardados';
  }

  _syncModeControl(updateOptions = false) {
    const opts = this._state.modeOptions || [];
    if (!opts.length) {
      this._modeSwitch.setVisible(false);
      return;
    }
    this._modeSwitch.setVisible(true);
    if (updateOptions) {
      if (this._state.modeAriaLabel) this._modeSwitch.setAttribute('aria-label', this._state.modeAriaLabel);
      this._modeSwitch.setOptions(opts);
    }
    if (this._state.mode) this._modeSwitch.setValue(this._state.mode, { silent: true });
    for (const opt of opts) {
      const disabled = !this._state.hasDocument || Boolean(this._state.modeDisabled?.[opt.value]);
      this._modeSwitch.setOptionDisabled(opt.value, disabled);
    }
  }

  _commitInputValue() {
    const normalized = this._ta.value.replace(/\r\n/g, '\n');
    this._state.value = normalized;
    this._renderHighlight(normalized);
    this._renderGutter(normalized.split('\n').length, this._state.lineOffset || 0);
    this._syncScroll();
    this._updateCursorStatus();
    this._emit('editor-input', { value: normalized });
  }

  _updateCursorStatus() {
    if (!this._state.hasDocument) {
      this._statusLeft.textContent = this._state.emptyStatus;
      this._statusLeft.title = '';
      this._syncSaveBtn();
      return;
    }
    const before = this._ta.value.slice(0, this._ta.selectionStart || 0);
    const ln = (this._state.lineOffset || 0) + before.split('\n').length;
    const range = this._state.highlightRange;

    if (range && Number.isInteger(range.startLine) && Number.isInteger(range.endLine)) {
      const start = range.startLine + 1;
      const end = range.endLine + 1;
      const lbl = this._state.rangeLabel || 'Rango';
      this._statusLeft.textContent = `Ln ${ln} - (${start}-${end})`;
      this._statusLeft.title = `Línea seleccionada: ${ln} · ${lbl}: ${start}-${end}`;
    } else {
      this._statusLeft.textContent = `Ln ${ln}`;
      this._statusLeft.title = `Línea seleccionada: ${ln}`;
    }
    this._syncSaveBtn();
  }

  _renderAll({ updateTextareaValue = true, updateModeOptions = false } = {}) {
    const st = this._state;

    this._searchInput.placeholder = st.searchPlaceholder;
    this._dot.className = `ed-dot ${!st.hasDocument ? '' : st.dirty ? 'dirty' : 'clean'}`.trim();
    this._title.textContent = st.fileTitle || 'Sin archivo cargado';
    this._title.title = st.fileTitle || '';

    this._syncModeControl(updateModeOptions);

    if (!st.hasDocument) {
      this._searchOpen = false;
      this._syncSearchUI();
      this._emptyHint.textContent = st.emptyText;
      this._emptyHint.classList.remove('hidden');
      this._gutter.classList.add('hidden');
      this._stage.classList.add('hidden');
      this._statusLeft.textContent = st.emptyStatus;
      this._statusLeft.title = '';
      this._syncSaveBtn();
      return;
    }

    this._syncSearchUI();
    this._emptyHint.classList.add('hidden');
    this._gutter.classList.remove('hidden');
    this._stage.classList.remove('hidden');

    if (updateTextareaValue && this._ta.value !== st.value) {
      this._ta.value = st.value;
    }

    const currentVal = this._ta.value;
    this._renderHighlight(currentVal);
    const lineCount = currentVal.split('\n').length;
    this._renderGutter(lineCount, st.lineOffset || 0);
    this._syncScroll();
    this._updateCursorStatus();
  }

  _bindInternalEvents() {
    this._shell.addEventListener('keydown', e => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
        if (!this._state.hasDocument) return;
        e.preventDefault();
        this.focusSearch();
        return;
      }
      if (e.key === 'Escape' && this._searchOpen) {
        e.preventDefault();
        this.setSearchOpen(false, { focusEditor: true });
      }
    });

    this._ta.addEventListener('input', () => this._commitInputValue());
    this._ta.addEventListener('blur', () => this._emit('editor-blur', { value: this._ta.value }));
    this._ta.addEventListener('scroll', () => this._syncScroll());
    this._ta.addEventListener('click', () => this._updateCursorStatus());
    this._ta.addEventListener('keyup', () => this._updateCursorStatus());

    this._gutter.addEventListener('wheel', e => {
      if (!this._state.hasDocument) return;
      e.preventDefault();
      this._ta.scrollTop += e.deltaY;
      this._syncScroll();
    }, { passive: false });

    this._ta.addEventListener('keydown', e => {
      if (e.key === 'Tab' && !this._ta.readOnly) {
        e.preventDefault();
        const s = this._ta.selectionStart;
        const tab = this._state.tabSpaces || '    ';
        this._ta.value = this._ta.value.slice(0, s) + tab + this._ta.value.slice(this._ta.selectionEnd);
        this._ta.setSelectionRange(s + tab.length, s + tab.length);
        this._commitInputValue();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        this._emit('editor-save', { value: this._ta.value });
      }
    });

    this._saveBtn.addEventListener('click', () => {
      if (this._state.dirty) this._emit('editor-save', { value: this._ta.value });
    });
    this._searchToggle.addEventListener('click', () => {
      this.setSearchOpen(!this._searchOpen, { focusEditor: this._searchOpen });
    });
    this._searchClose.addEventListener('click', () => this.setSearchOpen(false, { focusEditor: true }));
    this._searchPrev.addEventListener('click', () => this.search(-1));
    this._searchNext.addEventListener('click', () => this.search(1));
    this._searchInput.addEventListener('keydown', e => {
      if (e.key === 'Enter') {
        e.preventDefault();
        this.search(e.shiftKey ? -1 : 1);
      }
    });
  }
}

if (!customElements.get(TAG_NAME)) {
  customElements.define(TAG_NAME, QaEditor);
}

export function createEditor(target = null, cfg = {}) {
  const {
    onInput = null,
    onBlur = null,
    onSave = null,
    onModeChange = null,
    onSearchMiss = null,
    theme, flat, readOnly, language,
    ...initialState
  } = cfg;

  const editorEl = setupFactory(target, TAG_NAME, {
    'editor-input': onInput ? e => onInput(e.detail.value) : null,
    'editor-blur': onBlur ? e => onBlur(e.detail.value) : null,
    'editor-save': onSave ? e => onSave(e.detail.value) : null,
    'editor-mode-change': onModeChange ? e => onModeChange(e.detail.value, e.detail.prev) : null,
    'editor-search-miss': onSearchMiss ? e => onSearchMiss(e.detail.query) : null
  }, controllers);
  if (!editorEl) return null;

  if (theme !== undefined) editorEl.theme = theme;
  if (flat !== undefined) editorEl.flat = Boolean(flat);
  if (readOnly !== undefined) editorEl.readOnly = Boolean(readOnly);
  if (language !== undefined) editorEl.language = language;
  editorEl.setState(initialState);
  return editorEl;
}
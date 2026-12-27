// src/workspace.js — adaptador de dominio entre src/ y la feature <qa-workspace>.
//
// CAPA: aplicación (src/). Consume <qa-workspace> exclusivamente vía features/index.js
// e inyecta los guardianes de integridad y los metadatos del dominio.

import {
  state, mdInfoDe, buildDefaultPyTestBlock, getActivePyRoute, getCandidateFuncNames,
  setTestResolvedPath, asegurarIntegridadMd, parseMd, inferUsMarker
} from './domain.js';
import { escapeRegExp } from '../components/index.js';
import {
  normalizeRelPath,
  createWorkspace,
  locatePythonTest,
  ensurePythonTestsIntegrity,
  PY_FORMAT
} from '../features/index.js';

let workspaceCtrl = null;

export const getWorkspaceCtrl = () => workspaceCtrl;

/** Inicializa la feature <qa-workspace> y enlaza los hooks de dominio. */
export function initWorkspace(hooks = {}) {
  workspaceCtrl = createWorkspace('testWorkspace', {
    theme: 'light',
    onBeforePySave: hooks.onBeforePySave || null,
    onBeforeMdSave: hooks.onBeforeMdSave || null,
    onValidatePySave: ({ content, path }) => asegurarIntegridadPy(content, path),
    onValidateMdSave: ({ content }) => {
      const check = asegurarIntegridadMd(content, state.registry);
      if (check.restored) {
        state.md.raw = check.content;
        parseMd(state.md.raw, undefined, { markClean: false });
        state.registry.usStory = state.md.usStory;
        state.registry.storyFields = { ...state.md.storyFields };
        state.registry.acs.clear();
        for (const ac of state.md.acs) state.registry.acs.set(ac.num, ac);
        for (const [id, doc] of Object.entries(state.md.docs || {})) {
          const regTest = state.registry.tests.get(id);
          if (regTest && doc?.titulo) regTest.titulo = doc.titulo;
        }
      }
      return check;
    },
    onCodeResolved: ({ path, range }) => {
      const t = state.report.data?.tests?.[state.ui.testIdx];
      if (t && path && range) setTestResolvedPath(t, path);
    },
    onMdChange: ({ raw, dirty }) => {
      state.md.raw = raw;
      state.md.dirty = dirty;
    },
    onMdSync: () => hooks.onMdSync?.(),
    onMdSaved: res => {
      state.md.raw = res.content;
      if (res.ok) {
        state.md.savedRaw = res.content;
        state.md.dirty = false;
      } else {
        state.md.dirty = Boolean(res.dirty ?? (state.md.raw !== state.md.savedRaw));
      }
      hooks.onMdSaved?.(res);
    },
    onFieldSave: hooks.onFieldSave || null,
    onFieldToggle: hooks.onFieldToggle || null,
    onFieldAdd: hooks.onFieldAdd || null,
    onFieldDelete: hooks.onFieldDelete || null,
    onNoteSave: hooks.onNoteSave || null,
    onNoteToggle: hooks.onNoteToggle || null,
    onObservationAdd: hooks.onObservationAdd || null,
    onObservationDelete: hooks.onObservationDelete || null,
    onSystemTagChange: hooks.onSystemTagChange || null,
    onMetricAdjustChange: hooks.onMetricAdjustChange || null
  });
  return workspaceCtrl;
}

export function resetWorkspace(opts = { clearFiles: true }) {
  workspaceCtrl?.reset(opts);
}

export function flushWorkspaceMdSync(force = false) {
  workspaceCtrl?.flushMdSync(force);
}

export function getWorkspaceScroll() {
  return workspaceCtrl?.getScrollState() || { sheet: 0, code: 0, md: 0 };
}

export function restoreWorkspaceScroll(scroll) {
  workspaceCtrl?.restoreScrollState(scroll);
}

export function hasUnsavedWorkspaceChanges() {
  return Boolean(workspaceCtrl?.hasUnsavedChanges() || state.md.dirty);
}

/* ══════════════════════════════════════════════════════════════════════
 * 1 · Sincronización de código (.py) y documentación (.md) del test activo
 * ══════════════════════════════════════════════════════════════════════ */

export async function autoLoadCodeForCurrentTest(forceReload = false, { preserveView = false } = {}) {
  if (!workspaceCtrl) return;
  const t = state.ui.testIdx >= 0 ? state.report.data?.tests?.[state.ui.testIdx] : null;
  if (!t) return;
  await workspaceCtrl.loadCodeForTest({
    pyRoute: getActivePyRoute(),
    funcNames: getCandidateFuncNames(t),
    forceReload,
    preserveView
  });
}

export function renderMdEditorForCurrentTest({
  jump = false,
  preserveScroll = false,
  preserveFocusRange = false
} = {}) {
  if (!workspaceCtrl) return;
  const hasDoc = Boolean(state.report.data && state.pairs.activeKey);
  const t = state.ui.testIdx >= 0 ? (state.report.data?.tests?.[state.ui.testIdx] || null) : null;
  const md = t ? mdInfoDe(t) : null;
  const pair = state.pairs.map.get(state.pairs.activeKey) || null;

  workspaceCtrl.setMdDocument(
    {
      hasDoc,
      scope: t ? 'test' : 'story',
      raw: state.md.raw,
      savedRaw: state.md.savedRaw,
      fileName: state.md.fileName || pair?.mdName || (pair?.csv?.stem ? `${pair.csv.stem}.md` : (pair?.storyId ? `${pair.storyId}.md` : (pair?.key ? `${pair.key}.md` : ''))),
      dirty: state.md.dirty,
      labelId: md?.labelId || '',
      funcNames: t ? getCandidateFuncNames(t) : [],
      pair
    },
    { jump, preserveScroll, preserveFocusRange }
  );
}

export async function reloadCleanEditorFiles() {
  await workspaceCtrl?.reloadCleanFiles();
}

/** Abre el editor de la observación QA del test activo. */
export function openObservationEditor() {
  return Boolean(workspaceCtrl?.openObservationEditor());
}

export async function collectTestsCode(tests = []) {
  if (!workspaceCtrl || !tests?.length) return new Map();
  const specs = tests
    .filter(t => t?.name)
    .map(t => ({
      name: t.name,
      funcNames: getCandidateFuncNames(t)
    }));
  return workspaceCtrl.collectTestsCode(specs, { pyRoute: getActivePyRoute() });
}

export async function addTestToPyFile(spec) {
  if (!workspaceCtrl) return { ok: false, error: 'Workspace no inicializado.' };
  const pyRoute = getActivePyRoute();
  if (pyRoute.status !== 'ok' || !pyRoute.path) {
    return { ok: false, error: 'No hay un archivo .py válido seleccionado en la barra de rutas del proyecto.' };
  }
  return workspaceCtrl.addTestBlockToFile({
    relPath: pyRoute.path,
    handle: pyRoute.handle,
    testName: spec?.testName,
    codeBlock: buildDefaultPyTestBlock(spec)
  });
}

export async function removeTestFromPyFile(t) {
  if (!workspaceCtrl || !t) return { ok: false, removed: false, path: '' };
  return workspaceCtrl.removeTestBlockFromFile({
    pyRoute: getActivePyRoute(),
    funcNames: getCandidateFuncNames(t)
  });
}

/** Añade (`skip = true`) o retira (`skip = false`) la marca `@pytest.mark.skip` de la función del test. */
export async function setTestSkipInPy(t, skip) {
  if (!workspaceCtrl || !t) return { ok: false, found: false, changed: false, path: '', error: 'Workspace no inicializado.' };
  return workspaceCtrl.setTestSkipMark({
    pyRoute: getActivePyRoute(),
    funcNames: getCandidateFuncNames(t),
    skip,
    reason: 'Omitido por QA'
  });
}

/**
 * Sincroniza `state.md.raw` hacia `<qa-workspace>` y ejecuta el guardado a disco
 * (con guardián de integridad vía server.py).
 */
export async function writeMdToDisk({ skipIntegrity = false } = {}) {
  renderMdEditorForCurrentTest({ preserveScroll: true, preserveFocusRange: true });
  return workspaceCtrl.saveMd({ skipIntegrity });
}

export async function writePyContentToDisk(filePath, content) {
  if (!workspaceCtrl) return { ok: false, error: 'Workspace no inicializado.' };
  return workspaceCtrl.writeCodeFileContent(filePath, content);
}

/* ══════════════════════════════════════════════════════════════════════
 * 2 · Guardián de integridad de dominio para archivos Python (.py)
 * ══════════════════════════════════════════════════════════════════════ */

/** Filtra los tests protegidos asociados al archivo y delega la validación en features/workspace. */
export function asegurarIntegridadPy(content, filePath) {
  const targetNorm = normalizeRelPath(filePath).toLowerCase();
  const pair = state.pairs.map.get(state.pairs.activeKey);
  const pyRoute = getActivePyRoute();
  const pairPyNorm = normalizeRelPath(pyRoute.status === 'ok' ? pyRoute.path : '').toLowerCase();
  const isStoryPy = Boolean(targetNorm && pairPyNorm && pairPyNorm === targetNorm);

  const specs = [...state.registry.tests.values()].filter(spec => {
    if (!spec?.testName) return false;
    const p1 = normalizeRelPath(spec.resolvedPath).toLowerCase();
    const p2 = normalizeRelPath(spec.rutaImpl).toLowerCase();
    if (p1 && p1 === targetNorm) return true;
    if (!p1 && p2 && p2 === targetNorm) return true;
    return false;
  });

  const usMarker = inferUsMarker();
  const usTitle = pair?.label || state.registry.usTitle || state.md.usTitle || '';

  return ensurePythonTestsIntegrity(content, specs, {
    buildDefaultBlock: buildDefaultPyTestBlock,
    buildDefaultHeader: PY_FORMAT.buildDefaultHeader,
    storyMeta: {
      usTitle,
      usMarker,
      enforceStoryMinimum: (isStoryPy && !pair?.pyManual) || specs.length > 0
    }
  });
}

/** Detecta funciones de test eliminadas en el editor `.py` comparando con la última versión guardada. */
export function detectarEliminacionesEnPy(
  savedContent,
  nextContent,
  filePath,
  { canDeleteTests = false, mode = 'full' } = {}
) {
  if (!canDeleteTests) return [];
  const prev = String(savedContent || '').replace(/\r\n/g, '\n');
  const next = String(nextContent || '').replace(/\r\n/g, '\n');
  if (!prev.trim() || prev === next) return [];
  if (mode === 'full' && !next.trim()) return [];

  const targetNorm = normalizeRelPath(filePath).toLowerCase();
  const specs = [...state.registry.tests.values()].filter(spec => {
    if (!spec?.testName) return false;
    const p1 = normalizeRelPath(spec.resolvedPath).toLowerCase();
    const p2 = normalizeRelPath(spec.rutaImpl).toLowerCase();
    if (p1 && p1 === targetNorm) return true;
    if (!p1 && p2 && p2 === targetNorm) return true;
    return false;
  });

  const reportTests = state.report.data?.tests || [];
  const deletions = [];

  for (const spec of specs) {
    const savedRange = locatePythonTest(prev, [spec.testName]);
    if (!savedRange) continue;
    if (locatePythonTest(next, [spec.testName])) continue;

    const looseDefRe = new RegExp(`^[ \\t]*(?:async\\s+)?def\\s+${escapeRegExp(spec.testName)}\\b`, 'm');
    if (looseDefRe.test(next)) continue;

    const cleanSpecName = spec.testName.replace(/\[.*\]$/, '').trim().toLowerCase();
    const matchedTest = reportTests.find(t =>
      (spec.id && mdInfoDe(t)?.id === spec.id) ||
      String(t.nodeFunc || t.name || '').replace(/\[.*\]$/, '').trim().toLowerCase() === cleanSpecName
    );
    if (!matchedTest) continue;

    deletions.push({
      kind: 'test',
      id: spec.id || '',
      labelId: spec.labelId || '',
      testName: matchedTest.name,
      funcName: spec.testName,
      test: matchedTest,
      savedRange
    });
  }

  return deletions;
}

/** Restaura en `nextContent` las funciones de test cuya eliminación desde el editor `.py` fue cancelada. */
export function restaurarEliminacionesCanceladasEnPy(savedContent, nextContent, cancelledItems = []) {
  if (!cancelledItems?.length) return String(nextContent || '');
  const prev = String(savedContent || '').replace(/\r\n/g, '\n');
  let out = String(nextContent || '').replace(/\r\n/g, '\n');
  const prevLines = prev.split('\n');

  const savedOrder = [];
  const defRe = new RegExp(PY_FORMAT.testDefRe.source, 'gm');
  let m;
  while ((m = defRe.exec(prev)) !== null) {
    if (m[1] && !savedOrder.includes(m[1])) savedOrder.push(m[1]);
  }

  for (const item of cancelledItems) {
    if (!item?.funcName || !item?.savedRange) continue;
    if (locatePythonTest(out, [item.funcName])) continue;

    const block = prevLines
      .slice(item.savedRange.startLine, item.savedRange.endLine + 1)
      .join('\n');
    if (!block.trim()) continue;

    const myIdx = savedOrder.indexOf(item.funcName);
    let inserted = false;
    if (myIdx >= 0) {
      for (let j = myIdx + 1; j < savedOrder.length; j++) {
        const sibRange = locatePythonTest(out, [savedOrder[j]]);
        if (sibRange) {
          const outLines = out.split('\n');
          const before = outLines.slice(0, sibRange.startLine).join('\n').trimEnd();
          const after = outLines.slice(sibRange.startLine).join('\n');
          out = before ? `${before}\n\n\n${block}\n\n\n${after}` : `${block}\n\n\n${after}`;
          inserted = true;
          break;
        }
      }
    }
    if (!inserted) {
      out = out.trim() ? `${out.trimEnd()}\n\n\n${block}\n` : `${block}\n`;
    }
  }

  return out;
}
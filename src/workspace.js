// src/workspace.js — adaptador de dominio entre src/ y la feature <qa-workspace>.
//
// CAPA: aplicación (src/). Consume <qa-workspace> exclusivamente vía features/index.js
// e inyecta los guardianes de integridad y los metadatos del dominio.

import {
  state, mdInfoDe, buildDefaultPyTestBlock, getCandidatePaths, getCandidateFuncNames,
  setTestResolvedPath, asegurarIntegridadMd, parseMd, aplicarAlcanceMetricas
} from './domain.js';
import {
  normalizeRelPath,
  createWorkspace,
  ensurePythonTestsIntegrity
} from '../features/index.js';

let workspaceCtrl = null;

export const getWorkspaceCtrl = () => workspaceCtrl;

/** Inicializa la feature <qa-workspace> y enlaza los hooks de dominio. */
export function initWorkspace(hooks = {}) {
  workspaceCtrl = createWorkspace('testWorkspace', {
    theme: 'light',
    onValidatePySave: ({ content, path }) => asegurarIntegridadPy(content, path),
    onValidateMdSave: ({ content }) => {
      const check = asegurarIntegridadMd(content, state.registry);
      if (check.restored) {
        state.md.raw = check.content;
        parseMd(state.md.raw, undefined, { markClean: false });
        aplicarAlcanceMetricas();
      }
      return check;
    },
    onCodeResolved: ({ path }) => {
      const t = state.report.data?.tests?.[state.ui.testIdx];
      if (t && path) setTestResolvedPath(t, path);
    },
    onMdChange: ({ raw, dirty }) => {
      state.md.raw = raw;
      state.md.dirty = dirty;
    },
    onMdSync: () => hooks.onMdSync?.(),
    onMdSaved: res => {
      state.md.raw = res.content;
      state.md.savedRaw = res.content;
      state.md.dirty = false;
      hooks.onMdSaved?.(res);
    },
    onFieldSave: hooks.onFieldSave || null,
    onFieldToggle: hooks.onFieldToggle || null,
    onNoteSave: hooks.onNoteSave || null,
    onNoteToggle: hooks.onNoteToggle || null,
    onTableToggle: hooks.onTableToggle || null,
    onTableAction: hooks.onTableAction || null,
    onTableEditSave: hooks.onTableEditSave || null,
    onTableEditCancel: hooks.onTableEditCancel || null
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
  const t = state.report.data?.tests?.[state.ui.testIdx];
  if (!t) {
    workspaceCtrl.clearCodeView('No hay ningún test seleccionado.');
    return;
  }
  await workspaceCtrl.loadCodeForTest({
    candidatePaths: getCandidatePaths(t),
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
  const t = state.report.data?.tests?.[state.ui.testIdx] || null;
  const md = t ? mdInfoDe(t) : null;
  const pair = state.pairs.map.get(state.pairs.activeKey) || null;

  workspaceCtrl.setMdDocument(
    {
      hasDoc,
      raw: state.md.raw,
      savedRaw: state.md.savedRaw,
      fileName: state.md.fileName || (pair?.label ? `${pair.label}.md` : ''),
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

export async function collectTestsCode(tests = []) {
  if (!workspaceCtrl || !tests?.length) return new Map();
  const specs = tests
    .filter(t => t?.name)
    .map(t => ({
      name: t.name,
      candidatePaths: getCandidatePaths(t),
      funcNames: getCandidateFuncNames(t)
    }));
  return workspaceCtrl.collectTestsCode(specs);
}

export async function addTestToPyFile(spec) {
  if (!workspaceCtrl) return { ok: false, error: 'Workspace no inicializado.' };
  return workspaceCtrl.addTestBlockToFile({
    relPath: spec?.rutaImpl,
    testName: spec?.testName,
    codeBlock: buildDefaultPyTestBlock(spec)
  });
}

export async function removeTestFromPyFile(t) {
  if (!workspaceCtrl || !t) return { ok: false, removed: false, path: '' };
  return workspaceCtrl.removeTestBlockFromFile({
    candidatePaths: getCandidatePaths(t),
    funcNames: getCandidateFuncNames(t)
  });
}

/**
 * Sincroniza `state.md.raw` hacia `<qa-workspace>` y ejecuta el guardado a disco
 * (con guardián de integridad o respaldo por descarga).
 */
export async function writeMdToDisk({ skipIntegrity = false } = {}) {
  renderMdEditorForCurrentTest({ preserveScroll: true, preserveFocusRange: true });
  return workspaceCtrl.saveMd({ skipIntegrity });
}

/* ══════════════════════════════════════════════════════════════════════
 * 2 · Guardián de integridad de dominio para archivos Python (.py)
 * ══════════════════════════════════════════════════════════════════════ */

/** Filtra los tests protegidos asociados al archivo y delega la validación en features/workspace. */
export function asegurarIntegridadPy(content, filePath) {
  const targetNorm = normalizeRelPath(filePath).toLowerCase();
  const globalNorm = normalizeRelPath(state.registry.ruta || state.md.ruta).toLowerCase();
  const specs = [...state.registry.tests.values()].filter(spec => {
    if (!spec?.testName) return false;
    const p1 = normalizeRelPath(spec.resolvedPath).toLowerCase();
    const p2 = normalizeRelPath(spec.rutaImpl).toLowerCase();
    return (p1 && p1 === targetNorm) || (p2 && p2 === targetNorm) || (!p1 && !p2 && globalNorm && globalNorm === targetNorm);
  });

  return ensurePythonTestsIntegrity(content, specs, {
    buildDefaultBlock: buildDefaultPyTestBlock
  });
}
// features/index.js — ÚNICO punto de salida de features/ hacia src/.

export {
  PAIR_RE,
  SKIP_DIRS,
  normalizeRelPath,
  cleanInputPath,
  joinFsPath,
  extractDefaultProjectRoute,
  verifyDirectoryPath,
  pickDirectoryNative,
  ServerDirHandle,
  ServerFileHandle,
  IDB,
  ensurePermission,
  FALLBACK_CFG,
  CFG,
  setCFG,
  readConfigJson,
  loadConfig,
  writeConfigJson,
  updateConfigJson,
  DUP,
  ABSOLUTE,
  label,
  piso,
  estadoDe,
  isSkip,
  isPass,
  isFail
} from './common.js';
export {
  PROJECT_ROUTE_INITIAL_STATE,
  RUNNER_INITIAL_STATE,
  WORKSPACE_INITIAL_STATE,
  registerFeatureState,
  getFeatureState,
  setFeatureState,
  defineInteraction,
  isProjectRouteConnected,
  onProjectRouteAvailability
} from './interactions.js';
export {
  createProjectRoute,
  getProjectRouteState
} from './project-route/project-route.js';
export { createRunner } from './runner/runner.js';
export {
  createWorkspace,
  getWorkspaceState,
  locatePythonTest,
  locateMdTestCase,
  findDefHeaderEndLine,
  pythonFuncHasBody,
  indentLen
} from './workspace/workspace.js';
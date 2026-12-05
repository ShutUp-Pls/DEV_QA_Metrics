// features/index.js — ÚNICO punto de salida de features/ hacia src/.

export {
  cleanInputPath,
  joinFsPath,
  extractDefaultProjectRoute,
  verifyDirectoryPath,
  pickDirectoryNative,
  ServerDirHandle,
  ServerFileHandle,
  IDB,
  ensurePermission,
  readConfigJson,
  writeConfigJson,
  updateConfigJson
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
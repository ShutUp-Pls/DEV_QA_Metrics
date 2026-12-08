// features/index.js — ÚNICO punto de salida de features/ hacia src/.

export {
  SKIP_DIRS,
  normalizeRelPath,
  cleanInputPath,
  joinFsPath,
  ServerDirHandle,
  ServerFileHandle,
  IDB,
  ensurePermission,
  FALLBACK_CFG,
  CFG,
  setCFG,
  loadConfig,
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
  getProjectRoutePath,
  getProjectRouteFsPath,
  getProjectRouteDirHandle,
  getProjectRouteCsvFiles,
  getProjectRouteMdFiles,
  getProjectRoutePyFiles,
  getProjectRoutePairs,
  getProjectRouteActiveStory,
  getProjectRouteActivePy,
  getProjectRouteFormats,
  onProjectRouteAvailability
} from './interactions.js';
export {
  CSV_FORMAT,
  MD_FORMAT,
  PY_FORMAT,
  PROJECT_FORMATS,
  ensureCsvIntegrity,
  createProjectRoute,
  getProjectRouteState,
  getProjectPath,
  getProjectDirHandle,
  getProjectCsvFiles,
  getProjectMdFiles,
  getProjectPyFiles,
  getProjectPairs,
  getProjectFormats,
  syncActiveProjectStory,
  resolveProjectRoute
} from './project-route/project-route.js';
export { createRunner } from './runner/runner.js';
export {
  createWorkspace,
  getWorkspaceState,
  locatePythonTest,
  locateMdTestCase,
  locateMdStoryHeader,
  ensurePythonTestsIntegrity
} from './workspace/workspace.js';
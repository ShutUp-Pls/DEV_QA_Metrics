// features/index.js — ÚNICO punto de salida de features/ hacia src/.
//
// Expone las features, sus servicios comunes reutilizables y el motor de
// estado global / interacciones entre features.

import {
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
import {
  PROJECT_ROUTE_INITIAL_STATE,
  RUNNER_INITIAL_STATE,
  registerFeatureState,
  getFeatureState,
  getAllFeatureStates,
  setFeatureState,
  subscribeFeature,
  defineInteraction,
  removeInteraction,
  listInteractions,
  isProjectRouteConnected,
  onProjectRouteAvailability
} from './interactions.js';
import {
  createProjectRoute,
  getProjectRouteState
} from './project-route/project-route.js';
import {
  createRunner,
  getRunnerState
} from './runner/runner.js';

export {
  // Servicios comunes de features/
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
  updateConfigJson,

  // Estado global e interacciones entre features
  PROJECT_ROUTE_INITIAL_STATE,
  RUNNER_INITIAL_STATE,
  registerFeatureState,
  getFeatureState,
  getAllFeatureStates,
  setFeatureState,
  subscribeFeature,
  defineInteraction,
  removeInteraction,
  listInteractions,
  isProjectRouteConnected,
  onProjectRouteAvailability,

  // Feature: Ruta del proyecto (<qa-project-route>)
  createProjectRoute,
  getProjectRouteState,

  // Feature: Consola de ejecución (<qa-runner>)
  createRunner,
  getRunnerState
};
// features/interactions.js — Estado global e interacciones entre features (0 imports).

export const PROJECT_ROUTE_INITIAL_STATE = Object.freeze({
  connected: false,
  path: '',
  name: '',
  dirHandle: null,
  isServerHandle: false,
  locked: false,
  refreshing: false,
  pendingResume: false,
  status: 'idle',
  csvFiles: [],
  mdFiles: [],
  pyFiles: [],
  pairs: [],
  activeStoryKey: '',
  formats: null
});

export const RUNNER_INITIAL_STATE = Object.freeze({
  open: false,
  running: false,
  serverAvailable: false,
  recoverAvailable: false,
  repo: '',
  status: 'idle'
});

export const WORKSPACE_INITIAL_STATE = Object.freeze({
  docViewMode: 'vista',
  codeMode: 'full',
  mdMode: 'full',
  projectConnected: false,
  activeCodePath: '',
  activeMdFile: '',
  codeDirty: false,
  mdDirty: false,
  splitPct: 46,
  status: 'idle'
});

const states = new Map([
  ['projectRoute', { ...PROJECT_ROUTE_INITIAL_STATE }],
  ['runner', { ...RUNNER_INITIAL_STATE }],
  ['workspace', { ...WORKSPACE_INITIAL_STATE }]
]);
const controllers = new Map();
const interactions = new Map();

export const registerFeatureState = (name, init = {}) => {
  if (name && !states.has(name)) states.set(name, { ...init });
};

export const getFeatureState = name => (states.has(name) ? { ...states.get(name) } : null);

function runRule(rule, next, prev) {
  if (rule.when && !rule.when(next, prev)) return;
  const target = rule.target || null;
  rule.effect({
    sourceState: { ...next },
    prevSourceState: { ...prev },
    targetController: target ? controllers.get(target) || null : null,
    setTargetState: patch => (target ? setFeatureState(target, patch) : null)
  });
}

export function setFeatureState(name, patch = {}) {
  const prev = states.get(name) || {};
  const next = { ...prev, ...(typeof patch === 'function' ? patch(prev) : patch) };
  if (Object.keys(next).every(k => Object.is(prev[k], next[k]))) return { ...next };

  states.set(name, next);
  for (const rule of interactions.values()) {
    if (rule.source === name) runRule(rule, next, prev);
  }
  return { ...next };
}

export function bindFeatureController(name, controller) {
  if (!name || !controller) return;
  controllers.set(name, controller);
  for (const rule of interactions.values()) {
    if (rule.target === name && rule.runOnBind && states.has(rule.source)) {
      const cur = states.get(rule.source);
      runRule(rule, cur, cur);
    }
  }
}

export function unbindFeatureController(name, controller) {
  if (controllers.get(name) === controller) controllers.delete(name);
}

export function defineInteraction({ id, source, target = null, when = null, effect, runOnBind = true }) {
  const ruleId = id || `${source}->${target || 'any'}#${interactions.size + 1}`;
  const rule = { id: ruleId, source, target, when, effect, runOnBind };
  interactions.set(ruleId, rule);
  if (runOnBind && states.has(source) && (!target || controllers.has(target))) {
    const cur = states.get(source);
    runRule(rule, cur, cur);
  }
  return () => interactions.delete(ruleId);
}

export const isProjectRouteConnected = (st = getFeatureState('projectRoute')) =>
  Boolean(st?.connected && st?.dirHandle);

export const getProjectRoutePath = (st = getFeatureState('projectRoute')) =>
  (isProjectRouteConnected(st) ? String(st.path || '').trim() : '');

export const getProjectRouteFsPath = (st = getFeatureState('projectRoute')) =>
  (isProjectRouteConnected(st) && st?.isServerHandle ? String(st.path || '').trim() : '');

export const getProjectRouteDirHandle = (st = getFeatureState('projectRoute')) =>
  (isProjectRouteConnected(st) ? (st.dirHandle || null) : null);

export const getProjectRouteCsvFiles = (st = getFeatureState('projectRoute')) =>
  (isProjectRouteConnected(st) && Array.isArray(st.csvFiles) ? st.csvFiles : []);

export const getProjectRouteMdFiles = (st = getFeatureState('projectRoute')) =>
  (isProjectRouteConnected(st) && Array.isArray(st.mdFiles) ? st.mdFiles : []);

export const getProjectRoutePyFiles = (st = getFeatureState('projectRoute')) =>
  (isProjectRouteConnected(st) && Array.isArray(st.pyFiles) ? st.pyFiles : []);

export const getProjectRoutePairs = (st = getFeatureState('projectRoute')) =>
  (isProjectRouteConnected(st) && Array.isArray(st.pairs) ? st.pairs : []);

export const getProjectRouteFormats = (st = getFeatureState('projectRoute')) =>
  (st?.formats || null);

export function onProjectRouteAvailability(targetFeature, { id = '', onLoaded, onUnloaded, runOnBind = true } = {}) {
  return defineInteraction({
    id: id || `projectRoute:availability->${targetFeature}`,
    source: 'projectRoute',
    target: targetFeature,
    runOnBind,
    when: (next, prev) => {
      const a = isProjectRouteConnected(next), b = isProjectRouteConnected(prev);
      return a !== b || (a && next.path !== prev.path);
    },
    effect: ctx => (isProjectRouteConnected(ctx.sourceState) ? onLoaded?.(ctx) : onUnloaded?.(ctx))
  });
}

onProjectRouteAvailability('runner', {
  id: 'projectRoute:syncRepo->runner',
  onLoaded: ({ sourceState, setTargetState, targetController }) => {
    const repo = getProjectRouteFsPath(sourceState);
    setTargetState({ repo });
    targetController?.setRepo?.(repo);
  },
  onUnloaded: ({ setTargetState, targetController }) => {
    setTargetState({ repo: '' });
    targetController?.setRepo?.('');
  }
});

onProjectRouteAvailability('workspace', {
  id: 'projectRoute:syncDir->workspace',
  onLoaded: ({ sourceState, setTargetState, targetController }) => {
    setTargetState({ projectConnected: true });
    targetController?.setProjectDir?.(sourceState.dirHandle, sourceState.path);
  },
  onUnloaded: ({ setTargetState, targetController }) => {
    setTargetState({
      projectConnected: false,
      activeCodePath: '',
      activeMdFile: '',
      codeDirty: false,
      mdDirty: false,
      status: 'idle'
    });
    targetController?.setProjectDir?.(null, '');
  }
});
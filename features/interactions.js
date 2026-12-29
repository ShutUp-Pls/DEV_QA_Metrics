// features/interactions.js — Estado global e interacciones entre features (0 imports).

export const PROJECT_ROUTE_INITIAL_STATE = Object.freeze({
  connected: false,
  path: '',
  name: '',
  dirHandle: null,
  isServerHandle: false,
  locked: false,
  refreshing: false,
  status: 'idle',
  csvFiles: [],
  mdFiles: [],
  pyFiles: [],
  pairs: [],
  activeStoryKey: '',
  activeCsvRoute: null,
  activeMdRoute: null,
  activePyRoute: null,
  commits: [],
  gitBranch: '',
  gitCurrentBranch: '',
  gitBranches: [],
  isGitRepo: false,
  formats: null
});

export const RUNNER_INITIAL_STATE = Object.freeze({
  open: false,
  running: false,
  serverAvailable: false,
  repo: '',
  csvPath: '',
  pyPath: '',
  branch: '',
  storyKey: '',
  commitCount: 0,
  storyHealth: Object.freeze({}),   // key → salud global 0-100, o null si no tiene tests evaluables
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

export const REPORT_INITIAL_STATE = Object.freeze({
  open: false,
  format: 'pdf',
  mode: 'test',
  generating: false,
  status: 'idle'
});

const states = new Map([
  ['projectRoute', { ...PROJECT_ROUTE_INITIAL_STATE }],
  ['runner', { ...RUNNER_INITIAL_STATE }],
  ['workspace', { ...WORKSPACE_INITIAL_STATE }],
  ['report', { ...REPORT_INITIAL_STATE }]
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

export const getProjectRouteActiveStory = (st = getFeatureState('projectRoute')) => {
  if (!isProjectRouteConnected(st) || !Array.isArray(st.pairs) || !st.pairs.length) return null;
  return st.pairs.find(p => p.key === st.activeStoryKey) || null;
};

function resolveStoryFileRoute(st, ext, cachedKey) {
  if (!isProjectRouteConnected(st)) return null;
  if (st[cachedKey]) return st[cachedKey];
  const story = getProjectRouteActiveStory(st);
  if (!story) return null;
  const raw = String(story[`${ext}Path`] || '').replace(/\\/g, '/').replace(/^\/+|^\.\//g, '').trim();
  const ok = story[`${ext}Status`] === 'ok' && Boolean(raw);
  return {
    storyKey: story.key || '',
    ext,
    path: ok ? raw : '',
    rawPath: raw,
    name: ok ? (story[`${ext}Name`] || '') : '',
    handle: ok ? (story[`${ext}Handle`] || null) : null,
    status: story[`${ext}Status`] || 'missing',
    reason: story[`${ext}Reason`] || `Sin archivo .${ext}`
  };
}

export const getProjectRouteActiveCsv = (st = getFeatureState('projectRoute')) =>
  resolveStoryFileRoute(st, 'csv', 'activeCsvRoute');

export const getProjectRouteActiveMd = (st = getFeatureState('projectRoute')) =>
  resolveStoryFileRoute(st, 'md', 'activeMdRoute');

export const getProjectRouteActivePy = (st = getFeatureState('projectRoute')) =>
  resolveStoryFileRoute(st, 'py', 'activePyRoute');

export const getProjectRouteCommits = (st = getFeatureState('projectRoute')) =>
  (isProjectRouteConnected(st) && Array.isArray(st.commits) ? st.commits : []);

export const getProjectRouteGitBranch = (st = getFeatureState('projectRoute')) =>
  (isProjectRouteConnected(st) ? String(st.gitBranch || '').trim() : '');

export const getProjectRouteCurrentBranch = (st = getFeatureState('projectRoute')) =>
  (isProjectRouteConnected(st) ? String(st.gitCurrentBranch || '').trim() : '');

export const getProjectRouteGitBranches = (st = getFeatureState('projectRoute')) =>
  (isProjectRouteConnected(st) && Array.isArray(st.gitBranches) ? st.gitBranches : []);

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

function syncRunnerFromProjectRoute({ sourceState, setTargetState, targetController }) {
  const connected = isProjectRouteConnected(sourceState);
  const repo = connected ? getProjectRouteFsPath(sourceState) : '';
  const csvRoute = connected ? getProjectRouteActiveCsv(sourceState) : null;
  const pyRoute = connected ? getProjectRouteActivePy(sourceState) : null;
  const commits = connected ? getProjectRouteCommits(sourceState) : [];
  const gitBranch = connected ? getProjectRouteGitBranch(sourceState) : '';

  setTargetState({
    repo,
    csvPath: csvRoute?.status === 'ok' ? csvRoute.path : '',
    pyPath: pyRoute?.status === 'ok' ? pyRoute.path : '',
    branch: gitBranch,
    commitCount: commits.length
  });
  targetController?.setProjectContext?.({ repo, csvRoute, pyRoute, commits, gitBranch });
}

function sameFileRoute(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.storyKey === b.storyKey
    && a.path === b.path
    && a.rawPath === b.rawPath
    && a.status === b.status
    && a.handle === b.handle
    && a.reason === b.reason;
}

defineInteraction({
  id: 'projectRoute:syncContext->runner',
  source: 'projectRoute',
  target: 'runner',
  when: (next, prev) => {
    if (next === prev) return true;
    const connA = isProjectRouteConnected(next);
    const connB = isProjectRouteConnected(prev);
    if (connA !== connB) return true;
    if (!connA) return false;
    return getProjectRouteFsPath(next) !== getProjectRouteFsPath(prev)
      || !sameFileRoute(getProjectRouteActiveCsv(next), getProjectRouteActiveCsv(prev))
      || !sameFileRoute(getProjectRouteActivePy(next), getProjectRouteActivePy(prev))
      || next.commits !== prev.commits
      || next.gitBranch !== prev.gitBranch
      || next.pairs !== prev.pairs
      || next.activeStoryKey !== prev.activeStoryKey;
  },
  effect: syncRunnerFromProjectRoute
});

defineInteraction({
  id: 'runner:selectStory->projectRoute',
  source: 'runner',
  target: 'projectRoute',
  runOnBind: false,
  when: (next, prev) => {
    const k = String(next?.storyKey || '');
    return Boolean(k && k !== prev?.storyKey && k !== getProjectRouteActiveStory()?.key);
  },
  effect: ({ sourceState, targetController }) => {
    targetController?.selectStory?.(sourceState.storyKey);
  }
});

defineInteraction({
  id: 'runner:storyHealth->projectRoute',
  source: 'runner',
  target: 'projectRoute',
  when: (next, prev) => next === prev || next?.storyHealth !== prev?.storyHealth,
  effect: ({ sourceState, targetController }) => {
    targetController?.setStoryHealth?.(sourceState.storyHealth || {});
  }
});

onProjectRouteAvailability('workspace', {
  id: 'projectRoute:syncDir->workspace',
  onLoaded: ({ sourceState, setTargetState, targetController }) => {
    setTargetState({ projectConnected: true });
    targetController?.setProjectDir?.(sourceState.dirHandle, sourceState.path);
    targetController?.setActivePyRoute?.(getProjectRouteActivePy(sourceState));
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

defineInteraction({
  id: 'projectRoute:syncActivePy->workspace',
  source: 'projectRoute',
  target: 'workspace',
  when: (next, prev) => {
    const a = getProjectRouteActivePy(next);
    if (next === prev) return Boolean(a);
    const b = getProjectRouteActivePy(prev);
    if (!a && !b) return false;
    if (!a || !b) return true;
    return a.storyKey !== b.storyKey
      || a.path !== b.path
      || a.rawPath !== b.rawPath
      || a.status !== b.status
      || a.handle !== b.handle
      || a.reason !== b.reason;
  },
  effect: ({ sourceState, targetController }) => {
    targetController?.setActivePyRoute?.(getProjectRouteActivePy(sourceState));
  }
});

onProjectRouteAvailability('repoMap', {
  id: 'projectRoute:syncDir->repoMap',
  onLoaded: ({ sourceState, targetController }) => targetController?.setProjectDir?.(sourceState.dirHandle),
  onUnloaded: ({ targetController }) => targetController?.setProjectDir?.(null)
});

onProjectRouteAvailability('report', {
  id: 'projectRoute:availability->report',
  runOnBind: false,
  onUnloaded: ({ targetController }) => {
    targetController?.close?.();
  }
});
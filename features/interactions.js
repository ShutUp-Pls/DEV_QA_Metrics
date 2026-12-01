// features/interactions.js — ESTADO GLOBAL E INTERACCIONES ENTRE FEATURES (0 imports).
//
// Responsabilidades:
//   1 · Administrar el estado global de cada feature montada o registrada.
//   2 · Declarar y ejecutar interacciones entre features (el estado de la feature 1
//       evoca cambios de estado o acciones sobre la feature 2) sin acoplarlas
//       directamente entre sí ni crear dependencias circulares.
//   3 · Exponer selectores y conectores semánticos (ej. disponibilidad de ruta).

/* ══════════════════════════════════════════════════════════════════════
 * 1 · Estados globales iniciales y almacenes internos
 * ══════════════════════════════════════════════════════════════════════ */

export const PROJECT_ROUTE_INITIAL_STATE = Object.freeze({
  connected: false,
  path: '',
  name: '',
  dirHandle: null,
  isServerHandle: false,
  locked: false,
  refreshing: false,
  pendingResume: false,
  status: 'idle' // 'idle' | 'connected' | 'missing' | 'pending' | 'error'
});

export const RUNNER_INITIAL_STATE = Object.freeze({
  open: false,
  running: false,
  serverAvailable: false,
  recoverAvailable: false,
  repo: '',
  status: 'idle' // 'idle' | 'ready' | 'running' | 'error' | 'offline'
});

const states = new Map([
  ['projectRoute', { ...PROJECT_ROUTE_INITIAL_STATE }],
  ['runner', { ...RUNNER_INITIAL_STATE }]
]);

const subscribers = new Map();     // featureName -> Set<fn(next, prev, meta)>
const controllers = new Map();     // featureName -> controller API
const interactions = new Map();    // interactionId -> rule
const activeInteractions = new Set();

function shallowEqual(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  for (const k of ka) {
    if (!Object.is(a[k], b[k])) return false;
  }
  return true;
}

function cloneState(obj) {
  return obj && typeof obj === 'object' ? { ...obj } : obj;
}

/* ══════════════════════════════════════════════════════════════════════
 * 2 · Store global de features
 * ══════════════════════════════════════════════════════════════════════ */

/** Registra una nueva feature con su estado inicial (si aún no existe). */
export function registerFeatureState(featureName, initialState = {}) {
  if (!featureName) return;
  if (!states.has(featureName)) {
    states.set(featureName, { ...initialState });
  }
}

/** Devuelve una copia superficial del estado global actual de una feature. */
export function getFeatureState(featureName) {
  const cur = states.get(featureName);
  return cur ? cloneState(cur) : null;
}

/** Devuelve una fotografía inmutable del estado global de todas las features. */
export function getAllFeatureStates() {
  const out = {};
  for (const [name, st] of states.entries()) {
    out[name] = cloneState(st);
  }
  return out;
}

/**
 * Actualiza el estado global de una feature, notifica a sus suscriptores
 * y ejecuta todas las interacciones declaradas que dependen de ella.
 */
export function setFeatureState(featureName, patchOrUpdater, meta = {}) {
  if (!featureName) return null;
  const prev = states.get(featureName) ? cloneState(states.get(featureName)) : {};
  const patch = typeof patchOrUpdater === 'function' ? patchOrUpdater(prev) : (patchOrUpdater || {});
  const next = { ...prev, ...patch };

  if (shallowEqual(prev, next)) {
    return next;
  }

  states.set(featureName, next);

  if (!meta.silent) {
    const subs = subscribers.get(featureName);
    if (subs) {
      for (const fn of [...subs]) {
        try {
          fn(cloneState(next), cloneState(prev), meta);
        } catch (err) {
          console.error(`[features:subscribe:${featureName}]`, err);
        }
      }
    }
    runInteractionsForSource(featureName, next, prev, meta);
  }

  return cloneState(next);
}

/** Suscribe un callback a los cambios de estado de una feature. Devuelve `unsubscribe()`. */
export function subscribeFeature(featureName, listener, { immediate = false } = {}) {
  if (!featureName || typeof listener !== 'function') return () => {};
  let set = subscribers.get(featureName);
  if (!set) {
    set = new Set();
    subscribers.set(featureName, set);
  }
  set.add(listener);

  if (immediate && states.has(featureName)) {
    const cur = getFeatureState(featureName);
    try { listener(cur, cur, { source: 'immediate' }); } catch (err) {
      console.error(`[features:subscribe:${featureName}:immediate]`, err);
    }
  }

  return () => {
    set.delete(listener);
    if (set.size === 0) subscribers.delete(featureName);
  };
}

/* ══════════════════════════════════════════════════════════════════════
 * 3 · Motor de interacciones (Estado Widget 1 ──► evoca Estado Widget 2)
 * ══════════════════════════════════════════════════════════════════════ */

function executeInteraction(rule, sourceState, prevSourceState, trigger = 'change') {
  if (!rule || activeInteractions.has(rule.id)) return;
  const allStates = getAllFeatureStates();

  if (typeof rule.when === 'function') {
    let shouldRun = false;
    try {
      shouldRun = Boolean(rule.when(cloneState(sourceState), cloneState(prevSourceState), allStates));
    } catch (err) {
      console.error(`[features:interaction:${rule.id}:when]`, err);
      return;
    }
    if (!shouldRun) return;
  }

  activeInteractions.add(rule.id);
  try {
    const targetName = rule.target || null;
    rule.effect({
      source: rule.source,
      target: targetName,
      sourceState: cloneState(sourceState),
      prevSourceState: cloneState(prevSourceState),
      targetState: targetName ? getFeatureState(targetName) : null,
      targetController: targetName ? (controllers.get(targetName) || null) : null,
      setTargetState: (patch, extraMeta = {}) => {
        if (!targetName) return null;
        return setFeatureState(targetName, patch, {
          ...extraMeta,
          source: `interaction:${rule.id}`
        });
      },
      allStates,
      trigger
    });
  } catch (err) {
    console.error(`[features:interaction:${rule.id}:effect]`, err);
  } finally {
    activeInteractions.delete(rule.id);
  }
}

function runInteractionsForSource(sourceName, nextState, prevState, meta = {}) {
  for (const rule of interactions.values()) {
    if (rule.source !== sourceName) continue;
    executeInteraction(rule, nextState, prevState, meta.source || 'state-change');
  }
}

/**
 * Enlaza la API pública de un widget montado para que las interacciones
 * puedan evocar acciones sobre él y sincronizar su estado inicial.
 */
export function bindFeatureController(featureName, controller) {
  if (!featureName || !controller) return;
  controllers.set(featureName, controller);

  for (const rule of interactions.values()) {
    if (rule.target === featureName && rule.runOnBind && states.has(rule.source)) {
      const cur = getFeatureState(rule.source);
      executeInteraction(rule, cur, cur, 'bind');
    }
  }
}

export function unbindFeatureController(featureName, controller) {
  if (controllers.get(featureName) === controller) {
    controllers.delete(featureName);
  }
}

/**
 * Registra una regla declarativa de interacción entre dos features.
 * Cuando cambia el estado de `source` y cumple `when(...)`, se evoca `effect(...)`
 * sobre `target` (modificando su estado o llamando a su controlador).
 */
export function defineInteraction({
  id,
  source,
  target = null,
  when = null,
  effect,
  runOnBind = true
} = {}) {
  if (!source || typeof effect !== 'function') {
    throw new Error('defineInteraction requiere al menos `source` y `effect`.');
  }
  const ruleId = id || `${source}->${target || 'any'}#${interactions.size + 1}`;
  const rule = { id: ruleId, source, target, when, effect, runOnBind: Boolean(runOnBind) };
  interactions.set(ruleId, rule);

  if (runOnBind && states.has(source) && (!target || controllers.has(target))) {
    const cur = getFeatureState(source);
    executeInteraction(rule, cur, cur, 'register');
  }

  return () => removeInteraction(ruleId);
}

export function removeInteraction(id) {
  return interactions.delete(id);
}

export function listInteractions() {
  return [...interactions.values()].map(({ id, source, target }) => ({ id, source, target }));
}

/* ══════════════════════════════════════════════════════════════════════
 * 4 · Selectores e interacciones de disponibilidad de ruta del proyecto
 * ══════════════════════════════════════════════════════════════════════ */

/** Indica si la feature `projectRoute` tiene actualmente una ruta válida cargada. */
export function isProjectRouteConnected(routeState = getFeatureState('projectRoute')) {
  return Boolean(routeState?.connected && routeState?.dirHandle);
}

/**
 * Conector estándar para que cualquier otra feature reaccione automáticamente
 * cuando la feature de ruta del proyecto carga o descarga una ruta.
 *
 * Ejemplo de uso al incorporar una nueva feature:
 *   onProjectRouteAvailability('otraFeature', {
 *     onLoaded: ({ sourceState, setTargetState, targetController }) => { ... },
 *     onUnloaded: ({ setTargetState, targetController }) => { ... }
 *   });
 */
export function onProjectRouteAvailability(
  targetFeature,
  { id = '', onLoaded = null, onUnloaded = null, runOnBind = true } = {}
) {
  return defineInteraction({
    id: id || `projectRoute:availability->${targetFeature}`,
    source: 'projectRoute',
    target: targetFeature,
    runOnBind,
    when: (next, prev, _all) => {
      const nextLoaded = isProjectRouteConnected(next);
      const prevLoaded = isProjectRouteConnected(prev);
      return nextLoaded !== prevLoaded || (nextLoaded && next.path !== prev.path);
    },
    effect: ctx => {
      if (isProjectRouteConnected(ctx.sourceState)) {
        onLoaded?.(ctx);
      } else {
        onUnloaded?.(ctx);
      }
    }
  });
}

// Reacción declarativa: sincroniza el repositorio de `runner` con la ruta del proyecto.
onProjectRouteAvailability('runner', {
  id: 'projectRoute:syncRepo->runner',
  onLoaded: ({ sourceState, setTargetState, targetController }) => {
    const repoPath = sourceState.isServerHandle ? (sourceState.path || '') : '';
    setTargetState({ repo: repoPath });
    targetController?.setRepo?.(repoPath);
  },
  onUnloaded: ({ setTargetState, targetController }) => {
    setTargetState({ repo: '' });
    targetController?.setRepo?.('');
  }
});
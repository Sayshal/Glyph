import { MODULE } from './constants.mjs';
import { canSee } from './nodes/expression.mjs';

/**
 * The flag changes that clear a trigger's fire log, attempt count, and Go To counters.
 * @returns {object} Update changes for the behavior.
 */
export function historyResetChanges() {
  return { [`flags.${MODULE.ID}.history`]: [], [`flags.${MODULE.ID}.triggerCount`]: 0, [`flags.${MODULE.ID}.gotoCount`]: _del };
}

/**
 * Whether a trigger event should proceed, applying every per-behavior config gate.
 * @param {RegionBehavior} behavior The trigger behavior document.
 * @param {RunSource['event']} event A normalized run source's event.
 * @param {{anyHandler?: boolean, followUp?: boolean}} [options] `anyHandler` marks an on-demand run, which hidden tokens may start; `followUp` skips the attempt gates and leaves no record, for a run that continues one that already passed.
 * @returns {Promise<boolean>} Whether the trigger should proceed.
 */
export async function checkGates(behavior, event, { anyHandler = false, followUp = false } = {}) {
  const system = behavior.system;
  if (!userRestrictionAllows(system.userRestriction, event.user)) return false;
  if (!tokenRestrictionAllows(system.tokenRestriction, event.data?.token)) return false;
  if (!anyHandler && isHiddenCrossing(event)) return false;
  if (!ATLAS.isPrimaryGM) return false;
  if (system.vision && !hasVision(event)) return false;
  if (game.paused && !system.allowPaused) return false;
  if (followUp) return Hooks.call(MODULE.HOOKS.PRE_TRIGGER, behavior, event) !== false;
  const count = (behavior.getFlag(MODULE.ID, 'triggerCount') ?? 0) + 1;
  if (!passesAttemptGates(behavior, event, system, count)) {
    await behavior.setFlag(MODULE.ID, 'triggerCount', count);
    return false;
  }
  await recordSuccess(behavior, event, count);
  return true;
}

/**
 * Gates evaluated once an attempt is counted. The count is written with the outcome, in one update.
 * @param {RegionBehavior} behavior The trigger behavior document.
 * @param {RunSource['event']} event A normalized run source's event.
 * @param {object} system The behavior's system data.
 * @param {number} count The attempt count including this attempt.
 * @returns {boolean}
 */
function passesAttemptGates(behavior, event, system, count) {
  if (count < system.minRequired) return false;
  if (system.cooldown > 0 && !cooldownElapsed(behavior, system.cooldown)) return false;
  if (system.pertoken && alreadyTriggeredToken(behavior, event)) return false;
  if (system.chance < 100 && Math.random() * 100 >= system.chance) return false;
  return Hooks.call(MODULE.HOOKS.PRE_TRIGGER, behavior, event) !== false;
}

/**
 * Whether `restriction` permits the triggering user.
 * @param {string} restriction One of "all", "player", "gm".
 * @param {User} user The triggering user.
 * @returns {boolean}
 */
function userRestrictionAllows(restriction, user) {
  if (restriction === 'gm') return user.isGM;
  if (restriction === 'player') return !user.isGM;
  return true;
}

/**
 * Whether `restriction` permits the event's token, by its actor's player ownership.
 * @param {string} restriction One of "all", "player", "gm".
 * @param {TokenDocument|undefined} token The token that fired the event, if any.
 * @returns {boolean}
 */
function tokenRestrictionAllows(restriction, token) {
  if (restriction !== 'gm' && restriction !== 'player') return true;
  if (!token) return true;
  const playerOwned = !!token.actor?.hasPlayerOwner;
  return restriction === 'gm' ? !playerOwned : playerOwned;
}

/** @type {string[]} Events core fires for a token entering a Region. */
const ENTER_EVENTS = [CONST.REGION_EVENTS.TOKEN_ENTER, CONST.REGION_EVENTS.TOKEN_MOVE_IN];

/**
 * Whether the event is a hidden token entering, or one leaving without having moved, which core marks with a null `movement`.
 * @param {RunSource['event']} event The event being considered.
 * @returns {boolean}
 */
function isHiddenCrossing({ name, data }) {
  if (!data?.token?.hidden) return false;
  return ENTER_EVENTS.includes(name) || (name === CONST.REGION_EVENTS.TOKEN_EXIT && data.movement === null);
}

/**
 * Whether another player-owned token with sight has line of sight to the event's token, if any.
 * @param {object} event The event being considered.
 * @returns {boolean}
 */
function hasVision(event) {
  const token = event.data?.token;
  if (!token?.object) return true;
  return token.parent.tokens.some(
    (observer) => observer !== token && observer.object && observer.sight.enabled && observer.actor?.hasPlayerOwner && canSee(observer.object.center, token.object.center)
  );
}

/**
 * Whether at least `cooldown` in-game seconds have passed since the last successful fire.
 * @param {RegionBehavior} behavior The trigger behavior document.
 * @param {number} cooldown The configured cooldown, in seconds.
 * @returns {boolean}
 */
function cooldownElapsed(behavior, cooldown) {
  const last = behavior.getFlag(MODULE.ID, 'lastTriggered') ?? 0;
  return game.time.worldTime - last >= cooldown;
}

/**
 * Whether `event`'s token already appears in the behavior's fire history.
 * @param {RegionBehavior} behavior The trigger behavior document.
 * @param {object} event The event being considered.
 * @returns {boolean}
 */
function alreadyTriggeredToken(behavior, event) {
  const tokenId = event.data?.token?.id;
  if (!tokenId) return false;
  const history = behavior.getFlag(MODULE.ID, 'history') ?? [];
  return history.some((entry) => entry.tokenId === tokenId);
}

/** @type {number} Maximum retained history entries per behavior. */
const HISTORY_CAP = 500;

/**
 * Record a successful fire in one update: the attempt count, the cooldown clock and history.
 * @param {RegionBehavior} behavior The trigger behavior document.
 * @param {object} event The event that fired.
 * @param {number} count The attempt count including this attempt.
 * @returns {Promise<void>}
 */
async function recordSuccess(behavior, event, count) {
  const history = behavior.getFlag(MODULE.ID, 'history') ?? [];
  history.push({ tokenId: event.data?.token?.id ?? null, userId: event.user?.id ?? null, name: event.name, time: Date.now() });
  await behavior.update({
    [`flags.${MODULE.ID}.triggerCount`]: count,
    [`flags.${MODULE.ID}.lastTriggered`]: game.time.worldTime,
    [`flags.${MODULE.ID}.history`]: history.slice(-HISTORY_CAP)
  });
}

/**
 * Append a capped history entry noting a run's failure.
 * @param {RegionBehavior} behavior The trigger behavior document.
 * @param {RunSource['event']} event The event that failed.
 * @param {Error} error The thrown error.
 * @returns {Promise<void>}
 */
export async function recordFailure(behavior, event, error) {
  const history = behavior.getFlag(MODULE.ID, 'history') ?? [];
  const tokenId = event.data?.token?.id ?? null;
  history.push({ tokenId, userId: event.user?.id ?? null, name: event.name, time: Date.now(), error: error.message });
  await behavior.setFlag(MODULE.ID, 'history', history.slice(-HISTORY_CAP));
}

/** @type {Set<string>} Token ids whose triggers are suppressed while a teleport is in flight. */
const suppressedTokens = new Set();

/**
 * Await `fn` with every trigger for `ids` suppressed for its duration.
 * @param {string[]} ids The token ids to suppress. An empty array suppresses nothing.
 * @param {() => Promise<*>} fn The operation to await.
 * @returns {Promise<*>} `fn`'s resolved value.
 */
export async function withTriggersSuppressed(ids, fn) {
  for (const id of ids) suppressedTokens.add(id);
  try {
    return await fn();
  } finally {
    for (const id of ids) suppressedTokens.delete(id);
  }
}

/**
 * Whether `event`'s token is mid-teleport with its triggers suppressed.
 * @param {RunSource['event']} event A normalized run source's event.
 * @returns {boolean}
 */
export function isSuppressed(event) {
  const tokenId = event.data?.token?.id;
  return !!tokenId && suppressedTokens.has(tokenId);
}

import { deliverRenderIntent, promptRenderIntent } from './queries.mjs';

/**
 * Resolve an audience keyword to the users a player-facing render action should reach.
 * @param {string} audience One of "triggeringUser" (default), "everyone", "players", "gm".
 * @param {object} context The active run context.
 * @returns {User[]} The users to target.
 */
export function resolveAudience(audience, context) {
  switch (audience) {
    case 'everyone':
      return game.users.filter((u) => u.active);
    case 'players':
      return game.users.filter((u) => u.active && !u.isGM);
    case 'gm':
      return [game.users.activeGM].filter(Boolean);
    case 'triggeringUser':
    default:
      return [context.info.event.user ?? game.user];
  }
}

/**
 * The connected user who should answer a prompted roll: the actor's first active non-GM owner, or the active GM.
 * @param {Actor} actor The actor being asked to roll.
 * @returns {User|null} The user to prompt, or null when nobody suitable is connected.
 */
function resolveRollPrompter(actor) {
  const owner = game.users.find((u) => u.active && !u.isGM && actor.testUserPermission(u, 'OWNER'));
  return owner ?? game.users.activeGM ?? null;
}

/**
 * Ask the actor's owning client to roll, opening the system's own dialog there.
 * @param {Actor} actor The actor to roll for.
 * @param {string} label What is being rolled, for the log.
 * @param {string} name The intent name.
 * @param {object} data The intent payload, besides the actor.
 * @param {object} context The active run context.
 * @returns {Promise<boolean|null>} Whether the roll met the DC, or null when nobody answered.
 */
export async function promptRoll(actor, label, name, data, context) {
  const user = resolveRollPrompter(actor);
  if (!user) {
    ATLAS.log(2, `Glyph: nobody is connected to roll a ${label} for "${actor.name}".`);
    return null;
  }
  return promptRenderIntent(user, name, { actorUuid: actor.uuid, ...data }, context);
}

/**
 * Send a render intent to every user in an audience, leaving out anyone whose client already failed to answer this run.
 * @param {string} audience One of "triggeringUser" (default), "everyone", "players", "gm".
 * @param {object} context The active run context.
 * @param {string} name The intent name, as registered via `registerRenderIntent`.
 * @param {object} [data] The intent payload.
 * @param {number} [timeout] Milliseconds to wait for each client before moving on without it.
 * @returns {Promise<void>}
 */
export async function sendToAudience(audience, context, name, data = {}, timeout) {
  const { unresponsive } = context;
  const users = resolveAudience(audience, context).filter((user) => !unresponsive.has(user.id));
  await Promise.all(
    users.map(async (user) => {
      if (!(await deliverRenderIntent(user, name, data, timeout))) unresponsive.add(user.id);
    })
  );
}

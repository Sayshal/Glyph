import { sendToAudience } from '../audience.mjs';
import { batchUpdate } from '../batch.mjs';
import { MODULE } from '../constants.mjs';
import { registerNodeType } from '../nodes/registry.mjs';
import { registerRenderIntent } from '../queries.mjs';
import { isBlankReference, resolveReference } from '../targeting.mjs';
import { expandWildcardPaths } from '../wildcard.mjs';
import { AUDIENCE_FIELD } from './messaging.mjs';

/** Stop or pause, on this client, every currently-playing Sound matching a source path. */
registerRenderIntent('stopLoopingSound', ({ src, state, fade }) => {
  for (const sound of game.audio.playing.values()) {
    if (sound.src !== src) continue;
    const halt = () => (state === 'pause' ? sound.pause() : sound.stop());
    if (fade) sound.fade(0, { duration: fade * 1000 }).then(halt);
    else halt();
  }
});

/** Play a sound on this client, honoring per-client scene restriction, overlap prevention, and fade-in. */
registerRenderIntent('playSoundIntent', ({ src, volume, loop, channel, sceneId, preventOverlap, fadeIn }) => {
  if (sceneId && canvas.scene?.id !== sceneId) return;
  if (preventOverlap && [...game.audio.playing.values()].some((sound) => sound.src === src)) return;
  const sound = foundry.audio.AudioHelper.play({ src, volume: fadeIn ? 0 : volume, loop, channel, autoplay: true });
  if (fadeIn) sound.then((started) => started?.fade(volume, { duration: fadeIn * 1000 }));
});

/**
 * Resolve a configured sound path to one concrete file, picking a random match for "*" wildcards.
 * @param {string} path The configured path.
 * @returns {Promise<string>} The file to play.
 */
async function resolveSoundPath(path) {
  if (!path.includes('*')) return path;
  const files = await expandWildcardPaths([path]);
  if (!files.length) throw new Error(`playSound: no files match "${path}".`);
  return files[Math.floor(Math.random() * files.length)];
}

/**
 * Clear a sound's activeSounds entry when it ends, optionally waiting it out.
 * @param {string} src The resolved file.
 * @param {RegionBehavior|undefined} behavior The behavior tracking the sound.
 * @param {string|null} entryId The tracked entry to clear.
 * @param {boolean} waitForCompletion Whether to wait out the sound's duration.
 * @returns {Promise<void>}
 */
async function settleSound(src, behavior, entryId, waitForCompletion) {
  const settle = async () => {
    const sound = await foundry.audio.AudioHelper.preloadSound(src).catch(() => null);
    if (!sound || sound.failed) throw new Error(`playSound: "${src}" failed to load.`);
    if (!sound.duration) return;
    if (entryId) {
      setTimeout(async () => {
        const current = behavior.getFlag(MODULE.ID, 'activeSounds') ?? [];
        await behavior.setFlag(
          MODULE.ID,
          'activeSounds',
          current.filter((entry) => entry.id !== entryId)
        );
      }, sound.duration * 1000);
    }
    if (waitForCompletion) await new Promise((resolve) => setTimeout(resolve, sound.duration * 1000));
  };
  if (waitForCompletion) return settle();
  settle().catch((err) => ATLAS.log(2, `Glyph: ${err.message}`));
}

registerNodeType('playSound', {
  category: 'audio',
  label: 'GLYPH.ACTIONS.playSound.label',
  hint: 'GLYPH.ACTIONS.playSound.hint',
  fields: [
    { name: 'path', widget: 'file', filePickerType: 'audio', label: 'GLYPH.ACTIONS.playSound.FIELDS.path.label', hint: 'GLYPH.ACTIONS.playSound.FIELDS.path.hint', required: true },
    { name: 'loop', widget: 'boolean', label: 'GLYPH.ACTIONS.playSound.FIELDS.loop.label' },
    { name: 'volume', widget: 'number', initial: 1, nullable: true, min: 0, max: 1, step: 0.05, label: 'GLYPH.ACTIONS.playSound.FIELDS.volume.label' },
    {
      name: 'channel',
      widget: 'select',
      initial: 'interface',
      label: 'GLYPH.ACTIONS.playSound.FIELDS.channel.label',
      choices: { music: 'GLYPH.AUDIO_CHANNELS.music', environment: 'GLYPH.AUDIO_CHANNELS.environment', interface: 'GLYPH.AUDIO_CHANNELS.interface' }
    },
    { name: 'key', widget: 'text', label: 'GLYPH.ACTIONS.playSound.FIELDS.key.label', hint: 'GLYPH.ACTIONS.playSound.FIELDS.key.hint' },
    { name: 'restrictToScene', widget: 'boolean', label: 'GLYPH.ACTIONS.playSound.FIELDS.restrictToScene.label', hint: 'GLYPH.ACTIONS.playSound.FIELDS.restrictToScene.hint' },
    { name: 'preventOverlap', widget: 'boolean', label: 'GLYPH.ACTIONS.playSound.FIELDS.preventOverlap.label', hint: 'GLYPH.ACTIONS.playSound.FIELDS.preventOverlap.hint' },
    { name: 'waitForCompletion', widget: 'boolean', label: 'GLYPH.ACTIONS.playSound.FIELDS.waitForCompletion.label', hint: 'GLYPH.ACTIONS.playSound.FIELDS.waitForCompletion.hint' },
    { name: 'fadeIn', widget: 'number', min: 0, step: 0.5, label: 'GLYPH.ACTIONS.playSound.FIELDS.fadeIn.label', hint: 'GLYPH.ACTIONS.playSound.FIELDS.fadeIn.hint' },
    { ...AUDIENCE_FIELD, fallback: 'everyone' }
  ],
  validate(node) {
    if (typeof node.path !== 'string' || !node.path) throw new Error('playSound.path must be a non-empty string.');
  },
  async execute(node, context) {
    const src = await resolveSoundPath(node.path);
    const volume = node.volume ?? 1;
    const channel = node.channel ?? 'interface';
    const loop = node.loop === true;
    const sceneId = node.restrictToScene ? (context.info.scene?.id ?? null) : null;
    await sendToAudience(node.audience ?? 'everyone', context, 'playSoundIntent', {
      src,
      volume,
      loop,
      channel,
      sceneId,
      preventOverlap: !!node.preventOverlap,
      fadeIn: node.fadeIn ?? 0
    });
    const behavior = context.info.behavior;
    const key = node.key || node.path;
    let entryId;
    if (behavior) {
      const tracked = (behavior.getFlag(MODULE.ID, 'activeSounds') ?? []).filter((entry) => entry.key !== key);
      entryId = foundry.utils.randomID();
      tracked.push({ key, src, id: entryId });
      await behavior.setFlag(MODULE.ID, 'activeSounds', tracked);
    }
    if (loop) return;
    if (!entryId && !node.waitForCompletion) return;
    await settleSound(src, behavior, entryId, !!node.waitForCompletion);
  },
  async batchExecute(pairs) {
    const srcs = await Promise.all(pairs.map(({ node }) => resolveSoundPath(node.path)));
    await Promise.all(
      pairs.map(({ node, context }, i) =>
        sendToAudience(node.audience ?? 'everyone', context, 'playSoundIntent', {
          src: srcs[i],
          volume: node.volume ?? 1,
          loop: node.loop === true,
          channel: node.channel ?? 'interface',
          sceneId: node.restrictToScene ? (context.info.scene?.id ?? null) : null,
          preventOverlap: !!node.preventOverlap,
          fadeIn: node.fadeIn ?? 0
        })
      )
    );
    const behavior = pairs[0]?.context.info.behavior;
    const entryIds = new Array(pairs.length).fill(null);
    if (behavior) {
      let tracked = behavior.getFlag(MODULE.ID, 'activeSounds') ?? [];
      pairs.forEach(({ node }, i) => {
        const key = node.key || node.path;
        tracked = tracked.filter((entry) => entry.key !== key);
        const entryId = foundry.utils.randomID();
        tracked.push({ key, src: srcs[i], id: entryId });
        entryIds[i] = entryId;
      });
      await behavior.setFlag(MODULE.ID, 'activeSounds', tracked);
    }
    await Promise.all(
      pairs.map(async ({ node }, i) => {
        const entryId = entryIds[i];
        if (node.loop === true) return;
        if (!entryId && !node.waitForCompletion) return;
        await settleSound(srcs[i], behavior, entryId, !!node.waitForCompletion);
      })
    );
  }
});

registerNodeType('stopSound', {
  category: 'audio',
  label: 'GLYPH.ACTIONS.stopSound.label',
  hint: 'GLYPH.ACTIONS.stopSound.hint',
  fields: [
    { name: 'reference', widget: 'reference', label: 'GLYPH.ACTIONS.stopSound.FIELDS.reference.label', hint: 'GLYPH.ACTIONS.stopSound.FIELDS.reference.hint' },
    { name: 'behavior', widget: 'reference', label: 'GLYPH.ACTIONS.stopSound.FIELDS.behavior.label', hint: 'GLYPH.ACTIONS.stopSound.FIELDS.behavior.hint' },
    { name: 'key', widget: 'text', label: 'GLYPH.ACTIONS.stopSound.FIELDS.key.label', hint: 'GLYPH.ACTIONS.stopSound.FIELDS.key.hint' },
    { name: 'fade', widget: 'number', min: 0, step: 0.05, label: 'GLYPH.ACTIONS.stopSound.FIELDS.fade.label', hint: 'GLYPH.ACTIONS.stopSound.FIELDS.fade.hint' },
    {
      name: 'state',
      widget: 'select',
      fallback: 'stop',
      label: 'GLYPH.ACTIONS.stopSound.FIELDS.state.label',
      choices: { stop: 'GLYPH.SOUND_STATE.stop', pause: 'GLYPH.SOUND_STATE.pause' }
    }
  ],
  validate(node) {
    if (node.reference !== undefined && typeof node.reference !== 'object') throw new Error('stopSound.reference must be a reference object.');
  },
  async execute(node, context) {
    if (!isBlankReference(node.reference)) {
      const target = resolveReference(node.reference, context);
      if (target instanceof PlaylistSound) {
        const pausedTime = node.state === 'pause' ? (target.sound?.currentTime ?? target.pausedTime) : 0;
        await target.update({ playing: false, pausedTime });
      } else if (target instanceof AmbientSoundDocument) await target.update({ hidden: true });
      return;
    }
    const behavior = isBlankReference(node.behavior) ? context.info.behavior : resolveReference(node.behavior, context);
    if (!(behavior instanceof RegionBehavior)) return;
    const tracked = behavior.getFlag(MODULE.ID, 'activeSounds') ?? [];
    const [matching, remaining] = node.key ? [tracked.filter((e) => e.key === node.key), tracked.filter((e) => e.key !== node.key)] : [tracked, []];
    await Promise.all(matching.map((entry) => sendToAudience('everyone', context, 'stopLoopingSound', { src: entry.src, state: node.state, fade: node.fade ?? 0 })));
    await behavior.setFlag(MODULE.ID, 'activeSounds', remaining);
  },
  async batchExecute(pairs) {
    const referenced = pairs.filter(({ node }) => !isBlankReference(node.reference));
    const flagged = pairs.filter(({ node }) => isBlankReference(node.reference));
    if (referenced.length) {
      const updates = [];
      for (const { node, context } of referenced) {
        const target = resolveReference(node.reference, context);
        if (target instanceof PlaylistSound) {
          const pausedTime = node.state === 'pause' ? (target.sound?.currentTime ?? target.pausedTime) : 0;
          updates.push({ doc: target, changes: { playing: false, pausedTime } });
        } else if (target instanceof AmbientSoundDocument) updates.push({ doc: target, changes: { hidden: true } });
      }
      await batchUpdate(updates);
    }
    if (flagged.length) {
      const groups = new Map();
      for (const { node, context } of flagged) {
        const behavior = isBlankReference(node.behavior) ? context.info.behavior : resolveReference(node.behavior, context);
        if (!(behavior instanceof RegionBehavior)) continue;
        if (!groups.has(behavior)) groups.set(behavior, []);
        groups.get(behavior).push({ node, context });
      }
      const stopCalls = [];
      const updates = [];
      for (const [behavior, items] of groups) {
        let remaining = behavior.getFlag(MODULE.ID, 'activeSounds') ?? [];
        for (const { node, context } of items) {
          const matching = node.key ? remaining.filter((e) => e.key === node.key) : remaining;
          remaining = node.key ? remaining.filter((e) => e.key !== node.key) : [];
          for (const entry of matching) stopCalls.push(sendToAudience('everyone', context, 'stopLoopingSound', { src: entry.src, state: node.state, fade: node.fade ?? 0 }));
        }
        updates.push({ doc: behavior, changes: { [`flags.${MODULE.ID}.activeSounds`]: remaining } });
      }
      await Promise.all(stopCalls);
      await batchUpdate(updates);
    }
  }
});

registerNodeType('playPlaylist', {
  category: 'audio',
  label: 'GLYPH.ACTIONS.playPlaylist.label',
  hint: 'GLYPH.ACTIONS.playPlaylist.hint',
  fields: [
    { name: 'name', widget: 'text', label: 'GLYPH.ACTIONS.playPlaylist.FIELDS.name.label', hint: 'GLYPH.ACTIONS.playPlaylist.FIELDS.name.hint' },
    { name: 'target', widget: 'reference', label: 'GLYPH.ACTIONS.playPlaylist.FIELDS.target.label', hint: 'GLYPH.ACTIONS.playPlaylist.FIELDS.target.hint' },
    {
      name: 'state',
      widget: 'select',
      fallback: 'play',
      label: 'GLYPH.ACTIONS.playPlaylist.FIELDS.state.label',
      choices: {
        play: 'GLYPH.PLAYLIST_STATE.play',
        pause: 'GLYPH.PLAYLIST_STATE.pause',
        stop: 'GLYPH.PLAYLIST_STATE.stop',
        next: 'GLYPH.PLAYLIST_STATE.next',
        previous: 'GLYPH.PLAYLIST_STATE.previous'
      }
    },
    { name: 'volume', widget: 'number', nullable: true, min: 0, max: 1, step: 0.05, label: 'GLYPH.ACTIONS.playPlaylist.FIELDS.volume.label', hint: 'GLYPH.ACTIONS.setDateTime.keepCurrent' },
    { name: 'loop', widget: 'boolean', label: 'GLYPH.ACTIONS.playPlaylist.FIELDS.loop.label' }
  ],
  validate(node) {
    if (!node.target && (typeof node.name !== 'string' || !node.name)) throw new Error('playPlaylist requires either .name or .target.');
  },
  async execute(node, context) {
    const resolved = node.target ? resolveReference(node.target, context) : null;
    const sound = resolved instanceof PlaylistSound ? resolved : null;
    const playlist = resolved instanceof Playlist ? resolved : (sound?.parent ?? game.playlists.getName(node.name));
    if (!playlist) return;
    const state = node.state ?? 'play';
    if (state === 'play') {
      if (!sound) await playlist.playAll();
      else {
        await playlist.playSound(sound);
        const update = { repeat: !!node.loop };
        if (typeof node.volume === 'number') update.volume = node.volume;
        await sound.update(update);
      }
    } else if (state === 'pause') {
      if (sound) await sound.update({ playing: false, pausedTime: sound.sound?.currentTime ?? 0 });
      else {
        const sounds = playlist.sounds.filter((s) => s.playing).map((s) => ({ _id: s.id, playing: false, pausedTime: s.sound?.currentTime ?? 0 }));
        await playlist.update({ playing: false, sounds });
      }
    } else if (state === 'stop') await (sound ? sound.update({ playing: false, pausedTime: 0 }) : playlist.stopAll());
    else {
      if (!playlist.playing) await playlist.playAll();
      else await playlist.playNext(sound?.id, { direction: state === 'next' ? 1 : -1 });
    }
  },
  async batchExecute(pairs) {
    await Promise.all(pairs.map(({ node, context }) => this.execute(node, context)));
  }
});

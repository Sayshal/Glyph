import { isModuleActive } from '../capability.mjs';
import { registerNodeType } from '../nodes/registry.mjs';
import { isBlankReference, resolveActorReference } from '../targeting.mjs';

/** Bondsmith */
export function registerBondsmithActions() {
  if (!isModuleActive('bondsmith')) return;
  registerNodeType('bondsmithStanding', {
    category: 'token',
    label: 'GLYPH.ACTIONS.bondsmithStanding.label',
    hint: 'GLYPH.ACTIONS.bondsmithStanding.hint',
    fields: [
      { name: 'entry', widget: 'text', label: 'GLYPH.ACTIONS.bondsmithStanding.FIELDS.entry.label', hint: 'GLYPH.ACTIONS.bondsmithStanding.FIELDS.entry.hint', required: true },
      { name: 'actor', widget: 'reference', label: 'GLYPH.ACTIONS.bondsmithStanding.FIELDS.actor.label', hint: 'GLYPH.ACTIONS.bondsmithStanding.FIELDS.actor.hint' },
      {
        name: 'mode',
        widget: 'select',
        fallback: 'set',
        label: 'GLYPH.ACTIONS.bondsmithStanding.FIELDS.mode.label',
        required: true,
        choices: { set: 'GLYPH.ALTER_MODE.set', add: 'GLYPH.ALTER_MODE.add' }
      },
      { name: 'value', widget: 'number', label: 'GLYPH.ACTIONS.bondsmithStanding.FIELDS.value.label', hint: 'GLYPH.ACTIONS.bondsmithStanding.FIELDS.value.hint', required: true }
    ],
    validate(node) {
      if (typeof node.entry !== 'string' || !node.entry) throw new Error('bondsmithStanding.entry must be a non-empty string.');
      if (node.actor !== undefined && typeof node.actor !== 'object') throw new Error('bondsmithStanding.actor must be a reference object.');
      if (typeof node.value !== 'number') throw new Error('bondsmithStanding.value must be a number.');
    },
    async execute(node, context) {
      let subject = null;
      if (!isBlankReference(node.actor)) {
        const actor = resolveActorReference(node.actor, context);
        if (!actor) return;
        subject = actor.uuid;
      }
      if (node.mode === 'add') await BONDSMITH.api.adjust(node.entry, subject, node.value);
      else await BONDSMITH.api.set(node.entry, subject, node.value);
    }
  });
}

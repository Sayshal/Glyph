import { MODULE } from '../constants.mjs';
import { historyResetChanges } from '../gates.mjs';
import { listResolvers } from '../targeting.mjs';
import { applyTemplate, listTemplates, saveTemplate } from '../templates.mjs';
import { Combobox } from './combobox.mjs';
import { buildTree } from './program-tree-builder.mjs';
import { deleteAtPath, getAtPath, moveAtPath, renameHandlerRefs, scaffoldNode, widgetDefault } from './program-tree-ops.mjs';

const { DocumentSheetV2 } = foundry.applications.api;
const { HandlebarsApplicationMixin } = foundry.applications.api;

/** @type {Map<string, string>} Widget kind whose default repairs a missing parent, by the leaf key being written. */
const PARENT_WIDGET_BY_LEAF = new Map([
  ['kind', 'reference'],
  ['value', 'reference'],
  ['x', 'point'],
  ['y', 'point'],
  ['elevation', 'point']
]);

/** The authoring sheet for `glyph.trigger` RegionBehaviors, replacing the generic RegionBehaviorConfig. */
export class TriggerBehaviorConfig extends HandlebarsApplicationMixin(DocumentSheetV2) {
  /** @type {string|null} The handler whose tree the Program tab shows: an event, a pseudo-event, "manual", or any other stored handler. */
  #selectedHandler = null;

  /** @type {Set<string>} Node paths currently expanded in the Program tab tree. */
  #expanded = new Set();

  /** @type {Map<string, {tree: object, error: string}>} Per-handler tree edits that failed to save, with the reason. */
  #pendingTrees = new Map();

  /** @type {Promise} Serializes #mutateHandler calls so overlapping edits don't race. */
  #mutationQueue = Promise.resolve();

  constructor(options) {
    super(options);
    this.options.window.icon = MODULE.ICON;
  }

  /** @inheritDoc */
  static DEFAULT_OPTIONS = {
    classes: ['glyph', 'trigger-config'],
    viewPermission: CONST.DOCUMENT_OWNERSHIP_LEVELS.OBSERVER,
    position: { width: 640, height: 'auto' },
    window: { contentClasses: ['standard-form'], resizable: true },
    form: { closeOnSubmit: true }
  };

  /** @inheritDoc */
  static PARTS = {
    tabs: { template: 'templates/generic/tab-navigation.hbs' },
    general: { template: `modules/${MODULE.ID}/templates/tabs/general.hbs`, scrollable: [''] },
    program: { template: `modules/${MODULE.ID}/templates/tabs/program.hbs`, scrollable: [''] },
    variables: { template: `modules/${MODULE.ID}/templates/tabs/variables.hbs`, scrollable: [''] },
    history: { template: `modules/${MODULE.ID}/templates/tabs/history.hbs`, scrollable: [''] },
    footer: { template: 'templates/generic/form-footer.hbs' }
  };

  /** @inheritDoc */
  static TABS = {
    sheet: {
      tabs: [
        { id: 'general', icon: 'fa-solid fa-sliders' },
        { id: 'program', icon: 'fa-solid fa-diagram-project' },
        { id: 'variables', icon: 'fa-solid fa-brackets-curly' },
        { id: 'history', icon: 'fa-solid fa-clock-rotate-left' }
      ],
      initial: 'general',
      labelPrefix: 'GLYPH.TABS'
    }
  };

  /** @inheritDoc */
  async _prepareContext(options) {
    const context = await super._prepareContext(options);
    context.fields = this._getGeneralFields();
    context.hint = 'BEHAVIOR.TYPES.trigger.hint';
    context.linkedTileValue = this.document.system.linkedTile?.value ?? '';
    context.buttons = [{ type: 'submit', icon: 'fa-solid fa-floppy-disk', label: 'BEHAVIOR.ACTIONS.update' }];
    await this._prepareTemplateContext(context);
    this._prepareProgramContext(context);
    this._prepareVariablesContext(context);
    this._prepareHistoryContext(context);
    return context;
  }

  /**
   * Populate the General tab's save/apply-template controls.
   * @param {object} context The render context, mutated in place.
   */
  async _prepareTemplateContext(context) {
    const templates = await listTemplates();
    const groups = Object.groupBy(templates, (t) => t.category);
    context.templateGroups = Object.entries(groups).map(([category, entries]) => ({ category, entries }));
    context.hasTemplates = templates.length > 0;
  }

  /**
   * Populate the Variables tab's persisted key/value list.
   * @param {object} context The render context, mutated in place.
   */
  _prepareVariablesContext(context) {
    const variables = this.document.getFlag(MODULE.ID, 'variables') ?? [];
    context.variableEntries = variables.map((entry, index) => ({ index, name: entry.name, valueLabel: JSON.stringify(entry.value) }));
  }

  /**
   * Populate the History tab's fire log, most recent first.
   * @param {object} context The render context, mutated in place.
   */
  _prepareHistoryContext(context) {
    const history = this.document.getFlag(MODULE.ID, 'history') ?? [];
    context.historyEntries = history
      .map((entry, index) => ({
        index,
        name: entry.name,
        error: entry.error ?? null,
        userName: game.users.get(entry.userId)?.name ?? null,
        timeLabel: foundry.utils.timeSince(new Date(entry.time))
      }))
      .reverse();
  }

  /** @inheritDoc */
  _configureRenderOptions(options) {
    super._configureRenderOptions(options);
    if (options.renderContext !== `update${this.document.documentName}` || !options.renderData) return;
    const changed = Object.keys(foundry.utils.flattenObject(options.renderData));
    if (changed.every((key) => /^(?:_id|_stats|flags|system\.(?:handlers|events|pseudoEvents))\b/.test(key))) options.parts = options.parts.filter((part) => part !== 'general');
  }

  /** @inheritDoc */
  async _preparePartContext(partId, context, options) {
    context = await super._preparePartContext(partId, context, options);
    if (partId in context.tabs) context.tab = context.tabs[partId];
    return context;
  }

  /**
   * Populate the Program tab's handler picker and rendered tree.
   * @param {object} context The render context, mutated in place.
   */
  _prepareProgramContext(context) {
    const system = this.document.system;
    const eventNames = new Set([...system.events, ...system.pseudoEvents, 'manual']);
    const handlerNames = [...new Set([...eventNames, ...Object.keys(system.handlers)])];
    if (!this.#selectedHandler || !handlerNames.includes(this.#selectedHandler)) this.#selectedHandler = handlerNames[0] ?? null;
    context.handlerNames = handlerNames;
    context.selectedHandler = this.#selectedHandler;
    context.canRenameHandler = !eventNames.has(this.#selectedHandler);
    context.hasPendingChanges = this.#pendingTrees.has(this.#selectedHandler);
    context.pendingError = this.#pendingTrees.get(this.#selectedHandler)?.error ?? null;
    const tree = this.#pendingTrees.get(this.#selectedHandler)?.tree ?? system.handlers[this.#selectedHandler] ?? { type: 'sequence', children: [] };
    if (!this.#selectedHandler) context.tree = null;
    else {
      try {
        context.tree = buildTree(tree, this.document, this.#expanded);
      } catch (error) {
        this.#expanded.clear();
        ui.notifications.error('GLYPH.NOTIFICATIONS.RenderFailed', { format: { error: error.message }, console: true });
        context.tree = buildTree(tree, this.document, this.#expanded);
      }
    }
  }

  /** @inheritDoc */
  _onFirstRender(context, options) {
    super._onFirstRender(context, options);
    this.element.addEventListener('click', this.#onTreeClick.bind(this));
    this.element.addEventListener('change', this.#onTreeChange.bind(this), { capture: true });
    this.element.addEventListener('focusout', this.#onUuidInputBlur.bind(this));
  }

  /**
   * Commit a UUID typed into a document-tags input when focus leaves the field without using its add button.
   * @param {FocusEvent} event The focusout event.
   */
  #onUuidInputBlur(event) {
    const tags = event.target.closest('document-tags');
    if (!tags || event.target === tags || tags.contains(event.relatedTarget)) return;
    const uuid = event.target.value?.trim();
    if (!uuid || !foundry.utils.parseUuid(uuid)) return;
    event.target.value = '';
    try {
      tags.value = uuid;
    } catch (error) {
      ui.notifications.error(error.message);
    }
  }

  /** @inheritDoc */
  async _onSubmitForm(formConfig, event) {
    event.preventDefault();
    const form = event.currentTarget;
    await this.#mutationQueue;
    if (this.#pendingTrees.size) {
      ui.notifications.error('GLYPH.NOTIFICATIONS.PendingHandlers', { format: { handlers: [...this.#pendingTrees.keys()].join(', ') } });
      return;
    }
    const handlersBefore = JSON.stringify(this.document.system.handlers);
    const { handler, closeOnSubmit } = formConfig;
    if (typeof handler === 'function') {
      try {
        await handler.call(this, event, form, new foundry.applications.ux.FormDataExtended(form));
      } catch (err) {
        ui.notifications.error(err, { console: true });
        return;
      }
    }
    const handlersAfter = JSON.stringify(this.document.system.handlers);
    if (handlersAfter !== handlersBefore) await this.document.update({ 'system.handlers': JSON.parse(handlersBefore) });
    if (closeOnSubmit) await this.close({ submitted: true });
  }

  /** @inheritDoc */
  _onRender(context, options) {
    super._onRender(context, options);
    Combobox.attachAll(this.element, { onChange: (nodeType, opt) => this.#onAddNode(nodeType, opt) });
  }

  /**
   * Add a node of `nodeType` to whichever slot its add-node combobox belongs to.
   * @param {string} nodeType The selected node type.
   * @param {HTMLElement} opt The selected option element, for recovering the owning slot.
   */
  #onAddNode(nodeType, opt) {
    if (!nodeType) return;
    const slotPath = opt.closest('[data-combobox]')?.dataset.addNodeSlot;
    if (slotPath === undefined) return;
    this.#mutateHandler((tree) => {
      const list = getAtPath(tree, slotPath);
      list.push(scaffoldNode(nodeType));
      this.#expanded.add(`${slotPath}.${list.length - 1}`);
    });
  }

  /**
   * Handle a click anywhere in the Program tab: handler-tree structural actions.
   * @param {PointerEvent} event The click event.
   */
  async #onTreeClick(event) {
    const action = event.target.closest('[data-line-action]');
    if (!action) return;
    event.preventDefault();
    const { lineAction, path, slotPath, index } = action.dataset;
    if (lineAction === 'toggle-node') {
      if (this.#expanded.has(path)) {
        this.#expanded.delete(path);
        return this.render({ parts: ['program'] });
      }
      this.#expanded.add(path);
      try {
        return await this.render({ parts: ['program'] });
      } catch (error) {
        this.#expanded.delete(path);
        ui.notifications.error('GLYPH.NOTIFICATIONS.RenderFailed', { format: { error: error.message }, console: true });
      }
    }
    if (lineAction === 'add-slot') return this.#mutateHandler((tree) => foundry.utils.setProperty(tree, slotPath, []));
    if (lineAction === 'remove-slot') return this.#mutateHandler((tree) => deleteAtPath(tree, slotPath));
    if (lineAction === 'delete-node') return this.#mutateHandler((tree) => deleteAtPath(tree, path));
    if (lineAction === 'move-up') return this.#mutateHandler((tree) => moveAtPath(tree, path, -1));
    if (lineAction === 'move-down') return this.#mutateHandler((tree) => moveAtPath(tree, path, 1));
    if (lineAction === 'toggle-enabled') {
      return this.#mutateHandler((tree) => {
        const node = getAtPath(tree, path);
        node.enabled = node.enabled === false;
      });
    }
    if (lineAction === 'add-handler') return this.#addHandler();
    if (lineAction === 'rename-handler') return this.#renameHandler();
    if (lineAction === 'delete-handler') return this.#deleteHandler();
    if (lineAction === 'add-button') {
      return this.#mutateHandler((tree) => {
        const buttons = getAtPath(tree, path);
        foundry.utils.setProperty(tree, path, [...(Array.isArray(buttons) ? buttons : []), { label: '' }]);
      });
    }
    if (lineAction === 'delete-button') {
      return this.#mutateHandler((tree) => {
        const buttons = getAtPath(tree, path).toSpliced(Number(index), 1);
        foundry.utils.setProperty(tree, path, buttons.length ? buttons : '');
      });
    }
    if (lineAction === 'delete-history') {
      const history = this.document.getFlag(MODULE.ID, 'history') ?? [];
      history.splice(Number(index), 1);
      return this.document.setFlag(MODULE.ID, 'history', history);
    }
    if (lineAction === 'reset-history') return this.#resetHistory();
    if (lineAction === 'delete-variable') {
      const variables = this.document.getFlag(MODULE.ID, 'variables') ?? [];
      variables.splice(Number(index), 1);
      return this.document.setFlag(MODULE.ID, 'variables', variables);
    }
    if (lineAction === 'add-variable') return this.#addVariable();
    if (lineAction === 'save-template') return this.#saveTemplate();
    if (lineAction === 'apply-template') {
      const uuid = this.element.querySelector('.glyph-template-select')?.value;
      if (!uuid) return;
      await applyTemplate(this.document, uuid);
      this.#pendingTrees.clear();
      this.#selectedHandler = null;
      return this.render({ parts: ['general', 'program'] });
    }
  }

  /** Clear the fire log and the attempt counter, after confirmation. */
  async #resetHistory() {
    const confirmed = await foundry.applications.api.DialogV2.confirm({
      window: { title: 'GLYPH.HISTORY.resetTitle' },
      content: `<p>${game.i18n.localize('GLYPH.HISTORY.resetPrompt')}</p>`
    });
    if (!confirmed) return;
    await this.document.update(historyResetChanges());
    return this.render({ parts: ['history'] });
  }

  /** Add or overwrite a persistent variable from the Variables tab's input row, upserting by name. */
  async #addVariable() {
    const nameInput = this.element.querySelector('.glyph-variable-name');
    const valueInput = this.element.querySelector('.glyph-variable-value');
    const name = nameInput.value.trim();
    if (!name) return;
    let value;
    try {
      value = valueInput.value === '' ? '' : JSON.parse(valueInput.value);
    } catch {
      value = valueInput.value;
    }
    const variables = [...(this.document.getFlag(MODULE.ID, 'variables') ?? [])];
    const index = variables.findIndex((entry) => entry.name === name);
    const record = { name, value };
    if (index === -1) variables.push(record);
    else variables[index] = record;
    await this.document.setFlag(MODULE.ID, 'variables', variables);
    nameInput.value = '';
    valueInput.value = '';
  }

  /** Prompt for a name and save this behavior's configuration as a reusable template. */
  async #saveTemplate() {
    const name = await this.#promptName('GLYPH.TEMPLATES.save', 'GLYPH.TEMPLATES.nameLabel');
    if (!name) return;
    await saveTemplate(this.document, name);
    this.render({ parts: ['general'] });
  }

  /**
   * Ask for a name.
   * @param {string} title The dialog's title key.
   * @param {string} label The input's label key.
   * @param {string} [value] The name to start from.
   * @returns {Promise<string|undefined>} The trimmed name, or undefined when dismissed.
   */
  async #promptName(title, label, value = '') {
    const content = await foundry.applications.handlebars.renderTemplate(`modules/${MODULE.ID}/templates/partials/name-dialog.hbs`, { label, value });
    const result = await foundry.applications.api.DialogV2.input({ window: { title: _loc(title) }, content });
    return result?.name?.trim();
  }

  /**
   * Ask for a program name this trigger doesn't use yet.
   * @param {string} title The dialog's title key.
   * @param {string} [value] The name to start from.
   * @returns {Promise<string|null>} The name, or null when dismissed, unchanged or refused.
   */
  async #promptHandlerName(title, value) {
    const name = await this.#promptName(title, 'ATLAS.Common.Name', value);
    if (!name || name === value) return null;
    const { events, pseudoEvents, handlers } = this.document.system;
    if (name === 'manual' || name in handlers || events.has(name) || pseudoEvents.has(name)) {
      ui.notifications.warn('GLYPH.NOTIFICATIONS.ProgramNameTaken', { format: { name } });
      return null;
    }
    if (name.includes('.')) {
      ui.notifications.warn('GLYPH.NOTIFICATIONS.ProgramNamePeriod', { localize: true });
      return null;
    }
    return name;
  }

  /** Add an empty program under a new name. */
  async #addHandler() {
    const name = await this.#promptHandlerName('GLYPH.TREE.newProgram');
    if (!name) return;
    return this.#updateHandlers(name, (handlers) => {
      handlers[name] = { type: 'sequence', children: [] };
    });
  }

  /** Rename the selected program, along with every field in this trigger that names it. */
  async #renameHandler() {
    const from = this.#selectedHandler;
    const to = await this.#promptHandlerName('GLYPH.TREE.renameProgram', from);
    if (!to) return;
    return this.#updateHandlers(to, (handlers) => {
      handlers[to] = handlers[from];
      delete handlers[from];
      if (this.#pendingTrees.has(from)) this.#pendingTrees.set(to, this.#pendingTrees.get(from));
      this.#pendingTrees.delete(from);
      for (const tree of Object.values(handlers)) renameHandlerRefs(tree, from, to);
      for (const { tree } of this.#pendingTrees.values()) renameHandlerRefs(tree, from, to);
    });
  }

  /** Delete the selected program, after confirmation. */
  async #deleteHandler() {
    const name = this.#selectedHandler;
    const prompt = document.createElement('p');
    prompt.textContent = _loc('GLYPH.TREE.deleteProgramPrompt', { name });
    const confirmed = await foundry.applications.api.DialogV2.confirm({ window: { title: 'GLYPH.TREE.deleteProgram' }, content: prompt.outerHTML });
    if (!confirmed) return;
    return this.#updateHandlers(null, (handlers) => {
      delete handlers[name];
      this.#pendingTrees.delete(name);
    });
  }

  /**
   * Handle a field value commit anywhere in the Program tab.
   * @param {Event} event The change event.
   */
  async #onTreeChange(event) {
    const target = event.target;
    if (target.matches('.glyph-handler-select')) {
      event.stopPropagation();
      this.#selectedHandler = target.value;
      return this.render({ parts: ['program'] });
    }
    const eventField = target.name?.match(/(?:^|\.)(events|pseudoEvents)$/)?.[1];
    if (eventField) {
      event.stopPropagation();
      const added = target.value.filter((name) => !this.document.system[eventField].has(name));
      if (added.length) this.#selectedHandler = added[0];
      return this.document.update({ [`system.${eventField}`]: target.value });
    }
    if (target.matches('.glyph-linked-tile')) {
      event.stopPropagation();
      const uuid = target.value || null;
      return this.document.update({ 'system.linkedTile': uuid ? { kind: 'uuid', value: uuid } : null });
    }
    if (target.matches('.glyph-point-mode')) {
      event.stopPropagation();
      const basePath = target.dataset.path.replace(/\.kind$/, '');
      await this.#mutateHandler((tree) => foundry.utils.setProperty(tree, basePath, widgetDefault(target.value ? 'reference' : 'point')));
      return this.render({ parts: ['program'] });
    }
    if (target.matches('.glyph-ref-kind')) await this.#syncReferenceKind(target);
    const { path, widget, numeric, nullable } = target.dataset;
    if (!path) return;
    event.stopPropagation();
    let value;
    if (target.tagName === 'SELECT' && target.multiple) value = [...target.selectedOptions].map((o) => o.value);
    else if (target.type === 'checkbox') value = target.checked;
    else value = target.value;
    if (widget === 'json') {
      try {
        value = value === '' ? '' : JSON.parse(value);
      } catch {
        /* keep the raw string when it isn't valid JSON */
      }
    } else if (numeric && Array.isArray(value)) value = value.map(Number);
    else if (target.type === 'number') value = nullable && value === '' ? null : Number(value);
    await this.#mutateHandler((tree) => {
      const parentPath = path.slice(0, path.lastIndexOf('.'));
      const parentWidget = PARENT_WIDGET_BY_LEAF.get(path.slice(parentPath.length + 1));
      const parent = foundry.utils.getProperty(tree, parentPath);
      if (parentWidget && (parent === null || typeof parent !== 'object')) foundry.utils.setProperty(tree, parentPath, widgetDefault(parentWidget));
      foundry.utils.setProperty(tree, path, value);
    });
  }

  /**
   * Refresh a reference field's hint and value input the instant its kind changes.
   * @param {HTMLSelectElement} select The `.glyph-ref-kind` select that just changed.
   */
  async #syncReferenceKind(select) {
    const wrap = select.closest('.glyph-reference');
    if (!wrap) return;
    const kind = select.value;
    const basePath = select.dataset.path.replace(/\.kind$/, '');
    const hint = select.closest('.glyph-node-field')?.querySelector('.hint');
    if (hint) hint.textContent = _loc(`GLYPH.REFERENCE_KIND_HINT.${kind}`);
    const partial = { context: 'reference-value-context', uuid: 'reference-value-uuid', tag: 'reference-value-tag', collection: 'reference-value-collection' }[kind] ?? null;
    const replacement = partial
      ? await foundry.applications.handlebars.renderTemplate(`modules/${MODULE.ID}/templates/partials/${partial}.hbs`, {
          path: `${basePath}.value`,
          documentType: wrap.dataset.documentType ?? '',
          resolvers: listResolvers()
        })
      : '';
    const valueField = wrap.querySelector('[data-field="value"]');
    if (valueField) valueField.outerHTML = replacement;
    else if (replacement) select.insertAdjacentHTML('afterend', replacement);
  }

  /**
   * Apply a mutation to the currently-selected handler's tree, queued so overlapping edits don't race.
   * @param {(tree: object) => void} mutator Mutates a cloned copy of the handler's tree in place.
   */
  #mutateHandler(mutator) {
    return this.#enqueue(() => this.#doMutateHandler(mutator));
  }

  /**
   * Change this trigger's set of programs, queued behind any tree edit, then show one of them.
   * @param {string|null} selected The program to show afterwards, or null for the first.
   * @param {(handlers: object) => void} mutator Mutates a cloned copy of the stored programs in place.
   */
  #updateHandlers(selected, mutator) {
    return this.#enqueue(async () => {
      const handlers = this.document.system.toObject().handlers;
      mutator(handlers);
      await this.document.update({ 'system.handlers': foundry.data.operators.ForcedReplacement.create(handlers) });
      this.#selectedHandler = selected;
      this.#expanded.clear();
      return this.render({ parts: ['program'] });
    });
  }

  /**
   * Run an edit after every edit already waiting.
   * @param {() => Promise<void>} edit The edit to run.
   * @returns {Promise<void>}
   */
  #enqueue(edit) {
    this.#mutationQueue = this.#mutationQueue.then(edit).catch((error) => ui.notifications.error('GLYPH.NOTIFICATIONS.SaveFailed', { format: { error: error.message }, console: true }));
    return this.#mutationQueue;
  }

  /**
   * The actual work behind #mutateHandler, run one at a time via its queue.
   * @param {(tree: object) => void} mutator Mutates a cloned copy of the handler's tree in place.
   */
  async #doMutateHandler(mutator) {
    const handler = this.#selectedHandler;
    if (!handler) return;
    const base = this.#pendingTrees.get(handler)?.tree ?? this.document.system.handlers[handler] ?? { type: 'sequence', children: [] };
    const tree = foundry.utils.deepClone(base);
    mutator(tree);
    const validationError = this.#validateTree(handler, tree);
    if (validationError) {
      this.#pendingTrees.set(handler, { tree, error: validationError.message });
      ui.notifications.warn('GLYPH.NOTIFICATIONS.NodeInvalid', { format: { error: validationError.message } });
      return this.render({ parts: ['program'] });
    }
    try {
      const handlers = { ...this.document.system.handlers, [handler]: tree };
      await this.document.update({ 'system.handlers': foundry.data.operators.ForcedReplacement.create(handlers) });
      this.#pendingTrees.delete(handler);
      this.render({ parts: ['program'] });
    } catch (error) {
      ui.notifications.error('GLYPH.NOTIFICATIONS.SaveFailed', { format: { error: error.message } });
      this.#pendingTrees.set(handler, { tree, error: error.message });
      this.render({ parts: ['program'] });
    }
  }

  /**
   * Whether replacing `handler`'s tree with `tree` would pass this behavior type's own schema validation.
   * @param {string} handler The handler key being replaced.
   * @param {object} tree The candidate tree.
   * @returns {Error|null} The validation error, or null if the candidate is valid.
   */
  #validateTree(handler, tree) {
    const current = this.document.system.toObject();
    const candidate = { ...current, handlers: { ...current.handlers, [handler]: tree } };
    try {
      new CONFIG.RegionBehavior.dataModels[this.document.type](candidate, { strict: true });
      return null;
    } catch (error) {
      return error;
    }
  }

  /**
   * Pair a `glyph.trigger` schema field with its explicit label/hint.
   * @param {foundry.data.fields.DataField} field The schema field.
   * @param {string} [prefix] The localization prefix.
   * @returns {{field: foundry.data.fields.DataField, label: string, hint: string}}
   */
  _labelField(field, prefix = 'BEHAVIOR.TYPES.trigger.FIELDS') {
    return { field, label: _loc(`${prefix}.${field.name}.label`), hint: _loc(`${prefix}.${field.name}.hint`) };
  }

  /**
   * Build the General tab's fieldset structure.
   * @returns {object[]} Fieldset descriptors.
   */
  _getGeneralFields() {
    const doc = this.document;
    const source = doc._source;
    const behaviorFields = doc.schema.fields;
    const { events, handlers: _handlers, linkedTile: _linkedTile, ...configFields } = CONFIG.RegionBehavior.dataModels[doc.type].schema.fields;
    return [
      {
        fieldset: true,
        legend: 'BEHAVIOR.SECTIONS.identity',
        fields: [{ field: behaviorFields.name, value: source.name }]
      },
      {
        fieldset: true,
        legend: 'BEHAVIOR.SECTIONS.status',
        fields: [{ field: behaviorFields.disabled, value: source.disabled }]
      },
      {
        fieldset: true,
        legend: 'BEHAVIOR.TYPES.base.SECTIONS.events',
        fields: [{ ...this._labelField(events, 'BEHAVIOR.TYPES.base.FIELDS'), value: source.system.events }]
      },
      {
        fieldset: true,
        legend: CONFIG.RegionBehavior.typeLabels[doc.type],
        fields: Object.values(configFields).map((field) => ({ ...this._labelField(field), value: foundry.utils.getProperty(source, `system.${field.name}`) }))
      }
    ];
  }
}

/** Register `TriggerBehaviorConfig` as the sheet for `glyph.trigger` behaviors. */
export function registerTriggerSheet() {
  foundry.applications.apps.DocumentSheetConfig.registerSheet(RegionBehavior, MODULE.ID, TriggerBehaviorConfig, {
    types: [MODULE.BEHAVIOR_TYPE],
    makeDefault: true,
    label: 'BEHAVIOR.TYPES.trigger.label'
  });
}

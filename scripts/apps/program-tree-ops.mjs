import { getAbilityChoices, getAbilityTestTypes } from '../ability-test-adapters.mjs';
import { getNodeType } from '../nodes/registry.mjs';
import { getSkillChoices } from '../skill-test-adapters.mjs';

/**
 * Read a value at a dotted path within a program tree, or the tree itself for an empty path.
 * @param {object} root The handler's root node.
 * @param {string} path A dotted path (array indices as plain numeric segments).
 * @returns {*} The value at that path.
 */
export function getAtPath(root, path) {
  return path ? foundry.utils.getProperty(root, path) : root;
}

/**
 * Split a dotted path into its parent path and final key.
 * @param {string} path A non-empty dotted path.
 * @returns {{parentPath: string, key: string}}
 */
function splitPath(path) {
  const lastDot = path.lastIndexOf('.');
  return { parentPath: lastDot === -1 ? '' : path.slice(0, lastDot), key: path.slice(lastDot + 1) };
}

/**
 * Remove the node (or slot key) at a dotted path.
 * @param {object} root The handler's root node.
 * @param {string} path A non-empty dotted path.
 */
export function deleteAtPath(root, path) {
  const { parentPath, key } = splitPath(path);
  const parent = getAtPath(root, parentPath);
  if (Array.isArray(parent)) parent.splice(Number(key), 1);
  else delete parent[key];
}

/**
 * Swap a node at a dotted array path with its sibling `offset` positions away, if in bounds.
 * @param {object} root The handler's root node.
 * @param {string} path A non-empty dotted path whose final segment is an array index.
 * @param {number} offset `-1` to move up, `1` to move down.
 */
export function moveAtPath(root, path, offset) {
  const { parentPath, key } = splitPath(path);
  const parent = getAtPath(root, parentPath);
  if (!Array.isArray(parent)) return;
  const index = Number(key);
  const target = index + offset;
  if (target < 0 || target >= parent.length) return;
  [parent[index], parent[target]] = [parent[target], parent[index]];
}

/** @type {Record<string, *>} Default value per field widget kind, when scaffolding a new node. */
const WIDGET_DEFAULTS = { boolean: false, number: 0, multiSelect: [], reference: { kind: 'uuid', value: '' }, point: { x: 0, y: 0, elevation: 0 } };

/**
 * A fresh copy of the default value for a field widget kind.
 * @param {string} widget The widget kind.
 * @returns {*} The default value, or undefined when the widget has none.
 */
export function widgetDefault(widget) {
  return foundry.utils.deepClone(WIDGET_DEFAULTS[widget]);
}

/**
 * Build a minimal valid node of `type`, with every slot initialized empty and every field defaulted.
 * @param {string} type The node type name.
 * @returns {object} A new node.
 */
export function scaffoldNode(type) {
  const definition = getNodeType(type);
  if (!definition) throw new Error(`Unknown program node type "${type}".`);
  const node = { type };
  for (const slot of definition.slots ?? []) node[slot.name] = slot.optional ? undefined : [];
  for (const field of definition.fields ?? []) {
    if (field.initial !== undefined) node[field.name] = field.initial;
    else if (field.nullable) node[field.name] = null;
    else if (field.widget === 'select' && field.choices) node[field.name] = Object.keys(field.choices)[0];
    else if (field.widget === 'abilityTestType') node[field.name] = (getAbilityTestTypes() ?? Object.keys(field.choices))[0];
    else if (field.widget === 'systemAbility') node[field.name] = Object.keys(getAbilityChoices(node.testType) ?? {})[0] ?? '';
    else if (field.widget === 'systemSkill') node[field.name] = Object.keys(getSkillChoices() ?? {})[0] ?? '';
    else if (field.widget === 'statusEffect') node[field.name] = Object.values(CONFIG.statusEffects)[0]?.id ?? '';
    else node[field.name] = widgetDefault(field.widget) ?? '';
  }
  return node;
}

/**
 * Walk every object and array reachable from a program node, itself first.
 * @param {*} value The node to walk.
 * @yields {object}
 */
function* walkTree(value) {
  if (!value || typeof value !== 'object') return;
  yield value;
  for (const child of Object.values(value)) yield* walkTree(child);
}

/**
 * Point every field that names a program at its new name, anywhere under `root`.
 * @param {object} root A program node.
 * @param {string} from The program's old name.
 * @param {string} to The program's new name.
 */
export function renameHandlerRefs(root, from, to) {
  for (const node of walkTree(root)) {
    for (const field of getNodeType(node.type)?.fields ?? []) {
      const value = node[field.name];
      if (field.widget === 'handlerRef' && value === from) node[field.name] = to;
      if (field.widget === 'dialogButtons' && Array.isArray(value)) for (const button of value) if (button.handler === from) button.handler = to;
    }
  }
}

/**
 * Collect every `landing` tag reachable anywhere under `root`.
 * @param {object} root A program node.
 * @param {Set<string>} [tags] Accumulator.
 * @returns {Set<string>} The accumulated tags.
 */
export function collectLandingTags(root, tags = new Set()) {
  for (const node of walkTree(root)) if (node.type === 'landing' && typeof node.tag === 'string') tags.add(node.tag);
  return tags;
}

/**
 * Collect every Set Current Collection name reachable anywhere under `root`.
 * @param {object} root A program node.
 * @param {Set<string>} [names] Accumulator.
 * @returns {Set<string>} The accumulated names.
 */
export function collectCurrentNames(root, names = new Set()) {
  for (const node of walkTree(root)) if (node.type === 'setCurrent' && typeof node.name === 'string' && node.name) names.add(node.name);
  return names;
}

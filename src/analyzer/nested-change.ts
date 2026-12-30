/**
 * analyzer/nested-change.ts
 *
 * impact_of_change used to ignore what the change said. A field added inside a
 * sub-document (`additionalCosts[].unit` on Order) got the answer for a new
 * top-level Order field: about 40 routes and 21 components, none of which touch
 * the cost rows, plus "the serializer drops it" for a serializer that copies
 * `additionalCosts` whole. A nested change can only matter to files that touch
 * its parent field, so this finds the parent and the sub-document's own fields.
 */

import type { ModelField } from "../db/queries.js";

export interface NestedChange {
  /** The model field the change happens inside, e.g. "additionalCosts". */
  parent: string;
  /** Fields added or changed inside it, e.g. ["ingredientId", "unit"]; may be empty. */
  subfields: string[];
}

type ModelLookup = (name: string) => { fields: ModelField[] } | undefined;

const IDENT = "[A-Za-z_$][\\w$]*";
// additionalCosts[].unit · items.notes · items.$.notes · items.0.notes
const PATH_RE = new RegExp(`\\b(${IDENT})(?:\\[\\]|\\.\\$|\\.\\d+)?\\.(${IDENT})`, "g");
// "... to additionalCosts", "... inside each additionalCosts row"
const PREP_RE = new RegExp(`\\b(?:to|in|inside|into|under|on)\\s+(?:the\\s+|each\\s+|every\\s+)*(${IDENT})`, "gi");
// camelCase names (ingredientId) or annotated ones (unit: String)
const SUBFIELD_RE = new RegExp(`\\b([a-z][a-z0-9]*[A-Z][\\w$]*)\\b|\\b(${IDENT})\\s*:`, "g");
// "added ingredientId and unit to …": the list between the verb and the preposition
const LIST_RE = /\b(?:added|adds|add|renamed|removed|changed|new)\s+([\w$\s,:]+?)\s+(?:to|in|inside|into|under|on)\b/i;
const NOT_FIELDS = new Set(["a", "an", "the", "and", "or", "field", "fields", "String", "Number", "Boolean", "Date", "ObjectId"]);

/** The model (or index entry) that holds a sub-document field's own fields, if any. */
function subModel(field: ModelField, modelName: string, getModel: ModelLookup) {
  const named = field.type.match(/^(\w+?)Schema$/);
  return (named && getModel(named[1])) || getModel(`${modelName}.${field.name}`);
}

/**
 * Where a dotted path ends: `payments.depositPercent` on PublicMenu is
 * `depositPercent` on PaymentSettings. `items[].notes`, `items.0.notes` and
 * `items.$.notes` all read as `items.notes`. get_field_lifecycle used to look
 * the whole path up as one field name and answer "NOT in schema" for fields
 * that exist. An inline sub-document has no model of its own, so `model` is
 * null and only its field names are known. Undefined when the path leads nowhere.
 */
export function resolveFieldPath(
  path: string,
  modelName: string,
  getModel: (name: string) => { name: string; fields: ModelField[] } | undefined
): { model: string | null; field: string; parent: string } | undefined {
  const steps = path.replace(/\[\]/g, "").split(".").filter((p) => p && p !== "$" && !/^\d+$/.test(p));
  let current = getModel(modelName);
  for (let i = 0; i < steps.length - 1; i++) {
    const field = current?.fields.find((f) => f.name === steps[i]);
    if (!current || !field) return undefined;
    const sub = subModel(field, current.name, getModel) as ReturnType<typeof getModel>;
    if (!sub) {
      const inline = i === steps.length - 2 && subDocumentFields(field, current.name, getModel).includes(steps[i + 1]);
      return inline ? { model: null, field: steps[i + 1], parent: steps.slice(0, i + 1).join(".") } : undefined;
    }
    current = sub;
  }
  const last = steps[steps.length - 1];
  if (!current?.fields.some((f) => f.name === last)) return undefined;
  return { model: current.name, field: last, parent: steps.slice(0, -1).join(".") };
}

/** A field that holds sub-documents (an inline object or a named sub-schema), not a scalar. */
export function isSubDocumentField(field: ModelField, modelName: string, getModel: ModelLookup): boolean {
  return field.type.trim().startsWith("{") || !!subModel(field, modelName, getModel);
}

/** The field names inside a sub-document field: `{id: String, unit: String}[]` -> ["id", "unit"]. */
export function subDocumentFields(field: ModelField, modelName: string, getModel: ModelLookup): string[] {
  // Top-level keys only: a key inside `sent: { type: { ready: String } }` or a
  // schema option (`type`, `enum`, `default`) is not a field of this sub-document.
  const keys = inlineTypeKeys(field.type);
  if (keys.length > 0) {
    // `{ type: { … }, default: … }`: the sub-document is the `type`.
    if (keys.includes("type") && keys.every((k) => SCHEMA_OPTIONS.has(k))) {
      const inner = field.type.match(/type\s*:\s*(\{[\s\S]*\})/);
      const innerKeys = inner ? inlineTypeKeys(balancedObject(inner[1])) : [];
      if (innerKeys.length > 0) return innerKeys;
    }
    return keys;
  }
  const inline = field.type.trim().match(/^\{([\s\S]*)\}$/);
  if (inline) return [...inline[1].matchAll(new RegExp(`(${IDENT})\\s*:`, "g"))].map((m) => m[1]);
  return subModel(field, modelName, getModel)?.fields.map((f) => f.name) ?? [];
}

const SCHEMA_OPTIONS = new Set(["type", "default", "required", "_id", "enum", "index", "sparse", "unique", "select", "validate", "min", "max", "trim", "lowercase"]);

/** The first balanced `{…}` at the start of the text. */
function balancedObject(text: string): string {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "{") depth++;
    else if (text[i] === "}" && --depth === 0) return text.slice(0, i + 1);
  }
  return text;
}

/**
 * The property names at the top level of an inline object type's text:
 * `{ phone: string; sent?: { ready?: string } }[]` -> ["phone", "sent"].
 * Empty when the type isn't an inline object (a named type, a scalar).
 */
export function inlineTypeKeys(typeText: string): string[] {
  let text = typeText.replace(/\/\*[\s\S]*?\*\//g, " ");
  // Line comments only when the text kept its line breaks (an index may store it flattened).
  if (text.includes("\n")) text = text.replace(/\/\/[^\n]*/g, " ");
  text = text.trim().replace(/(\s*\|\s*(undefined|null))+$/, "").trim()
    .replace(/\[\]$/, "").replace(/^Array<([\s\S]*)>$/, "$1").replace(/^\[\s*([\s\S]*?)\s*\]$/, "$1").trim();
  if (!text.startsWith("{") || !text.endsWith("}")) return [];
  const keys: string[] = [];
  let depth = 0;
  let token = "";
  let prev = "";
  for (const ch of text.slice(1, -1)) {
    const arrow = ch === ">" && prev === "=";
    prev = ch;
    if (ch === "{" || ch === "(" || ch === "[" || ch === "<") depth++;
    else if (!arrow && (ch === "}" || ch === ")" || ch === "]" || ch === ">")) depth--;
    if (depth === 0 && ch === ":") {
      const m = token.match(new RegExp(`(${IDENT})\\??\\s*$`));
      if (m) keys.push(m[1]);
      token = "";
      continue;
    }
    if (depth === 0 && (ch === ";" || ch === "," || ch === "\n")) { token = ""; continue; }
    if (depth === 0) token += ch;
  }
  return keys;
}

/**
 * The sub-document fields a change description is about. Empty when the change
 * is to a top-level field (`added estimatedDelivery: Date`, `Order.notes`).
 */
export function parseNestedChange(
  change: string,
  fields: ModelField[],
  modelName: string,
  getModel: ModelLookup
): NestedChange[] {
  const byName = new Map(fields.map((f) => [f.name, f]));
  const isParent = (name: string) => {
    const f = byName.get(name);
    return !!f && isSubDocumentField(f, modelName, getModel);
  };
  const found = new Map<string, Set<string>>();
  const add = (parent: string, subs: string[]) => {
    const set = found.get(parent) ?? new Set<string>();
    for (const s of subs) if (s !== parent && s !== modelName) set.add(s);
    found.set(parent, set);
  };

  for (const m of change.matchAll(PATH_RE)) {
    if (m[1] !== modelName && isParent(m[1])) add(m[1], [m[2]]);
  }

  if (found.size === 0) {
    const parents = [...change.matchAll(PREP_RE)].map((m) => m[1]).filter(isParent);
    if (parents.length > 0) {
      const listed = (change.match(LIST_RE)?.[1] ?? "").split(/[\s,:]+/).filter((w) => new RegExp(`^${IDENT}$`).test(w) && !NOT_FIELDS.has(w));
      const subs = [...[...change.matchAll(SUBFIELD_RE)].map((m) => m[1] ?? m[2]), ...listed].filter((s) => !isParent(s));
      for (const p of new Set(parents)) add(p, subs);
    }
  }

  return [...found].map(([parent, subs]) => ({ parent, subfields: [...subs] }));
}

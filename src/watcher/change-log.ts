/**
 * watcher/change-log.ts
 *
 * Enriches change log entries by diffing before/after extraction state.
 * Produces human-readable summaries like:
 *   "Order: added field estimatedDelivery (Date)"
 *   "GET /api/orders: added customerEmail to output fields"
 *   "OrderCard: new component with 6 props"
 */

import type { DbQueries, ModelField } from "../db/queries.js";

// ─── Snapshot types ────────────────────────────────────────────────

export interface FileSnapshot {
  models: Array<{ name: string; fields: ModelField[] }>;
  routes: Array<{ method: string; path: string; inputFields: Array<{ name: string }>; outputFields: Array<{ name: string }> }>;
  components: Array<{ name: string; props: Array<{ name: string }>; usedFields: Array<{ model: string; field: string }> }>;
  types: Array<{ name: string; fields: Array<{ name: string; type: string }> }>;
  validations: Array<{ name: string; fields: Array<{ name: string }> }>;
}

export interface ChangeSummary {
  entityNames: string[];
  entityType: string;
  details: string[];
}

// ─── Take a snapshot of what's currently in SQLite for a file ──────

export function snapshotFile(filePath: string, queries: DbQueries): FileSnapshot {
  const db = (queries as any).db;

  const models = (db.prepare("SELECT name, fields FROM models WHERE file_path = ?").all(filePath) as any[])
    .map((r: any) => ({ name: r.name, fields: JSON.parse(r.fields) }));

  const routes = (db.prepare("SELECT method, path, input_fields, output_fields FROM routes WHERE file_path = ?").all(filePath) as any[])
    .map((r: any) => ({
      method: r.method,
      path: r.path,
      inputFields: JSON.parse(r.input_fields),
      outputFields: JSON.parse(r.output_fields),
    }));

  const components = (db.prepare("SELECT name, props, used_fields FROM components WHERE file_path = ?").all(filePath) as any[])
    .map((r: any) => ({
      name: r.name,
      props: JSON.parse(r.props),
      usedFields: JSON.parse(r.used_fields),
    }));

  const types = (db.prepare("SELECT name, fields FROM types WHERE file_path = ?").all(filePath) as any[])
    .map((r: any) => ({ name: r.name, fields: JSON.parse(r.fields) }));

  const validations = (db.prepare("SELECT name, fields FROM validations WHERE file_path = ?").all(filePath) as any[])
    .map((r: any) => ({ name: r.name, fields: JSON.parse(r.fields) }));

  return { models, routes, components, types, validations };
}

// ─── Diff two snapshots and produce a human-readable summary ───────

export function diffSnapshots(before: FileSnapshot, after: FileSnapshot): ChangeSummary {
  const entityNames: string[] = [];
  const details: string[] = [];
  const entityTypes: string[] = [];

  // ─── Models ──────────────────────────────────────────────────
  diffEntities(
    before.models,
    after.models,
    (m) => m.name,
    (bModel, aModel) => {
      entityNames.push(aModel.name);
      entityTypes.push("model");

      const bFields = new Set(bModel.fields.map((f: ModelField) => f.name));
      const aFields = new Set(aModel.fields.map((f: ModelField) => f.name));

      for (const field of aModel.fields) {
        if (!bFields.has(field.name)) {
          details.push(`${aModel.name}: added field ${field.name} (${field.type}${field.required ? ", required" : ""})`);
        }
      }
      for (const field of bModel.fields) {
        if (!aFields.has(field.name)) {
          details.push(`${aModel.name}: removed field ${field.name}`);
        }
      }

      // Check for type changes on existing fields
      for (const aField of aModel.fields) {
        const bField = bModel.fields.find((f: ModelField) => f.name === aField.name);
        if (bField) {
          if (bField.type !== aField.type) {
            details.push(`${aModel.name}.${aField.name}: type changed ${bField.type} → ${aField.type}`);
          }
          if (bField.required !== aField.required) {
            details.push(`${aModel.name}.${aField.name}: ${aField.required ? "now required" : "now optional"}`);
          }
        }
      }

      if (details.length === 0) {
        details.push(`${aModel.name}: model re-indexed (no field changes)`);
      }
    },
    (newModel) => {
      entityNames.push(newModel.name);
      entityTypes.push("model");
      const fieldNames = newModel.fields.map((f: ModelField) => f.name).join(", ");
      details.push(`${newModel.name}: new model with fields: ${fieldNames}`);
    },
    (removedModel) => {
      entityNames.push(removedModel.name);
      entityTypes.push("model");
      details.push(`${removedModel.name}: model removed`);
    }
  );

  // ─── Routes ──────────────────────────────────────────────────
  diffEntities(
    before.routes,
    after.routes,
    (r) => `${r.method} ${r.path}`,
    (bRoute, aRoute) => {
      const routeLabel = `${aRoute.method} ${aRoute.path}`;
      entityNames.push(routeLabel);
      entityTypes.push("route");

      const bInputs = new Set(bRoute.inputFields.map((f: any) => f.name));
      const aInputs = new Set(aRoute.inputFields.map((f: any) => f.name));
      const bOutputs = new Set(bRoute.outputFields.map((f: any) => f.name));
      const aOutputs = new Set(aRoute.outputFields.map((f: any) => f.name));

      for (const f of aRoute.inputFields) {
        if (!bInputs.has(f.name)) details.push(`${routeLabel}: added ${f.name} to input`);
      }
      for (const f of bRoute.inputFields) {
        if (!aInputs.has(f.name)) details.push(`${routeLabel}: removed ${f.name} from input`);
      }
      for (const f of aRoute.outputFields) {
        if (!bOutputs.has(f.name)) details.push(`${routeLabel}: added ${f.name} to output`);
      }
      for (const f of bRoute.outputFields) {
        if (!aOutputs.has(f.name)) details.push(`${routeLabel}: removed ${f.name} from output`);
      }
    },
    (newRoute) => {
      const routeLabel = `${newRoute.method} ${newRoute.path}`;
      entityNames.push(routeLabel);
      entityTypes.push("route");
      details.push(`${routeLabel}: new route`);
    },
    (removed) => {
      const routeLabel = `${removed.method} ${removed.path}`;
      entityNames.push(routeLabel);
      entityTypes.push("route");
      details.push(`${routeLabel}: route removed`);
    }
  );

  // ─── Components ──────────────────────────────────────────────
  diffEntities(
    before.components,
    after.components,
    (c) => c.name,
    (bComp, aComp) => {
      entityNames.push(aComp.name);
      entityTypes.push("component");

      const bProps = new Set(bComp.props.map((p: any) => p.name));
      const aProps = new Set(aComp.props.map((p: any) => p.name));

      for (const p of aComp.props) {
        if (!bProps.has(p.name)) details.push(`${aComp.name}: added prop ${p.name}`);
      }
      for (const p of bComp.props) {
        if (!aProps.has(p.name)) details.push(`${aComp.name}: removed prop ${p.name}`);
      }

      const bFields = new Set(bComp.usedFields.map((f: any) => `${f.model}.${f.field}`));
      const aFields = new Set(aComp.usedFields.map((f: any) => `${f.model}.${f.field}`));

      for (const f of aComp.usedFields) {
        const key = `${f.model}.${f.field}`;
        if (!bFields.has(key)) details.push(`${aComp.name}: now uses ${key}`);
      }
    },
    (newComp) => {
      entityNames.push(newComp.name);
      entityTypes.push("component");
      details.push(`${newComp.name}: new component with ${newComp.props.length} props`);
    },
    (removed) => {
      entityNames.push(removed.name);
      entityTypes.push("component");
      details.push(`${removed.name}: component removed`);
    }
  );

  // ─── Types ───────────────────────────────────────────────────
  diffEntities(
    before.types,
    after.types,
    (t) => t.name,
    (bType, aType) => {
      entityNames.push(aType.name);
      entityTypes.push("type");

      const bFields = new Set(bType.fields.map((f: any) => f.name));
      const aFields = new Set(aType.fields.map((f: any) => f.name));

      for (const f of aType.fields) {
        if (!bFields.has(f.name)) details.push(`${aType.name}: added member ${f.name}`);
      }
      for (const f of bType.fields) {
        if (!aFields.has(f.name)) details.push(`${aType.name}: removed member ${f.name}`);
      }
    },
    (newType) => {
      entityNames.push(newType.name);
      entityTypes.push("type");
      const fieldNames = newType.fields.map((f: any) => f.name).join(", ");
      details.push(`${newType.name}: new ${newType.name.startsWith("I") ? "interface" : "type"} with members: ${fieldNames}`);
    },
    (removed) => {
      entityNames.push(removed.name);
      entityTypes.push("type");
      details.push(`${removed.name}: type removed`);
    }
  );

  // ─── Validations ─────────────────────────────────────────────
  diffEntities(
    before.validations,
    after.validations,
    (v) => v.name,
    (bVal, aVal) => {
      entityNames.push(aVal.name);
      entityTypes.push("validation");

      const bFields = new Set(bVal.fields.map((f: any) => f.name));
      const aFields = new Set(aVal.fields.map((f: any) => f.name));

      for (const f of aVal.fields) {
        if (!bFields.has(f.name)) details.push(`${aVal.name}: added field ${f.name}`);
      }
      for (const f of bVal.fields) {
        if (!aFields.has(f.name)) details.push(`${aVal.name}: removed field ${f.name}`);
      }
    },
    (newVal) => {
      entityNames.push(newVal.name);
      entityTypes.push("validation");
      details.push(`${newVal.name}: new validation schema`);
    },
    (removed) => {
      entityNames.push(removed.name);
      entityTypes.push("validation");
      details.push(`${removed.name}: validation removed`);
    }
  );

  // Deduplicate entity names
  const uniqueNames = [...new Set(entityNames)];
  const uniqueTypes = [...new Set(entityTypes)];

  return {
    entityNames: uniqueNames,
    entityType: uniqueTypes.join(", "),
    details,
  };
}

// ─── Generic diff helper ───────────────────────────────────────────

function diffEntities<T>(
  before: T[],
  after: T[],
  keyFn: (item: T) => string,
  onChanged: (before: T, after: T) => void,
  onAdded: (item: T) => void,
  onRemoved: (item: T) => void,
): void {
  const beforeMap = new Map(before.map((item) => [keyFn(item), item]));
  const afterMap = new Map(after.map((item) => [keyFn(item), item]));

  // Check for added and changed
  for (const [key, aItem] of afterMap) {
    const bItem = beforeMap.get(key);
    if (!bItem) {
      onAdded(aItem);
    } else {
      onChanged(bItem, aItem);
    }
  }

  // Check for removed
  for (const [key, bItem] of beforeMap) {
    if (!afterMap.has(key)) {
      onRemoved(bItem);
    }
  }
}

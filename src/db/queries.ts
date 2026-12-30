/**
 * db/queries.ts
 *
 * Read/write functions for the SQLite database.
 * Each function is a thin wrapper around a prepared statement.
 */

import type { Database } from "./sqlite.js";
import { sharesModelShape } from "../analyzer/type-link.js";

// ─── safeParse: never crash on a bad JSON blob in the DB ──────────
// A single corrupted row (partial write, manual edit) used to take down
// every query that touched it. Now we fall back to a default and log
// once per row. Trust signal > correctness on garbage.

function safeParse<T>(raw: unknown, fallback: T, context?: string): T {
  if (raw == null) return fallback;
  if (typeof raw !== "string") return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch (err: any) {
    if (context) {
      process.stderr.write(`fullstack-guard: malformed JSON in ${context} — ${err?.message || err}\n`);
    }
    return fallback;
  }
}

// ─── Field Types (shared across extractors) ────────────────────────

export interface ModelField {
  name: string;
  type: string;
  required: boolean;
  isArray: boolean;
  enum?: string[];
  ref?: string;          // Mongoose ref to another model
  default?: string;
  auto?: boolean;        // _id, createdAt, updatedAt
}

export interface RouteField {
  name: string;
  type?: string;
  source?: string;       // 'body', 'params', 'query'
  /**
   * The route hands this body field to a sanitizer or schema before using it
   * (`sanitizeLineups(body.lineups)`, `PlanSchema.safeParse(body.plan)`). That
   * is validation at the boundary even with no Zod schema linked to the model.
   */
  validated?: boolean;
}

export interface ComponentProp {
  name: string;
  type?: string;
  required: boolean;
}

// ─── Query Class ───────────────────────────────────────────────────

export class DbQueries {
  private db: Database;

  constructor(db: Database) {
    this.db = db;
  }

  // ─── Models ───────────────────────────────────────────────────

  upsertModel(model: {
    name: string;
    filePath: string;
    lineNumber?: number;
    framework: string;
    fields: ModelField[];
    rawOptions?: Record<string, unknown>;
  }): void {
    const stmt = this.db.prepare(`
      INSERT INTO models (name, file_path, line_number, framework, fields, raw_options, extracted_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(name) DO UPDATE SET
        file_path = excluded.file_path,
        line_number = excluded.line_number,
        framework = excluded.framework,
        fields = excluded.fields,
        raw_options = excluded.raw_options,
        extracted_at = excluded.extracted_at
    `);
    stmt.run(
      model.name,
      model.filePath,
      model.lineNumber ?? null,
      model.framework,
      JSON.stringify(model.fields),
      model.rawOptions ? JSON.stringify(model.rawOptions) : null,
      new Date().toISOString()
    );
  }

  getModel(name: string): {
    name: string;
    filePath: string;
    lineNumber: number | null;
    framework: string;
    fields: ModelField[];
    rawOptions: Record<string, unknown> | null;
  } | undefined {
    const row = this.db.prepare("SELECT * FROM models WHERE name = ?").get(name) as any;
    if (!row) return undefined;
    return {
      name: row.name,
      filePath: row.file_path,
      lineNumber: row.line_number,
      framework: row.framework,
      fields: safeParse<ModelField[]>(row.fields, [], `models.fields name=${row.name}`),
      rawOptions: row.raw_options ? safeParse<Record<string, unknown>>(row.raw_options, {}, `models.raw_options name=${row.name}`) : null,
    };
  }

  getAllModels(): Array<{
    name: string;
    filePath: string;
    framework: string;
    fields: ModelField[];
  }> {
    const rows = this.db.prepare("SELECT name, file_path, framework, fields FROM models").all() as any[];
    return rows.map((row) => ({
      name: row.name,
      filePath: row.file_path,
      framework: row.framework,
      fields: safeParse<ModelField[]>(row.fields, [], `models.fields name=${row.name}`),
    }));
  }

  deleteModelsByFile(filePath: string): void {
    this.db.prepare("DELETE FROM models WHERE file_path = ?").run(filePath);
  }

  // ─── Routes ───────────────────────────────────────────────────

  upsertRoute(route: {
    method: string;
    path: string;
    filePath: string;
    lineNumber?: number;
    framework: string;
    handlerName?: string;
    inputFields: RouteField[];
    outputFields: RouteField[];
    middleware?: string[];
    linkedModel?: string;
  }): void {
    const stmt = this.db.prepare(`
      INSERT INTO routes (method, path, file_path, line_number, framework, handler_name, input_fields, output_fields, middleware, linked_model, extracted_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(method, path, file_path) DO UPDATE SET
        line_number = excluded.line_number,
        framework = excluded.framework,
        handler_name = excluded.handler_name,
        input_fields = excluded.input_fields,
        output_fields = excluded.output_fields,
        middleware = excluded.middleware,
        linked_model = excluded.linked_model,
        extracted_at = excluded.extracted_at
    `);
    stmt.run(
      route.method,
      route.path,
      route.filePath,
      route.lineNumber ?? null,
      route.framework,
      route.handlerName ?? null,
      JSON.stringify(route.inputFields),
      JSON.stringify(route.outputFields),
      JSON.stringify(route.middleware || []),
      route.linkedModel ?? null,
      new Date().toISOString()
    );
  }

  getRoutesByModel(modelName: string): Array<{
    method: string;
    path: string;
    filePath: string;
    inputFields: RouteField[];
    outputFields: RouteField[];
  }> {
    const rows = this.db.prepare(
      "SELECT method, path, file_path, input_fields, output_fields FROM routes WHERE linked_model = ?"
    ).all(modelName) as any[];
    return rows.map((row) => ({
      method: row.method,
      path: row.path,
      filePath: row.file_path,
      inputFields: safeParse<RouteField[]>(row.input_fields, [], `routes.input_fields ${row.method} ${row.path}`),
      outputFields: safeParse<RouteField[]>(row.output_fields, [], `routes.output_fields ${row.method} ${row.path}`),
    }));
  }

  getAllRoutes(): Array<{
    method: string;
    path: string;
    filePath: string;
    framework: string;
    inputFields: RouteField[];
    outputFields: RouteField[];
    linkedModel: string | null;
  }> {
    const rows = this.db.prepare(
      "SELECT method, path, file_path, framework, input_fields, output_fields, linked_model FROM routes"
    ).all() as any[];
    return rows.map((row) => ({
      method: row.method,
      path: row.path,
      filePath: row.file_path,
      framework: row.framework,
      inputFields: safeParse<RouteField[]>(row.input_fields, [], `routes.input_fields ${row.method} ${row.path}`),
      outputFields: safeParse<RouteField[]>(row.output_fields, [], `routes.output_fields ${row.method} ${row.path}`),
      linkedModel: row.linked_model,
    }));
  }

  deleteRoutesByFile(filePath: string): void {
    this.db.prepare("DELETE FROM routes WHERE file_path = ?").run(filePath);
  }

  // ─── Components ───────────────────────────────────────────────

  upsertComponent(component: {
    name: string;
    filePath: string;
    lineNumber?: number;
    framework: string;
    props: ComponentProp[];
    usedProps: string[];
    usedFields: Array<{ model: string; field: string }>;
    stateVariables: string[];
    apiCalls: Array<{ url: string; method?: string }>;
    eventHandlers: Array<{ element: string; event: string; hasHandler: boolean }>;
  }): void {
    const stmt = this.db.prepare(`
      INSERT INTO components (name, file_path, line_number, framework, props, used_props, used_fields, state_variables, api_calls, event_handlers, extracted_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(name, file_path) DO UPDATE SET
        line_number = excluded.line_number,
        framework = excluded.framework,
        props = excluded.props,
        used_props = excluded.used_props,
        used_fields = excluded.used_fields,
        state_variables = excluded.state_variables,
        api_calls = excluded.api_calls,
        event_handlers = excluded.event_handlers,
        extracted_at = excluded.extracted_at
    `);
    stmt.run(
      component.name,
      component.filePath,
      component.lineNumber ?? null,
      component.framework,
      JSON.stringify(component.props),
      JSON.stringify(component.usedProps),
      JSON.stringify(component.usedFields),
      JSON.stringify(component.stateVariables),
      JSON.stringify(component.apiCalls),
      JSON.stringify(component.eventHandlers),
      new Date().toISOString()
    );
  }

  getComponentsByField(modelName: string, fieldName: string): string[] {
    const rows = this.db.prepare("SELECT name, used_fields FROM components").all() as any[];
    const matches: string[] = [];
    for (const row of rows) {
      const fields = safeParse<Array<{ model: string; field: string }>>(
        row.used_fields, [], `components.used_fields name=${row.name}`
      );
      if (fields.some((f) => f.model === modelName && f.field === fieldName)) {
        matches.push(row.name);
      }
    }
    return matches;
  }

  getAllComponents(): Array<{
    name: string;
    filePath: string;
    props: ComponentProp[];
    usedProps: string[];
    usedFields: Array<{ model: string; field: string }>;
    stateVariables: string[];
    apiCalls: Array<{ url: string; method?: string }>;
    eventHandlers: Array<{ element: string; event: string; hasHandler: boolean }>;
  }> {
    const rows = this.db.prepare(
      "SELECT name, file_path, props, used_props, used_fields, state_variables, api_calls, event_handlers FROM components"
    ).all() as any[];
    return rows.map((row) => ({
      name: row.name,
      filePath: row.file_path,
      props: safeParse<ComponentProp[]>(row.props, [], `components.props name=${row.name}`),
      usedProps: safeParse<string[]>(row.used_props, [], `components.used_props name=${row.name}`),
      usedFields: safeParse<Array<{ model: string; field: string }>>(row.used_fields, [], `components.used_fields name=${row.name}`),
      stateVariables: safeParse<string[]>(row.state_variables, [], `components.state_variables name=${row.name}`),
      apiCalls: safeParse<Array<{ url: string; method?: string }>>(row.api_calls, [], `components.api_calls name=${row.name}`),
      eventHandlers: safeParse<Array<{ element: string; event: string; hasHandler: boolean }>>(row.event_handlers, [], `components.event_handlers name=${row.name}`),
    }));
  }

  deleteComponentsByFile(filePath: string): void {
    this.db.prepare("DELETE FROM components WHERE file_path = ?").run(filePath);
  }

  // ─── Types ────────────────────────────────────────────────────

  upsertType(type: {
    name: string;
    filePath: string;
    lineNumber?: number;
    kind: "interface" | "type";
    fields: Array<{ name: string; type: string; optional: boolean }>;
    extendsTypes?: string[];
    linkedModel?: string;
  }): void {
    const stmt = this.db.prepare(`
      INSERT INTO types (name, file_path, line_number, kind, fields, extends_types, linked_model, extracted_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(name, file_path) DO UPDATE SET
        line_number = excluded.line_number,
        kind = excluded.kind,
        fields = excluded.fields,
        extends_types = excluded.extends_types,
        linked_model = excluded.linked_model,
        extracted_at = excluded.extracted_at
    `);
    stmt.run(
      type.name,
      type.filePath,
      type.lineNumber ?? null,
      type.kind,
      JSON.stringify(type.fields),
      JSON.stringify(type.extendsTypes || []),
      type.linkedModel ?? null,
      new Date().toISOString()
    );
  }

  getTypesByModel(modelName: string): Array<{
    name: string;
    filePath: string;
    kind: string;
    fields: Array<{ name: string; type: string; optional: boolean }>;
  }> {
    const rows = this.db.prepare(
      "SELECT name, file_path, kind, fields FROM types WHERE linked_model = ?"
    ).all(modelName) as any[];
    const modelFields = (this.getModel(modelName)?.fields ?? []).map((f) => f.name);
    return rows
      .map((row) => ({
        name: row.name,
        filePath: row.file_path,
        kind: row.kind,
        fields: safeParse<Array<{ name: string; type: string; optional: boolean }>>(
          row.fields, [], `types.fields name=${row.name}`
        ),
      }))
      .filter((t) => sharesModelShape(t.fields.map((f) => f.name), modelFields));
  }

  /**
   * Types with this exact name, linked to a model or not. Apps often keep a
   * client/domain type (`Order` in app/types) beside the server model's
   * `IOrder`; only the latter gets linked, so a new field never reached the
   * client type in impact_of_change's must-update list.
   */
  getTypesByName(typeName: string): Array<{ name: string; filePath: string; fields: Array<{ name: string; type: string; optional: boolean }> }> {
    const rows = this.db.prepare("SELECT name, file_path, fields FROM types WHERE name = ?").all(typeName) as any[];
    return rows.map((row) => ({
      name: row.name,
      filePath: row.file_path,
      fields: safeParse<Array<{ name: string; type: string; optional: boolean }>>(row.fields, [], `types.fields name=${row.name}`),
    }));
  }

  deleteTypesByFile(filePath: string): void {
    this.db.prepare("DELETE FROM types WHERE file_path = ?").run(filePath);
  }

  // ─── Validations ──────────────────────────────────────────────

  upsertValidation(validation: {
    name: string;
    filePath: string;
    lineNumber?: number;
    framework: string;
    fields: Array<{ name: string; type: string; required: boolean }>;
    linkedModel?: string;
  }): void {
    const stmt = this.db.prepare(`
      INSERT INTO validations (name, file_path, line_number, framework, fields, linked_model, extracted_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(name, file_path) DO UPDATE SET
        line_number = excluded.line_number,
        framework = excluded.framework,
        fields = excluded.fields,
        linked_model = excluded.linked_model,
        extracted_at = excluded.extracted_at
    `);
    stmt.run(
      validation.name,
      validation.filePath,
      validation.lineNumber ?? null,
      validation.framework,
      JSON.stringify(validation.fields),
      validation.linkedModel ?? null,
      new Date().toISOString()
    );
  }

  deleteValidationsByFile(filePath: string): void {
    this.db.prepare("DELETE FROM validations WHERE file_path = ?").run(filePath);
  }

  // ─── Relationships ────────────────────────────────────────────

  upsertRelationship(rel: {
    sourceType: string;
    sourceName: string;
    targetType: string;
    targetName: string;
    relationship: string;
    filePath: string;
    lineNumber?: number;
  }): void {
    const stmt = this.db.prepare(`
      INSERT INTO relationships (source_type, source_name, target_type, target_name, relationship, file_path, line_number, extracted_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(source_type, source_name, target_type, target_name, relationship) DO UPDATE SET
        file_path = excluded.file_path,
        line_number = excluded.line_number,
        extracted_at = excluded.extracted_at
    `);
    stmt.run(
      rel.sourceType,
      rel.sourceName,
      rel.targetType,
      rel.targetName,
      rel.relationship,
      rel.filePath,
      rel.lineNumber ?? null,
      new Date().toISOString()
    );
  }

  deleteRelationshipsByFile(filePath: string): void {
    this.db.prepare("DELETE FROM relationships WHERE file_path = ?").run(filePath);
  }

  // ─── Contract Status ──────────────────────────────────────────

  upsertContractStatus(status: {
    modelName: string;
    fieldName: string;
    inSchema: boolean;
    inValidation: boolean;
    inTypeInterface: boolean;
    inPostRoute: boolean;
    inGetRoute: boolean;
    inComponents: string[];
    gapDetails?: string;
  }): void {
    const hasGap = !status.inSchema || !status.inTypeInterface ||
      (!status.inGetRoute && !status.inPostRoute);

    const stmt = this.db.prepare(`
      INSERT INTO contract_status (model_name, field_name, in_schema, in_validation, in_type_interface, in_post_route, in_get_route, in_components, has_gap, gap_details, computed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(model_name, field_name) DO UPDATE SET
        in_schema = excluded.in_schema,
        in_validation = excluded.in_validation,
        in_type_interface = excluded.in_type_interface,
        in_post_route = excluded.in_post_route,
        in_get_route = excluded.in_get_route,
        in_components = excluded.in_components,
        has_gap = excluded.has_gap,
        gap_details = excluded.gap_details,
        computed_at = excluded.computed_at
    `);
    stmt.run(
      status.modelName,
      status.fieldName,
      status.inSchema ? 1 : 0,
      status.inValidation ? 1 : 0,
      status.inTypeInterface ? 1 : 0,
      status.inPostRoute ? 1 : 0,
      status.inGetRoute ? 1 : 0,
      JSON.stringify(status.inComponents),
      hasGap ? 1 : 0,
      status.gapDetails ?? null,
      new Date().toISOString()
    );
  }

  getContractGaps(modelName?: string): Array<{
    modelName: string;
    fieldName: string;
    inSchema: boolean;
    inValidation: boolean;
    inTypeInterface: boolean;
    inPostRoute: boolean;
    inGetRoute: boolean;
    inComponents: string[];
    gapDetails: string | null;
  }> {
    const sql = modelName
      ? "SELECT * FROM contract_status WHERE model_name = ? AND has_gap = 1"
      : "SELECT * FROM contract_status WHERE has_gap = 1";
    const rows = (modelName
      ? this.db.prepare(sql).all(modelName)
      : this.db.prepare(sql).all()) as any[];

    return rows.map((row) => ({
      modelName: row.model_name,
      fieldName: row.field_name,
      inSchema: !!row.in_schema,
      inValidation: !!row.in_validation,
      inTypeInterface: !!row.in_type_interface,
      inPostRoute: !!row.in_post_route,
      inGetRoute: !!row.in_get_route,
      inComponents: safeParse<string[]>(row.in_components, [], `contract_status.in_components ${row.model_name}.${row.field_name}`),
      gapDetails: row.gap_details,
    }));
  }

  getFullContractStatus(modelName: string): Array<{
    fieldName: string;
    inSchema: boolean;
    inValidation: boolean;
    inTypeInterface: boolean;
    inPostRoute: boolean;
    inGetRoute: boolean;
    inComponents: string[];
    hasGap: boolean;
  }> {
    const rows = this.db.prepare(
      "SELECT * FROM contract_status WHERE model_name = ?"
    ).all(modelName) as any[];
    return rows.map((row) => ({
      fieldName: row.field_name,
      inSchema: !!row.in_schema,
      inValidation: !!row.in_validation,
      inTypeInterface: !!row.in_type_interface,
      inPostRoute: !!row.in_post_route,
      inGetRoute: !!row.in_get_route,
      inComponents: safeParse<string[]>(row.in_components, [], `contract_status.in_components ${row.model_name}.${row.field_name}`),
      hasGap: !!row.has_gap,
    }));
  }

  clearContractStatus(modelName: string): void {
    this.db.prepare("DELETE FROM contract_status WHERE model_name = ?").run(modelName);
  }

  // ─── Sessions & Change Log ────────────────────────────────────

  createSession(id: string): void {
    const now = new Date().toISOString();
    this.db.prepare(
      "INSERT OR IGNORE INTO sessions (id, started_at, last_activity, status) VALUES (?, ?, ?, 'active')"
    ).run(id, now, now);
  }

  updateSessionActivity(sessionId: string, taskDescription?: string): void {
    const now = new Date().toISOString();
    if (taskDescription) {
      this.db.prepare(
        "UPDATE sessions SET last_activity = ?, task_description = ? WHERE id = ?"
      ).run(now, taskDescription, sessionId);
    } else {
      this.db.prepare(
        "UPDATE sessions SET last_activity = ? WHERE id = ?"
      ).run(now, sessionId);
    }
  }

  getActiveSession(): { id: string; startedAt: string; lastActivity: string; taskDescription: string | null } | undefined {
    const row = this.db.prepare(
      "SELECT * FROM sessions WHERE status = 'active' ORDER BY last_activity DESC LIMIT 1"
    ).get() as any;
    if (!row) return undefined;
    return {
      id: row.id,
      startedAt: row.started_at,
      lastActivity: row.last_activity,
      taskDescription: row.task_description,
    };
  }

  logChange(entry: {
    sessionId: string;
    filePath: string;
    changeType: "created" | "modified" | "deleted";
    entityType?: string;
    entityName?: string;
    details?: Record<string, unknown>;
  }): void {
    this.db.prepare(`
      INSERT INTO change_log (session_id, timestamp, file_path, change_type, entity_type, entity_name, details)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      entry.sessionId,
      new Date().toISOString(),
      entry.filePath,
      entry.changeType,
      entry.entityType ?? null,
      entry.entityName ?? null,
      entry.details ? JSON.stringify(entry.details) : null
    );
  }

  getSessionChanges(sessionId: string): Array<{
    timestamp: string;
    filePath: string;
    changeType: string;
    entityType: string | null;
    entityName: string | null;
    details: Record<string, unknown> | null;
  }> {
    const rows = this.db.prepare(
      "SELECT * FROM change_log WHERE session_id = ? ORDER BY timestamp ASC"
    ).all(sessionId) as any[];
    return rows.map((row) => ({
      timestamp: row.timestamp,
      filePath: row.file_path,
      changeType: row.change_type,
      entityType: row.entity_type,
      entityName: row.entity_name,
      details: row.details ? safeParse<Record<string, unknown>>(row.details, {}, `change_log.details id=${row.id}`) : null,
    }));
  }

  getRecentChanges(limit = 20): Array<{
    timestamp: string;
    filePath: string;
    changeType: string;
    entityType: string | null;
    entityName: string | null;
  }> {
    const rows = this.db.prepare(
      "SELECT timestamp, file_path, change_type, entity_type, entity_name FROM change_log ORDER BY timestamp DESC LIMIT ?"
    ).all(limit) as any[];
    return rows.map((row) => ({
      timestamp: row.timestamp,
      filePath: row.file_path,
      changeType: row.change_type,
      entityType: row.entity_type,
      entityName: row.entity_name,
    }));
  }

  // ─── Search helpers ───────────────────────────────────────────

  searchByKeyword(keyword: string): {
    models: Array<{ name: string; filePath: string }>;
    routes: Array<{ method: string; path: string; filePath: string }>;
    components: Array<{ name: string; filePath: string }>;
    types: Array<{ name: string; filePath: string }>;
  } {
    const kw = `%${keyword.toLowerCase()}%`;

    const models = this.db.prepare(
      "SELECT name, file_path FROM models WHERE LOWER(name) LIKE ?"
    ).all(kw) as any[];

    const routes = this.db.prepare(
      "SELECT method, path, file_path FROM routes WHERE LOWER(path) LIKE ?"
    ).all(kw) as any[];

    const components = this.db.prepare(
      "SELECT name, file_path FROM components WHERE LOWER(name) LIKE ?"
    ).all(kw) as any[];

    const types = this.db.prepare(
      "SELECT name, file_path FROM types WHERE LOWER(name) LIKE ?"
    ).all(kw) as any[];

    return {
      models: models.map((r) => ({ name: r.name, filePath: r.file_path })),
      routes: routes.map((r) => ({ method: r.method, path: r.path, filePath: r.file_path })),
      components: components.map((r) => ({ name: r.name, filePath: r.file_path })),
      types: types.map((r) => ({ name: r.name, filePath: r.file_path })),
    };
  }

  // ─── File Index (freshness signal) ────────────────────────────
  // Tracks the content hash and last-indexed time for each source file.
  // Lets verify_integrity detect when the DB has drifted from disk.

  recordFileIndex(
    filePath: string,
    contentHash: string,
    entityCount: number,
    status: "ok" | "extraction_failed" = "ok",
    stamp: { mtimeMs?: number; size?: number; deps?: string[] } = {}
  ): void {
    this.db.prepare(`
      INSERT INTO file_index (file_path, content_hash, indexed_at, entity_count, status, mtime_ms, size, deps)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(file_path) DO UPDATE SET
        content_hash = excluded.content_hash,
        indexed_at = excluded.indexed_at,
        entity_count = excluded.entity_count,
        status = excluded.status,
        mtime_ms = excluded.mtime_ms,
        size = excluded.size,
        deps = excluded.deps
    `).run(
      filePath, contentHash, new Date().toISOString(), entityCount, status,
      stamp.mtimeMs ?? null, stamp.size ?? null, stamp.deps?.length ? JSON.stringify(stamp.deps) : null
    );
  }

  /** What is known about every indexed file: enough to tell which ones changed without reading them. */
  getFileStamps(): Map<string, { hash: string; mtimeMs: number | null; size: number | null; ok: boolean; deps: string[] }> {
    const rows = this.db.prepare("SELECT file_path, content_hash, status, mtime_ms, size, deps FROM file_index").all() as any[];
    return new Map(rows.map((r) => [r.file_path as string, {
      hash: r.content_hash, mtimeMs: r.mtime_ms, size: r.size, ok: r.status === "ok",
      deps: r.deps ? safeParse<string[]>(r.deps, [], `file_index.deps ${r.file_path}`) : [],
    }]));
  }

  /** Same content, new date (a checkout, a touch): remember the date so it isn't read again. */
  touchFileStamp(filePath: string, mtimeMs: number, size: number): void {
    this.db.prepare("UPDATE file_index SET mtime_ms = ?, size = ? WHERE file_path = ?").run(mtimeMs, size, filePath);
  }

  getValidationsByModel(modelName: string): Array<{ name: string; filePath: string; fields: Array<{ name: string }> }> {
    const rows = this.db.prepare("SELECT name, file_path, fields FROM validations WHERE linked_model = ?").all(modelName) as any[];
    return rows.map((r) => ({ name: r.name, filePath: r.file_path, fields: safeParse(r.fields, [], "validations.fields") }));
  }

  /** Read this file again even though its own text is the same: a file it was described through changed. */
  forgetFileStamp(filePath: string): void {
    this.db.prepare("UPDATE file_index SET content_hash = '', mtime_ms = NULL WHERE file_path = ?").run(filePath);
  }

  /** Everything known about a file that no longer exists. */
  deleteFile(filePath: string): void {
    this.transaction(() => {
      for (const table of ["models", "routes", "components", "types", "validations", "relationships", "file_index"]) {
        this.db.prepare(`DELETE FROM ${table} WHERE file_path = ?`).run(filePath);
      }
    });
  }

  /** Files whose description was partly read from this one (props typed in another file). */
  getDependents(filePath: string): string[] {
    const rows = this.db.prepare("SELECT file_path, deps FROM file_index WHERE deps LIKE ?").all(`%${JSON.stringify(filePath)}%`) as any[];
    return rows.map((r) => r.file_path);
  }

  /**
   * One process at a time does a piece of indexing. With several sessions open on
   * a project, each has a server watching the same files. True when this process
   * now holds the claim; a claim whose process is gone, or that is old, is taken over.
   */
  claim(key: string, value: string, maxAgeMs: number, alive: (pid: number) => boolean): boolean {
    return this.db.transaction(() => {
      const row = this.db.prepare("SELECT value, pid, at FROM claims WHERE key = ?").get(key) as any;
      if (row && row.value === value && row.pid !== process.pid && Date.now() - row.at < maxAgeMs && alive(row.pid)) return false;
      this.db.prepare(
        "INSERT INTO claims (key, value, pid, at) VALUES (?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, pid = excluded.pid, at = excluded.at"
      ).run(key, value, process.pid, Date.now());
      return true;
    });
  }

  releaseClaim(key: string): void {
    this.db.prepare("DELETE FROM claims WHERE key = ? AND pid = ?").run(key, process.pid);
  }

  /** The latest log entry for a file, from any session, if it is recent. */
  getLatestChange(filePath: string, sinceMs: number): { entityType: string | null; entityName: string | null; details: Record<string, unknown> | null } | undefined {
    const row = this.db.prepare(
      "SELECT entity_type, entity_name, details FROM change_log WHERE file_path = ? AND timestamp > ? ORDER BY id DESC LIMIT 1"
    ).get(filePath, new Date(Date.now() - sinceMs).toISOString()) as any;
    if (!row) return undefined;
    return { entityType: row.entity_type, entityName: row.entity_name, details: row.details ? safeParse(row.details, null, "change_log.details") : null };
  }

  getFileIndex(filePath: string): { contentHash: string; indexedAt: string; entityCount: number; status: string } | undefined {
    const row = this.db.prepare("SELECT * FROM file_index WHERE file_path = ?").get(filePath) as any;
    if (!row) return undefined;
    return {
      contentHash: row.content_hash,
      indexedAt: row.indexed_at,
      entityCount: row.entity_count,
      status: row.status,
    };
  }

  getAllFileIndex(): Array<{ filePath: string; contentHash: string; indexedAt: string; entityCount: number; status: string }> {
    const rows = this.db.prepare("SELECT * FROM file_index").all() as any[];
    return rows.map((row) => ({
      filePath: row.file_path,
      contentHash: row.content_hash,
      indexedAt: row.indexed_at,
      entityCount: row.entity_count,
      status: row.status,
    }));
  }

  deleteFileIndex(filePath: string): void {
    this.db.prepare("DELETE FROM file_index WHERE file_path = ?").run(filePath);
  }

  /**
   * Drop every indexed entity whose file is no longer on disk.
   *
   * The watcher only reports deletions while the server is running. A file
   * removed between sessions (git stash, branch switch, rm) kept its models,
   * components and routes in the index forever, so tools answered with
   * components that no longer exist (a stashed Production Hub showed up as
   * live consumers of Recipe.batchUnit). Called after the startup scan with
   * the set of files that scan actually found.
   */
  purgeFilesNotIn(livePaths: Set<string>): string[] {
    const tables = ["models", "routes", "components", "types", "validations", "relationships", "file_index"];
    const stale = new Set<string>();
    for (const table of tables) {
      const rows = this.db.prepare(`SELECT DISTINCT file_path FROM ${table}`).all() as Array<{ file_path: string }>;
      for (const row of rows) {
        if (!livePaths.has(row.file_path)) stale.add(row.file_path);
      }
    }
    if (stale.size === 0) return [];
    this.transaction(() => {
      for (const filePath of stale) {
        for (const table of tables) {
          this.db.prepare(`DELETE FROM ${table} WHERE file_path = ?`).run(filePath);
        }
      }
    });
    return Array.from(stale);
  }

  // ─── Transaction wrapper ──────────────────────────────────────
  // Wrap a unit of work so a failure mid-way rolls back instead of leaving
  // the DB in a partial state (e.g., delete succeeded but upsert threw).
  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn);
  }
}

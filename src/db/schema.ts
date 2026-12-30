/**
 * db/schema.ts
 *
 * SQLite database schema and initialization.
 * Stores extracted facts about models, routes, components, validations,
 * relationships, contract gaps, change log, and session state.
 */

import { Database } from "./sqlite.js";
import * as path from "path";
import * as fs from "fs";

export interface DbConfig {
  /** Project root directory */
  projectRoot: string;
  /** Where the index is kept. Default: $FSG_DATA_DIR, else .fullstack-guard in the project. */
  dataDir?: string;
}

export function initDatabase(config: DbConfig): Database {
  const dataDir = config.dataDir || process.env.FSG_DATA_DIR || path.join(config.projectRoot, ".fullstack-guard");

  // Create data directory if it doesn't exist
  if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true });
  }

  // Sessions that start at the same moment all try to create it. busy_timeout
  // doesn't cover the switch to WAL, so the losers try again.
  const dbPath = path.join(dataDir, "data.db");
  for (const giveUp = Date.now() + 10_000; ; ) {
    let db: Database | undefined;
    try {
      db = new Database(dbPath);
      return prepare(db);
    } catch (err: any) {
      try { db?.close(); } catch { /* it never opened */ }
      if (!/locked|busy/i.test(String(err?.message)) || Date.now() > giveUp) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 + Math.random() * 80);
    }
  }
}

function prepare(db: Database): Database {
  // Enable WAL mode for better concurrent read/write performance
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");

  // The index is only a copy of what the source says, so when its layout or the
  // way it is extracted changes, it is thrown away and read again. The change log
  // and the sessions are history, and stay.
  db.transaction(() => {
    const version = db.pragma("user_version");
    if (version !== INDEX_VERSION) {
      for (const table of DERIVED_TABLES) db.exec(`DROP TABLE IF EXISTS ${table}`);
      db.pragma(`user_version = ${INDEX_VERSION}`);
    }
    db.exec(SCHEMA_SQL);
  });

  return db;
}

/** Raise this whenever a table below or an extractor changes what it stores. */
export const INDEX_VERSION = 2;

const DERIVED_TABLES = ["models", "validations", "routes", "components", "types", "relationships", "contract_status", "file_index", "claims"];

const SCHEMA_SQL = `
  -- ─── Models (Mongoose schemas, Prisma models, etc.) ──────────────
  CREATE TABLE IF NOT EXISTS models (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE,
    file_path TEXT NOT NULL,
    line_number INTEGER,
    framework TEXT NOT NULL DEFAULT 'mongoose',  -- 'mongoose', 'prisma', 'typeorm'
    fields TEXT NOT NULL DEFAULT '[]',           -- JSON array of field objects
    raw_options TEXT,                             -- JSON: timestamps, etc.
    extracted_at TEXT NOT NULL                    -- ISO 8601
  );

  -- ─── Validation Schemas (Zod, Joi, Yup, etc.) ───────────────────
  CREATE TABLE IF NOT EXISTS validations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    file_path TEXT NOT NULL,
    line_number INTEGER,
    framework TEXT NOT NULL DEFAULT 'zod',        -- 'zod', 'joi', 'yup'
    fields TEXT NOT NULL DEFAULT '[]',            -- JSON array of field objects
    linked_model TEXT,                            -- model name this validates
    extracted_at TEXT NOT NULL,
    UNIQUE(name, file_path)
  );

  -- ─── API Routes ──────────────────────────────────────────────────
  CREATE TABLE IF NOT EXISTS routes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    method TEXT NOT NULL,                         -- 'GET', 'POST', 'PUT', 'PATCH', 'DELETE'
    path TEXT NOT NULL,                           -- '/api/orders', '/api/orders/:id'
    file_path TEXT NOT NULL,
    line_number INTEGER,
    framework TEXT NOT NULL DEFAULT 'express',    -- 'express', 'nextjs', 'fastify'
    handler_name TEXT,                            -- function name if named
    input_fields TEXT NOT NULL DEFAULT '[]',      -- JSON: fields read from req.body
    output_fields TEXT NOT NULL DEFAULT '[]',     -- JSON: fields in response
    middleware TEXT NOT NULL DEFAULT '[]',        -- JSON: middleware/validation applied
    linked_model TEXT,                            -- model name this route uses
    extracted_at TEXT NOT NULL,
    UNIQUE(method, path, file_path)
  );

  -- ─── React/Vue/Svelte Components ────────────────────────────────
  CREATE TABLE IF NOT EXISTS components (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    file_path TEXT NOT NULL,
    line_number INTEGER,
    framework TEXT NOT NULL DEFAULT 'react',      -- 'react', 'vue', 'svelte'
    props TEXT NOT NULL DEFAULT '[]',             -- JSON: prop names and types
    used_props TEXT NOT NULL DEFAULT '[]',        -- JSON: prop names actually referenced in body
    used_fields TEXT NOT NULL DEFAULT '[]',       -- JSON: model fields accessed in body
    state_variables TEXT NOT NULL DEFAULT '[]',   -- JSON: useState/state declarations
    api_calls TEXT NOT NULL DEFAULT '[]',         -- JSON: fetch/axios calls found
    event_handlers TEXT NOT NULL DEFAULT '[]',    -- JSON: onClick, onSubmit, etc.
    extracted_at TEXT NOT NULL,
    UNIQUE(name, file_path)
  );

  -- ─── TypeScript Interfaces and Type Aliases ──────────────────────
  CREATE TABLE IF NOT EXISTS types (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    file_path TEXT NOT NULL,
    line_number INTEGER,
    kind TEXT NOT NULL DEFAULT 'interface',       -- 'interface', 'type'
    fields TEXT NOT NULL DEFAULT '[]',            -- JSON: member names and types
    extends_types TEXT NOT NULL DEFAULT '[]',     -- JSON: extended interfaces
    linked_model TEXT,                            -- model name by convention
    extracted_at TEXT NOT NULL,
    UNIQUE(name, file_path)
  );

  -- ─── Relationships Between Entities ──────────────────────────────
  CREATE TABLE IF NOT EXISTS relationships (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    source_type TEXT NOT NULL,                    -- 'route', 'component', 'validation', 'type'
    source_name TEXT NOT NULL,
    target_type TEXT NOT NULL,                    -- 'model', 'route', 'type', 'validation'
    target_name TEXT NOT NULL,
    relationship TEXT NOT NULL,                   -- 'queries', 'calls', 'validates', 'implements'
    file_path TEXT NOT NULL,
    line_number INTEGER,
    extracted_at TEXT NOT NULL,
    UNIQUE(source_type, source_name, target_type, target_name, relationship)
  );

  -- ─── Contract Status (computed gaps) ─────────────────────────────
  CREATE TABLE IF NOT EXISTS contract_status (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    model_name TEXT NOT NULL,
    field_name TEXT NOT NULL,
    in_schema INTEGER NOT NULL DEFAULT 0,        -- boolean
    in_validation INTEGER NOT NULL DEFAULT 0,
    in_type_interface INTEGER NOT NULL DEFAULT 0,
    in_post_route INTEGER NOT NULL DEFAULT 0,
    in_get_route INTEGER NOT NULL DEFAULT 0,
    in_components TEXT NOT NULL DEFAULT '[]',     -- JSON: list of component names
    has_gap INTEGER NOT NULL DEFAULT 0,          -- boolean: any layer missing?
    gap_details TEXT,                             -- human-readable gap description
    computed_at TEXT NOT NULL,
    UNIQUE(model_name, field_name)
  );

  -- ─── Change Log (session continuity) ─────────────────────────────
  CREATE TABLE IF NOT EXISTS change_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    timestamp TEXT NOT NULL,                      -- ISO 8601
    file_path TEXT NOT NULL,
    change_type TEXT NOT NULL,                   -- 'created', 'modified', 'deleted'
    entity_type TEXT,                             -- 'model', 'route', 'component', 'type', 'validation'
    entity_name TEXT,                             -- 'Order', 'GET /api/orders', etc.
    details TEXT,                                 -- JSON: what specifically changed
    FOREIGN KEY (session_id) REFERENCES sessions(id)
  );

  -- ─── Sessions ────────────────────────────────────────────────────
  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    started_at TEXT NOT NULL,
    last_activity TEXT NOT NULL,
    task_description TEXT,
    status TEXT NOT NULL DEFAULT 'active'         -- 'active', 'completed'
  );

  -- ─── File Index (freshness / drift detection) ────────────────────
  -- One row per source file we've indexed. The content_hash lets a
  -- verify_integrity tool re-read the file from disk and detect drift
  -- (DB out of sync with reality, indexer crashed, watcher missed an event).
  CREATE TABLE IF NOT EXISTS file_index (
    file_path TEXT PRIMARY KEY,
    content_hash TEXT NOT NULL,
    indexed_at TEXT NOT NULL,
    entity_count INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'ok',            -- 'ok' | 'extraction_failed'
    mtime_ms REAL,                                -- with size: unchanged files are never read again
    size INTEGER,
    deps TEXT                                     -- JSON: files whose types this one's props came from
  );

  -- ─── Claims (one process indexes, the other sessions' servers wait) ──
  CREATE TABLE IF NOT EXISTS claims (
    key TEXT PRIMARY KEY,                         -- a file path, or '*' for a catch-up run
    value TEXT NOT NULL,                          -- the content hash being indexed
    pid INTEGER NOT NULL,
    at INTEGER NOT NULL
  );

  -- ─── Indexes for fast lookups ────────────────────────────────────
  CREATE INDEX IF NOT EXISTS idx_change_log_session ON change_log(session_id);
  CREATE INDEX IF NOT EXISTS idx_change_log_timestamp ON change_log(timestamp);
  CREATE INDEX IF NOT EXISTS idx_change_log_file ON change_log(file_path);
  CREATE INDEX IF NOT EXISTS idx_components_file ON components(file_path);
  CREATE INDEX IF NOT EXISTS idx_contract_status_model ON contract_status(model_name);
  CREATE INDEX IF NOT EXISTS idx_contract_status_gap ON contract_status(has_gap) WHERE has_gap = 1;
  CREATE INDEX IF NOT EXISTS idx_routes_model ON routes(linked_model);
  CREATE INDEX IF NOT EXISTS idx_relationships_source ON relationships(source_type, source_name);
  CREATE INDEX IF NOT EXISTS idx_relationships_target ON relationships(target_type, target_name);
`;

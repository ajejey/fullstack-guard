/**
 * db/sqlite.ts
 *
 * SQLite through Node's own `node:sqlite`, so installing fullstack-guard
 * compiles and downloads nothing. A thin layer adds the three things the rest
 * of the code relies on: pragmas, nested transactions, and `undefined` saved
 * as NULL.
 */

type Value = null | number | bigint | string | Uint8Array;
type Row = Record<string, any>;

export interface Statement {
  run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
  get(...params: unknown[]): any;
  all(...params: unknown[]): any[];
}

/** Older Node versions print an "experimental" warning for node:sqlite: noise in every hook's output. */
function loadSqlite(): typeof import("node:sqlite") {
  const emit = process.emitWarning;
  process.emitWarning = ((warning: string | Error, ...rest: any[]) => {
    if (!/sqlite/i.test(String(warning))) (emit as (...args: any[]) => void).call(process, warning, ...rest);
  }) as typeof process.emitWarning;
  try {
    const found = process.getBuiltinModule?.("node:sqlite");
    if (!found) throw new Error("fullstack-guard needs Node.js 22.13 or newer (this is " + process.version + ").");
    return found;
  } finally {
    // The warning is emitted on the next tick on some versions.
    setImmediate(() => { process.emitWarning = emit; }).unref();
  }
}

const bindable = (v: unknown): any => {
  if (v === undefined) return null;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (v && typeof v === "object" && !(v instanceof Uint8Array)) {
    const out: Record<string, Value> = {};
    for (const [k, x] of Object.entries(v)) out[k] = bindable(x);
    return out;
  }
  return v;
};

export class Database {
  private readonly db: import("node:sqlite").DatabaseSync;
  private depth = 0;

  constructor(file: string, options: { readonly?: boolean } = {}) {
    const { DatabaseSync } = loadSqlite();
    this.db = new DatabaseSync(file, { readOnly: options.readonly ?? false });
    // Several sessions can have the same project open: wait for each other instead of failing.
    this.db.exec("PRAGMA busy_timeout = 5000");
  }

  prepare(sql: string): Statement {
    const s = this.db.prepare(sql);
    return {
      run: (...p) => s.run(...p.map(bindable)),
      get: (...p) => s.get(...p.map(bindable)),
      all: (...p) => s.all(...p.map(bindable)) as Row[],
    };
  }

  exec(sql: string): void {
    this.db.exec(sql);
  }

  /** The value a pragma has, or the one it was just set to. */
  pragma(text: string): unknown {
    const row = this.db.prepare(`PRAGMA ${text}`).get() as Row | undefined;
    return row ? Object.values(row)[0] : undefined;
  }

  /** All of it or none of it. One inside another becomes part of the outer one. */
  transaction<T>(work: () => T): T {
    const outermost = this.depth === 0;
    const name = `fsg_${this.depth}`;
    this.db.exec(outermost ? "BEGIN IMMEDIATE" : `SAVEPOINT ${name}`);
    this.depth++;
    try {
      const result = work();
      this.db.exec(outermost ? "COMMIT" : `RELEASE ${name}`);
      return result;
    } catch (err) {
      try { this.db.exec(outermost ? "ROLLBACK" : `ROLLBACK TO ${name}; RELEASE ${name}`); } catch { /* already undone */ }
      throw err;
    } finally {
      this.depth--;
    }
  }

  close(): void {
    this.db.close();
  }
}

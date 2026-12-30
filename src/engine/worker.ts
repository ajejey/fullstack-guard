/**
 * engine/worker.ts
 *
 * The helper process: everything that needs a parser happens here. The server
 * starts it when there is something to read and lets it go after a few idle
 * minutes, and the operating system takes all of its memory back.
 */

import type { Database } from "../db/sqlite.js";
import type { Explorer } from "../graph/explore.js";
import type { Symbols } from "../graph/symbols.js";
import type { DbQueries } from "../db/queries.js";

export type EngineRequest =
  | { op: "index"; files: string[]; describe?: boolean }
  | { op: "explore"; question: string; maxChars?: number }
  | { op: "fieldReads"; model: string; field: string; max?: number }
  | { op: "findSymbol"; query: string; max: number }
  | { op: "references"; name: string }
  | { op: "map"; folder?: string };

export type EngineMessage =
  | { id: number; ok: true; result: unknown }
  | { id: number; ok: false; error: string }
  | { id: number; progress: { done: number; total: number } };

const projectRoot = process.env.PROJECT_ROOT ?? process.cwd();
let opened: Promise<{ db: Database; queries: DbQueries }> | null = null;
let explorer: Promise<{ explorer: Explorer; symbols: Symbols }> | null = null;

function open() {
  opened ??= (async () => {
    const { initDatabase } = await import("../db/schema.js");
    const { DbQueries } = await import("../db/queries.js");
    const db = initDatabase({ projectRoot });
    return { db, queries: new DbQueries(db) };
  })();
  return opened;
}

function exploring() {
  explorer ??= (async () => {
    const { queries } = await open();
    const { CodeGraph } = await import("../graph/code-graph.js");
    const { FieldTracer } = await import("../graph/field-reads.js");
    const { Explorer } = await import("../graph/explore.js");
    const graph = new CodeGraph(projectRoot);
    const { Symbols } = await import("../graph/symbols.js");
    return { explorer: new Explorer(graph, queries, new FieldTracer(graph, (n) => queries.getModel(n))), symbols: new Symbols(graph) };
  })();
  return explorer;
}

async function run(id: number, req: EngineRequest): Promise<unknown> {
  switch (req.op) {
    case "index": {
      const { queries } = await open();
      const { indexFiles } = await import("./index-files.js");
      const { checkAllContracts } = await import("../analyzer/contract-checker.js");
      const report = await indexFiles(projectRoot, queries, req.files, {
        describe: req.describe,
        onProgress: (done, total) => process.send?.({ id, progress: { done, total } } satisfies EngineMessage),
      });
      if (report.indexed.length > 0) checkAllContracts(queries); // the hooks read the gaps from the database
      return report;
    }
    case "explore":
      return (await exploring()).explorer.answer(req.question, req.maxChars);
    case "fieldReads":
      return (await exploring()).explorer.usesOf(req.model, req.field, req.max);
    case "findSymbol":
      return (await exploring()).symbols.find(req.query, req.max);
    case "references":
      return (await exploring()).symbols.references(req.name);
    case "map":
      return (await exploring()).symbols.map(req.folder);
  }
}

process.on("message", (msg: { id: number; req: EngineRequest }) => {
  run(msg.id, msg.req).then(
    (result) => process.send?.({ id: msg.id, ok: true, result } satisfies EngineMessage),
    (err) => process.send?.({ id: msg.id, ok: false, error: String(err?.message ?? err) } satisfies EngineMessage)
  );
});
// The server went away: so does this.
process.on("disconnect", () => process.exit(0));

#!/usr/bin/env node

/**
 * fullstack-guard
 *
 * An MCP server that gives AI coding tools deep codebase intelligence:
 * - Type-aware symbol lookup (via tsserver)
 * - Data contract tracing across models, routes, types, and components (via ts-morph)
 * - JSX implementation verification
 * - Session continuity across context compaction
 *
 * Four engines work together:
 * - tsserver: type-level intelligence (hover info, references, diagnostics)
 * - ts-morph: structural analysis (parse schemas, route handlers, component bodies)
 * - SQLite: persistent storage (models, routes, contracts, session state, change log)
 * - chokidar: file watcher (keeps everything current in real-time)
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import * as path from "path";
import * as fs from "fs";
import * as crypto from "crypto";

import { TsServerClient } from "./tsserver/client.js";
import { MorphProject } from "./morph/project.js";
import { initDatabase } from "./db/schema.js";
import { DbQueries } from "./db/queries.js";
import { FileWatcher } from "./watcher/file-watcher.js";
import { registerTsServerTools } from "./tsserver/tools.js";
import { registerFullstackTools } from "./tools/fullstack-tools.js";
import { indexFile, indexAllFiles } from "./morph/indexer.js";
import { snapshotFile, diffSnapshots } from "./watcher/change-log.js";
import { runInit } from "./init/setup.js";

// ─── Handle CLI commands (init) before starting MCP server ──────

if (process.argv.includes("init")) {
  const projectRoot = process.env.PROJECT_ROOT || process.cwd();
  runInit({ projectRoot });
  process.exit(0);
}

// ─── Determine project root ─────────────────────────────────────

function findProjectRoot(): string {
  if (process.env.PROJECT_ROOT) {
    return path.resolve(process.env.PROJECT_ROOT);
  }

  let dir = process.cwd();
  while (dir !== path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, "tsconfig.json"))) return dir;
    if (fs.existsSync(path.join(dir, "package.json"))) return dir;
    dir = path.dirname(dir);
  }

  return process.cwd();
}

// ─── Main ────────────────────────────────────────────────────────

async function main() {
  const projectRoot = findProjectRoot();
  const sessionId = crypto.randomUUID();

  process.stderr.write(`fullstack-guard: Starting for ${projectRoot}\n`);

  // ─── Initialize engines with cheap constructors ──────────────
  // NOTE: The expensive work (tsserver.start, watcher scan, full index)
  // is deferred to a background task AFTER the MCP transport connects.
  // On large projects (800+ files) that work takes 60–90s; if it ran
  // before server.connect(), the MCP client's startup handshake would
  // time out (~30s default) and mark the server "failed" — even though
  // it works fine once warmed up. Connecting first makes the handshake
  // instant; tools that are called before the index is ready simply
  // return empty/partial results until warm-up finishes.

  // 1. MCP Server
  const server = new McpServer({
    name: "fullstack-guard",
    version: "0.1.0",
  });

  // 2. tsserver (type intelligence) — constructor only; start() deferred
  const tsClient = new TsServerClient(projectRoot);

  // 3. SQLite (persistent storage)
  const db = initDatabase({ projectRoot });
  const queries = new DbQueries(db);
  process.stderr.write(`fullstack-guard: SQLite ready\n`);

  // 4. Session
  queries.createSession(sessionId);

  // 5. ts-morph (structural analysis) — cheap constructor
  const morph = new MorphProject(projectRoot);

  // 6. File watcher (chokidar) — constructor only; start() deferred
  const watcher = new FileWatcher(projectRoot);

  // ─── Register tools ──────────────────────────────────────────
  // Handlers capture engine references and use them at call-time, so
  // they can be registered before the engines finish warming up.

  // Register the 16 tsserver tools
  registerTsServerTools(server, tsClient, projectRoot);

  // Register the 8 fullstack-guard tools (incl. verify_integrity)
  registerFullstackTools(server, queries, sessionId, projectRoot);

  // ─── Start MCP transport FIRST (fast handshake) ──────────────

  const transport = new StdioServerTransport();
  await server.connect(transport);

  process.stderr.write(`fullstack-guard: MCP transport connected — warming up index in background\n`);

  // ─── Heavy initialization in the background ──────────────────

  // tsserver is NOT started here any more. It holds a second full copy of the
  // project's type graph (about 2.5 GB on a 1,400 file Next.js app) and most
  // sessions never call a type tool, so the first type query starts it and it
  // stops itself after 10 idle minutes (see TsServerClient.IDLE_MS). The
  // structural tools below do not need it.
  process.stderr.write("fullstack-guard: tsserver starts on first type query\n");

  void (async () => {
    try {
      // File watcher: initial scan feeds ts-morph
      const initialFiles = await watcher.start((filePath) => {
        morph.addSourceFiles([filePath]);
      });
      process.stderr.write(`fullstack-guard: Watcher ready (${initialFiles.length} files)\n`);

      // Initial indexing — run all extractors on all files
      const indexResult = indexAllFiles(morph, queries, projectRoot);
      process.stderr.write(
        `fullstack-guard: Indexed ${indexResult.modelsFound} models, ` +
        `${indexResult.routesFound} routes, ${indexResult.componentsFound} components, ` +
        `${indexResult.typesFound} types, ${indexResult.validationsFound} validations\n`
      );
      // The index is in SQLite now; the syntax trees are not needed. Keeping them
      // held every file of the project in memory for the whole session.
      morph.release();

      // ─── Wire up file watcher to re-extraction pipeline ──────
      watcher.onFileChange(async (event) => {
        const relPath = event.relativePath;

        if (event.type === "deleted") {
          // Snapshot before deleting
          const before = snapshotFile(relPath, queries);

          morph.removeFile(event.filePath);
          queries.deleteModelsByFile(relPath);
          queries.deleteRoutesByFile(relPath);
          queries.deleteComponentsByFile(relPath);
          queries.deleteTypesByFile(relPath);
          queries.deleteValidationsByFile(relPath);
          queries.deleteRelationshipsByFile(relPath);

          const emptySnapshot = { models: [], routes: [], components: [], types: [], validations: [] };
          const diff = diffSnapshots(before, emptySnapshot);

          queries.logChange({
            sessionId,
            filePath: relPath,
            changeType: "deleted",
            entityType: diff.entityType || undefined,
            entityName: diff.entityNames.join(", ") || undefined,
            details: diff.details.length > 0 ? { changes: diff.details } : undefined,
          });
        } else {
          // Snapshot BEFORE re-indexing so we can diff
          const before = snapshotFile(relPath, queries);

          // Refresh ts-morph and re-run extractors
          const sourceFile = morph.refreshFile(event.filePath);

          if (sourceFile) {
            indexFile(sourceFile, queries, projectRoot);

            // Snapshot AFTER re-indexing
            const after = snapshotFile(relPath, queries);

            // Diff to produce human-readable summary
            const diff = diffSnapshots(before, after);

            queries.logChange({
              sessionId,
              filePath: relPath,
              changeType: event.type,
              entityType: diff.entityType || undefined,
              entityName: diff.entityNames.join(", ") || undefined,
              details: diff.details.length > 0 ? { changes: diff.details } : undefined,
            });

            // Log the diff to stderr for debugging
            if (diff.details.length > 0) {
              for (const d of diff.details) {
                process.stderr.write(`  → ${d}\n`);
              }
            }
          }
          // Each change is indexed in a small throwaway project; drop it again.
          morph.release();
          if (!sourceFile) {
            queries.logChange({
              sessionId,
              filePath: relPath,
              changeType: event.type,
            });
          }
        }

        queries.updateSessionActivity(sessionId);

        // Notify tsserver so its index stays current
        if (event.type !== "deleted") {
          try {
            await tsClient.notifyFileChanged(relPath);
          } catch {
            // tsserver might not know about this file yet
          }
        }

        process.stderr.write(`fullstack-guard: ${event.type} ${relPath}\n`);
      });

      process.stderr.write(`fullstack-guard: Ready — 23 tools available\n`);
    } catch (err) {
      process.stderr.write(`fullstack-guard: Background warm-up failed: ${err}\n`);
    }
  })();

  // ─── Graceful shutdown ───────────────────────────────────────

  const shutdown = async () => {
    await watcher.stop();
    await tsClient.stop();
    db.close();
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error("Failed to start fullstack-guard:", err);
  process.exit(1);
});

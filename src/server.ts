#!/usr/bin/env node

/**
 * fullstack-guard
 *
 * An MCP server that lets AI coding tools see how a TypeScript app fits
 * together: from the component, through the request and the route, to the
 * database model, and back.
 *
 * This process stays small. It answers from an SQLite index and watches for
 * file changes. Anything that parses code runs in a helper process that is
 * started when needed and exits when idle (engine/), and the TypeScript
 * language server runs only while type questions are being asked (tsserver/).
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "url";

import { DbQueries } from "./db/queries.js";
import { initDatabase } from "./db/schema.js";
import { Engine } from "./engine/client.js";
import { IndexKeeper } from "./engine/index-keeper.js";
import { registerExploreTool } from "./tools/explore-tool.js";
import { registerFullstackTools } from "./tools/fullstack-tools.js";
import { TsServerClient } from "./tsserver/client.js";
import { registerTsServerTools } from "./tsserver/tools.js";
import { VERSION } from "./version.js";
import { FileWatcher } from "./watcher/file-watcher.js";

/** How long a tool call waits for the first read of a project before answering with what there is. */
const FIRST_READ_MS = 45_000;

const log = (text: string) => process.stderr.write(`fullstack-guard: ${text}\n`);

function findProjectRoot(): string {
  // An unexpanded "${CLAUDE_PROJECT_DIR}" from a config file is no folder.
  const asked = process.env.PROJECT_ROOT;
  if (asked && fs.existsSync(asked)) return path.resolve(asked);
  let dir = process.cwd();
  while (dir !== path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, "tsconfig.json"))) return dir;
    if (fs.existsSync(path.join(dir, "package.json"))) return dir;
    dir = path.dirname(dir);
  }
  return process.cwd();
}

type Registrar = Pick<McpServer, "tool">;

/**
 * Every tool here only reads: none writes a file, not even rename_symbol, which
 * answers with the edits to make. Saying so lets clients run them without asking.
 * FSG_TOOLS="explore,describe_model" offers only those.
 */
function readOnly(server: McpServer): Registrar {
  const only = process.env.FSG_TOOLS?.split(",").map((n) => n.trim()).filter(Boolean);
  return {
    tool: ((name: string, description: string, shape: any, handler: any) => {
      if (only?.length && !only.includes(name)) return;
      return server.tool(name, description, shape, { readOnlyHint: true, openWorldHint: false }, handler);
    }) as McpServer["tool"],
  };
}

/** Tells the Claude Code plugin's hooks where this copy of the package is (plugin/hooks/run.mjs). */
function leaveAddress(): void {
  const dir = process.env.FSG_PLUGIN_DATA;
  if (!dir || dir.includes("${")) return;
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "installed-at"), path.dirname(fileURLToPath(import.meta.url)));
  } catch { /* the hooks stay quiet */ }
}

/**
 * Registers tools that answer from the index: each call first waits for the
 * index to match the files, so the first question in a new project isn't
 * answered with "no models found".
 */
function whenIndexed(server: Registrar, keeper: IndexKeeper): Registrar {
  return {
    tool: ((name: string, description: string, shape: any, handler: (...args: any[]) => Promise<any>) =>
      server.tool(name, description, shape, async (...args: any[]) => {
        const late = Symbol("late");
        const first = await Promise.race([keeper.ready, new Promise((r) => setTimeout(() => r(late), FIRST_READ_MS).unref())]);
        const answer = await handler(...args);
        const status = first === late ? keeper.status() : null;
        if (status && Array.isArray(answer?.content)) {
          answer.content.unshift({ type: "text", text: `${status} This answer covers only those; ask again in a minute for all of it.` });
        }
        return answer;
      })) as McpServer["tool"],
  };
}

async function serve(): Promise<void> {
  const projectRoot = findProjectRoot();
  const sessionId = crypto.randomUUID();
  log(`starting for ${projectRoot}`);

  const server = new McpServer({ name: "fullstack-guard", version: VERSION });
  const db = initDatabase({ projectRoot });
  const queries = new DbQueries(db);
  queries.createSession(sessionId);

  const tsClient = new TsServerClient(projectRoot);
  const engine = new Engine(projectRoot);
  const keeper = new IndexKeeper(projectRoot, queries, engine, sessionId);
  const watcher = new FileWatcher(projectRoot);

  const tools = readOnly(server);
  const indexed = whenIndexed(tools, keeper);
  registerExploreTool(indexed, engine);
  registerFullstackTools(indexed, queries, sessionId, projectRoot, engine);
  registerTsServerTools(tools, tsClient, projectRoot, engine);
  leaveAddress();

  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    engine.stop();
    await Promise.allSettled([watcher.stop(), tsClient.stop()]);
    try { db.close(); } catch { /* already closed */ }
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  // The client closing its end is how most sessions finish.
  process.stdin.on("end", shutdown);
  process.stdin.on("close", shutdown);

  // Connect before any reading: clients give up on a server that is silent for ~30 s.
  await server.connect(new StdioServerTransport());

  watcher.onFileChange((event) => {
    keeper.onChange(event);
    void tsClient.notifyFileChanged(event.relativePath).catch(() => { /* it reads the file again when asked about it */ });
  });
  await watcher.start();
  await keeper.catchUp();
}

const command = process.argv[2];
if (command === "init") {
  const { runInit } = await import("./init/setup.js");
  runInit({ projectRoot: process.env.PROJECT_ROOT || process.cwd() });
} else if (command === "check") {
  await import("./cli/check-contracts.js");
} else if (command === "--version" || command === "-v") {
  console.log(VERSION);
} else if (command === "--help" || command === "-h" || command === "help") {
  console.log(
    `fullstack-guard ${VERSION}\n\n` +
      "  fullstack-guard init   set it up in this project (Claude Code, and .mcp.json for other clients)\n" +
      "  fullstack-guard check  exit 1 if a data contract gap was added (for a pre-push hook or CI)\n" +
      "  fullstack-guard        run the MCP server (your AI tool starts this itself)\n"
  );
} else {
  serve().catch((err) => {
    log(`could not start: ${err?.stack ?? err}`);
    process.exit(1);
  });
}

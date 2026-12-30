// Run one fullstack-guard MCP tool against a project without starting the server.
//
//   node scripts/try-tool.mjs "C:\path\to\project" impact_of_change '{"model":"User","change":"added x: Date"}'
//
// Indexes the project into a throwaway database (OS temp folder), registers the
// tools on a stand-in server, calls the one named and prints its text. Use it to
// check a change to a tool's output before restarting the MCP server.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DIST = path.resolve(path.dirname(fileURLToPath(import.meta.url)), process.env.FSG_DIST ?? '../dist');
const [ROOT, TOOL, ARGS = '{}'] = process.argv.slice(2);
if (!ROOT || !TOOL) {
  console.error('usage: node scripts/try-tool.mjs <project root> <tool> [json args]');
  process.exit(1);
}
const imp = rel => import(pathToFileURL(path.join(DIST, rel)).href);
const { indexFiles } = await imp('engine/index-files.js');
const { walkSource } = await imp('utils/source-dirs.js');
const { initDatabase } = await imp('db/schema.js');
const { DbQueries } = await imp('db/queries.js');
const { checkAllContracts } = await imp('analyzer/contract-checker.js');
const { registerFullstackTools } = await imp('tools/fullstack-tools.js');
const { registerExploreTool } = await imp('tools/explore-tool.js');
const { Engine } = await imp('engine/client.js');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fsg-try-'));
const db = initDatabase({ projectRoot: ROOT, dataDir });
try {
  const queries = new DbQueries(db);
  await indexFiles(ROOT, queries, walkSource(ROOT).files.map(f => f.rel));
  checkAllContracts(queries);

  const handlers = new Map();
  const stand = { tool: (name, ...rest) => handlers.set(name, rest[rest.length - 1]) };
  const engine = new Engine(path.resolve(ROOT), dataDir);
  registerExploreTool(stand, engine);
  registerFullstackTools(stand, queries, 'try-tool', ROOT, engine);
  const handler = handlers.get(TOOL);
  if (!handler) throw new Error(`no tool ${TOOL}; have: ${[...handlers.keys()].join(', ')}`);
  const res = await handler(JSON.parse(ARGS));
  console.log(res.content.map(c => c.text).join('\n'));
  engine.stop();
  await new Promise(r => setTimeout(r, 300)); // the helper lets go of the index
} finally {
  try { db.close(); } catch { /* ignore */ }
  fs.rmSync(dataDir, { recursive: true, force: true });
}

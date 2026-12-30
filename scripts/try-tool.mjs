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

const DIST = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../dist');
const [ROOT, TOOL, ARGS = '{}'] = process.argv.slice(2);
if (!ROOT || !TOOL) {
  console.error('usage: node scripts/try-tool.mjs <project root> <tool> [json args]');
  process.exit(1);
}
const imp = rel => import(pathToFileURL(path.join(DIST, rel)).href);
const { MorphProject } = await imp('morph/project.js');
const { indexAllFiles } = await imp('morph/indexer.js');
const { initDatabase } = await imp('db/schema.js');
const { DbQueries } = await imp('db/queries.js');
const { checkAllContracts } = await imp('analyzer/contract-checker.js');
const { registerFullstackTools } = await imp('tools/fullstack-tools.js');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fsg-try-'));
const db = initDatabase({ projectRoot: ROOT, dataDir });
try {
  const queries = new DbQueries(db);
  const morph = new MorphProject(ROOT);
  const root = ROOT.replace(/\\/g, '/');
  morph.getRawProject().addSourceFilesAtPaths([
    `${root}/**/*.{ts,tsx,js,jsx,mts,cts}`,
    ...['node_modules', '.next', 'dist', 'build', 'out', 'coverage', '.fullstack-guard'].map(d => `!${root}/**/${d}/**`),
    `!${root}/**/*.test.*`, `!${root}/**/*.spec.*`, `!${root}/**/*.stories.*`,
  ]);
  indexAllFiles(morph, queries, ROOT);
  checkAllContracts(queries);

  const handlers = new Map();
  const stand = { tool: (name, ...rest) => handlers.set(name, rest[rest.length - 1]) };
  registerFullstackTools(stand, queries, 'try-tool', ROOT);
  const handler = handlers.get(TOOL);
  if (!handler) throw new Error(`no tool ${TOOL}; have: ${[...handlers.keys()].join(', ')}`);
  const res = await handler(JSON.parse(ARGS));
  console.log(res.content.map(c => c.text).join('\n'));
} finally {
  try { db.close(); } catch { /* ignore */ }
  fs.rmSync(dataDir, { recursive: true, force: true });
}

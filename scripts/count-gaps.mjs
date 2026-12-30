// Contract-gap census: how many gaps check_contracts reports, by layer and by model.
//
//   node scripts/count-gaps.mjs "C:\path\to\project" [out.json]
//
// Run it before and after a change to the contract checker, and diff the two JSON
// files, to see exactly which gaps a change removes or adds. Uses a throwaway
// database in the OS temp folder; the project's own .fullstack-guard index is not touched.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DIST = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../dist');
const ROOT = process.argv[2] || process.env.PROJECT_ROOT;
const OUT = process.argv[3];
if (!ROOT) {
  console.error('usage: node scripts/count-gaps.mjs <project root> [out.json]');
  process.exit(1);
}
const imp = rel => import(pathToFileURL(path.join(DIST, rel)).href);
const { MorphProject } = await imp('morph/project.js');
const { indexAllFiles } = await imp('morph/indexer.js');
const { initDatabase } = await imp('db/schema.js');
const { DbQueries } = await imp('db/queries.js');
const { checkAllContracts } = await imp('analyzer/contract-checker.js');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fsg-census-'));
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
  const gaps = checkAllContracts(queries);

  const layers = {};
  const models = {};
  for (const g of gaps) {
    models[g.modelName] = (models[g.modelName] || 0) + 1;
    const m = g.gapDetails.match(/^Missing from: ([^;]*)/);
    for (const l of m ? m[1].split(',').map(s => s.trim()) : []) layers[l] = (layers[l] || 0) + 1;
  }
  console.log(`gaps: ${gaps.length}`);
  console.log('by layer:', JSON.stringify(layers));
  console.log('top models:', Object.entries(models).sort((a, b) => b[1] - a[1]).slice(0, 12).map(([k, v]) => `${k} ${v}`).join(', '));
  if (OUT) fs.writeFileSync(OUT, JSON.stringify(gaps.map(g => `${g.modelName}.${g.fieldName}: ${g.gapDetails}`).sort(), null, 1));
} finally {
  try { db.close(); } catch { /* ignore */ }
  fs.rmSync(dataDir, { recursive: true, force: true });
}

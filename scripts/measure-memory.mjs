// Memory regression check for the indexer.
//
//   node --expose-gc scripts/measure-memory.mjs "C:\path\to\project"
//
// Runs the real indexer on a project and prints live heap after each phase, what the server keeps once the
// index is written, and which files (if any) made ts-morph build a TypeScript checker. On a 1,400 file
// Next.js app the checker costs ~2.8 GB for the server's whole life, so "files that needed the checker"
// should stay a short list of components typed with ComponentProps<...> and similar, never the whole app.
// Uses a throwaway database; the project's own .fullstack-guard index is not touched.
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DIST = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../dist');
const ROOT = process.argv[2] || process.env.PROJECT_ROOT;
if (!ROOT) {
  console.error('usage: node --expose-gc scripts/measure-memory.mjs <project root>');
  process.exit(1);
}
if (typeof global.gc !== 'function') {
  console.error('run with --expose-gc so the numbers are live memory, not garbage');
  process.exit(1);
}
const imp = rel => import(pathToFileURL(path.join(DIST, rel)).href);

// Note every file during which the main project's checker is reached.
const tsm = await import(pathToFileURL(path.join(DIST, '../node_modules/ts-morph/dist/ts-morph.js')).href);
const checkerFiles = new Set();
let currentFile = null;
const desc = Object.getOwnPropertyDescriptor(tsm.TypeChecker.prototype, 'compilerObject');
if (desc?.get) {
  Object.defineProperty(tsm.TypeChecker.prototype, 'compilerObject', {
    ...desc,
    get() {
      if (currentFile) checkerFiles.add(currentFile);
      return desc.get.call(this);
    },
  });
}

const { MorphProject } = await imp('morph/project.js');
const { indexFile } = await imp('morph/indexer.js');
const { initDatabase } = await imp('db/schema.js');
const { DbQueries } = await imp('db/queries.js');

const mb = n => Math.round(n / 1048576);
function snap(label) {
  global.gc();
  global.gc();
  const m = process.memoryUsage();
  console.log(`${label.padEnd(44)} live heap ${String(mb(m.heapUsed)).padStart(5)} MB   rss ${String(mb(m.rss)).padStart(5)} MB`);
}

snap('node started');
const files = execSync('git ls-files', { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  .split('\n')
  .filter(f => /\.(ts|tsx|js|jsx|mts|cts)$/.test(f))
  .map(f => path.join(ROOT, f));
console.log(`source files: ${files.length}`);

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fsg-memory-'));
const db = initDatabase({ projectRoot: ROOT, dataDir });
const queries = new DbQueries(db);
const morph = new MorphProject(ROOT);
morph.addSourceFiles(files);
snap('files parsed (syntax trees only)');

// In a function of its own: a loop at module level keeps its iterator (and so every source file) alive
// until the module finishes, which would make the "after release()" number lie.
function indexEach() {
  for (const sf of morph.getSourceFiles()) {
    currentFile = path.relative(ROOT, sf.getFilePath());
    indexFile(sf, queries, ROOT);
  }
  currentFile = null;
}
const t0 = Date.now();
indexEach();
console.log(`indexed in ${Date.now() - t0} ms`);
snap('after indexing (peak)');
morph.release();
snap('after release() (what the server keeps)');

console.log(`files that needed the type checker: ${checkerFiles.size}`);
for (const f of [...checkerFiles].slice(0, 30)) console.log(`  ${f}`);

db.close();
fs.rmSync(dataDir, { recursive: true, force: true });

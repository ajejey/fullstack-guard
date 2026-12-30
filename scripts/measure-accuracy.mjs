// How right is the code graph? Compares it with the TypeScript compiler, over
// the whole project in one pass.
//
//   node --max-old-space-size=6000 scripts/measure-accuracy.mjs "C:\path\to\project" [Model.field ...]
//
// Calls:  every call and <Component> whose target is declared in the project.
//         "found" is the share of the compiler's links the graph has too; "right"
//         is the share of the graph's certain links the compiler agrees with.
// Fields: every read and write of each Model.field given, the same way.
//
// Read-only. Needs the project's node_modules and tsconfig.json. A 1,900 file
// app takes about a minute and 3 GB. SHOW=1 lists disagreements.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DIST = path.resolve(path.dirname(fileURLToPath(import.meta.url)), process.env.FSG_DIST ?? '../dist');
const [ROOT_ARG, ...FIELDS] = process.argv.slice(2);
if (!ROOT_ARG) { console.error('usage: node scripts/measure-accuracy.mjs <project root> [Model.field ...]'); process.exit(1); }
const ROOT = path.resolve(ROOT_ARG);
const imp = rel => import(pathToFileURL(path.join(DIST, rel)).href);
const { CodeGraph } = await imp('graph/code-graph.js');
const ts = createRequire(path.join(ROOT, 'package.json'))('typescript');

const norm = f => path.relative(ROOT, path.resolve(f)).split(path.sep).join('/');
const pct = (a, b) => (b === 0 ? 'n/a' : `${((a / b) * 100).toFixed(1)}%`);
const show = (label, list) => { if (process.env.SHOW && list.length) console.log(`  ${label} (${list.length}):`, list.filter((_, i) => i % Math.ceil(list.length / 14) === 0)); };

const graph = new CodeGraph(ROOT);
let t = Date.now();
await graph.refresh();
console.log(`graph: ${JSON.stringify(graph.stats())}, built in ${Date.now() - t} ms`);

t = Date.now();
const read = ts.readConfigFile(path.join(ROOT, 'tsconfig.json'), ts.sys.readFile);
const config = ts.parseJsonConfigFileContent(read.config, ts.sys, ROOT);
const program = ts.createProgram(config.fileNames, { ...config.options, noEmit: true, skipLibCheck: true, incremental: false });
const checker = program.getTypeChecker();
const real = s => { try { return s && s.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(s) : s; } catch { return s; } };
const lineOf = (sf, n) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
const wanted = new Map();
for (const f of FIELDS) { const [m, x] = f.split('.'); if (!wanted.has(x)) wanted.set(x, []); wanted.get(x).push(m); }

const compiler = new Map();   // "file:line" -> Set of "declFile#name" called there
const fieldUses = [];         // { field, at, owners: [file#Type] }
for (const sf of program.getSourceFiles()) {
  const file = norm(sf.fileName);
  if (!graph.files.has(file)) continue;
  const link = (id, at) => {
    const s = real(checker.getSymbolAtLocation(id));
    const d = s?.declarations?.[0];
    if (!d) return;
    const to = norm(d.getSourceFile().fileName);
    // A variable that isn't a function (a setter, a prop) is no declaration in the graph.
    const fn = ts.isFunctionDeclaration(d) || ts.isClassDeclaration(d) || ts.isMethodDeclaration(d) || (ts.isVariableDeclaration(d) && d.initializer && (ts.isArrowFunction(d.initializer) || ts.isFunctionExpression(d.initializer)));
    if (!fn || !graph.files.has(to) || !d.name) return;
    const key = `${file}:${lineOf(sf, at)}`;
    if (!compiler.has(key)) compiler.set(key, new Set());
    compiler.get(key).add(`${to}#${d.name.getText()}`);
  };
  const visit = n => {
    if (ts.isCallExpression(n) || ts.isNewExpression(n)) {
      const c = n.expression;
      if (ts.isIdentifier(c)) link(c, n);
      else if (ts.isPropertyAccessExpression(c)) link(c.name, n);
    } else if (ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) {
      if (ts.isIdentifier(n.tagName)) link(n.tagName, n);
    }
    let key = null, sym = null;
    if (ts.isPropertyAccessExpression(n) && wanted.has(n.name.text)) { key = n.name; sym = checker.getSymbolAtLocation(n.name); }
    else if (ts.isBindingElement(n) && ts.isObjectBindingPattern(n.parent)) {
      const k = n.propertyName ?? n.name;
      if (ts.isIdentifier(k) && wanted.has(k.text)) { key = k; sym = checker.getTypeAtLocation(n.parent).getProperty(k.text); }
    } else if ((ts.isPropertyAssignment(n) || ts.isShorthandPropertyAssignment(n)) && ts.isIdentifier(n.name) && wanted.has(n.name.text) && ts.isObjectLiteralExpression(n.parent)) {
      key = n.name; sym = checker.getContextualType(n.parent)?.getProperty(n.name.text);
    }
    if (key && sym) {
      const owners = (sym.declarations ?? []).map(d => (d.parent?.name ? `${norm(d.getSourceFile().fileName)}#${d.parent.name.text}` : d.parent?.parent?.name ? `${norm(d.getSourceFile().fileName)}#${d.parent.parent.name.text}` : ''));
      fieldUses.push({ field: key.text, at: `${file}:${lineOf(sf, key)}`, owners });
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
}
console.log(`compiler: read the same files in ${Math.round((Date.now() - t) / 1000)} s`);

// ── calls ──
const mine = new Map();
for (const list of graph.out.values()) for (const e of list) {
  if (!['calls', 'renders'].includes(e.kind)) continue;
  const to = graph.nodes[e.to];
  if (['const', 'model', 'module', 'enum'].includes(to.decl.kind)) continue;
  const key = `${graph.nodes[e.from].file}:${e.line}`;
  if (!mine.has(key)) mine.set(key, new Map());
  mine.get(key).set(`${to.file}#${to.decl.name}`, e.sure);
}
let truth = 0, found = 0, claimed = 0, right = 0, inferred = 0;
const missed = [], wrong = [];
const defaultName = x => x.replace(/#default$/, '#');
for (const [at, targets] of compiler) for (const x of targets) {
  truth++;
  if (mine.get(at)?.has(x)) found++; else missed.push(`${x.split('#')[1]} @ ${at}`);
}
for (const [at, targets] of mine) for (const [x, sure] of targets) {
  const agrees = compiler.get(at)?.has(x) || (x.endsWith('#default') && [...(compiler.get(at) ?? [])].some(y => y.startsWith(defaultName(x))));
  // Inferred links (a function taken out of a hook) end at an interface member for the compiler: not comparable.
  if (!sure) { inferred++; continue; }
  // The compiler's list holds plain functions only; one it left out (a memo() wrapper) is no disagreement.
  if (!agrees && !compiler.has(at)) continue;
  claimed++;
  if (agrees) right++; else wrong.push(`${x} @ ${at}`);
}
console.log(`calls: found ${found}/${truth} (${pct(found, truth)}), certain links right ${right}/${claimed} (${pct(right, claimed)}); ${inferred} more links inferred from hooks`);
show('missed', missed); show('wrong', wrong);

// ── fields ──
if (FIELDS.length > 0) {
  const { FieldTracer } = await imp('graph/field-reads.js');
  const { indexFiles } = await imp('engine/index-files.js');
  const { initDatabase } = await imp('db/schema.js');
  const { DbQueries } = await imp('db/queries.js');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fsg-acc-'));
  const db = initDatabase({ projectRoot: ROOT, dataDir });
  try {
    const queries = new DbQueries(db);
    await indexFiles(ROOT, queries, [...graph.files.values()].filter(f => /new (mongoose\.)?Schema\b|\binterface\b|\btype\b/.test(f.text)).map(f => f.rel));
    const tracer = new FieldTracer(graph, n => queries.getModel(n));
    let sumTruth = 0, sumFound = 0, sumClaimed = 0, sumRight = 0;
    for (const spec of FIELDS) {
      const [model, field] = spec.split('.');
      const m = queries.getModel(model);
      if (!m) { console.log(`${spec}: no such model`); continue; }
      const owners = new Set(queries.getTypesByModel(model).map(x => `${x.filePath}#${x.name}`));
      const t2 = Date.now();
      const got = tracer.trace(model, field, owners, m.fields.map(f => f.name));
      const took = Date.now() - t2;
      const uses = fieldUses.filter(u => u.field === field);
      const ours = new Set(uses.filter(u => u.owners.some(o => owners.has(o))).map(u => u.at));
      const theirs = new Set(uses.filter(u => u.owners.length && !u.owners.some(o => owners.has(o))).map(u => u.at));
      const all = new Set(got.reads.map(r => `${r.file}:${r.line}`));
      const sure = got.reads.filter(r => r.sure).map(r => `${r.file}:${r.line}`);
      const hit = [...ours].filter(x => all.has(x)).length;
      // Wrong only when the compiler says it belongs to another type. Through `any` it has no opinion.
      const bad = sure.filter(x => !ours.has(x) && theirs.has(x));
      sumTruth += ours.size; sumFound += hit; sumClaimed += sure.length; sumRight += sure.length - bad.length;
      const beyond = sure.filter(x => !ours.has(x) && !theirs.has(x)).length;
      console.log(`${spec}: found ${hit}/${ours.size} (${pct(hit, ours.size)}), certain ones right ${sure.length - bad.length}/${sure.length}, plus ${beyond} the compiler can't see (any), ${got.reads.length - sure.length} likely, ${got.unknown.length} files unidentified; ${took} ms`);
      show('missed', [...ours].filter(x => !all.has(x))); show('wrong', bad);
    }
    console.log(`fields together: found ${sumFound}/${sumTruth} (${pct(sumFound, sumTruth)}), certain ones right ${sumRight}/${sumClaimed} (${pct(sumRight, sumClaimed)})`);
  } finally { try { db.close(); } catch { /* ignore */ } fs.rmSync(dataDir, { recursive: true, force: true }); }
}

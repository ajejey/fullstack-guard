// How right is find_symbol_references? Compares it with the TypeScript compiler, for
// names picked at random from a project's exports. The project is only read.
//   node --max-old-space-size=6000 scripts/measure-references.mjs <project> [how many]
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const ROOT = path.resolve(process.argv[2] ?? '.');
const COUNT = Number(process.argv[3] ?? 200);
const DIST = path.resolve(path.dirname(fileURLToPath(import.meta.url)), process.env.FSG_DIST ?? '../dist');
const imp = (f) => import(pathToFileURL(path.join(DIST, f)).href);
const { CodeGraph } = await imp('graph/code-graph.js');
const { Symbols } = await imp('graph/symbols.js');
const ts = createRequire(path.join(ROOT, 'package.json'))('typescript');

const graph = new CodeGraph(ROOT);
await graph.refresh();
const symbols = new Symbols(graph);

let seed = 7;
const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
const pool = [...new Set(graph.nodes
  .filter((n) => n.decl.parent === -1 && n.decl.exported && n.decl.name !== 'default' && n.decl.name.length > 2 && !['module', 'route', 'model'].includes(n.decl.kind))
  .map((n) => n.decl.name))];
const names = new Set();
while (names.size < Math.min(COUNT, pool.length)) names.add(pool[Math.floor(random() * pool.length)]);

// The compiler's answer: every identifier with one of these names, resolved.
const cfg = ts.readConfigFile(path.join(ROOT, 'tsconfig.json'), ts.sys.readFile);
const options = ts.parseJsonConfigFileContent(cfg.config, ts.sys, ROOT).options;
const program = ts.createProgram([...graph.files.keys()].map((f) => path.join(ROOT, f)), { ...options, noEmit: true });
const checker = program.getTypeChecker();
const rel = (f) => path.relative(ROOT, f).split(path.sep).join('/');
const truth = new Map([...names].map((n) => [n, new Set()]));
const tops = new Map([...names].map((n) => [n, new Set(graph.named(n).filter((x) => x.decl.parent === -1).map((x) => x.file))]));
for (const file of graph.files.keys()) {
  const sf = program.getSourceFile(path.join(ROOT, file));
  if (!sf) continue;
  const visit = (n) => {
    if (ts.isIdentifier(n) && names.has(n.text)) {
      const p = n.parent;
      let s = ts.isShorthandPropertyAssignment(p) ? checker.getShorthandAssignmentValueSymbol(p) : ts.isExportSpecifier(p) ? checker.getExportSpecifierLocalTargetSymbol(p) ?? checker.getSymbolAtLocation(n) : checker.getSymbolAtLocation(n);
      if (s && s.flags & ts.SymbolFlags.Alias) s = checker.getAliasedSymbol(s);
      const d = s?.declarations?.find((x) => tops.get(n.text).has(rel(x.getSourceFile().fileName)) && isTop(x));
      if (d && !s.declarations.some((x) => x.name === n)) truth.get(n.text).add(`${file}:${sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1}`);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
}
function isTop(d) { let p = d.parent; while (p && (ts.isVariableDeclarationList(p) || ts.isVariableStatement(p))) p = p.parent; return !!p && ts.isSourceFile(p); }

let both = 0, missed = 0, extra = 0, ms = 0;
for (const name of names) {
  const t = Date.now();
  const mine = await symbols.uses(name);
  ms += Date.now() - t;
  const want = truth.get(name);
  const miss = [...want].filter((k) => !mine.has(k)), over = [...mine].filter((k) => !want.has(k));
  both += want.size - miss.length; missed += miss.length; extra += over.length;
  if (process.env.SHOW && (miss.length || over.length)) console.log(name, 'missed', miss.slice(0, 4), 'extra', over.slice(0, 4));
}
console.log(`${names.size} names, ${both + missed} uses: found ${both} (${(both / (both + missed) * 100).toFixed(1)}%), right ${(both / (both + extra) * 100).toFixed(1)}%, ${(ms / names.size).toFixed(0)} ms each`);

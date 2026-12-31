/**
 * graph/code-graph.ts
 *
 * The project as one graph: which declaration calls, renders, fetches, reads
 * or writes which. Built from parse-file.ts's per-file facts by resolving
 * imports, so it needs no type checker (tsserver holds ~2.5 GB for a large
 * app; this holds tens of MB) and it always describes what is on disk right
 * now, uncommitted edits included.
 *
 * It follows the hops a text search loses: a `fetch("/api/orders")` to the
 * route file that answers it, a prop callback to the function that was passed,
 * a function taken out of a hook to its body in the provider, and a query to
 * the model it runs on.
 *
 * An edge that was worked out from names rather than from imports is marked
 * `sure: false`, and every tool prints it as inferred.
 */

import { ts } from "ts-morph";
import * as fs from "fs";
import * as path from "path";
import { parseFile, type Decl, type ParsedFile, type Ref } from "./parse-file.js";
import { SOURCE_EXT, walkSource } from "../utils/source-dirs.js";

export type EdgeKind = "calls" | "renders" | "passes" | "callback" | "fetches" | "reads" | "writes" | "types";

export interface GraphNode {
  id: number;
  file: string;
  decl: Decl;
  /** "OrderForm > handleSave", "POST /api/orders" */
  label: string;
}

export interface Edge {
  from: number;
  to: number;
  kind: EdgeKind;
  line: number;
  sure: boolean;
  /** The request or the query: "POST /api/orders", "findOneAndUpdate". */
  via?: string;
}

/** A tsconfig's import shortcuts: `@/*` -> ["<root>/*"]. */
interface Aliases {
  base: string;
  paths: Array<{ prefix: string; suffix: string; targets: string[] }>;
}

interface FileEntry {
  rel: string;
  abs: string;
  mtimeMs: number;
  size: number;
  text: string;
  parsed: ParsedFile;
}

const WRITES = new Set([
  "create", "insertMany", "updateOne", "updateMany", "findOneAndUpdate", "findByIdAndUpdate", "deleteOne", "deleteMany",
  "findOneAndDelete", "findByIdAndDelete", "findOneAndReplace", "replaceOne", "bulkWrite", "save", "insertOne", "remove",
]);
const READS = new Set([
  "find", "findOne", "findById", "countDocuments", "estimatedDocumentCount", "exists", "distinct", "aggregate", "count", "where", "populate", "watch",
]);

/** `/api/orders/:id` and `/api/orders/:x` name the same route; `:slug*` takes the rest of the path. */
function routeMatches(route: string[], url: string[]): boolean {
  for (let i = 0; i < route.length; i++) {
    if (route[i].startsWith(":") && route[i].endsWith("*")) return url.length > i;
    if (i >= url.length) return false;
    if (route[i] !== url[i] && !route[i].startsWith(":") && !url[i].startsWith(":")) return false;
  }
  return route.length === url.length;
}

const segments = (p: string) => p.split("/").filter(Boolean);

/** app/api/orders/[id]/route.ts -> /api/orders/:id; undefined outside an app folder. */
export function nextPath(rel: string): string | undefined {
  const m = `/${rel}`.match(/\/app\/(.*)$/);
  if (!m) return undefined;
  const dirs = m[1].split("/").slice(0, -1).filter((d) => !/^\(.*\)$/.test(d) && !d.startsWith("@"));
  return "/" + dirs.map((d) => d.replace(/^\[{1,2}\.\.\.(.+?)\]{1,2}$/, ":$1*").replace(/^\[(.+)\]$/, ":$1")).join("/");
}

export class CodeGraph {
  readonly files = new Map<string, FileEntry>();
  nodes: GraphNode[] = [];
  out = new Map<number, Edge[]>();
  in = new Map<number, Edge[]>();
  private byName = new Map<string, GraphNode[]>();
  private byFile = new Map<string, GraphNode[]>();
  private modelNodes = new Map<string, GraphNode>();
  private tests: { at: number; list: Array<{ rel: string; text: string }> } | null = null;
  private aliasCache = new Map<string, Aliases | null>();
  private workspaces: Map<string, string> | null = null;
  private refreshing: Promise<void> | null = null;
  private lastRefresh = 0;
  private testPaths: string[] = [];

  readonly projectRoot: string;

  constructor(projectRoot: string) {
    // One spelling: "C:/app" and "C:\\app" must compare equal when walking up to a tsconfig.
    this.projectRoot = path.resolve(projectRoot);
  }

  /** Brings the graph up to date with the disk. Cheap when nothing changed. */
  async refresh(): Promise<void> {
    if (this.refreshing) return this.refreshing;
    if (Date.now() - this.lastRefresh < 1500 && this.files.size > 0) return;
    this.refreshing = this.doRefresh().finally(() => { this.refreshing = null; this.lastRefresh = Date.now(); });
    return this.refreshing;
  }

  private async doRefresh(): Promise<void> {
    const { files, tests } = walkSource(this.projectRoot);
    const seen = new Set<string>();
    let changed = false;
    let work = 0;
    for (const { rel, abs, mtimeMs, size } of files) {
      if (!SOURCE_EXT.test(rel)) continue;
      seen.add(rel);
      const known = this.files.get(rel);
      if (known && known.mtimeMs === mtimeMs && known.size === size) continue;
      try {
        const text = fs.readFileSync(abs, "utf-8");
        this.files.set(rel, { rel, abs, mtimeMs, size, text, parsed: parseFile(rel, text) });
      } catch (err: any) {
        process.stderr.write(`fullstack-guard: graph could not read ${rel}: ${err?.message ?? err}\n`);
        this.files.delete(rel);
      }
      changed = true;
      // Let other requests in: the first build of a large app takes seconds.
      if (++work % 40 === 0) await new Promise((r) => setImmediate(r));
    }
    for (const rel of [...this.files.keys()]) if (!seen.has(rel)) { this.files.delete(rel); changed = true; }
    this.testPaths = tests;
    if (changed) this.link();
  }

  // ─── Resolving names across files ──────────────────────────────

  /** `paths` and `baseUrl` of the tsconfig / jsconfig nearest to a file. */
  private aliasesFor(dir: string): Aliases | null {
    const cached = this.aliasCache.get(dir);
    if (cached !== undefined) return cached;
    let result: Aliases | null = null;
    for (const name of ["tsconfig.json", "jsconfig.json"]) {
      const file = path.join(dir, name);
      if (!fs.existsSync(file)) continue;
      const read = ts.readConfigFile(file, (p) => fs.readFileSync(p, "utf-8"));
      // Only `paths` and `baseUrl` are wanted, so the file globs are answered with nothing.
      const parsed = ts.parseJsonConfigFileContent(read.config ?? {}, { ...ts.sys, readDirectory: () => [] }, dir);
      const base = parsed.options.baseUrl ?? (parsed.options.pathsBasePath as string | undefined) ?? dir;
      result = {
        base: parsed.options.baseUrl ?? "",
        paths: Object.entries(parsed.options.paths ?? {}).map(([pattern, targets]) => {
          const [prefix, suffix = ""] = pattern.split("*");
          return { prefix, suffix: pattern.includes("*") ? suffix : "\0", targets: targets.map((t) => path.resolve(base, t)) };
        }),
      };
      break;
    }
    if (!result) {
      const up = path.dirname(dir);
      const inside = dir !== this.projectRoot && dir.startsWith(this.projectRoot) && up !== dir;
      result = inside ? this.aliasesFor(up) : null;
    }
    this.aliasCache.set(dir, result);
    return result;
  }

  /** Package names of a monorepo's own packages -> their folders. */
  private workspacePackages(): Map<string, string> {
    if (this.workspaces) return this.workspaces;
    const map = new Map<string, string>();
    for (const group of ["packages", "apps", "libs", "services"]) {
      const dir = path.join(this.projectRoot, group);
      let entries: fs.Dirent[] = [];
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
      for (const e of entries) {
        if (!e.isDirectory()) continue;
        try {
          const name = JSON.parse(fs.readFileSync(path.join(dir, e.name, "package.json"), "utf-8")).name;
          if (typeof name === "string") map.set(name, path.join(dir, e.name));
        } catch { /* not a package */ }
      }
    }
    return (this.workspaces = map);
  }

  /** The project file an import points at, or undefined for a library. */
  resolveModule(fromRel: string, spec: string): string | undefined {
    const fromDir = path.dirname(path.join(this.projectRoot, fromRel));
    const bases: string[] = [];
    if (spec.startsWith(".")) bases.push(path.resolve(fromDir, spec));
    else {
      const aliases = this.aliasesFor(fromDir);
      for (const a of aliases?.paths ?? []) {
        if (a.suffix === "\0") { if (spec === a.prefix) bases.push(...a.targets); }
        else if (spec.startsWith(a.prefix) && spec.endsWith(a.suffix)) {
          const middle = spec.slice(a.prefix.length, spec.length - a.suffix.length);
          bases.push(...a.targets.map((t) => t.replace("*", middle)));
        }
      }
      if (aliases?.base) bases.push(path.resolve(aliases.base, spec));
      for (const [name, dir] of this.workspacePackages()) {
        if (spec === name) bases.push(path.join(dir, "src"), dir);
        else if (spec.startsWith(name + "/")) bases.push(path.join(dir, "src", spec.slice(name.length + 1)), path.join(dir, spec.slice(name.length + 1)));
      }
    }
    for (const base of bases) {
      const rel = path.relative(this.projectRoot, base).split(path.sep).join("/");
      // `./order.js` in a TypeScript ESM project is order.ts on disk.
      const stem = rel.replace(/\.(js|jsx|mjs|cjs)$/, "");
      for (const s of stem === rel ? [rel] : [rel, stem]) {
        for (const c of [s, `${s}.ts`, `${s}.tsx`, `${s}.js`, `${s}.jsx`, `${s}.mts`, `${s}.mjs`, `${s}.cjs`, `${s}/index.ts`, `${s}/index.tsx`, `${s}/index.js`, `${s}/index.jsx`]) {
          if (this.files.has(c)) return c;
        }
      }
    }
    return undefined;
  }

  private topLevel(file: string, name: string): GraphNode | undefined {
    return this.byFile.get(file)?.find((n) => n.decl.parent === -1 && n.decl.name === name && n.decl.kind !== "module");
  }

  /** What `name` is when imported from `file`, through any number of re-exports. */
  resolveExport(file: string, name: string, depth = 0): GraphNode | undefined {
    const parsed = this.files.get(file)?.parsed;
    if (!parsed || depth > 6) return undefined;
    const local = parsed.exports.get(name);
    if (local) return this.topLevel(file, local) ?? this.resolveImport(file, local, depth + 1);
    for (const r of parsed.reexports) {
      if (r.as !== undefined && r.as !== name) continue;
      const target = this.resolveModule(file, r.spec);
      const hit = target ? this.resolveExport(target, r.name ?? name, depth + 1) : undefined;
      if (hit) return hit;
    }
    return undefined;
  }

  private resolveImport(file: string, local: string, depth = 0): GraphNode | undefined {
    const imp = this.files.get(file)?.parsed.imports.get(local);
    if (!imp || imp.name === "*") return undefined;
    const target = this.resolveModule(file, imp.spec);
    if (!target) return undefined;
    const hit = this.resolveExport(target, imp.name, depth);
    if (hit) return hit;
    // `const Order = require("./Order")` with `module.exports = Order`, and `import x from` a file with one export.
    return imp.name === "default" ? undefined : this.resolveExport(target, "default", depth);
  }

  /** What a name means inside a declaration: something nested around it, then the file, then an import. */
  /** What `name` is in the module that `file` imports as `spec`. */
  importedFrom(file: string, spec: string, name: string): GraphNode | undefined {
    const target = this.resolveModule(file, spec);
    return target ? this.resolveExport(target, name) : undefined;
  }

  resolveName(file: string, from: number, name: string): GraphNode | undefined {
    const nodes = this.byFile.get(file) ?? [];
    const decls = this.files.get(file)?.parsed.decls ?? [];
    let scope = from;
    while (scope !== -1 && scope !== undefined) {
      const hit = nodes.find((n) => n.decl.name === name && n.decl.parent === scope && n.decl.kind !== "method");
      if (hit) return hit;
      if (decls[scope]?.locals?.includes(name)) return undefined; // a parameter or variable, not the import it hides
      scope = decls[scope]?.parent ?? -1;
    }
    const top = this.topLevel(file, name);
    if (top) return top;
    const imp = this.files.get(file)?.parsed.imports.get(name);
    if (imp?.name === "*") {
      const target = this.resolveModule(file, imp.spec);
      return target ? this.resolveExport(target, "default") : undefined;
    }
    return this.resolveImport(file, name);
  }

  // ─── Building the edges ────────────────────────────────────────

  private link(): void {
    this.nodes = [];
    this.byName.clear();
    this.byFile.clear();
    this.modelNodes.clear();
    this.out.clear();
    this.in.clear();
    this.aliasCache.clear();
    this.workspaces = null;

    const prefixes = this.routerPrefixes();

    for (const f of this.files.values()) {
      const list: GraphNode[] = [];
      const add = (decl: Decl, label: string) => {
        const node: GraphNode = { id: this.nodes.length, file: f.rel, decl, label };
        this.nodes.push(node);
        list.push(node);
        const same = this.byName.get(decl.name);
        if (same) same.push(node); else this.byName.set(decl.name, [node]);
      };
      const nameOf = (d: Decl): string => (d.name === "default" ? path.basename(f.rel).replace(SOURCE_EXT, "") : d.name);
      for (const d of f.parsed.decls) {
        let label = nameOf(d);
        for (let p = d.parent; p !== -1; p = f.parsed.decls[p].parent) label = `${nameOf(f.parsed.decls[p])} > ${label}`;
        if (d.kind === "route") {
          if (d.route) label = `${d.route.method} ${(prefixes.get(f.rel) ?? "") + (d.route.path === "/" && prefixes.has(f.rel) ? "" : d.route.path)}`;
          else label = `${d.name} ${nextPath(f.rel) ?? ""}`.trim();
        }
        if (d.kind === "model") label = d.modelName ?? d.name;
        add(d, label);
      }
      const lines = f.text.split("\n").length;
      add({ name: path.basename(f.rel), kind: "module", line: 1, endLine: lines, exported: false, parent: -1 }, f.rel);
      this.byFile.set(f.rel, list);
      for (const n of list) if (n.decl.kind === "model") this.modelNodes.set(n.decl.modelName ?? n.decl.name, n);
    }

    const routes = this.nodes
      .filter((n) => n.decl.kind === "route")
      .map((n) => { const [method, ...p] = n.label.split(" "); return { node: n, method, parts: segments(p.join(" ")) }; });

    const renders: Array<{ file: string; ref: Ref; target: GraphNode }> = [];
    const propCalls: Array<{ from: GraphNode; prop: string; component: GraphNode; line: number }> = [];

    for (const f of this.files.values()) {
      const nodes = this.byFile.get(f.rel)!;
      const moduleNode = nodes[nodes.length - 1];
      const at = (i: number) => (i === -1 ? moduleNode : nodes[i]);

      for (const r of f.parsed.refs) {
        const from = at(r.from);
        const hit = this.resolveRef(f, r);
        if (!hit) {
          // `onSave(order)` where onSave is one of the component's own props.
          if (r.kind === "call" && !r.object) {
            for (let d = r.from; d !== -1; d = f.parsed.decls[d].parent) {
              if (f.parsed.decls[d].props?.includes(r.name)) { propCalls.push({ from, prop: r.name, component: nodes[d], line: r.line }); break; }
            }
          }
          continue;
        }
        const { node, sure } = hit;
        if (node.id === from.id) continue;
        const k = node.decl.kind;
        if (k === "model") {
          const op = r.kind === "new" ? "new" : r.name;
          if (r.kind === "call" && r.object && (WRITES.has(op) || READS.has(op))) this.addEdge({ from: from.id, to: node.id, kind: WRITES.has(op) ? "writes" : "reads", line: r.line, sure, via: op });
          else if (r.kind === "new") this.addEdge({ from: from.id, to: node.id, kind: "writes", line: r.line, sure, via: "new" });
          else if (r.kind === "pass") this.addEdge({ from: from.id, to: node.id, kind: "passes", line: r.line, sure });
        } else if (r.kind === "type") {
          if (k === "interface" || k === "type" || k === "enum" || k === "class") this.addEdge({ from: from.id, to: node.id, kind: "types", line: r.line, sure });
        } else if (r.kind === "render") {
          this.addEdge({ from: from.id, to: node.id, kind: "renders", line: r.line, sure });
          renders.push({ file: f.rel, ref: r, target: node });
        } else if (r.kind === "pass") {
          if (["function", "component", "hook", "class", "method"].includes(k)) this.addEdge({ from: from.id, to: node.id, kind: "passes", line: r.line, sure });
        } else if (k !== "interface" && k !== "type") {
          this.addEdge({ from: from.id, to: node.id, kind: "calls", line: r.line, sure });
        }
      }

      for (const h of f.parsed.http) {
        const parts = segments(h.url);
        let matches = routes.filter((r) => (!h.method || r.method === h.method) && routeMatches(r.parts, parts));
        // `/api/orders/new` beats `/api/orders/:id` when both match.
        if (matches.length > 1) {
          const literal = (r: (typeof routes)[number]) => r.parts.filter((p, i) => p === parts[i]).length;
          const best = Math.max(...matches.map(literal));
          matches = matches.filter((r) => literal(r) === best);
        }
        for (const m of matches) {
          this.addEdge({ from: at(h.from).id, to: m.node.id, kind: "fetches", line: h.line, sure: !!h.method, via: m.node.label });
        }
      }
    }

    // A callback prop: whoever renders the component decides what onSave runs.
    const rendersOf = new Map<number, typeof renders>();
    for (const r of renders) { const l = rendersOf.get(r.target.id); if (l) l.push(r); else rendersOf.set(r.target.id, [r]); }
    for (const c of propCalls) {
      for (const r of rendersOf.get(c.component.id) ?? []) {
        const passed = r.ref.attrs?.[c.prop];
        const target = passed ? this.resolveName(r.file, r.ref.from, passed) : undefined;
        if (target && target.id !== c.from.id) this.addEdge({ from: c.from.id, to: target.id, kind: "callback", line: c.line, sure: true, via: c.prop });
      }
    }
  }

  private resolveRef(f: FileEntry, r: Ref): { node: GraphNode; sure: boolean } | undefined {
    if (!r.object) {
      const direct = this.resolveName(f.rel, r.from, r.name);
      if (direct) return { node: direct, sure: true };
      if (r.kind === "type" || r.kind === "render") return undefined;
      return this.fromHook(f, r.from, r.name);
    }
    // `new Order()` … `order.save()`, or a method on a document that was queried
    const doc = f.parsed.documents.get(r.object);
    if (doc && r.name === "save") {
      const model = this.resolveName(f.rel, r.from, doc);
      return model?.decl.kind === "model" ? { node: model, sure: true } : undefined;
    }
    if (r.object === "this") {
      for (let d = r.from; d !== -1 && d !== undefined; d = f.parsed.decls[d].parent) {
        if (f.parsed.decls[d].kind !== "class") continue;
        const own = this.byFile.get(f.rel)!.find((n) => n.decl.parent === d && n.decl.name === r.name);
        return own ? { node: own, sure: true } : undefined;
      }
      return undefined;
    }
    // `import * as orders from "./orders"; orders.create()`
    const imp = f.parsed.imports.get(r.object);
    if (imp?.name === "*") {
      const target = this.resolveModule(f.rel, imp.spec);
      const hit = target ? this.resolveExport(target, r.name) : undefined;
      if (hit) return { node: hit, sure: true };
    }
    const owner = this.resolveName(f.rel, r.from, r.object);
    if (owner) {
      if (owner.decl.kind === "model") return { node: owner, sure: true };
      const index = this.byFile.get(owner.file)!.indexOf(owner);
      const member = this.byFile.get(owner.file)!.find((n) => n.decl.parent === index && n.decl.name === r.name);
      if (member) return { node: member, sure: true };
      if (r.kind === "render") return { node: owner, sure: true };
      return undefined;
    }
    return this.fromHook(f, r.from, r.object, r.name);
  }

  /** `const { addOrder } = useOrders()` / `const orders = useOrders(); orders.addOrder()` -> addOrder's body. */
  private fromHook(f: FileEntry, from: number, local: string, member?: string): { node: GraphNode; sure: boolean } | undefined {
    const inScope = (owner: number) => {
      for (let d = from; ; d = f.parsed.decls[d].parent) {
        if (d === owner) return true;
        if (d === -1 || d === undefined) return false;
      }
    };
    const source = f.parsed.fromCall.find((s) => s.local === local && inScope(s.owner) && (member ? !s.prop : !!s.prop));
    if (!source) return undefined;
    const wanted = member ?? source.prop!;
    const hook = this.resolveName(f.rel, from, source.callee);
    if (!hook) return undefined;
    const isFn = (n: GraphNode) => ["function", "hook", "method"].includes(n.decl.kind);
    const sameFile = (this.byFile.get(hook.file) ?? []).filter((n) => n.decl.name === wanted && isFn(n));
    if (sameFile.length === 1) return { node: sameFile[0], sure: false };
    // A context's hook and its provider can live in different files: accept the name only when one function has it.
    const anywhere = (this.byName.get(wanted) ?? []).filter(isFn);
    return anywhere.length === 1 ? { node: anywhere[0], sure: false } : undefined;
  }

  /** Express routers mounted under a prefix: file -> "/api/orders". */
  private routerPrefixes(): Map<string, string> {
    const direct = new Map<string, { prefix: string; by: string }>();
    for (const f of this.files.values()) {
      for (const m of f.parsed.mounts) {
        const imp = f.parsed.imports.get(m.router);
        const target = imp ? this.resolveModule(f.rel, imp.spec) : undefined;
        if (target && target !== f.rel) direct.set(target, { prefix: m.prefix.replace(/\/$/, ""), by: f.rel });
      }
    }
    const out = new Map<string, string>();
    for (const file of direct.keys()) {
      let prefix = "";
      const seen = new Set<string>();
      for (let at: string | undefined = file; at && direct.has(at) && !seen.has(at); at = direct.get(at)!.by) {
        seen.add(at);
        prefix = direct.get(at)!.prefix + prefix;
      }
      out.set(file, prefix);
    }
    return out;
  }

  private addEdge(e: Edge): void {
    const list = this.out.get(e.from);
    if (list?.some((x) => x.to === e.to && x.kind === e.kind && x.line === e.line)) return;
    if (list) list.push(e); else this.out.set(e.from, [e]);
    const back = this.in.get(e.to);
    if (back) back.push(e); else this.in.set(e.to, [e]);
  }

  // ─── Questions ─────────────────────────────────────────────────

  named(name: string): GraphNode[] {
    return this.byName.get(name) ?? [];
  }

  inFile(rel: string): GraphNode[] {
    return this.byFile.get(rel) ?? [];
  }

  model(name: string): GraphNode | undefined {
    return this.modelNodes.get(name);
  }

  textOf(rel: string): string {
    return this.files.get(rel)?.text ?? "";
  }

  /** The declarations inside one (a component's handlers), itself first. */
  withNested(node: GraphNode): GraphNode[] {
    const list = this.inFile(node.file);
    const index = list.indexOf(node);
    const out = [node];
    list.forEach((n, i) => {
      if (i === index) return;
      for (let p = n.decl.parent; p !== -1; p = list[p].decl.parent) if (p === index) { out.push(n); break; }
    });
    return out;
  }

  /**
   * The shortest way from any of `from` to any of `to`, following what code
   * does (never type mentions). Certain edges are preferred over inferred ones
   * of the same length.
   */
  path(from: GraphNode[], to: GraphNode[], maxDepth = 12): Edge[] | undefined {
    const goal = new Set(to.map((n) => n.id));
    const cameBy = new Map<number, Edge | null>();
    let frontier: number[] = [];
    for (const n of from) for (const inner of this.withNested(n)) if (!cameBy.has(inner.id)) { cameBy.set(inner.id, null); frontier.push(inner.id); }
    for (let depth = 0; depth < maxDepth && frontier.length > 0; depth++) {
      const next: number[] = [];
      for (const id of frontier) {
        const edges = (this.out.get(id) ?? []).filter((e) => e.kind !== "types")
          .sort((a, b) => Number(b.sure) - Number(a.sure) || Number(b.kind === "writes") - Number(a.kind === "writes"));
        for (const e of edges) {
          if (cameBy.has(e.to)) continue;
          cameBy.set(e.to, e);
          if (goal.has(e.to)) {
            const steps: Edge[] = [];
            for (let at: Edge | null | undefined = e; at; at = cameBy.get(at.from)) steps.unshift(at);
            return steps;
          }
          next.push(e.to);
        }
      }
      frontier = next;
    }
    return undefined;
  }

  /** Everything that ends up running (or rendering) a declaration, nearest first. */
  dependents(node: GraphNode, maxDepth = 6): Array<{ node: GraphNode; edge: Edge; depth: number }> {
    const seen = new Set<number>(this.withNested(node).map((n) => n.id));
    const out: Array<{ node: GraphNode; edge: Edge; depth: number }> = [];
    let frontier = [...seen];
    for (let depth = 1; depth <= maxDepth && frontier.length > 0; depth++) {
      const next: number[] = [];
      for (const id of frontier) {
        for (const e of this.in.get(id) ?? []) {
          if (seen.has(e.from)) continue;
          seen.add(e.from);
          out.push({ node: this.nodes[e.from], edge: e, depth });
          next.push(e.from);
        }
      }
      frontier = next;
    }
    return out;
  }

  /** Test files that mention a name. */
  testsMentioning(names: string[]): string[] {
    if (!this.tests || Date.now() - this.tests.at > 30_000) {
      const list: Array<{ rel: string; text: string }> = [];
      for (const abs of this.testPaths) {
        try { list.push({ rel: path.relative(this.projectRoot, abs).split(path.sep).join("/"), text: fs.readFileSync(abs, "utf-8") }); } catch { /* gone */ }
      }
      this.tests = { at: Date.now(), list };
    }
    const res = names.filter((n) => n.length > 2).map((n) => new RegExp(`(?<![\\w$])${n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w$])`));
    return this.tests.list.filter((t) => res.some((re) => re.test(t.text))).map((t) => t.rel);
  }

  stats(): { files: number; declarations: number; links: number } {
    let links = 0;
    for (const l of this.out.values()) links += l.length;
    return { files: this.files.size, declarations: this.nodes.length - this.files.size, links };
  }
}

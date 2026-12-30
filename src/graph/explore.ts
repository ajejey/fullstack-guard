/**
 * graph/explore.ts
 *
 * One question, one answer: the code it is about, how the pieces reach each
 * other from the screen to the database, and what else depends on them.
 *
 * An agent answering "how does an order get saved?" otherwise greps for a
 * name, reads four files, greps again for the route and reads the model. The
 * question already says where to start: a symbol, a file, a route, a
 * Model.field, or plain words matched against names and paths.
 */

import * as path from "path";
import type { DbQueries } from "../db/queries.js";
import { checkContractsForModel } from "../analyzer/contract-checker.js";
import { resolveFieldPath } from "../analyzer/nested-change.js";
import { nextPath, type CodeGraph, type Edge, type GraphNode } from "./code-graph.js";
import { singular } from "../utils/words.js";
import type { FieldReads, FieldTracer } from "./field-reads.js";

const DEFAULT_CHARS = 20_000;
const MAX_ANCHORS = 6;
const WHOLE_FUNCTION_LINES = 70; // longer ones are cut to the lines that matter
const METHODS = "GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS";

const STOP = new Set(("a an the is are was were be been do does did done how what where when why who which that this these those it its of in on at to from for by with and or not no " +
  "if then so as into out up down get gets got go goes going can could should would will may might must have has had i we you they he she my our your their me us them there here " +
  "about after before between through over under all any each every some more most other than too very just also only same work works working happen happens show shows find tell explain " +
  "code file files function functions component components app project use uses used using make makes way thing things need needs want change changes changed affect affects break breaks please").split(" "));

const RUNS = new Set(["function", "component", "hook", "method", "route", "class"]);

/** Words that say data is being changed, so a function that writes the model fits better than one that shows it. */
const WRITING = new Set(["save", "create", "add", "update", "edit", "delete", "remove", "store", "insert", "place", "submit", "record", "cancel", "mark", "write", "send"].map((w) => stem(w)));
/** Stand-ins for the real thing. They lose to it unless the question asks for them. */
const STAND_IN = new Set(["preview", "demo", "mock", "example", "sample", "fixture", "seed", "script", "lab", "sandbox", "playground", "skeleton", "legacy", "old", "init", "migration", "migrate", "test"].map((w) => stem(w)));

/** Said one way in a question, written another way in code. By stem. */
const ALSO: Record<string, string[]> = { login: ["signin", "auth"], signin: ["login", "auth"], signup: ["regist"], regist: ["signup"], logout: ["signout"], signout: ["logout"], delet: ["remov"], remov: ["delet"] };
const speaksOf = (words: ReadonlySet<string>, s: string) => words.has(s) || (ALSO[s]?.some((x) => words.has(x)) ?? false);

/** saveOrderItems, SAVE_ORDER, order-items -> save order items */
function wordsOf(name: string): string[] {
  return name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 1);
}

/** Enough of a stem that saved, saving, saves and save meet. */
function stem(word: string): string {
  let w = singular(word);
  for (const end of ["ing", "ed", "er", "ation", "ion"]) if (w.length - end.length >= 3 && w.endsWith(end)) { w = w.slice(0, -end.length); break; }
  w = w.replace(/([^aeiou])\1$/, "$1");
  return w.length > 3 ? w.replace(/e$/, "") : w;
}

/** An inline sub-document's type can be a page of schema: its first words are enough here. */
const brief = (type: string, max = 40) => { const t = type.replace(/\s+/g, " "); return t.length > max ? t.slice(0, max) + "…" : t; };

interface Asked {
  nodes: GraphNode[];
  schemaModels: string[];
  files: string[];
  fields: Array<{ model: string; field: string; asked: string }>;
  words: string[];
  /** Names that could mean more than was picked: "handleSave: 12 more". */
  ambiguous: string[];
  unknown: string[];
}

export class Explorer {
  constructor(
    private readonly graph: CodeGraph,
    private readonly queries: DbQueries,
    private readonly tracer: FieldTracer,
  ) {}

  async answer(question: string, maxChars = DEFAULT_CHARS): Promise<string> {
    await this.graph.refresh();
    const asked = this.read(question);
    if (asked.nodes.length === 0 && asked.fields.length === 0 && asked.files.length === 0 && asked.schemaModels.length === 0) return this.nothing(question, asked);

    const head: string[] = [];
    const flows = this.flows(asked);
    const shown = this.toShow(asked, flows);
    let inferred = flows.some((f) => f.some((e) => !e.sure));

    if (asked.fields.length > 0) for (const f of asked.fields) head.push(...this.fieldSection(f), "");
    for (const name of asked.schemaModels) {
      const model = this.queries.getModel(name)!;
      head.push(`MODEL ${name}  (${model.filePath}:${model.lineNumber})`,
        `  Prisma schema fields only: ${model.fields.map((f) => `${f.name}${f.required ? "*" : ""}: ${f.type}${f.isArray ? "[]" : ""}`).join(", ")}`, "");
    }
    const models = asked.nodes.filter((n) => n.decl.kind === "model");
    for (const m of models) head.push(...this.modelSection(m), "");
    for (const f of asked.files) head.push(...this.fileSection(f), "");
    if (flows.length > 0) head.push(...this.flowSection(flows), "");

    const tail: string[] = [];
    const running = asked.nodes.filter((n) => n.decl.kind !== "model").slice(0, 4);
    for (const n of running) {
      const { lines, guessed } = this.dependentsSection(n);
      inferred ||= guessed;
      tail.push(...lines, "");
    }
    const notes: string[] = [];
    if (asked.ambiguous.length > 0) notes.push(`More than one thing has this name: ${asked.ambiguous.join("; ")}. Add a file or a second name to the question to pick.`);
    if (asked.unknown.length > 0) notes.push(`Not found in the code: ${asked.unknown.join(", ")}.`);
    if (inferred) notes.push(`"(inferred)" links were worked out from names, not followed through imports: check them before relying on them.`);
    notes.push("Read from the files on disk just now. Calls made through a variable decided at run time, or from outside this project, don't appear.");
    tail.push(...notes);

    const fixed = head.join("\n").length + tail.join("\n").length;
    const source = this.sourceSection(shown, asked, Math.max(2_000, maxChars - fixed - 200));
    const text = [...head, ...source, ...tail].join("\n").replace(/\n{3,}/g, "\n\n").trim();
    return text.length > maxChars ? text.slice(0, maxChars) + `\n\n(cut at ${maxChars} characters: ask about fewer things at once, or raise maxChars)` : text;
  }

  // ─── What the question is about ────────────────────────────────

  private read(question: string): Asked {
    const out: Asked = { nodes: [], schemaModels: [], files: [], fields: [], words: [], ambiguous: [], unknown: [] };
    let rest = question;
    const take = (re: RegExp, use: (m: RegExpMatchArray) => boolean) => {
      for (const m of [...rest.matchAll(re)]) if (use(m)) rest = rest.replace(m[0], " ");
    };
    const addNode = (n: GraphNode) => { if (!out.nodes.includes(n)) out.nodes.push(n); };

    // Files: components/OrderForm.tsx, OrderForm.tsx
    take(/[\w\-./\\[\]()@]*[\w\-\])]\.(?:[cm]?[jt]sx?)\b/g, (m) => {
      const wanted = m[0].replace(/\\/g, "/").replace(/^\.?\//, "");
      const hits = [...this.graph.files.keys()].filter((f) => f === wanted || f.endsWith("/" + wanted));
      if (hits.length === 0) return false;
      out.files.push(...hits.slice(0, 2));
      if (hits.length > 2) out.ambiguous.push(`${wanted} (${hits.length} files)`);
      return true;
    });

    // Routes and page addresses: POST /api/orders, /api/orders/[id], /orders
    take(new RegExp(`(?:\\b(${METHODS})\\s+)?(?<![\\w.])(/[\\w\\-.:\\[\\]{}$*]+(?:/[\\w\\-.:\\[\\]{}$*]+)*)`, "g"), (m) => {
      const hits = this.routesAt(m[2], m[1]);
      hits.slice(0, 4).forEach(addNode);
      if (hits.length > 4) out.ambiguous.push(`${m[2]} (${hits.length} routes)`);
      if (hits.length === 0) out.unknown.push(m[0].trim());
      return true;
    });

    // Order.items.price, Order.status, orderService.create
    take(/\b([A-Za-z_$][\w$]*)((?:\.[A-Za-z_$][\w$]*)+)(?:\(\))?/g, (m) => {
      const model = this.modelCalled(m[1]);
      const rest = m[2].slice(1);
      if (model) {
        const nested = rest.includes(".") ? resolveFieldPath(rest, model.name, (n) => this.queries.getModel(n)) : undefined;
        const owner = nested?.model ? this.queries.getModel(nested.model) : model;
        const field = nested?.field ?? rest;
        if (owner?.fields.some((f) => f.name === field)) {
          out.fields.push({ model: owner.name, field, asked: `${model.name}.${rest}` });
          return true;
        }
        if (/^[A-Z]/.test(m[1])) out.unknown.push(`${m[0]} (${model.name} has no such field)`);
      }
      const members = this.graph.named(rest.split(".").pop()!).filter((n) => {
        const parent = n.decl.parent === -1 ? undefined : this.graph.inFile(n.file)[n.decl.parent];
        return parent?.decl.name === m[1];
      });
      members.slice(0, 3).forEach(addNode);
      return members.length > 0;
    });

    // Symbols. A plain lower-case word is only one when written `like this` or like this().
    // "log in" is one word in code.
    rest = rest.replace(/\b(log|sign|check)(?:s|ged|ging|ed|ing)?[ -](in|up|out)\b/gi, (_, a: string, b: string) => (a + b).toLowerCase());
    const words = [...rest.matchAll(/`([^`]+)`|\b([A-Za-z_$][\w$]*)(\(\))?/g)];
    const plain: string[] = [];
    for (const m of words) {
      const name = (m[1] ?? m[2]).replace(/\(\)$/, "");
      const isCode = !!m[1] || !!m[3] || /[a-z][A-Z]|_|\$/.test(name);
      const model = /^[A-Z]/.test(name) || isCode ? this.modelCalled(name) : undefined;
      if (model) {
        const node = this.graph.model(model.name);
        if (node) addNode(node);
        else if (model.framework === "prisma" && !out.schemaModels.includes(model.name)) out.schemaModels.push(model.name);
        continue;
      }
      const hits = this.graph.named(name).filter((n) => n.decl.kind !== "module");
      if (hits.length > 0 && (isCode || (/^[A-Z]/.test(name) && !STOP.has(name.toLowerCase())))) {
        const best = this.pick(hits, question);
        best.forEach(addNode);
        if (hits.length > best.length && new Set(hits.map((h) => h.file)).size > 1) out.ambiguous.push(`${name} (also ${hits.filter((h) => !best.includes(h)).slice(0, 3).map((h) => `${h.file}:${h.decl.line}`).join(", ")}${hits.length - best.length > 3 ? `, ${hits.length - best.length - 3} more` : ""})`);
        continue;
      }
      if (isCode) { out.unknown.push(name); plain.push(...wordsOf(name)); } else plain.push(name.toLowerCase());
    }
    out.words = [...new Set(plain.filter((w) => w.length > 2 && !STOP.has(w)))];

    // Plain words find the start only when nothing was named, or add the other end when one thing was.
    const named = out.nodes.length + out.fields.length + out.files.length + out.schemaModels.length;
    if (out.words.length > 0 && named < 2) for (const n of this.byWords(out.words, named === 0 ? 4 : 1, named === 0 ? 0.4 : 0.75)) addNode(n);
    // "CartDrawer submitOrder": the handler was the point, the component only said where.
    out.nodes = out.nodes
      .filter((n) => !out.nodes.some((o) => o !== n && this.graph.withNested(n).includes(o)))
      .slice(0, MAX_ANCHORS);
    return out;
  }

  private modelCalled(name: string) {
    const exact = this.queries.getModel(name);
    if (exact) return exact;
    const node = this.graph.model(name);
    if (node) return this.queries.getModel(node.decl.modelName ?? name);
    // OrderModel, orders
    const bare = name.replace(/Model$/, "");
    return this.queries.getModel(bare) ?? (/^[a-z]+$/.test(name) ? undefined : this.queries.getModel(singular(bare)));
  }

  /** Several declarations share a name: the ones in a file the question hints at, then exported, then most used. */
  private pick(hits: GraphNode[], question: string): GraphNode[] {
    if (hits.length === 1) return hits;
    const hints = new Set(wordsOf(question).map(stem));
    const score = (n: GraphNode) =>
      wordsOf(n.file).filter((w) => hints.has(stem(w))).length * 3 +
      (n.decl.exported ? 2 : 0) + (RUNS.has(n.decl.kind) ? 2 : 0) + (n.decl.parent === -1 ? 1 : 0) +
      Math.min(3, Math.log2(1 + (this.graph.in.get(n.id)?.length ?? 0)));
    const ranked = hits.map((n) => ({ n, s: score(n) })).sort((a, b) => b.s - a.s);
    return ranked.filter((r) => r.s >= ranked[0].s - 0.5).slice(0, 2).map((r) => r.n);
  }

  private routesAt(asked: string, method?: string): GraphNode[] {
    const clean = (p: string) => p.replace(/\[{1,2}(?:\.\.\.)?([^\]]+)\]{1,2}/g, ":$1").replace(/\$?\{[^}]*\}/g, ":x").replace(/[.?]+$/, "").replace(/\/$/, "").split("/").filter(Boolean);
    const want = clean(asked);
    const same = (have: string[], whole: boolean) =>
      (whole ? have.length === want.length : have.length > want.length) && want.every((w, i) => have[i] === w || have[i].startsWith(":") || w.startsWith(":"));
    const routes: Array<{ n: GraphNode; parts: string[] }> = [];
    for (const n of this.graph.nodes) {
      if (n.decl.kind === "route") {
        const [m, p] = n.label.split(" ");
        if (!method || m === method) routes.push({ n, parts: clean(p ?? "") });
      } else if (n.decl.kind === "component" && n.decl.exported && n.decl.parent === -1 && /(^|\/)page\.[jt]sx?$/.test(n.file)) {
        if (!method) routes.push({ n, parts: clean(nextPath(n.file) ?? "") });
      }
    }
    const exact = routes.filter((r) => same(r.parts, true));
    const literal = exact.filter((r) => r.parts.every((p, i) => p === want[i]));
    if (literal.length > 0) return literal.map((r) => r.n);
    return (exact.length > 0 ? exact : routes.filter((r) => same(r.parts, false))).map((r) => r.n);
  }

  /** Declarations whose name, file and body speak about the same things as the question. */
  private byWords(words: string[], limit: number, need: number): GraphNode[] {
    const stems = [...new Set(words.map(stem))];
    const seen = new Map<string, number>();
    const cards: Array<{ n: GraphNode; name: Set<string>; file: Set<string> }> = [];
    for (const n of this.graph.nodes) {
      if (!RUNS.has(n.decl.kind) && n.decl.kind !== "model") continue;
      const name = new Set(wordsOf(n.label).map(stem));
      const file = new Set(wordsOf(n.file).map(stem));
      for (const s of stems) if (speaksOf(name, s) || speaksOf(file, s)) seen.set(s, (seen.get(s) ?? 0) + 1);
      cards.push({ n, name, file });
    }
    // "a guest books a home" is about the Booking model.
    const about = new Set(cards.filter((c) => c.n.decl.kind === "model" && [...c.name].every((w) => stems.includes(w))).map((c) => c.n.label));
    const nouns = new Set([...about].flatMap(wordsOf));
    // A model's name used as a verb ("book") says something is written, like "save" does.
    const writing = words.some((w) => WRITING.has(stem(w)) || (!nouns.has(singular(w)) && [...nouns].some((n) => stem(n) === stem(w))));
    const standIns = new Set(stems.filter((w) => STAND_IN.has(w)));
    /** Reads or writes a model the question names. */
    const touches = (n: GraphNode): number => {
      let best = 0;
      for (const inner of this.graph.withNested(n)) for (const e of this.graph.out.get(inner.id) ?? []) {
        if ((e.kind !== "writes" && e.kind !== "reads") || !about.has(this.graph.nodes[e.to].label)) continue;
        best = Math.max(best, e.kind === "writes" && writing ? 0.5 : 0.2);
      }
      return best;
    };
    // "how is an order saved": POST /api/orders is the answer more often than any function with "order" in its name.
    const verbs = words.some((w) => /^(delet|remov|cancel)/.test(w)) ? /^(DELETE|PATCH|POST) / : words.some((w) => /^(updat|edit|chang)/.test(w)) ? /^(PUT|PATCH) / : /^POST /;
    const answers = (n: GraphNode): boolean => {
      if (n.decl.kind !== "route" || !writing || !verbs.test(n.label)) return false;
      const last = n.label.split("/").filter((p) => p && !p.startsWith(":")).pop() ?? "";
      return [...about].some((m) => wordsOf(last).map(singular).join("") === m.toLowerCase());
    };
    const weight = (s: string) => Math.log(1 + cards.length / (1 + (seen.get(s) ?? 0)));
    const total = stems.filter((s) => seen.has(s)).reduce((a, s) => a + weight(s), 0);
    if (total === 0) return [];
    const scored = cards
      .map((c) => {
        const hit = stems.filter((s) => speaksOf(c.name, s) || speaksOf(c.file, s));
        const covered = hit.reduce((a, s) => a + weight(s) * (speaksOf(c.name, s) ? 1 : 0.6), 0) / total;
        return { ...c, covered: covered + (answers(c.n) ? 0.35 : 0) };
      })
      .filter((c) => c.covered >= need * 0.4)
      .sort((a, b) => b.covered - a.covered)
      .slice(0, 400)
      .map((c) => {
        const body = this.graph.textOf(c.n.file).split("\n").slice(c.n.decl.line - 1, c.n.decl.endLine).join("\n").toLowerCase();
        const inBody = stems.filter((s) => seen.has(s) && body.includes(s)).reduce((a, s) => a + weight(s), 0) / total;
        const extraName = Math.max(0, wordsOf(c.n.decl.name).length - 4) * 0.02;
        const prior = (c.n.decl.exported ? 0.06 : 0) + (c.n.decl.parent === -1 ? 0.04 : 0) + Math.min(0.08, (this.graph.in.get(c.n.id)?.length ?? 0) * 0.01) - (this.graph.in.has(c.n.id) || this.isEntry(c.n) ? 0 : 0.15);
        const standIn = [...c.name, ...c.file].some((w) => STAND_IN.has(w) && !standIns.has(w)) ? 0.35 : 0;
        const data = about.size > 0 ? touches(c.n) + (answers(c.n) ? 0.3 : 0) : 0;
        return { n: c.n, score: c.covered + inBody * 0.5 + prior + data - extraName - standIn, covered: c.covered + inBody * 0.4 + data * 0.5 };
      })
      .filter((c) => c.covered >= need)
      .sort((a, b) => b.score - a.score);
    if (process.env.FSG_DEBUG_EXPLORE) for (const c of scored.slice(0, 15)) process.stderr.write(`  ${c.score.toFixed(2)} ${c.covered.toFixed(2)} ${c.n.label} ${c.n.file}\n`);
    const out: GraphNode[] = [];
    for (const { n, score } of scored) {
      if (score < scored[0].score * 0.72 || out.length >= limit) break;
      // A handler inside something already picked adds nothing.
      if (out.some((o) => o.file === n.file && o.decl.line <= n.decl.line && o.decl.endLine >= n.decl.endLine)) continue;
      out.push(n);
    }
    return out;
  }

  // ─── How the pieces reach each other ───────────────────────────

  private flows(asked: Asked): Edge[][] {
    const found: Edge[][] = [];
    const add = (p: Edge[] | undefined) => {
      if (!p || p.length === 0) return;
      const key = p.map((e) => `${e.from}>${e.to}`).join("|");
      if (found.some((f) => f.map((e) => `${e.from}>${e.to}`).join("|").includes(key))) return;
      found.push(p);
    };
    const anchors = [...asked.nodes];
    for (const f of asked.fields) { const m = this.graph.model(f.model); if (m && !anchors.includes(m)) anchors.push(m); }

    for (const a of anchors) for (const b of anchors) {
      if (a === b || a.decl.kind === "model" || this.graph.withNested(a).includes(b)) continue;
      add(this.graph.path([a], [b]));
    }
    if (found.length > 0) {
      found.sort((a, b) => a.length - b.length);
      // The pieces join, but the first way stops short of the data: carry it on to there.
      const end = this.graph.nodes[found[0][found[0].length - 1].to];
      const on = RUNS.has(end.decl.kind) ? this.waysToData(end, asked)[0] : undefined;
      if (on && on.length <= 3) found[0] = [...found[0], ...on];
      return found.slice(0, 4);
    }

    // Nothing joins them (or there is one): from the screen that starts it, to the data it ends at.
    for (const a of asked.nodes.slice(0, 2)) {
      if (a.decl.kind === "model" || !RUNS.has(a.decl.kind)) continue;
      const down = this.waysToData(a, asked);
      const entry = this.entryPoints(a)[0];
      const up = entry ? this.graph.path([entry], [a]) : undefined;
      if (down.length > 0) for (const d of down.slice(0, up ? 2 : 3)) add(up && d === down[0] ? [...up, ...d] : d);
      else add(up);
    }
    return found.slice(0, 4);
  }

  /** The ways from a function, component or route to the models it ends at, the most fitting first. */
  private waysToData(a: GraphNode, asked: Asked): Edge[][] {
    const models = this.graph.nodes.filter((n) => n.decl.kind === "model");
    const said = new Set([...asked.words, ...asked.nodes.flatMap((n) => wordsOf(n.label)), ...wordsOf(a.file)].map(stem));
    const fits = (p: Edge[]) => {
      const last = p[p.length - 1];
      const words = wordsOf(this.graph.nodes[last.to].label).map(stem);
      // The model the question or the route is named after, then writes, then the shortest way.
      return (words.every((w) => said.has(w)) ? 10 : 0) + (last.kind === "writes" ? 2 : 0) - p.length;
    };
    return models
      .map((m) => this.graph.path([a], [m], 8))
      .filter((p): p is Edge[] => !!p)
      .sort((x, y) => fits(y) - fits(x));
  }

  /** Pages, routes and scripts that end up running it, nearest first. */
  private entryPoints(n: GraphNode): GraphNode[] {
    return this.graph.dependents(n, 8)
      .filter((d) => d.edge.kind !== "types")
      .map((d) => d.node)
      .filter((x) => this.isEntry(x));
  }

  private isEntry(n: GraphNode): boolean {
    return n.decl.kind === "route" || (n.decl.kind === "component" && n.decl.parent === -1 && /(^|\/)(page|layout)\.[jt]sx?$/.test(n.file)) || (n.decl.kind === "component" && /(^|\/)pages\//.test(n.file) && n.decl.exported);
  }

  private step(e: Edge): string {
    const to = this.graph.nodes[e.to];
    const what: Record<Edge["kind"], string> = {
      calls: `calls ${to.label}`, renders: `renders <${to.label}>`, passes: `hands over ${to.label}`, callback: `${e.via} is ${to.label}`,
      fetches: `requests ${e.via ?? to.label}`, reads: `reads ${to.label}${e.via ? `.${e.via}()` : ""}`, writes: `writes ${to.label}${e.via && e.via !== "new" ? `.${e.via}()` : ""}`, types: `uses the type ${to.label}`,
    };
    return `${what[e.kind]}${e.sure ? "" : " (inferred)"} on line ${e.line}`;
  }

  private at(n: GraphNode): string {
    return n.decl.kind === "module" ? n.file : `${n.file}:${n.decl.line}`;
  }

  private flowSection(flows: Edge[][]): string[] {
    const lines = ["HOW IT CONNECTS"];
    flows.forEach((f, i) => {
      if (i > 0) lines.push("");
      const first = this.graph.nodes[f[0].from];
      lines.push(`  ${first.label}  ${this.at(first)}`);
      for (const e of f) {
        const from = this.graph.nodes[e.from], to = this.graph.nodes[e.to];
        // Paths may leave from a function inside the last one: say which.
        const prev = f[f.indexOf(e) - 1];
        const inside = prev && prev.to !== e.from ? ` in ${from.label}:` : "";
        lines.push(`    ->${inside} ${this.step(e)}  [${this.at(to)}]`);
      }
    });
    return lines;
  }

  // ─── What depends on it ────────────────────────────────────────

  private dependentsSection(n: GraphNode): { lines: string[]; guessed: boolean } {
    const all = this.graph.dependents(n);
    const isType = ["interface", "type", "enum"].includes(n.decl.kind);
    const direct = all.filter((d) => d.depth === 1 && (isType || d.edge.kind !== "types"));
    const lines = [`WHAT DEPENDS ON ${n.label}  (${this.at(n)})`];
    if (direct.length === 0) {
      lines.push(this.isEntry(n) ? "  Nothing in this project calls it: it is where a request or a visit starts." : "  Nothing found. It may be unused, or used only through something decided at run time.");
      return { lines, guessed: false };
    }
    const verb: Partial<Record<Edge["kind"], string>> = { renders: "renders it", fetches: "requests it", passes: "hands it over", callback: "runs it as a callback", types: "uses it as a type" };
    const byFile = new Map<string, string[]>();
    for (const d of direct) {
      const list = byFile.get(d.node.file) ?? [];
      const name = d.node.decl.kind === "module" ? "top level" : d.node.label;
      list.push(`${name} line ${d.edge.line}${verb[d.edge.kind] ? `, ${verb[d.edge.kind]}` : ""}${d.edge.sure ? "" : " (inferred)"}`);
      byFile.set(d.node.file, list);
    }
    lines.push(`  Directly, ${direct.length} place${direct.length === 1 ? "" : "s"} in ${byFile.size} file${byFile.size === 1 ? "" : "s"}:`);
    for (const [file, uses] of [...byFile].slice(0, 14)) lines.push(`    ${file}: ${uses.slice(0, 3).join("; ")}${uses.length > 3 ? `; ${uses.length - 3} more` : ""}`);
    if (byFile.size > 14) lines.push(`    ... and ${byFile.size - 14} more files`);
    if (!isType) {
      const entries = [...new Set(this.entryPoints(n).map((e) => (e.decl.kind === "route" ? e.label : nextPath(e.file) ?? e.file)))];
      if (entries.length > 0) lines.push(`  Reached from ${entries.length} ${entries.length === 1 ? "page or route" : "pages and routes"}: ${entries.slice(0, 10).join(", ")}${entries.length > 10 ? `, ${entries.length - 10} more` : ""}`);
    }
    const tests = this.graph.testsMentioning(this.namesInTests(n));
    lines.push(tests.length > 0 ? `  Tests that mention it: ${tests.slice(0, 6).join(", ")}${tests.length > 6 ? `, ${tests.length - 6} more` : ""}` : "  No test mentions it.");
    return { lines, guessed: direct.some((d) => !d.edge.sure) };
  }

  /** What a test would write to reach it: its name, or for a route its address or its file. */
  private namesInTests(n: GraphNode): string[] {
    const file = n.file.replace(/\.\w+$/, "");
    if (n.decl.kind === "route") return [n.label.split(" ")[1]?.split("/:")[0] ?? "", file.replace(/^(src\/)?app\//, "")].filter((x) => x.length > 5);
    return [n.decl.name === "default" ? path.basename(file) : n.decl.name];
  }

  // ─── Models and fields ─────────────────────────────────────────

  private modelSection(node: GraphNode): string[] {
    const name = node.decl.modelName ?? node.decl.name;
    const model = this.queries.getModel(name);
    const lines = [`MODEL ${name}  (${this.at(node)})`];
    if (model) {
      const list = model.fields.filter((f) => !f.auto).map((f) => `${f.name}${f.required ? "*" : ""}: ${brief(f.type)}${f.isArray ? "[]" : ""}${f.ref ? ` -> ${f.ref}` : ""}`);
      lines.push(`  ${list.length} fields (* required): ${list.slice(0, 60).join(", ")}${list.length > 60 ? `, ${list.length - 60} more` : ""}`);
    }
    const uses = this.graph.in.get(node.id) ?? [];
    for (const kind of ["writes", "reads"] as const) {
      const mine = uses.filter((e) => e.kind === kind);
      if (mine.length === 0) continue;
      const names = [...new Set(mine.map((e) => { const f = this.graph.nodes[e.from]; return f.decl.kind === "module" ? f.file : f.decl.kind === "route" ? f.label : `${f.label} (${f.file})`; }))];
      lines.push(`  ${kind === "writes" ? "Written" : "Read"} by ${names.length}: ${names.slice(0, 12).join(", ")}${names.length > 12 ? `, ${names.length - 12} more` : ""}`);
    }
    const gaps = model ? checkContractsForModel(name, this.queries) : [];
    if (gaps.length > 0) lines.push(`  ${gaps.length} contract gap${gaps.length === 1 ? "" : "s"}: ${gaps.slice(0, 8).map((g) => g.fieldName).join(", ")}${gaps.length > 8 ? ", …" : ""} (check_contracts explains each)`);
    return lines;
  }

  private fieldReads(model: string, field: string): FieldReads {
    const owners = new Set(this.queries.getTypesByModel(model).map((t) => `${t.filePath}#${t.name}`));
    return this.tracer.trace(model, field, owners, this.queries.getModel(model)?.fields.map((f) => f.name) ?? []);
  }

  async usesOf(model: string, field: string, max?: number): Promise<string[]> {
    await this.graph.refresh();
    return this.fieldReadLines(model, field, max);
  }

  private fieldReadLines(model: string, field: string, max = 30): string[] {
    const { reads, unknown, otherOwner } = this.fieldReads(model, field);
    const byFile = new Map<string, typeof reads>();
    for (const r of reads) byFile.set(r.file, [...(byFile.get(r.file) ?? []), r]);
    const sure = reads.filter((r) => r.sure).length;
    const lines = [`  Read or written on ${reads.length} line${reads.length === 1 ? "" : "s"} in ${byFile.size} file${byFile.size === 1 ? "" : "s"} (${sure} certain, ${reads.length - sure} likely, marked ~):`];
    const ranked = [...byFile].sort((a, b) => Number(b[1].some((r) => r.sure)) - Number(a[1].some((r) => r.sure)));
    for (const [file, list] of ranked.slice(0, max)) {
      const shown = list.slice(0, 12).map((r) => `${r.sure ? "" : "~"}${r.line}${r.write ? " (set)" : ""}`).join(", ");
      const inside = [...new Set(list.map((r) => this.enclosing(file, r.line)?.label).filter(Boolean))].slice(0, 3).join(", ");
      lines.push(`    ${file}: ${shown}${list.length > 12 ? `, ${list.length - 12} more` : ""}${inside ? `  in ${inside}` : ""}`);
    }
    if (ranked.length > max) lines.push(`    ... and ${ranked.length - max} more files`);
    if (unknown.length > 0) lines.push(`  .${field} is also used in ${unknown.length} file${unknown.length === 1 ? "" : "s"} on something whose type isn't written down, so whose it is can't be told: ${unknown.slice(0, 6).map((u) => `${u.file}:${u.lines[0]}`).join(", ")}${unknown.length > 6 ? ", …" : ""}`);
    if (otherOwner > 0) lines.push(`  Left out: ${otherOwner} use${otherOwner === 1 ? "" : "s"} of .${field} that belong to other types.`);
    return lines;
  }

  private fieldSection(f: { model: string; field: string; asked: string }): string[] {
    const model = this.queries.getModel(f.model)!;
    const def = model.fields.find((x) => x.name === f.field)!;
    const lines = [`FIELD ${f.asked}${f.asked === `${f.model}.${f.field}` ? "" : ` (${f.model}.${f.field})`}`];
    lines.push(`  Schema: ${brief(def.type, 160)}${def.isArray ? "[]" : ""}${def.required ? ", required" : ""}${def.default ? `, default ${def.default}` : ""}  (${model.filePath})`);
    const types = this.queries.getTypesByModel(f.model);
    const has = types.filter((t) => t.fields.some((x) => x.name === f.field)), lacks = types.filter((t) => !has.includes(t));
    if (types.length > 0) lines.push(`  Types: ${has.map((t) => `${t.name} (${t.filePath})`).join(", ") || "none has it"}${lacks.length > 0 ? `; missing from ${lacks.map((t) => `${t.name} (${t.filePath})`).join(", ")}` : ""}`);
    lines.push(...this.fieldReadLines(f.model, f.field));
    const gap = checkContractsForModel(f.model, this.queries).find((g) => g.fieldName === f.field);
    if (gap) lines.push(`  Contract gap: ${gap.gapDetails}`);
    return lines;
  }

  private enclosing(file: string, line: number): GraphNode | undefined {
    let best: GraphNode | undefined;
    for (const n of this.graph.inFile(file)) {
      if (!RUNS.has(n.decl.kind) || n.decl.line > line || n.decl.endLine < line) continue;
      if (!best || n.decl.endLine - n.decl.line <= best.decl.endLine - best.decl.line) best = n;
    }
    return best;
  }

  private fileSection(file: string): string[] {
    const top = this.graph.inFile(file).filter((n) => n.decl.parent === -1 && n.decl.kind !== "module");
    const lines = [`FILE ${file}  (${this.graph.textOf(file).split("\n").length} lines)`];
    for (const n of top.slice(0, 30)) lines.push(`  ${n.decl.line}: ${n.decl.exported ? "export " : ""}${n.decl.kind} ${n.label}`);
    if (top.length > 30) lines.push(`  ... and ${top.length - 30} more`);
    const users = new Set<string>();
    for (const n of this.graph.inFile(file)) for (const e of this.graph.in.get(n.id) ?? []) { const f = this.graph.nodes[e.from].file; if (f !== file) users.add(f); }
    lines.push(users.size > 0 ? `  Used by ${users.size} file${users.size === 1 ? "" : "s"}: ${[...users].slice(0, 12).join(", ")}${users.size > 12 ? `, ${users.size - 12} more` : ""}` : "  No other file uses it.");
    return lines;
  }

  // ─── The code itself ───────────────────────────────────────────

  /** What was asked about first, then the stops on the way. */
  private toShow(asked: Asked, flows: Edge[][]): GraphNode[] {
    const out: GraphNode[] = [];
    const add = (n: GraphNode) => {
      if (n.decl.kind === "model" || n.decl.kind === "module" || out.includes(n)) return;
      if (out.some((o) => o.file === n.file && o.decl.line <= n.decl.line && o.decl.endLine >= n.decl.endLine)) return;
      out.push(n);
    };
    asked.nodes.forEach(add);
    for (const f of flows) {
      const stops = [this.graph.nodes[f[0].from], ...f.map((e) => this.graph.nodes[e.to])];
      stops.forEach((stop, i) => {
        // The path often leaves from a handler inside a component a thousand lines
        // long: that handler is the part worth reading.
        const leaves = f[i] ? this.graph.nodes[f[i].from] : undefined;
        const long = stop.decl.endLine - stop.decl.line > WHOLE_FUNCTION_LINES;
        add(long && leaves && leaves !== stop && leaves.file === stop.file ? leaves : stop);
      });
    }
    if (out.length === 0) for (const f of asked.files) this.graph.inFile(f).filter((n) => n.decl.exported && RUNS.has(n.decl.kind)).slice(0, 4).forEach(add);
    return out;
  }

  private sourceSection(shown: GraphNode[], asked: Asked, budget: number): string[] {
    if (shown.length === 0) return [];
    const lines = ["THE CODE"];
    const ids = new Set(shown.flatMap((n) => this.graph.withNested(n).map((x) => x.id)));
    for (const f of asked.fields) { const m = this.graph.model(f.model); if (m) ids.add(m.id); }
    for (const n of asked.nodes) ids.add(n.id);
    const stems = asked.words.map(stem);
    const skipped: string[] = [];
    let left = budget;
    shown.forEach((n, i) => {
      // What was asked about gets the most room; everything after shares what is left.
      const share = Math.max(700, Math.floor(left / Math.max(1, Math.min(4, shown.length - i))) );
      const block = this.excerpt(n, ids, stems, Math.min(share, left));
      const size = block.join("\n").length;
      if (left < 400 || size > left) { skipped.push(`${n.label} (${this.at(n)})`); return; }
      left -= size;
      lines.push(...block, "");
    });
    if (skipped.length > 0) lines.push(`  Not printed for length: ${skipped.join(", ")}`, "");
    return lines;
  }

  private excerpt(n: GraphNode, ids: Set<number>, stems: string[], budget: number): string[] {
    const all = this.graph.textOf(n.file).split("\n");
    const first = n.decl.line, last = Math.min(n.decl.endLine, all.length);
    const width = String(last).length;
    const show = (l: number) => `  ${String(l).padStart(width)}  ${all[l - 1].replace(/\s+$/, "").slice(0, 200)}`;
    const title = `  ${n.label}  ${n.file}:${first}-${last}`;
    const whole: number[] = [];
    for (let l = first; l <= last; l++) whole.push(l);
    if (whole.length <= WHOLE_FUNCTION_LINES && whole.reduce((a, l) => a + show(l).length + 1, title.length) <= budget) return [title, ...whole.map(show)];

    // Too long: the opening, then the lines that go somewhere we are showing or
    // use the question's words, best first until the room runs out.
    const rank = new Map<number, number>();
    const mark = (l: number, score: number, around: number) => {
      for (let k = Math.max(first, l - around); k <= Math.min(last, l + around); k++) rank.set(k, Math.max(rank.get(k) ?? 0, score - Math.abs(k - l) * 0.1));
    };
    for (let l = first; l < first + 6 && l <= last; l++) rank.set(l, 10);
    for (const inner of this.graph.withNested(n)) {
      for (const e of this.graph.out.get(inner.id) ?? []) {
        if (ids.has(e.to) && this.graph.nodes[e.to].file !== n.file) mark(e.line, 6, 3);
        else if (["fetches", "writes"].includes(e.kind)) mark(e.line, 5, 2);
        else if (e.kind === "reads") mark(e.line, 3, 1);
      }
    }
    for (let l = first; l <= last; l++) {
      const words = new Set(wordsOf(all[l - 1]).map(stem));
      const hits = stems.filter((s) => words.has(s)).length;
      if (hits > 0) mark(l, 1 + hits, 1);
    }
    const chosen = new Set<number>();
    let used = title.length + 60;
    for (const [l] of [...rank].sort((a, b) => b[1] - a[1] || a[0] - b[0])) {
      const cost = show(l).length + 1;
      if (used + cost > budget || chosen.size >= WHOLE_FUNCTION_LINES * 1.5) break;
      chosen.add(l);
      used += cost;
    }
    const out = [`${title}  (${chosen.size} of ${whole.length} lines)`];
    let prev = first - 1;
    for (const l of [...chosen].sort((a, b) => a - b)) {
      if (l > prev + 1) out.push(`  ${" ".repeat(width)}  ...`);
      out.push(show(l));
      prev = l;
    }
    if (prev < last) out.push(`  ${" ".repeat(width)}  ...`);
    return out;
  }

  private nothing(question: string, asked: Asked): string {
    const stems = [...new Set([...asked.words, ...asked.unknown].flatMap(wordsOf).map(stem))];
    const near = this.graph.nodes
      .filter((n) => RUNS.has(n.decl.kind) || n.decl.kind === "model")
      .map((n) => ({ n, s: stems.filter((s) => wordsOf(n.label + " " + n.file).map(stem).includes(s)).length }))
      .filter((x) => x.s > 0)
      .sort((a, b) => b.s - a.s)
      .slice(0, 8);
    const lines = [`Nothing in the code matches "${question}".`];
    if (near.length > 0) lines.push("Closest names:", ...near.map(({ n }) => `  ${n.label}  ${this.at(n)}`));
    lines.push(`Name a function, component, file, route ("POST /api/orders") or field ("Order.status"). ${this.graph.files.size} source files were searched.`);
    return lines.join("\n");
  }
}

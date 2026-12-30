/**
 * graph/symbols.ts
 *
 * "Where is this defined", "where is it used" and "what is in this project",
 * answered from the code graph. The TypeScript language server is exact about
 * these as well, but needs seconds to start and gigabytes to stay open on a
 * large app; it is asked only for what syntax and imports can't tell, such as
 * the uses of a method.
 */

import ts from "typescript";
import * as path from "path";
import type { CodeGraph, GraphNode } from "./code-graph.js";

interface Use { file: string; line: number; text: string; definition: boolean }

const KIND_ORDER = ["model", "component", "function", "class", "const", "interface", "type", "enum", "route", "method"];

export class Symbols {
  constructor(private readonly graph: CodeGraph) {}

  /** Declarations whose name matches: exact ones first, then those that start with it, then the rest. */
  async find(query: string, max: number): Promise<string[]> {
    await this.graph.refresh();
    const q = query.trim().toLowerCase();
    if (!q) return [];
    const rank = (n: GraphNode) => {
      const name = n.decl.name.toLowerCase();
      return (n.decl.name === query ? 0 : name === q ? 1 : name.startsWith(q) ? 2 : 3) * 100 + (n.decl.parent === -1 ? 0 : 50) + KIND_ORDER.indexOf(n.decl.kind);
    };
    return this.graph.nodes
      .filter((n) => n.decl.kind !== "module" && n.decl.kind !== "route" && n.decl.name.toLowerCase().includes(q))
      .sort((a, b) => rank(a) - rank(b) || a.decl.name.length - b.decl.name.length || a.file.localeCompare(b.file))
      .slice(0, max)
      .map((n) => {
        const inside = n.label.includes(" > ") ? `  (in ${n.label.split(" > ").slice(0, -1).join(" > ")})` : "";
        return `${n.decl.kind} ${n.decl.name === "default" ? n.label : n.decl.name} — ${n.file}:${n.decl.line}${inside}`;
      });
  }

  /** Every use of a top-level name, by following imports. Null when only the type checker can tell. */
  async references(name: string): Promise<string | null> {
    await this.graph.refresh();
    const targets = this.topLevel(name);
    if (targets.length === 0) return null;

    const { uses, done } = this.collect(name, targets);

    const word = new RegExp(`(?<![\\w$])${name.replace(/\$/g, "\\$")}(?![\\w$])`);
    const elsewhere = [...this.graph.files.keys()].filter((f) => !done.has(f) && word.test(this.graph.textOf(f)));
    const tests = this.graph.testsMentioning([name]);
    const byFile = new Map<string, Use[]>();
    for (const u of uses) byFile.set(u.file, [...(byFile.get(u.file) ?? []), u]);

    const count = uses.filter((u) => !u.definition).length;
    const lines = [`${name}: ${count} use${count === 1 ? "" : "s"} in ${byFile.size} file${byFile.size === 1 ? "" : "s"}${targets.length > 1 ? `, of ${targets.length} things with this name` : ""}`, ""];
    for (const t of targets) lines.push(`[DEF] ${t.file}:${t.decl.line} (${t.decl.kind})`);
    lines.push("");
    for (const [file, list] of byFile) {
      const shown = list.filter((u) => !u.definition);
      if (shown.length === 0) continue;
      lines.push(`${file} (${shown.length})`);
      for (const u of shown.slice(0, 15)) lines.push(`  ${u.line}: ${u.text}`);
      if (shown.length > 15) lines.push(`  ... and ${shown.length - 15} more`);
    }
    if (tests.length > 0) lines.push("", `Tests that mention it: ${tests.slice(0, 12).join(", ")}${tests.length > 12 ? `, ${tests.length - 12} more` : ""}`);
    if (elsewhere.length > 0) lines.push("", `The word is also in ${elsewhere.length} file${elsewhere.length === 1 ? "" : "s"} where it isn't this one (a comment, text, or something else with this name): ${elsewhere.slice(0, 8).join(", ")}${elsewhere.length > 8 ? ", …" : ""}`);
    return lines.join("\n");
  }

  /** "file:line" of every use, for measuring against the compiler. */
  async uses(name: string): Promise<Set<string>> {
    await this.graph.refresh();
    return new Set(this.collect(name, this.topLevel(name)).uses.filter((u) => !u.definition).map((u) => `${u.file}:${u.line}`));
  }

  private topLevel(name: string): GraphNode[] {
    return this.graph.named(name).filter((n) => n.decl.parent === -1 && n.decl.kind !== "module" && n.decl.kind !== "route");
  }

  private collect(name: string, targets: readonly GraphNode[]): { uses: Use[]; done: Set<string> } {
    const uses: Use[] = [];
    const done = new Set<string>();
    for (const target of targets) {
      for (const [file, entry] of this.graph.files) {
        const locals = new Set<string>();
        const spaces = new Set<string>();
        if (file === target.file) locals.add(name);
        for (const [local, imp] of entry.parsed.imports) {
          if (imp.name === "*") { if (this.graph.importedFrom(file, imp.spec, name) === target) spaces.add(local); }
          else if ((imp.name === name || imp.name === "default") && this.graph.resolveName(file, -1, local) === target) locals.add(local);
        }
        const reexported = entry.parsed.reexports.some((r) => (r.name ?? name) === name && this.graph.importedFrom(file, r.spec, name) === target);
        if (locals.size === 0 && spaces.size === 0 && !reexported) continue;
        done.add(file);
        uses.push(...this.usesIn(file, locals, spaces, target, reexported ? name : undefined));
      }
    }
    return { uses, done };
  }

  /** The project's folders and what their files export; one folder in detail when asked for. */
  async map(folder: string | undefined, maxChars = 20_000): Promise<string> {
    await this.graph.refresh();
    const under = folder?.replace(/\\/g, "/").replace(/^\.?\/|\/$/g, "");
    const files = [...this.graph.files.keys()].filter((f) => !under || f.startsWith(under + "/") || f === under).sort();
    if (files.length === 0) return `No source files in "${folder}".`;
    const exported = (f: string) => this.graph.inFile(f).filter((n) => n.decl.parent === -1 && n.decl.exported && n.decl.kind !== "module").map((n) => (n.decl.name === "default" ? path.basename(f).replace(/\.\w+$/, "") : n.label));
    const byDir = new Map<string, string[]>();
    for (const f of files) byDir.set(path.posix.dirname(f), [...(byDir.get(path.posix.dirname(f)) ?? []), f]);

    const full = [`${files.length} source files${under ? ` in ${under}` : ""}`, ""];
    for (const [dir, list] of byDir) {
      full.push(`${dir}/`);
      for (const f of list) { const names = exported(f); full.push(`  ${path.posix.basename(f)}${names.length > 0 ? `: ${names.slice(0, 12).join(", ")}${names.length > 12 ? ", …" : ""}` : ""}`); }
    }
    if (full.join("\n").length <= maxChars) return full.join("\n");

    // Too much for one answer: folders with their size, as deep as fits.
    for (let depth = 6; depth >= 1; depth--) {
      const counts = new Map<string, number>();
      for (const f of files) { const dir = path.posix.dirname(f).split("/").slice(0, depth + (under ? under.split("/").length : 0)).join("/"); counts.set(dir, (counts.get(dir) ?? 0) + 1); }
      const lines = [full[0], `Folders and how many files each holds. Pass "folder" to see what the files in one export.`, "", ...[...counts].sort((a, b) => a[0].localeCompare(b[0])).map(([d, n]) => `${d}/ (${n})`)];
      if (lines.join("\n").length <= maxChars || depth === 1) return lines.join("\n").slice(0, maxChars);
    }
    return full[0];
  }

  private usesIn(file: string, locals: ReadonlySet<string>, spaces: ReadonlySet<string>, target: GraphNode, reexport: string | undefined): Use[] {
    const text = this.graph.textOf(file);
    const rows = text.split("\n");
    const kind = /x$/.test(file) || /\.[cm]?js$/.test(file) ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind);
    const found = new Map<number, Use>();
    const add = (node: ts.Node, definition: boolean) => {
      const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
      if (!found.has(line)) found.set(line, { file, line, text: (rows[line - 1] ?? "").trim().slice(0, 160), definition });
    };
    const binds = (name: ts.BindingName | undefined): boolean =>
      !!name && (ts.isIdentifier(name) ? locals.has(name.text) : name.elements.some((e) => ts.isBindingElement(e) && binds(e.name)));
    /** A parameter or an inner variable of the same name hides it in here. */
    const hides = (n: ts.Node): boolean => {
      if (ts.isFunctionLike(n)) return n.parameters.some((p) => binds(p.name));
      if (ts.isBlock(n)) return n.statements.some((s) => (ts.isVariableStatement(s) && s.declarationList.declarations.some((d) => binds(d.name))) || (ts.isFunctionDeclaration(s) && binds(s.name)));
      return false;
    };
    const visit = (n: ts.Node): void => {
      if (hides(n)) return;
      if (ts.isIdentifier(n)) {
        const p = n.parent;
        if (ts.isPropertyAccessExpression(p) && p.name === n) { if (ts.isIdentifier(p.expression) && spaces.has(p.expression.text) && n.text === target.decl.name) add(n, false); return; }
        if (ts.isExportSpecifier(p)) { if (locals.has((p.propertyName ?? p.name).text) || (p.propertyName ?? p.name).text === reexport) add(n, false); return; }
        if (!locals.has(n.text)) return;
        const names = p as { name?: ts.Node };
        if ((ts.isPropertyAssignment(p) || ts.isPropertySignature(p) || ts.isPropertyDeclaration(p) || ts.isMethodDeclaration(p) || ts.isMethodSignature(p) || ts.isJsxAttribute(p) || ts.isEnumMember(p)) && names.name === n) return;
        if (ts.isBindingElement(p) && p.propertyName === n) return;
        const own = file === target.file && names.name === n && (ts.isFunctionDeclaration(p) || ts.isVariableDeclaration(p) || ts.isClassDeclaration(p) || ts.isInterfaceDeclaration(p) || ts.isTypeAliasDeclaration(p) || ts.isEnumDeclaration(p));
        add(n, own);
        return;
      }
      ts.forEachChild(n, visit);
    };
    ts.forEachChild(sf, visit);
    return [...found.values()].sort((a, b) => a.line - b.line);
  }
}

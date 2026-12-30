/**
 * morph/props-resolver.ts
 *
 * Reads the members of a props type from source text alone, with no type checker.
 *
 * Why this exists: asking ts-morph for a resolved type (`node.getType()`) builds the
 * TypeScript program and checker for the whole project, and on a 1,400 file Next.js app
 * that one decision costs about 2.8 GB of live heap, for the whole life of the server.
 * Nearly every props type is written out plainly (an inline object, or an interface /
 * type alias in the same file or one import away), so it can be read from the syntax tree.
 * Anything that genuinely needs type-level computation (Omit<...>, ComponentProps<...>,
 * library types, unions, mapped types) returns null and the caller falls back to the checker.
 */

import { Node, Project, SourceFile, SyntaxKind, TypeNode } from "ts-morph";
import * as path from "path";

export interface DeclaredProp {
  /** Type as written in the source (collapsed to one line), without any `| undefined` added. */
  type: string | undefined;
  optional: boolean;
}

export type DeclaredProps = Map<string, DeclaredProp>;

interface PathAlias {
  prefix: string;
  base: string;
}

interface ResolveContext {
  project: Project;
  aliases: PathAlias[];
}

const MAX_DEPTH = 6;

/** Files whose types were read to describe another file's props, since the last call. */
const consulted = new Set<string>();
export function takeConsulted(): string[] {
  const out = [...consulted];
  consulted.clear();
  return out;
}
const contexts = new WeakMap<Project, ResolveContext>();

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();
const unquote = (name: string) => name.replace(/^["'`]|["'`]$/g, "");
const norm = (p: string) => p.replace(/\\/g, "/");

function contextFor(project: Project): ResolveContext {
  let ctx = contexts.get(project);
  if (ctx) return ctx;
  const options = project.getCompilerOptions();
  const configDir = typeof options.configFilePath === "string" ? path.dirname(options.configFilePath) : process.cwd();
  const baseUrl = options.baseUrl ?? configDir;
  const aliases: PathAlias[] = [];
  for (const [pattern, targets] of Object.entries(options.paths ?? {})) {
    if (!pattern.endsWith("*") || !targets.length) continue;
    aliases.push({ prefix: pattern.slice(0, -1), base: path.resolve(baseUrl, targets[0].replace(/\*$/, "")) });
  }
  ctx = { project, aliases };
  contexts.set(project, ctx);
  return ctx;
}

/** The source file a module specifier points at, for relative paths and tsconfig `paths` aliases only. */
function resolveModuleFile(from: SourceFile, spec: string, ctx: ResolveContext): SourceFile | undefined {
  let base: string | undefined;
  if (spec.startsWith(".")) {
    base = path.resolve(path.dirname(from.getFilePath()), spec);
  } else {
    const alias = ctx.aliases.find((a) => spec.startsWith(a.prefix));
    if (alias) base = path.resolve(alias.base, spec.slice(alias.prefix.length));
  }
  if (!base) return undefined;
  const candidates = [`${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`].map(norm);
  for (const candidate of candidates) {
    const sf = ctx.project.getSourceFile(candidate);
    if (sf) { consulted.add(sf.getFilePath()); return sf; }
  }
  // A single-file refresh project does not hold its imports yet: parse the one file
  // that declares the props type (cheap) rather than fall back to the checker.
  for (const candidate of candidates) {
    const sf = ctx.project.addSourceFileAtPathIfExists(candidate);
    if (sf) { consulted.add(sf.getFilePath()); return sf; }
  }
  return undefined;
}

function merge(into: DeclaredProps, from: DeclaredProps): void {
  for (const [name, prop] of from) into.set(name, prop);
}

function membersOf(members: Node[]): DeclaredProps {
  const out: DeclaredProps = new Map();
  for (const member of members) {
    if (Node.isPropertySignature(member)) {
      out.set(unquote(member.getName()), {
        type: member.getTypeNode() ? oneLine(member.getTypeNode()!.getText()) : undefined,
        optional: member.hasQuestionToken(),
      });
    } else if (Node.isMethodSignature(member)) {
      const params = member.getParameters().map((p) => oneLine(p.getText())).join(", ");
      const returns = member.getReturnTypeNode()?.getText() ?? "void";
      out.set(unquote(member.getName()), { type: `(${params}) => ${oneLine(returns)}`, optional: member.hasQuestionToken() });
    }
  }
  return out;
}

function resolveNamed(name: string, sf: SourceFile, ctx: ResolveContext, depth: number, seen: Set<string>): DeclaredProps | null {
  const key = `${sf.getFilePath()}#${name}`;
  if (seen.has(key)) return null; // circular
  seen.add(key);

  const iface = sf.getInterface(name);
  if (iface) {
    if (iface.getTypeParameters().length > 0) return null;
    const out: DeclaredProps = new Map();
    for (const base of iface.getExtends()) {
      const expr = base.getExpression();
      if (base.getTypeArguments().length > 0 || !Node.isIdentifier(expr)) return null; // library or generic base
      const inherited = resolveNamed(expr.getText(), sf, ctx, depth + 1, seen);
      if (!inherited) return null;
      merge(out, inherited);
    }
    merge(out, membersOf(iface.getMembers()));
    return out;
  }

  const alias = sf.getTypeAlias(name);
  if (alias) {
    if (alias.getTypeParameters().length > 0) return null;
    return resolveTypeNode(alias.getTypeNode(), sf, ctx, depth + 1, seen);
  }

  // `import { Props } from "./x"` or `import { Props as P } from "@/x"`
  for (const imp of sf.getImportDeclarations()) {
    for (const named of imp.getNamedImports()) {
      const local = named.getAliasNode()?.getText() ?? named.getName();
      if (local !== name) continue;
      const target = resolveModuleFile(sf, imp.getModuleSpecifierValue(), ctx);
      return target ? resolveNamed(named.getName(), target, ctx, depth + 1, seen) : null;
    }
  }
  return null;
}

function resolveTypeNode(node: TypeNode | undefined, sf: SourceFile, ctx: ResolveContext, depth: number, seen: Set<string>): DeclaredProps | null {
  if (!node || depth > MAX_DEPTH) return null;
  switch (node.getKind()) {
    case SyntaxKind.TypeLiteral:
      return membersOf((node as import("ts-morph").TypeLiteralNode).getMembers());
    case SyntaxKind.ParenthesizedType:
      return resolveTypeNode((node as import("ts-morph").ParenthesizedTypeNode).getTypeNode(), sf, ctx, depth + 1, seen);
    case SyntaxKind.IntersectionType: {
      const out: DeclaredProps = new Map();
      for (const part of (node as import("ts-morph").IntersectionTypeNode).getTypeNodes()) {
        const resolved = resolveTypeNode(part, sf, ctx, depth + 1, seen);
        if (!resolved) return null;
        merge(out, resolved);
      }
      return out;
    }
    case SyntaxKind.TypeReference: {
      const ref = node as import("ts-morph").TypeReferenceNode;
      const name = ref.getTypeName();
      const args = ref.getTypeArguments();
      if (args.length > 0) return resolveUtility(name.getText().replace(/^React\./, ""), args, sf, ctx, depth, seen);
      // React.HTMLAttributes and other library types: leave them to the checker.
      if (!Node.isIdentifier(name)) return null;
      return resolveNamed(name.getText(), sf, ctx, depth + 1, seen);
    }
    default:
      return null; // unions, mapped, conditional, typeof, ...
  }
}

/** `'a'` or `'a' | 'b'` as a list of keys; null for anything computed (keyof T, a type alias). */
function literalKeys(node: TypeNode): string[] | null {
  if (Node.isLiteralTypeNode(node)) {
    const lit = node.getLiteral();
    return Node.isStringLiteral(lit) ? [lit.getLiteralValue()] : null;
  }
  if (Node.isUnionTypeNode(node)) {
    const keys: string[] = [];
    for (const part of node.getTypeNodes()) {
      const k = literalKeys(part);
      if (!k) return null;
      keys.push(...k);
    }
    return keys;
  }
  return null;
}

/**
 * The few generic wrappers props are routinely written with, which only reshape keys:
 * Readonly, Partial, Required, Pick, Omit, PropsWithChildren. Next.js generates
 * `Readonly<{ children: React.ReactNode }>` for every layout. Anything else is computed
 * by the checker.
 */
function resolveUtility(name: string, args: TypeNode[], sf: SourceFile, ctx: ResolveContext, depth: number, seen: Set<string>): DeclaredProps | null {
  const inner = () => resolveTypeNode(args[0], sf, ctx, depth + 1, seen);
  switch (name) {
    case "Readonly":
      return args.length === 1 ? inner() : null;
    case "Partial":
    case "Required": {
      const r = args.length === 1 ? inner() : null;
      if (!r) return null;
      for (const [k, v] of r) r.set(k, { ...v, optional: name === "Partial" });
      return r;
    }
    case "PropsWithChildren": {
      const r = args.length === 1 ? inner() : null;
      if (!r) return null;
      if (!r.has("children")) r.set("children", { type: "ReactNode", optional: true });
      return r;
    }
    case "Pick":
    case "Omit": {
      if (args.length !== 2) return null;
      const r = inner();
      const keys = literalKeys(args[1]);
      if (!r || !keys) return null;
      const wanted = new Set(keys);
      for (const k of [...r.keys()]) if (wanted.has(k) !== (name === "Pick")) r.delete(k);
      return r;
    }
    default:
      return null;
  }
}

/**
 * The declared members of a props type, or null when only the type checker can tell.
 * `sf` is the file the type annotation is written in.
 */
export function resolveDeclaredProps(typeNode: TypeNode | undefined, sf: SourceFile): DeclaredProps | null {
  return resolveTypeNode(typeNode, sf, contextFor(sf.getProject()), 0, new Set());
}

/**
 * `const X: React.FC<Props> = (...) => ...` types its parameter through the variable,
 * not the parameter: the props type is the wrapper's argument.
 */
export function componentWrapperPropsType(fn: Node): TypeNode | undefined {
  const decl = fn.getParent();
  if (!decl || !Node.isVariableDeclaration(decl)) return undefined;
  const t = decl.getTypeNode();
  if (!t || !Node.isTypeReference(t)) return undefined;
  const wrapper = t.getTypeName().getText().replace(/^React\./, "");
  if (!["FC", "FunctionComponent", "VFC", "NextPage"].includes(wrapper)) return undefined;
  return t.getTypeArguments()[0];
}

/**
 * The text the checker would print for a prop: `T | undefined` when it is optional and has no default.
 * Written types are used as they appear in the source.
 */
export function propTypeText(declared: DeclaredProp | undefined, hasDefault: boolean): string | undefined {
  if (!declared?.type) return undefined;
  if (declared.optional && !hasDefault && !/\bundefined\b/.test(declared.type)) return `${declared.type} | undefined`;
  return declared.type;
}

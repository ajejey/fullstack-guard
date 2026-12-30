/**
 * graph/parse-file.ts
 *
 * Reads one source file into plain facts: what it declares, what each
 * declaration calls, renders, fetches and passes on, and how names got into
 * scope. No type checker and no other file is consulted, so it costs a few
 * milliseconds and the syntax tree can be dropped straight away. Joining the
 * facts of all files into a graph is code-graph.ts's job.
 */

import { ts } from "ts-morph";

export type SymbolKind =
  | "function" | "component" | "hook" | "class" | "method"
  | "interface" | "type" | "enum" | "const" | "model" | "route" | "module";

export interface Decl {
  name: string;
  kind: SymbolKind;
  line: number;
  endLine: number;
  exported: boolean;
  /** Index of the declaration this one sits inside, or -1. */
  parent: number;
  /** For a model: the name it is registered under (`model("Order", …)`). */
  modelName?: string;
  /** For an Express route: "GET /:id" split up. A Next.js route gets its path from the file. */
  route?: { method: string; path: string };
  /** The return type as written, when there is one. */
  returns?: string;
  /** The parameter types as written, in order. */
  params?: string[];
  /** Parameters and plain variables of a function: inside it these hide an import or outer function of the same name. */
  locals?: string[];
  /** Names a component takes from its props, so a call to one can be followed to whoever passed it. */
  props?: string[];
}

export type RefKind = "call" | "new" | "render" | "pass" | "type";

export interface Ref {
  /** Index of the declaration the reference is in, or -1 for module level. */
  from: number;
  kind: RefKind;
  name: string;
  /** `orderService` in `orderService.create()`. */
  object?: string;
  line: number;
  /** For a render: props given a plain name, `onSave={handleSave}` -> { onSave: "handleSave" }. */
  attrs?: Record<string, string>;
}

export interface HttpCall {
  from: number;
  /** Undefined when the method is decided at run time. */
  method?: string;
  /** With every `${…}` turned into `:x` and the query string cut. */
  url: string;
  line: number;
}

export interface ParsedFile {
  decls: Decl[];
  refs: Ref[];
  http: HttpCall[];
  /** local name -> where it comes from */
  imports: Map<string, { spec: string; name: string }>;
  /** exported name -> local name */
  exports: Map<string, string>;
  reexports: Array<{ spec: string; name?: string; as?: string }>;
  /** `const { addOrder } = useOrders()`: addOrder comes out of useOrders. */
  fromCall: Array<{ owner: number; local: string; callee: string; prop?: string }>;
  /** `const order = await Order.findOne()`: order is a document of Order. */
  documents: Map<string, string>;
  /** `app.use("/api/orders", ordersRouter)` */
  mounts: Array<{ prefix: string; router: string }>;
}

const HTTP_VERBS = new Set(["get", "post", "put", "patch", "delete", "head", "options"]);
const NEXT_HANDLERS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);
/** Wrappers whose result is still the function they were given. */
const FUNCTION_WRAPPERS = new Set(["useCallback", "memo", "forwardRef", "cache", "debounce", "throttle", "asyncHandler", "catchAsync", "observer", "after"]);
const ROUTER_NAME = /^(router|app|route|server|api)$|[rR]outer$|[rR]outes$/;

export function scriptKindOf(file: string): ts.ScriptKind {
  if (file.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (/\.(jsx?|mjs|cjs)$/.test(file)) return ts.ScriptKind.JSX;
  return ts.ScriptKind.TS;
}

export function parseSource(file: string, text: string): ts.SourceFile {
  return ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, scriptKindOf(file));
}

/** `a`, or the `a` at the bottom of `a.b.c`. */
function leftmost(node: ts.Expression): string | undefined {
  let n: ts.Node = node;
  while (ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n) || ts.isNonNullExpression(n) || ts.isParenthesizedExpression(n) || ts.isAwaitExpression(n)) n = n.expression;
  if (ts.isIdentifier(n)) return n.text;
  return n.kind === ts.SyntaxKind.ThisKeyword ? "this" : undefined;
}

function unwrap(node: ts.Expression): ts.Expression {
  let n = node;
  while (ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isSatisfiesExpression(n) || ts.isNonNullExpression(n) || ts.isAwaitExpression(n)) n = n.expression;
  return n;
}

function calleeName(call: ts.CallExpression): string | undefined {
  const c = unwrap(call.expression);
  if (ts.isIdentifier(c)) return c.text;
  if (ts.isPropertyAccessExpression(c)) return c.name.text;
  return undefined;
}

type Fn = ts.FunctionDeclaration | ts.FunctionExpression | ts.ArrowFunction | ts.MethodDeclaration;

/** The function a variable holds: written directly, or through useCallback / memo / withAuth(…). */
function functionIn(init: ts.Expression | undefined): Fn | undefined {
  if (!init) return undefined;
  const e = unwrap(init);
  if (ts.isArrowFunction(e) || ts.isFunctionExpression(e)) return e;
  if (ts.isCallExpression(e)) {
    const name = calleeName(e) ?? "";
    if (FUNCTION_WRAPPERS.has(name) || /^with[A-Z]/.test(name)) {
      for (const a of e.arguments) {
        const inner = functionIn(a);
        if (inner) return inner;
      }
    }
  }
  return undefined;
}

/** `/api/orders/${id}?full=1` -> `/api/orders/:x`; undefined when it isn't a path. */
export function urlOf(node: ts.Expression | undefined): string | undefined {
  if (!node) return undefined;
  const e = unwrap(node);
  let raw: string;
  if (ts.isStringLiteralLike(e)) raw = e.text;
  else if (ts.isTemplateExpression(e)) {
    raw = e.head.text + e.templateSpans.map((s) => ":x" + s.literal.text).join("");
  } else if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = urlOf(e.left);
    if (left === undefined) {
      const right = urlOf(e.right);
      return right?.startsWith("/") ? right : undefined;
    }
    raw = left + (urlOf(e.right) ?? ":x");
  } else return undefined;
  // `${API_URL}/orders`: the base address is a variable, the path is what follows.
  raw = raw.replace(/^:x(?=\/)/, "").replace(/^https?:\/\/[^/]+/, "").split(/[?#]/)[0];
  if (!raw.startsWith("/") || raw.startsWith("//") || /\s/.test(raw)) return undefined;
  // `/api/orders${query}` glues a query string on, it is not another path segment.
  return raw.replace(/([^/]):x/g, "$1").replace(/(.)\/+$/, "$1");
}

function stringProp(obj: ts.Expression | undefined, key: string): { found: boolean; value?: string } {
  if (!obj || !ts.isObjectLiteralExpression(obj)) return { found: false };
  for (const p of obj.properties) {
    if (p.name && ts.isIdentifier(p.name) && p.name.text === key) {
      if (ts.isPropertyAssignment(p) && ts.isStringLiteralLike(p.initializer)) return { found: true, value: p.initializer.text };
      return { found: true };
    }
  }
  return { found: false };
}

/** `mongoose.model("Order", …)`, `models.Order || model("Order", …)` -> "Order". */
function modelNameIn(node: ts.Expression): string | undefined {
  const e = unwrap(node);
  if (ts.isBinaryExpression(e)) return modelNameIn(e.right) ?? modelNameIn(e.left);
  if (ts.isConditionalExpression(e)) return modelNameIn(e.whenFalse) ?? modelNameIn(e.whenTrue);
  if (ts.isCallExpression(e) && calleeName(e) === "model" && e.arguments.length >= 2) {
    const first = e.arguments[0];
    if (ts.isStringLiteralLike(first)) return first.text;
  }
  return undefined;
}

export function parseFile(file: string, text: string): ParsedFile {
  const sf = parseSource(file, text);
  const out: ParsedFile = {
    decls: [], refs: [], http: [], imports: new Map(), exports: new Map(), reexports: [],
    fromCall: [], documents: new Map(), mounts: [],
  };
  const lineOf = (pos: number) => sf.getLineAndCharacterOfPosition(pos).line + 1;
  const isNextRoute = /(^|\/)route\.[cm]?[jt]sx?$/.test(file);

  const declare = (name: string, kind: SymbolKind, node: ts.Node, parent: number, extra: Partial<Decl> = {}): number => {
    out.decls.push({ name, kind, line: lineOf(node.getStart(sf)), endLine: lineOf(node.getEnd()), exported: false, parent, ...extra });
    return out.decls.length - 1;
  };
  const ref = (from: number, kind: RefKind, name: string, node: ts.Node, more: Partial<Ref> = {}) => {
    out.refs.push({ from, kind, name, line: lineOf(node.getStart(sf)), ...more });
  };

  const hasExport = (n: ts.Node) => ts.canHaveModifiers(n) && !!ts.getModifiers(n)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
  const hasDefault = (n: ts.Node) => ts.canHaveModifiers(n) && !!ts.getModifiers(n)?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword);
  const noteExport = (n: ts.Node, name: string) => {
    if (!hasExport(n)) return;
    out.exports.set(hasDefault(n) ? "default" : name, name);
  };

  const containsJsx = (n: ts.Node): boolean => {
    let found = false;
    const look = (c: ts.Node) => {
      if (found) return;
      if (ts.isJsxElement(c) || ts.isJsxSelfClosingElement(c) || ts.isJsxFragment(c)) { found = true; return; }
      ts.forEachChild(c, look);
    };
    look(n);
    return found;
  };

  const functionKind = (name: string, fn: Fn): SymbolKind => {
    if (/^use[A-Z]/.test(name)) return "hook";
    if (/^[A-Z]/.test(name) && fn.body && containsJsx(fn.body)) return "component";
    return "function";
  };

  const propNames = (fn: Fn): string[] | undefined => {
    const p = fn.parameters[0];
    if (!p || !ts.isObjectBindingPattern(p.name)) return undefined;
    return p.name.elements.map((e) => (e.name && ts.isIdentifier(e.name) ? e.name.text : "")).filter(Boolean);
  };

  const boundNames = (b: ts.BindingName): string[] =>
    ts.isIdentifier(b) ? [b.text] : b.elements.flatMap((e) => (ts.isBindingElement(e) ? boundNames(e.name) : []));

  const declareFunction = (name: string, fn: Fn, span: ts.Node, parent: number): number => {
    const kind = isNextRoute && parent === -1 && NEXT_HANDLERS.has(name) ? "route" : functionKind(name, fn);
    return declare(name, kind, span, parent, {
      locals: fn.parameters.flatMap((p) => boundNames(p.name)),
      returns: fn.type?.getText(sf).replace(/\s+/g, " "),
      params: fn.parameters.some((p) => p.type) ? fn.parameters.map((p) => p.type?.getText(sf).replace(/\s+/g, " ") ?? "") : undefined,
      props: kind === "component" ? propNames(fn) : undefined,
    });
  };

  const visitFunction = (fn: Fn, owner: number) => {
    for (const p of fn.parameters) visit(p, owner);
    if (fn.type) visit(fn.type, owner);
    if (fn.body) visit(fn.body, owner);
  };

  /** `Order` in `await Order.find({…}).sort().lean()`: the first call is made on the model itself. */
  const queriedModel = (init: ts.Expression): string | undefined => {
    let e = unwrap(init);
    while (ts.isCallExpression(e) && ts.isPropertyAccessExpression(e.expression)) {
      const target = unwrap(e.expression.expression);
      if (ts.isIdentifier(target)) return /^[A-Z]/.test(target.text) ? target.text : undefined;
      e = target;
    }
    return ts.isNewExpression(e) && ts.isIdentifier(e.expression) ? e.expression.text : undefined;
  };

  /** `await import("./x")`, or the same inside parentheses with `.default` after it. */
  const dynamicImport = (init: ts.Expression): { spec: string; member?: string } | undefined => {
    let e = unwrap(init);
    let member: string | undefined;
    if (ts.isPropertyAccessExpression(e)) { member = e.name.text; e = unwrap(e.expression); }
    if (!ts.isCallExpression(e)) return undefined;
    const isImport = e.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(e.expression) && e.expression.text === "require");
    const arg = e.arguments[0];
    return isImport && arg && ts.isStringLiteralLike(arg) ? { spec: arg.text, member } : undefined;
  };

  const visitVariable = (v: ts.VariableDeclaration, owner: number) => {
    if (v.type) visit(v.type, owner);
    const init = v.initializer;
    const top = owner === -1;

    if (init) {
      const imported = dynamicImport(init);
      if (imported) {
        if (ts.isIdentifier(v.name)) {
          out.imports.set(v.name.text, { spec: imported.spec, name: imported.member ?? "*" });
        } else if (ts.isObjectBindingPattern(v.name)) {
          for (const el of v.name.elements) {
            if (ts.isIdentifier(el.name)) out.imports.set(el.name.text, { spec: imported.spec, name: el.propertyName && ts.isIdentifier(el.propertyName) ? el.propertyName.text : el.name.text });
          }
        }
        return;
      }
    }

    const isFunction = ts.isIdentifier(v.name) && !!functionIn(init);
    if (!top && !isFunction) out.decls[owner].locals?.push(...boundNames(v.name));

    if (ts.isIdentifier(v.name)) {
      const name = v.name.text;
      const statement = v.parent.parent;
      const fn = functionIn(init);
      if (fn) {
        const id = declareFunction(name, fn, top ? statement : v, owner);
        if (top) noteExport(statement, name);
        // useCallback's dependency list and withAuth's options belong to the owner.
        visitFunction(fn, id);
        return;
      }
      if (init) {
        const model = modelNameIn(init);
        if (model) {
          declare(name, "model", v, owner, { modelName: model });
          if (top) noteExport(statement, name);
          visit(init, owner);
          return;
        }
        if (top) {
          const id = declare(name, "const", statement, -1);
          noteExport(statement, name);
          const e = unwrap(init);
          // `export const orderService = { async create() {…}, list: () => … }`
          if (ts.isObjectLiteralExpression(e)) {
            for (const p of e.properties) {
              const key = p.name && (ts.isIdentifier(p.name) || ts.isStringLiteralLike(p.name)) ? p.name.text : undefined;
              const method = ts.isMethodDeclaration(p) ? p : ts.isPropertyAssignment(p) ? functionIn(p.initializer) : undefined;
              if (key && method) visitFunction(method, declareFunction(key, method, p, id));
              else visit(p, id);
            }
            return;
          }
          visit(init, id);
          return;
        }
        const queried = queriedModel(init);
        if (queried) out.documents.set(name, queried);
        const e = unwrap(init);
        if (ts.isCallExpression(e) && ts.isIdentifier(e.expression)) out.fromCall.push({ owner, local: name, callee: e.expression.text });
      }
    } else if (ts.isObjectBindingPattern(v.name) && init) {
      const e = unwrap(init);
      if (ts.isCallExpression(e) && ts.isIdentifier(e.expression)) {
        for (const el of v.name.elements) {
          if (!ts.isIdentifier(el.name)) continue;
          out.fromCall.push({ owner, local: el.name.text, callee: e.expression.text, prop: el.propertyName && ts.isIdentifier(el.propertyName) ? el.propertyName.text : el.name.text });
        }
      }
    }
    if (init) visit(init, owner);
  };

  const visitCall = (call: ts.CallExpression, owner: number) => {
    const callee = unwrap(call.expression);
    const name = calleeName(call);
    // `String(x).trim()` is a method on something unnamed ("?"), never a local function called trim.
    const object = ts.isPropertyAccessExpression(callee) ? leftmost(callee.expression) ?? "?" : undefined;
    const args = call.arguments;

    // Express: router.get("/path", …handlers) and app.use("/prefix", router)
    if (ts.isPropertyAccessExpression(callee) && object && ROUTER_NAME.test(object) && args.length >= 2 && ts.isIdentifier(unwrap(callee.expression))) {
      const first = args[0];
      const routePath = ts.isStringLiteralLike(first) ? first.text : undefined;
      if (routePath !== undefined && name && HTTP_VERBS.has(name)) {
        const method = name.toUpperCase();
        const id = declare(`${method} ${routePath}`, "route", call, owner, { route: { method, path: routePath } });
        for (const a of args.slice(1)) {
          const e = unwrap(a);
          if (ts.isIdentifier(e)) ref(id, "call", e.text, e);
          else if (ts.isPropertyAccessExpression(e)) ref(id, "call", e.name.text, e, { object: leftmost(e.expression) });
          else visit(a, id);
        }
        return;
      }
      if (routePath !== undefined && name === "use") {
        for (const a of args.slice(1)) {
          const e = unwrap(a);
          if (ts.isIdentifier(e)) out.mounts.push({ prefix: routePath, router: e.text });
        }
      }
    }

    // A request: fetch("/api/orders", { method: "POST" }), axios.post(…), useSWR("/api/…"), apiFetch(…)
    const url = urlOf(args[0]);
    if (url && name && (url.includes("/api/") || /fetch|axios|request|swr|query|mutation/i.test(name) || (object !== undefined && HTTP_VERBS.has(name) && !ROUTER_NAME.test(object)))) {
      let method: string | undefined;
      if (HTTP_VERBS.has(name)) method = name.toUpperCase();
      else {
        const options = args.slice(1).map((a) => stringProp(unwrap(a), "method")).find((r) => r.found);
        // No options, or options written out without a method: a GET. Options held in a variable: unknown.
        const opaque = args.slice(1).some((a) => { const e = unwrap(a); return !ts.isObjectLiteralExpression(e) && !ts.isArrowFunction(e); });
        method = options ? options.value?.toUpperCase() : opaque && !/swr/i.test(name) ? undefined : "GET";
      }
      out.http.push({ from: owner, method, url, line: lineOf(call.getStart(sf)) });
    }

    if (name) ref(owner, "call", name, call, object ? { object } : {});
    if (!ts.isIdentifier(callee)) visit(call.expression, owner);
    for (const a of args) {
      const e = unwrap(a);
      if (ts.isIdentifier(e)) ref(owner, "pass", e.text, e);
      else visit(a, owner);
    }
    call.typeArguments?.forEach((t) => visit(t, owner));
  };

  const visitJsx = (el: ts.JsxOpeningElement | ts.JsxSelfClosingElement, owner: number) => {
    const attrs: Record<string, string> = {};
    for (const a of el.attributes.properties) {
      if (ts.isJsxAttribute(a) && a.initializer && ts.isJsxExpression(a.initializer) && a.initializer.expression) {
        const e = unwrap(a.initializer.expression);
        if (ts.isIdentifier(e)) {
          attrs[a.name.getText(sf)] = e.text;
          ref(owner, "pass", e.text, e);
        } else visit(e, owner);
      } else if (ts.isJsxSpreadAttribute(a)) visit(a.expression, owner);
    }
    const tag = el.tagName;
    if (ts.isIdentifier(tag)) {
      if (/^[A-Z]/.test(tag.text)) ref(owner, "render", tag.text, el, { attrs });
    } else if (ts.isPropertyAccessExpression(tag)) {
      ref(owner, "render", tag.name.text, el, { object: leftmost(tag.expression), attrs });
    }
  };

  function visit(node: ts.Node, owner: number): void {
    if (ts.isFunctionDeclaration(node)) {
      const name = node.name?.text ?? "default";
      const id = declareFunction(name, node, node, owner);
      if (owner === -1) noteExport(node, name);
      visitFunction(node, id);
      return;
    }
    if (ts.isVariableStatement(node)) {
      node.declarationList.declarations.forEach((v) => visitVariable(v, owner));
      return;
    }
    if (ts.isVariableDeclaration(node)) { visitVariable(node, owner); return; }
    if (ts.isClassDeclaration(node)) {
      const name = node.name?.text ?? "default";
      const id = declare(name, "class", node, owner);
      if (owner === -1) noteExport(node, name);
      node.heritageClauses?.forEach((h) => h.types.forEach((t) => { if (ts.isIdentifier(t.expression)) ref(id, "call", t.expression.text, t); }));
      for (const m of node.members) {
        const key = m.name && ts.isIdentifier(m.name) ? m.name.text : ts.isConstructorDeclaration(m) ? "constructor" : undefined;
        if (key && ts.isMethodDeclaration(m)) visitFunction(m, declare(key, "method", m, id, { returns: m.type?.getText(sf) }));
        else if (key && ts.isPropertyDeclaration(m) && functionIn(m.initializer)) visitFunction(functionIn(m.initializer)!, declare(key, "method", m, id));
        else visit(m, id);
      }
      return;
    }
    if (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) || ts.isEnumDeclaration(node)) {
      const kind = ts.isInterfaceDeclaration(node) ? "interface" : ts.isEnumDeclaration(node) ? "enum" : "type";
      const id = declare(node.name.text, kind, node, owner);
      if (owner === -1) noteExport(node, node.name.text);
      ts.forEachChild(node, (c) => visit(c, id));
      return;
    }
    if (ts.isImportDeclaration(node)) {
      const spec = ts.isStringLiteralLike(node.moduleSpecifier) ? node.moduleSpecifier.text : "";
      const clause = node.importClause;
      if (!spec || !clause) return;
      if (clause.name) out.imports.set(clause.name.text, { spec, name: "default" });
      const named = clause.namedBindings;
      if (named && ts.isNamespaceImport(named)) out.imports.set(named.name.text, { spec, name: "*" });
      else if (named) for (const el of named.elements) out.imports.set(el.name.text, { spec, name: (el.propertyName ?? el.name).text });
      return;
    }
    if (ts.isExportDeclaration(node)) {
      const spec = node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier) ? node.moduleSpecifier.text : undefined;
      if (node.exportClause && ts.isNamedExports(node.exportClause)) {
        for (const el of node.exportClause.elements) {
          const local = (el.propertyName ?? el.name).text;
          if (spec) out.reexports.push({ spec, name: local, as: el.name.text });
          else out.exports.set(el.name.text, local);
        }
      } else if (spec) out.reexports.push({ spec });
      return;
    }
    if (ts.isExportAssignment(node)) {
      const e = unwrap(node.expression);
      if (ts.isIdentifier(e)) { out.exports.set("default", e.text); return; }
      const model = modelNameIn(e);
      if (model) {
        declare(model, "model", node, -1, { modelName: model });
        out.exports.set("default", model);
        return;
      }
      const fn = functionIn(e);
      if (fn) {
        const id = declareFunction("default", fn, node, -1);
        out.exports.set("default", "default");
        visitFunction(fn, id);
        return;
      }
      // export default memo(OrderCard)
      if (ts.isCallExpression(e) && e.arguments[0] && ts.isIdentifier(unwrap(e.arguments[0]))) out.exports.set("default", (unwrap(e.arguments[0]) as ts.Identifier).text);
      visit(node.expression, owner);
      return;
    }
    // CommonJS: module.exports = X, module.exports = { a, b }, exports.a = …
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isPropertyAccessExpression(node.left)) {
      const left = node.left.getText(sf);
      const right = unwrap(node.right);
      if (left === "module.exports") {
        if (ts.isIdentifier(right)) out.exports.set("default", right.text);
        else if (ts.isObjectLiteralExpression(right)) {
          for (const p of right.properties) {
            if (ts.isShorthandPropertyAssignment(p)) out.exports.set(p.name.text, p.name.text);
            else if (ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && ts.isIdentifier(p.initializer)) out.exports.set(p.name.text, p.initializer.text);
          }
        } else {
          const model = modelNameIn(right);
          if (model) { declare(model, "model", node, -1, { modelName: model }); out.exports.set("default", model); return; }
        }
      } else {
        const m = left.match(/^(?:module\.)?exports\.(\w+)$/);
        const fn = m ? functionIn(right) : undefined;
        if (m && fn) {
          const id = declareFunction(m[1], fn, node, -1);
          out.exports.set(m[1], m[1]);
          visitFunction(fn, id);
          return;
        }
      }
    }
    if (ts.isCallExpression(node)) { visitCall(node, owner); return; }
    if (ts.isNewExpression(node)) {
      const e = unwrap(node.expression);
      if (ts.isIdentifier(e)) ref(owner, "new", e.text, node);
      node.arguments?.forEach((a) => visit(a, owner));
      node.typeArguments?.forEach((t) => visit(t, owner));
      return;
    }
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) { visitJsx(node, owner); return; }
    if (ts.isShorthandPropertyAssignment(node)) { ref(owner, "pass", node.name.text, node); return; }
    if (ts.isPropertyAssignment(node)) {
      const e = unwrap(node.initializer);
      if (ts.isIdentifier(e)) ref(owner, "pass", e.text, e);
      else visit(node.initializer, owner);
      return;
    }
    // onClick={ready ? save : undefined}, onSave ?? saveLocally
    if (ts.isConditionalExpression(node) || (ts.isBinaryExpression(node) && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.AmpersandAmpersandToken].includes(node.operatorToken.kind))) {
      const parts = ts.isConditionalExpression(node) ? [node.whenTrue, node.whenFalse] : [node.left, node.right];
      if (ts.isConditionalExpression(node)) visit(node.condition, owner);
      for (const p of parts) {
        const e = unwrap(p);
        if (ts.isIdentifier(e)) ref(owner, "pass", e.text, e);
        else visit(p, owner);
      }
      return;
    }
    if (ts.isTypeReferenceNode(node)) {
      const n = node.typeName;
      if (ts.isIdentifier(n)) ref(owner, "type", n.text, node);
      node.typeArguments?.forEach((t) => visit(t, owner));
      return;
    }
    ts.forEachChild(node, (c) => visit(c, owner));
  }

  ts.forEachChild(sf, (c) => visit(c, -1));
  for (const local of out.exports.values()) {
    for (const d of out.decls) if (d.parent === -1 && d.name === local) d.exported = true;
  }
  return out;
}

/**
 * graph/field-reads.ts
 *
 * Every place that reads or writes one model's field, by working out what the
 * thing before the dot is.
 *
 *   order.items.forEach((item) => total += item.price)
 *
 * A text search finds `.price` on forty unrelated objects, and the component
 * index looked only at the variable's name, so it never saw loop variables at
 * all. This follows `item` back to `order.items`, `order` to its annotation,
 * `Order` through the import to the interface, and `items` to `OrderItem[]`.
 * It is a small part of what the type checker does, done from the syntax of
 * the few files that mention the field, so it answers in a second or two
 * without loading the project's types.
 *
 * Three answers, never mixed up: `sure` (the type was followed all the way),
 * likely (worked out from names or from an object's shape), and unknown (the
 * field is read there, but on something whose type isn't written anywhere).
 */

import { ts } from "ts-morph";
import type { ModelField } from "../db/queries.js";
import type { CodeGraph, GraphNode } from "./code-graph.js";
import { singular } from "../utils/words.js";
import { parseSource } from "./parse-file.js";

export interface FieldRead {
  file: string;
  line: number;
  sure: boolean;
  write: boolean;
}

export interface FieldReads {
  reads: FieldRead[];
  /** Files that use the field name on something that could not be identified. */
  unknown: Array<{ file: string; lines: number[] }>;
  /** How many uses belong to some other type and were left out. */
  otherOwner: number;
}

type GetModel = (name: string) => { name: string; fields: ModelField[] } | undefined;

/** What an expression is: a written type as seen from a file, or a document (or list) of a model. */
type Place = { file: string; text: string } | { model: string; list: boolean };

const SAME_LIST = new Set(["filter", "slice", "sort", "reverse", "concat", "toSorted", "toReversed", "lean", "select", "limit", "skip", "exec", "populate", "session", "clone", "splice"]);
const ONE_OF = new Set(["find", "at", "pop", "shift", "findLast"]);
const CALLBACK_ON_ITEM = new Set(["map", "forEach", "filter", "find", "findIndex", "findLast", "some", "every", "flatMap", "sort", "toSorted"]);
const TRANSPARENT = new Set(["Promise", "Readonly", "Partial", "Required", "NonNullable", "Awaited", "Omit", "Pick", "HydratedDocument", "LeanDocument", "WithId", "DeepPartial", "PropsWithChildren", "FC", "FunctionComponent"]);
const LISTS = new Set(["Array", "ReadonlyArray", "Set", "ReadonlySet", "Iterable"]);
const RECORDS = new Set(["Record", "Map", "ReadonlyMap"]);
const FIND_ONE = /^(findOne|findById|findOneAnd|findByIdAnd|create|exists)/;

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

const typeCache = new Map<string, ts.TypeNode | undefined>();
function parseType(text: string): ts.TypeNode | undefined {
  if (typeCache.has(text)) return typeCache.get(text);
  const sf = ts.createSourceFile("t.ts", `type T = ${text}`, ts.ScriptTarget.Latest, true);
  const s = sf.statements[0];
  const node = s && ts.isTypeAliasDeclaration(s) ? s.type : undefined;
  if (typeCache.size > 5000) typeCache.clear();
  typeCache.set(text, node);
  return node;
}

export class FieldTracer {
  private trees = new Map<string, { text: string; sf: ts.SourceFile }>();
  private depth = 0;

  constructor(private readonly graph: CodeGraph, private readonly getModel: GetModel) {}

  // ─── Following a type ──────────────────────────────────────────

  private tree(file: string): ts.SourceFile {
    const text = this.graph.textOf(file);
    const known = this.trees.get(file);
    if (known && known.text === text) return known.sf;
    const sf = parseSource(file, text);
    if (this.trees.size > 60) this.trees.clear(); // syntax trees are big; these are re-made in milliseconds
    this.trees.set(file, { text, sf });
    return sf;
  }

  private typeDecl(file: string, name: string): GraphNode | undefined {
    const n = this.graph.resolveName(file, -1, name);
    return n && ["interface", "type", "class"].includes(n.decl.kind) ? n : undefined;
  }

  private declNode(n: GraphNode): ts.InterfaceDeclaration | ts.TypeAliasDeclaration | ts.ClassDeclaration | undefined {
    let found: any;
    ts.forEachChild(this.tree(n.file), (c) => {
      if ((ts.isInterfaceDeclaration(c) || ts.isTypeAliasDeclaration(c) || ts.isClassDeclaration(c)) && c.name?.text === n.decl.name) found ??= c;
    });
    return found;
  }

  /**
   * One step down a type: the type of `field`, and the named type that
   * declares it. `[]` steps into a list.
   */
  private stepType(file: string, node: ts.TypeNode, field: string, owner: string | undefined, depth = 0): { place?: Place; owner?: string } | undefined {
    if (depth > 12) return undefined;
    const again = (n: ts.TypeNode, o = owner, f = file) => this.stepType(f, n, field, o, depth + 1);
    const at = (n: ts.TypeNode): { place: Place } => ({ place: { file, text: n.getText() } });

    if (ts.isParenthesizedTypeNode(node)) return again(node.type);
    if (ts.isTypeOperatorNode(node)) return again(node.type);
    if (ts.isUnionTypeNode(node) || ts.isIntersectionTypeNode(node)) {
      for (const t of node.types) {
        const hit = again(t);
        if (hit) return hit;
      }
      return undefined;
    }
    if (ts.isArrayTypeNode(node)) return field === "[]" ? at(node.elementType) : undefined;
    if (ts.isTupleTypeNode(node)) return field === "[]" && node.elements[0] ? at(node.elements[0] as ts.TypeNode) : undefined;
    if (ts.isIndexedAccessTypeNode(node)) {
      const key = ts.isLiteralTypeNode(node.indexType) && ts.isStringLiteral(node.indexType.literal) ? node.indexType.literal.text : ts.isLiteralTypeNode(node.indexType) || node.indexType.kind === ts.SyntaxKind.NumberKeyword ? "[]" : undefined;
      const inner = key ? this.stepType(file, node.objectType, key, undefined, depth + 1)?.place : undefined;
      return inner ? this.step(inner, field, depth + 1) : undefined;
    }
    if (ts.isTypeLiteralNode(node)) return this.member(file, node.members, field, owner);
    if (!ts.isTypeReferenceNode(node)) return undefined;

    const name = ts.isIdentifier(node.typeName) ? node.typeName.text : node.typeName.right.text;
    const args = node.typeArguments ?? [];
    if (args.length > 0 && TRANSPARENT.has(name)) return again(args[0]);
    if (args.length > 0 && LISTS.has(name)) return field === "[]" ? at(args[0]) : undefined;
    if (args.length > 1 && RECORDS.has(name)) return field === "[]" ? at(args[1]) : undefined;
    if (args.length > 0 && /Ref(Object)?$/.test(name)) return field === "current" ? at(args[0]) : undefined;
    const decl = this.typeDecl(file, name);
    if (!decl) return undefined;
    return this.stepDecl(decl, field, depth + 1);
  }

  private stepDecl(decl: GraphNode, field: string, depth: number): { place?: Place; owner?: string } | undefined {
    const node = this.declNode(decl);
    const key = `${decl.file}#${decl.decl.name}`;
    if (!node) return undefined;
    if (ts.isTypeAliasDeclaration(node)) return this.stepType(decl.file, node.type, field, ts.isTypeLiteralNode(node.type) || ts.isIntersectionTypeNode(node.type) ? key : undefined, depth + 1);
    const own = this.member(decl.file, node.members as unknown as ts.NodeArray<ts.TypeElement>, field, key);
    if (own) return own;
    for (const h of node.heritageClauses ?? []) {
      for (const t of h.types) {
        if (!ts.isIdentifier(t.expression)) continue;
        // `extends Omit<Order, "id">`: the members come from the first argument.
        const base = TRANSPARENT.has(t.expression.text) && t.typeArguments?.[0]
          ? this.stepType(decl.file, t.typeArguments[0], field, undefined, depth + 1)
          : (() => { const d = this.typeDecl(decl.file, t.expression.getText()); return d && depth < 12 ? this.stepDecl(d, field, depth + 1) : undefined; })();
        if (base) return base;
      }
    }
    return undefined;
  }

  private member(file: string, members: ts.NodeArray<ts.TypeElement>, field: string, owner?: string): { place?: Place; owner?: string } | undefined {
    for (const m of members) {
      if (m.name && (ts.isIdentifier(m.name) || ts.isStringLiteralLike(m.name)) && m.name.text === field) {
        const type = (m as ts.PropertySignature).type;
        return { place: type ? { file, text: type.getText() } : undefined, owner: owner ?? "inline" };
      }
    }
    return undefined;
  }

  /** The type of `field` on a place, and who declares it ("lib/types.ts#Order", "model:Order"). */
  private step(place: Place, field: string, depth = 0): { place?: Place; owner?: string } | undefined {
    if ("model" in place) {
      if (field === "[]") return place.list ? { place: { model: place.model, list: false } } : undefined;
      if (place.list) return undefined;
      const model = this.getModel(place.model);
      const f = model?.fields.find((x) => x.name === field);
      if (!model || !f) return undefined;
      const named = f.type.match(/^(\w+?)Schema$/);
      const sub = (named && this.getModel(named[1])) || this.getModel(`${model.name}.${field}`);
      return { place: sub ? { model: sub.name, list: f.isArray } : undefined, owner: `model:${model.name}` };
    }
    const node = parseType(place.text);
    return node ? this.stepType(place.file, node, field, undefined, depth) : undefined;
  }

  // ─── Following an expression ───────────────────────────────────

  /** The parameter or variable that `name` refers to at a point in the file. */
  private declarationOf(name: string, from: ts.Node): ts.BindingElement | ts.ParameterDeclaration | ts.VariableDeclaration | undefined {
    const inBinding = (b: ts.BindingName, whole: ts.ParameterDeclaration | ts.VariableDeclaration): any => {
      if (ts.isIdentifier(b)) return b.text === name ? whole : undefined;
      for (const el of b.elements) {
        if (!ts.isBindingElement(el)) continue;
        if (ts.isIdentifier(el.name)) { if (el.name.text === name) return el; }
        else { const inner = inBinding(el.name, whole); if (inner) return inner; }
      }
      return undefined;
    };
    const inList = (list: ts.VariableDeclarationList) => {
      for (const v of list.declarations) { const hit = inBinding(v.name, v); if (hit) return hit; }
      return undefined;
    };
    for (let n: ts.Node | undefined = from.parent; n; n = n.parent) {
      if (ts.isFunctionLike(n)) for (const p of n.parameters) { const hit = inBinding(p.name, p); if (hit) return hit; }
      if ((ts.isForOfStatement(n) || ts.isForInStatement(n) || ts.isForStatement(n)) && n.initializer && ts.isVariableDeclarationList(n.initializer)) {
        const hit = inList(n.initializer);
        if (hit) return hit;
      }
      if (ts.isBlock(n) || ts.isSourceFile(n) || ts.isCaseClause(n) || ts.isDefaultClause(n)) {
        for (const s of n.statements) if (ts.isVariableStatement(s)) { const hit = inList(s.declarationList); if (hit) return hit; }
      }
    }
    return undefined;
  }

  private bindingPlace(file: string, el: ts.BindingElement): Place | undefined {
    const pattern = el.parent;
    const whole = pattern.parent;
    if (ts.isArrayBindingPattern(pattern)) {
      if (!ts.isVariableDeclaration(whole) || !whole.initializer) return undefined;
      const init = whole.initializer;
      // const [orders, setOrders] = useState<Order[]>([])
      if (ts.isCallExpression(init) && /^(React\.)?useState$/.test(init.expression.getText())) {
        if (pattern.elements.indexOf(el) !== 0) return undefined;
        if (init.typeArguments?.[0]) return { file, text: init.typeArguments[0].getText() };
        const first = init.arguments[0];
        return first && !ts.isFunctionLike(first) ? this.exprPlace(file, first) : undefined;
      }
      const list = this.exprPlace(file, init);
      return list && this.step(list, "[]")?.place;
    }
    if (el.dotDotDotToken) return this.patternPlace(file, pattern);
    const from = this.patternPlace(file, pattern);
    const key = el.propertyName && ts.isIdentifier(el.propertyName) ? el.propertyName.text : ts.isIdentifier(el.name) ? el.name.text : undefined;
    return from && key ? this.step(from, key)?.place : undefined;
  }

  /** What an object pattern is taken out of. */
  private patternPlace(file: string, pattern: ts.BindingPattern): Place | undefined {
    const whole = pattern.parent;
    return ts.isBindingElement(whole) ? this.bindingPlace(file, whole) : this.holderPlace(file, whole);
  }

  /** The type of a whole parameter or variable. */
  private holderPlace(file: string, d: ts.ParameterDeclaration | ts.VariableDeclaration): Place | undefined {
    if (d.type) return { file, text: d.type.getText() };
    if (ts.isVariableDeclaration(d)) {
      const loop = d.parent.parent;
      if (ts.isForOfStatement(loop)) {
        const list = this.exprPlace(file, loop.expression);
        return list && this.step(list, "[]")?.place;
      }
      return d.initializer ? this.exprPlace(file, d.initializer) : undefined;
    }
    const fn = d.parent;
    const index = (fn as ts.SignatureDeclaration).parameters.indexOf(d);
    const call = fn.parent;
    // const Card: React.FC<Props> = ({ order }) => …
    if (ts.isVariableDeclaration(call) && call.type && index === 0) return { file, text: call.type.getText() };
    if (!ts.isCallExpression(call) || !(call.arguments as readonly ts.Node[]).includes(fn)) return undefined;
    const callee = call.expression;
    if (ts.isPropertyAccessExpression(callee)) {
      const method = callee.name.text;
      if (method === "then") return index === 0 ? this.exprPlace(file, callee.expression) : undefined;
      const both = method === "sort" || method === "toSorted";
      if ((CALLBACK_ON_ITEM.has(method) && (index === 0 || (both && index === 1))) || (method === "reduce" && index === 1)) {
        const list = this.exprPlace(file, callee.expression);
        return list && this.step(list, "[]")?.place;
      }
      return undefined;
    }
    // setOrders((prev) => …)
    if (ts.isIdentifier(callee) && index === 0) return this.statePlace(file, callee);
    return undefined;
  }

  /** For `setOrders`: the type held by its useState. */
  private statePlace(file: string, setter: ts.Identifier): Place | undefined {
    const el = this.declarationOf(setter.text, setter);
    if (!el || !ts.isBindingElement(el) || !ts.isArrayBindingPattern(el.parent)) return undefined;
    const first = el.parent.elements[0];
    return first && ts.isBindingElement(first) && first !== el ? this.bindingPlace(file, first) : undefined;
  }

  private modelOf(file: string, id: ts.Identifier): string | undefined {
    const n = this.graph.resolveName(file, -1, id.text);
    return n?.decl.kind === "model" ? n.decl.modelName : undefined;
  }

  private exprPlace(file: string, expr: ts.Expression): Place | undefined {
    if (this.depth > 25) return undefined;
    this.depth++;
    try { return this.exprPlaceInner(file, expr); } finally { this.depth--; }
  }

  private exprPlaceInner(file: string, e: ts.Expression): Place | undefined {
    if (ts.isParenthesizedExpression(e) || ts.isNonNullExpression(e) || ts.isAwaitExpression(e)) return this.exprPlace(file, e.expression);
    if (ts.isAsExpression(e) || ts.isSatisfiesExpression(e)) {
      const text = e.type.getText();
      return text === "const" || text === "any" || text === "unknown" ? this.exprPlace(file, e.expression) : { file, text };
    }
    if (ts.isIdentifier(e)) {
      const d = this.declarationOf(e.text, e);
      if (!d) return undefined;
      return ts.isBindingElement(d) ? this.bindingPlace(file, d) : this.holderPlace(file, d);
    }
    if (ts.isPropertyAccessExpression(e)) {
      const from = this.exprPlace(file, e.expression);
      return from && this.step(from, e.name.text)?.place;
    }
    if (ts.isElementAccessExpression(e)) {
      const from = this.exprPlace(file, e.expression);
      return from && this.step(from, ts.isStringLiteralLike(e.argumentExpression) ? e.argumentExpression.text : "[]")?.place;
    }
    if (ts.isConditionalExpression(e)) return this.exprPlace(file, e.whenTrue) ?? this.exprPlace(file, e.whenFalse);
    if (ts.isBinaryExpression(e) && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.AmpersandAmpersandToken].includes(e.operatorToken.kind)) {
      return e.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ? this.exprPlace(file, e.right) : this.exprPlace(file, e.left) ?? this.exprPlace(file, e.right);
    }
    if (ts.isArrayLiteralExpression(e)) {
      // [...orders]
      const s = e.elements.find(ts.isSpreadElement);
      return s ? this.exprPlace(file, s.expression) : undefined;
    }
    if (ts.isObjectLiteralExpression(e)) {
      // { ...order, status }
      const s = e.properties.find(ts.isSpreadAssignment);
      return s ? this.exprPlace(file, s.expression) : undefined;
    }
    if (ts.isNewExpression(e) && ts.isIdentifier(e.expression)) {
      const model = this.modelOf(file, e.expression);
      return model ? { model, list: false } : { file, text: e.expression.text };
    }
    if (ts.isCallExpression(e)) return this.callPlace(file, e);
    return undefined;
  }

  private callPlace(file: string, call: ts.CallExpression): Place | undefined {
    const c = call.expression;
    if (ts.isPropertyAccessExpression(c)) {
      const method = c.name.text;
      const target = c.expression;
      if (ts.isIdentifier(target)) {
        const model = this.modelOf(file, target);
        if (model) {
          if (/^(countDocuments|aggregate|distinct|updateOne|updateMany|deleteOne|deleteMany|bulkWrite)$/.test(method)) return undefined;
          return { model, list: !FIND_ONE.test(method) };
        }
        if (target.text === "Object" && method === "values" && call.arguments[0]) {
          const rec = this.exprPlace(file, call.arguments[0]);
          const item = rec && this.step(rec, "[]")?.place;
          return item && "text" in item ? { file: item.file, text: `(${item.text})[]` } : undefined;
        }
      }
      if (/^React$/.test(target.getText()) && /^use(Memo|Ref)$/.test(method)) return this.hookPlace(file, method, call);
      const from = this.exprPlace(file, target);
      if (!from) return undefined;
      if (method === "get") return this.step(from, "[]")?.place;
      if (ONE_OF.has(method)) return this.step(from, "[]")?.place;
      if (SAME_LIST.has(method) || method === "toObject" || method === "toJSON") return from;
      if (method === "values" && "text" in from) { const item = this.step(from, "[]")?.place; return item && "text" in item ? { file: item.file, text: `(${item.text})[]` } : undefined; }
      if (method === "flatMap") {
        const fn = call.arguments[0];
        if (fn && ts.isArrowFunction(fn) && !ts.isBlock(fn.body)) return this.exprPlace(file, fn.body);
      }
      return undefined;
    }
    if (!ts.isIdentifier(c)) return undefined;
    if (/^use(Memo|Ref)$/.test(c.text)) return this.hookPlace(file, c.text, call);
    if (c.text === "structuredClone" && call.arguments[0]) return this.exprPlace(file, call.arguments[0]);
    if (c.text === "useContext" && call.arguments[0] && ts.isIdentifier(call.arguments[0])) return this.contextPlace(file, call.arguments[0].text);
    const fn = this.graph.resolveName(file, -1, c.text);
    if (!fn) return undefined;
    return fn.decl.returns ? { file: fn.file, text: fn.decl.returns } : this.returnedPlace(fn);
  }

  /** `createContext<OrdersContextType | null>(null)` -> OrdersContextType */
  private contextPlace(file: string, name: string): Place | undefined {
    const ctx = this.graph.resolveName(file, -1, name);
    if (!ctx) return undefined;
    let place: Place | undefined;
    for (const s of this.tree(ctx.file).statements) {
      if (!ts.isVariableStatement(s)) continue;
      for (const v of s.declarationList.declarations) {
        if (!ts.isIdentifier(v.name) || v.name.text !== ctx.decl.name || !v.initializer || !ts.isCallExpression(v.initializer)) continue;
        const arg = v.initializer.typeArguments?.[0];
        if (arg) place = { file: ctx.file, text: arg.getText() };
      }
    }
    return place;
  }

  private returning = new Set<number>();

  /** For a function with no written return type (most hooks): what its own return statements give back. */
  private returnedPlace(fn: GraphNode): Place | undefined {
    if (!["function", "hook"].includes(fn.decl.kind) || this.returning.has(fn.id)) return undefined;
    this.returning.add(fn.id);
    try {
      const sf = this.tree(fn.file);
      let body: ts.ConciseBody | undefined;
      const find = (n: ts.Node): void => {
        if (body) return;
        const start = sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
        if (ts.isFunctionDeclaration(n) && n.name?.text === fn.decl.name && start === fn.decl.line) { body = n.body; return; }
        if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === fn.decl.name && n.initializer && ts.isArrowFunction(n.initializer)) { body = n.initializer.body; return; }
        ts.forEachChild(n, find);
      };
      find(sf);
      if (!body) return undefined;
      if (!ts.isBlock(body)) return this.exprPlace(fn.file, body);
      let place: Place | undefined;
      const look = (n: ts.Node): void => {
        if (place || ts.isFunctionLike(n)) return;
        if (ts.isReturnStatement(n) && n.expression) { place = this.exprPlace(fn.file, n.expression); return; }
        ts.forEachChild(n, look);
      };
      look(body);
      return place;
    } finally {
      this.returning.delete(fn.id);
    }
  }

  private hookPlace(file: string, hook: string, call: ts.CallExpression): Place | undefined {
    const written = call.typeArguments?.[0]?.getText();
    if (hook === "useRef") return written ? { file, text: `{ current: ${written} }` } : undefined;
    if (written) return { file, text: written };
    const fn = call.arguments[0];
    if (!fn || !ts.isArrowFunction(fn)) return undefined;
    if (!ts.isBlock(fn.body)) return this.exprPlace(file, fn.body);
    const last = fn.body.statements[fn.body.statements.length - 1];
    return last && ts.isReturnStatement(last) && last.expression ? this.exprPlace(file, last.expression) : undefined;
  }

  /** What an object literal is being written as: a typed variable, a return value, an argument, an item of a list. */
  private literalPlace(file: string, lit: ts.Node, depth = 0): Place | undefined {
    const p = lit.parent;
    if (!p || depth > 10) return undefined;
    if (ts.isAsExpression(p) || ts.isSatisfiesExpression(p)) return p.type.getText() === "const" ? this.literalPlace(file, p, depth + 1) : { file, text: p.type.getText() };
    if (ts.isParenthesizedExpression(p) || ts.isConditionalExpression(p) || (ts.isBinaryExpression(p) && p.operatorToken.kind !== ts.SyntaxKind.EqualsToken)) return this.literalPlace(file, p, depth + 1);
    if (ts.isVariableDeclaration(p)) return p.type ? { file, text: p.type.getText() } : undefined;
    if (ts.isBinaryExpression(p)) return p.right === lit ? this.exprPlace(file, p.left) : undefined;
    if (ts.isPropertyAssignment(p)) {
      const outer = this.literalPlace(file, p.parent, depth + 1);
      const key = ts.isIdentifier(p.name) || ts.isStringLiteralLike(p.name) ? p.name.text : undefined;
      // Order.updateOne(filter, { $set: { status } })
      if (key?.startsWith("$")) return outer;
      return outer && key ? this.step(outer, key)?.place : undefined;
    }
    if (ts.isArrayLiteralExpression(p)) {
      const list = this.literalPlace(file, p, depth + 1);
      return list && this.step(list, "[]")?.place;
    }
    if (ts.isSpreadAssignment(p) || ts.isSpreadElement(p)) return this.literalPlace(file, p.parent, depth + 1);
    if (ts.isReturnStatement(p) || ts.isArrowFunction(p)) {
      let fn: ts.Node | undefined = p;
      while (fn && !ts.isFunctionLike(fn)) fn = fn.parent;
      if (!fn) return undefined;
      const type = (fn as ts.SignatureDeclaration).type;
      if (type) return { file, text: type.getText() };
      // items.map((i) => ({ … })) assigned to something typed; setOrders((prev) => …)
      const call = fn.parent;
      if (ts.isCallExpression(call) && ts.isPropertyAccessExpression(call.expression) && call.expression.name.text === "map") {
        const list = this.literalPlace(file, call, depth + 1);
        return list && this.step(list, "[]")?.place;
      }
      if (ts.isCallExpression(call) && ts.isIdentifier(call.expression)) return this.statePlace(file, call.expression);
      return undefined;
    }
    if (ts.isCallExpression(p) || ts.isNewExpression(p)) {
      const index = Array.from<ts.Node>(p.arguments ?? []).indexOf(lit);
      if (index < 0) return undefined;
      const c = p.expression;
      if (ts.isPropertyAccessExpression(c)) {
        if (ts.isIdentifier(c.expression)) {
          const model = this.modelOf(file, c.expression);
          if (model) return { model, list: false };
        }
        if (c.name.text === "push" || c.name.text === "unshift") {
          const list = this.exprPlace(file, c.expression);
          return list && this.step(list, "[]")?.place;
        }
        return undefined;
      }
      if (!ts.isIdentifier(c)) return undefined;
      const model = this.modelOf(file, c);
      if (model) return { model, list: false };
      // useState<Product[]>([{ name: "" }])
      if (index === 0 && /^use(State|Ref)$/.test(c.text) && p.typeArguments?.[0]) return { file, text: p.typeArguments[0].getText() };
      const state = index === 0 ? this.statePlace(file, c) : undefined;
      if (state) return state;
      const fn = this.graph.resolveName(file, -1, c.text);
      const param = fn?.decl.params?.[index];
      return fn && param ? { file: fn.file, text: param } : undefined;
    }
    return undefined;
  }

  // ─── Falling back to names ─────────────────────────────────────

  /** `selectedRecipe`, `filteredOrders`, `byRecipe`: the last words of a name say what it holds. */
  private modelNamed(name: string): { name: string; fields: ModelField[] } | undefined {
    const words = name.split(/(?=[A-Z])/);
    for (let i = 0; i < words.length; i++) {
      const m = this.getModel(cap(singular(words.slice(i).join(""))));
      if (m) return m;
    }
    return undefined;
  }

  /**
   * The model an untyped expression looks like, from its names alone:
   * `order` is an Order, and an item of `order.items` is whatever
   * Order.items holds.
   */
  private guessModel(expr: ts.Expression): string | undefined {
    const names: string[] = [];
    let e = expr as ts.Expression;
    for (let hops = 0; hops < 12; hops++) {
      if (ts.isParenthesizedExpression(e) || ts.isNonNullExpression(e) || ts.isAwaitExpression(e) || ts.isAsExpression(e)) { e = e.expression; continue; }
      if (ts.isBinaryExpression(e)) { e = e.left; continue; }
      if (ts.isElementAccessExpression(e)) { e = e.expression; continue; }
      if (ts.isPropertyAccessExpression(e)) { names.unshift(e.name.text); e = e.expression; continue; }
      if (ts.isCallExpression(e) && ts.isPropertyAccessExpression(e.expression) && (SAME_LIST.has(e.expression.name.text) || ONE_OF.has(e.expression.name.text))) { e = e.expression.expression; continue; }
      if (!ts.isIdentifier(e)) return undefined;
      const d = this.declarationOf(e.text, e);
      const own = this.modelNamed(e.text);
      if (own) { names.unshift(e.text); break; }
      // A loop variable or an alias: carry on from what it was taken out of.
      if (d && ts.isVariableDeclaration(d)) {
        const loop = d.parent.parent;
        if (ts.isForOfStatement(loop)) { e = loop.expression; continue; }
        if (d.initializer) { e = d.initializer; continue; }
      }
      if (d && ts.isParameter(d)) {
        const call = d.parent.parent;
        if (ts.isCallExpression(call) && ts.isPropertyAccessExpression(call.expression) && (CALLBACK_ON_ITEM.has(call.expression.name.text) || call.expression.name.text === "reduce")) { e = call.expression.expression; continue; }
      }
      names.unshift(e.text);
      break;
    }
    let model = names.length > 0 ? this.modelNamed(names[0]) : undefined;
    let rest = names.slice(1);
    if (!model && names.length > 1) {
      // `props.order.items`, `data.orders`: start at the first name that is a model.
      const i = names.findIndex((n) => this.modelNamed(n));
      if (i > 0) { model = this.modelNamed(names[i]); rest = names.slice(i + 1); }
    }
    for (const n of rest) {
      if (!model) return undefined;
      const next = this.step({ model: model.name, list: false }, n)?.place;
      model = next && "model" in next ? this.getModel(next.model) : undefined;
    }
    return model?.name;
  }

  // ─── The question ──────────────────────────────────────────────

  /**
   * @param owners the declarations that count as this model's shape, as "file#TypeName"
   */
  trace(model: string, field: string, owners: ReadonlySet<string>, modelFields: readonly string[]): FieldReads {
    const reads: FieldRead[] = [];
    const unknown = new Map<string, number[]>();
    let otherOwner = 0;
    const word = new RegExp(`\\b${field.replace(/[$]/g, "\\$")}\\b`);
    const shape = new Set(modelFields);
    const isOurs = (owner: string | undefined) => !!owner && (owner === `model:${model}` || owners.has(owner));

    for (const f of this.graph.files.values()) {
      if (!word.test(f.text)) continue;
      const sf = this.tree(f.rel);
      const lineOf = (n: ts.Node) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
      const note = (n: ts.Node, verdict: "sure" | "likely" | "other" | "unknown", write: boolean) => {
        const line = lineOf(n);
        if (verdict === "other") { otherOwner++; return; }
        if (verdict === "unknown") {
          const list = unknown.get(f.rel) ?? [];
          if (!list.includes(line)) list.push(line);
          unknown.set(f.rel, list);
          return;
        }
        const same = reads.find((r) => r.file === f.rel && r.line === line);
        if (same) { same.sure ||= verdict === "sure"; same.write ||= write; } else reads.push({ file: f.rel, line, sure: verdict === "sure", write });
      };
      const judge = (place: Place | undefined): "sure" | "other" | undefined => {
        if (!place) return undefined;
        const hit = this.step(place, field);
        // A type that was followed but doesn't have the field (any, a library type) says nothing.
        return hit?.owner ? (isOurs(hit.owner) ? "sure" : "other") : undefined;
      };

      const visit = (n: ts.Node): void => {
        if (ts.isPropertyAccessExpression(n) && n.name.text === field && !(ts.isCallExpression(n.parent) && n.parent.expression === n)) {
          const p = n.parent;
          const write = ts.isBinaryExpression(p) && p.left === n && p.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && p.operatorToken.kind <= ts.SyntaxKind.LastAssignment;
          const known = judge(this.exprPlace(f.rel, n.expression));
          if (known) note(n.name, known, write);
          else {
            const guess = this.guessModel(n.expression);
            note(n.name, guess === model ? "likely" : guess && this.getModel(guess)?.fields.some((x) => x.name === field) ? "other" : "unknown", write);
          }
        } else if (ts.isBindingElement(n) && ts.isObjectBindingPattern(n.parent)) {
          const key = n.propertyName && ts.isIdentifier(n.propertyName) ? n.propertyName.text : ts.isIdentifier(n.name) ? n.name.text : "";
          if (key === field) note(n, judge(this.patternPlace(f.rel, n.parent)) ?? "unknown", false);
        } else if ((ts.isPropertyAssignment(n) || ts.isShorthandPropertyAssignment(n)) && (ts.isIdentifier(n.name) || ts.isStringLiteralLike(n.name)) && n.name.text === field && ts.isObjectLiteralExpression(n.parent)) {
          const known = judge(this.literalPlace(f.rel, n.parent));
          if (known) note(n, known, true);
          else {
            const keys = n.parent.properties.map((x) => (x.name && (ts.isIdentifier(x.name) || ts.isStringLiteralLike(x.name)) ? x.name.text : "")).filter(Boolean);
            const shared = keys.filter((k) => shape.has(k)).length;
            // Built like one of ours: three or more of its fields, and little else.
            note(n, shared >= 3 && shared >= keys.length * 0.6 ? "likely" : "unknown", true);
          }
        }
        ts.forEachChild(n, visit);
      };
      visit(sf);
    }

    const order = (a: { file: string }, b: { file: string }) => a.file.localeCompare(b.file);
    reads.sort((a, b) => order(a, b) || a.line - b.line);
    return { reads, unknown: [...unknown].map(([file, lines]) => ({ file, lines })).sort(order), otherOwner };
  }
}

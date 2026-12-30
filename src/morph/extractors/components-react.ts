/**
 * extractors/components-react.ts
 *
 * Extracts React component information from source files.
 * Analyzes: props, model field usage, state variables, API calls, event handlers.
 *
 * Handles patterns:
 *   - function Component({ prop1, prop2 }: Props) { ... }
 *   - const Component = ({ prop1 }: Props) => { ... }
 *   - export default function Component() { ... }
 *   - useState, useEffect, fetch/axios calls
 */

import {
  SourceFile,
  SyntaxKind,
  Node,
  FunctionDeclaration,
  ArrowFunction,
  FunctionExpression,
  ParameterDeclaration,
  Project,
  TypeNode,
} from "ts-morph";
import { singular } from "../../utils/words.js";
import type { ComponentProp } from "../../db/queries.js";
import { componentWrapperPropsType, propTypeText, resolveDeclaredProps } from "../props-resolver.js";
import type { DeclaredProp } from "../props-resolver.js";

export interface ExtractedComponent {
  name: string;
  filePath: string;
  lineNumber: number;
  framework: "react";
  props: ComponentProp[];
  usedProps: string[];         // prop names actually referenced in the body
  usedFields: Array<{ model: string; field: string }>;
  stateVariables: string[];
  apiCalls: Array<{ url: string; method?: string }>;
  eventHandlers: Array<{ element: string; event: string; hasHandler: boolean }>;
}

/**
 * Extract React component information from a source file.
 */
export function extractReactComponents(sourceFile: SourceFile): ExtractedComponent[] {
  const components: ExtractedComponent[] = [];
  const filePath = sourceFile.getFilePath();

  // Pattern 1: export function ComponentName(...) { ... }
  // Pattern 2: export default function ComponentName(...) { ... }
  for (const fn of sourceFile.getFunctions()) {
    const name = fn.getName();
    if (!name || !isComponentName(name)) continue;

    const body = fn.getBody();
    if (!body) continue;

    // Check if it returns JSX (to confirm it's a React component)
    if (!hasJSX(body)) continue;

    components.push(extractComponentInfo(name, fn, body, filePath));
  }

  // Pattern 3: export const ComponentName = (...) => { ... }
  // Pattern 4: const ComponentName = function(...) { ... }
  for (const varDecl of sourceFile.getVariableDeclarations()) {
    const name = varDecl.getName();
    if (!isComponentName(name)) continue;

    const initializer = varDecl.getInitializer();
    if (!initializer) continue;

    let fn: ArrowFunction | FunctionExpression | null = null;
    let body: Node | null = null;

    if (Node.isArrowFunction(initializer)) {
      fn = initializer;
      body = initializer.getBody();
    } else if (Node.isFunctionExpression(initializer)) {
      fn = initializer;
      body = initializer.getBody();
    }

    if (!fn || !body) continue;
    if (!hasJSX(body)) continue;

    components.push(extractComponentInfo(name, fn, body, filePath));
  }

  return components;
}

/**
 * Check if a source file contains React components.
 */
export function isReactComponentFile(sourceFile: SourceFile): boolean {
  const text = sourceFile.getFullText();
  const filePath = sourceFile.getFilePath();

  // Must be .tsx or .jsx, or import React
  return (filePath.endsWith(".tsx") || filePath.endsWith(".jsx") ||
    text.includes("from \"react\"") || text.includes("from 'react'")) &&
    (text.includes("return") || text.includes("=>"));
}

// ─── Internal helpers ──────────────────────────────────────────────

function extractComponentInfo(
  name: string,
  fn: FunctionDeclaration | ArrowFunction | FunctionExpression,
  body: Node,
  filePath: string
): ExtractedComponent {
  const props = extractProps(fn);
  const usedProps = detectUsedProps(props, body);
  const usedFields = extractUsedFields(body);
  const stateVariables = extractStateVariables(body);
  const apiCalls = extractApiCalls(body);
  const eventHandlers = extractEventHandlers(body);

  return {
    name,
    filePath,
    lineNumber: fn.getStartLineNumber(),
    framework: "react",
    props,
    usedProps,
    usedFields,
    stateVariables,
    apiCalls,
    eventHandlers,
  };
}

/**
 * Detect which props are actually referenced in the component body.
 * Handles both destructured props (bare identifiers like {status}) and
 * props.fieldName access patterns.
 */
function detectUsedProps(props: ComponentProp[], body: Node): string[] {
  if (props.length === 0) return [];

  const propNames = new Set(props.map((p) => p.name));
  const usedProps = new Set<string>();

  // Scan all identifiers in the body
  const identifiers = body.getDescendantsOfKind(SyntaxKind.Identifier);
  for (const id of identifiers) {
    const name = id.getText();
    if (!propNames.has(name)) continue;

    // Make sure this identifier is a reference, not a declaration.
    // Skip if it's part of the parameter destructuring itself.
    const parent = id.getParent();

    // Skip: the binding element in the function parameter ({ status } = ...)
    if (parent && Node.isBindingElement(parent)) continue;

    // Skip: property assignment key position ({ status: something })
    // But allow shorthand property ({ status }) — that's a usage
    if (parent && Node.isPropertyAssignment(parent)) {
      // If this identifier is the NAME of the property (left side), skip
      // If it's the INITIALIZER (right side), it's a usage
      if (parent.getNameNode() === id && parent.getInitializer() !== id) continue;
    }

    // Skip: variable declaration name (const status = ...)
    if (parent && Node.isVariableDeclaration(parent) && parent.getNameNode() === id) continue;

    // Skip: function parameter name
    if (parent && Node.isParameterDeclaration(parent)) continue;

    // This identifier references the prop — it's used
    usedProps.add(name);
  }

  return [...usedProps];
}

/**
 * Extract props from function parameters.
 * Handles: ({ name, email }: Props) and (props: Props)
 */
type ComponentFn = FunctionDeclaration | ArrowFunction | FunctionExpression;

function extractProps(fn: ComponentFn): ComponentProp[] {
  const params = fn.getParameters();
  if (params.length === 0) return [];
  const firstParam = params[0];

  // Read the props type from the source text first. Asking the checker for it
  // (`getType()`) builds the project's whole type graph, which is ~2.8 GB on a
  // large app; only types that need type-level computation fall through to it.
  // `({ a }: Props)`, or `const X: React.FC<Props> = ({ a }) => ...` (typed through the variable).
  const annotated = firstParam.getTypeNode() ?? componentWrapperPropsType(fn);
  // An untyped parameter is `any` to the checker too: no members, nothing optional.
  const declared = annotated ? resolveDeclaredProps(annotated, firstParam.getSourceFile()) : new Map<string, DeclaredProp>();
  if (declared) return propsFromDeclared(firstParam, annotated, declared);

  // Needs the checker (ComponentProps<...>, VariantProps<...>, library types). Ask it in
  // a small side project holding only this file and what it imports, never the whole app.
  const twin = checkerTwin(firstParam);
  return twin ? propsFromChecker(twin.param, twin.fn) : propsFromChecker(firstParam, fn);
}

function propsFromDeclared(
  firstParam: ParameterDeclaration,
  annotated: TypeNode | undefined,
  declared: Map<string, DeclaredProp>,
): ComponentProp[] {
  const props: ComponentProp[] = [];

  // Destructured: ({ name, email }: Props)
  const bindingPattern = firstParam.getDescendantsOfKind(SyntaxKind.ObjectBindingPattern)[0];
  if (bindingPattern) {
    // `foo?: T` in the props type is optional even with no default in the
    // destructure; reading only the initializer reported every such prop as
    // required.
    for (const element of bindingPattern.getElements()) {
      const propName = element.getName();
      const key = element.getPropertyNameNode()?.getText() ?? propName;
      const d = declared.get(key);
      props.push({
        name: propName,
        type: propTypeText(d, !!element.getInitializer()) ?? (annotated ? undefined : "any"),
        required: !element.getInitializer() && !d?.optional, // default or `?` = optional
      });
    }
    return props;
  }

  // Typed parameter: (props: Props) — the members of the declared type
  const typeNode = firstParam.getTypeNode();
  if (typeNode && typeNode === annotated) {
    for (const [name, d] of declared) {
      props.push({ name, type: propTypeText(d, false), required: !d.optional });
    }
  }
  return props;
}

function propsFromChecker(firstParam: ParameterDeclaration, fn: Node): ComponentProp[] {
  const props: ComponentProp[] = [];

  const bindingPattern = firstParam.getDescendantsOfKind(SyntaxKind.ObjectBindingPattern)[0];
  if (bindingPattern) {
    const paramType = firstParam.getType();
    for (const element of bindingPattern.getElements()) {
      const propName = element.getName();
      const typeNode = element.getType();
      const symbol = paramType.getProperty(element.getPropertyNameNode()?.getText() ?? propName);
      const optionalInType = !!symbol && (symbol.getFlags() & 16777216) !== 0; // SymbolFlags.Optional
      props.push({
        name: propName,
        type: typeNode ? typeNode.getText(element) : undefined,
        required: !element.getInitializer() && !optionalInType, // default or `?` = optional
      });
    }
    return props;
  }

  if (firstParam.getTypeNode()) {
    const type = firstParam.getType();
    for (const prop of type.getProperties()) {
      const propType = prop.getTypeAtLocation(fn);
      props.push({
        name: prop.getName(),
        type: propType.getText(),
        required: !(prop.getFlags() & 16777216), // SymbolFlags.Optional
      });
    }
  }
  return props;
}

/**
 * One side project per main project, for the few components whose props need the checker.
 * It holds only those files (and whatever they import, loaded on demand), so its checker
 * covers a handful of files instead of the whole app. It is dropped with the main project.
 */
const twinProjects = new WeakMap<Project, Project>();

function checkerTwin(param: ParameterDeclaration): { param: ParameterDeclaration; fn: Node } | undefined {
  try {
    const sf = param.getSourceFile();
    const main = sf.getProject();
    let twin = twinProjects.get(main);
    if (!twin) {
      const options = main.getCompilerOptions();
      const configFile = typeof options.configFilePath === "string" ? options.configFilePath : undefined;
      twin = new Project({
        tsConfigFilePath: configFile,
        skipAddingFilesFromTsConfig: true,
        compilerOptions: configFile ? undefined : options,
      });
      twinProjects.set(main, twin);
    }
    // Same text as the main project's copy, so positions line up exactly.
    const twinSf = twin.getSourceFile(sf.getFilePath()) ?? twin.createSourceFile(sf.getFilePath(), sf.getFullText(), { overwrite: true });
    let node: Node | undefined = twinSf.getDescendantAtPos(param.getStart());
    while (node && !Node.isParameterDeclaration(node)) node = node.getParent();
    const fn = node?.getParent();
    if (!node || !fn) return undefined;
    return { param: node, fn };
  } catch {
    return undefined;
  }
}

/**
 * Extract model field access patterns from component body.
 * Looks for: order.name, order.status, data.items, etc.
 */
function extractUsedFields(body: Node): Array<{ model: string; field: string }> {
  const fields: Array<{ model: string; field: string }> = [];
  const seen = new Set<string>();

  // Real property accesses from the syntax tree (order.name, user?.email), never text matches:
  // a regex over the source also read numbers in SVG paths ("M43.6"), CSS values ("0.08") and
  // words inside strings ("dana.lopez@example.com") as model fields. Only `ident.field` counts;
  // for a chain like menu.branding.primaryColor that is the first hop, menu.branding.
  for (const access of body.getDescendantsOfKind(SyntaxKind.PropertyAccessExpression)) {
    const target = access.getExpression();
    if (!Node.isIdentifier(target)) continue;
    const field = access.getName();
    // `orders.map((o) => o.status)`: what is read is an Order's status, whatever the variable is called.
    const listed = loopItemName(target);
    const obj = listed ?? target.getText();

    // Skip non-model patterns
    if (isNonModelAccess(obj, field)) continue;

    // Capitalize the object name as a model guess
    const model = obj[0].toUpperCase() + obj.slice(1);
    const key = `${model}.${field}`;
    if (!seen.has(key)) {
      seen.add(key);
      fields.push({ model, field });
    }
  }

  return fields;
}

const OVER_ITEMS = new Set(["map", "forEach", "filter", "find", "some", "every", "flatMap", "findIndex", "sort"]);

/**
 * For a loop variable, a name for what the list holds: `orders.map((o) => …)`
 * gives "order", `order.items.forEach((item) => …)` gives "orderItem". Loop
 * variables used to be skipped, so a table's row component looked as if it
 * used no fields at all.
 */
function loopItemName(variable: Node): string | undefined {
  const name = variable.getText();
  let list: Node | undefined;
  for (let n: Node | undefined = variable.getParent(); n; n = n.getParent()) {
    if (Node.isArrowFunction(n) || Node.isFunctionExpression(n)) {
      if (!n.getParameters().some((p) => p.getName() === name)) continue;
      const call = n.getParent();
      const callee = Node.isCallExpression(call) ? call.getExpression() : undefined;
      if (callee && Node.isPropertyAccessExpression(callee) && OVER_ITEMS.has(callee.getName())) list = callee.getExpression();
      break;
    }
    if (Node.isForOfStatement(n)) {
      const init = n.getInitializer();
      if (Node.isVariableDeclarationList(init) && init.getDeclarations().some((d) => d.getName() === name)) { list = n.getExpression(); break; }
    }
  }
  // (orders ?? []).filter(…).map(…): back to the list itself
  for (let i = 0; list && i < 8; i++) {
    if (Node.isParenthesizedExpression(list) || Node.isNonNullExpression(list) || Node.isAsExpression(list)) list = list.getExpression();
    else if (Node.isBinaryExpression(list)) list = list.getLeft();
    else if (Node.isCallExpression(list)) { const c: Node = list.getExpression(); list = Node.isPropertyAccessExpression(c) ? c.getExpression() : undefined; }
    else break;
  }
  if (!list) return undefined;
  if (Node.isIdentifier(list)) return singular(list.getText());
  if (!Node.isPropertyAccessExpression(list)) return undefined;
  const item = singular(list.getName());
  const of = list.getExpression();
  if (!Node.isIdentifier(of) || ["props", "data", "state", "this"].includes(of.getText())) return item;
  return (loopItemName(of) ?? singular(of.getText())) + item[0].toUpperCase() + item.slice(1);
}

/**
 * Extract useState declarations.
 */
function extractStateVariables(body: Node): string[] {
  const states: string[] = [];
  const text = body.getText();

  // Pattern: const [name, setName] = useState(...)
  const stateMatches = text.matchAll(/\[\s*(\w+)\s*,\s*set\w+\s*\]\s*=\s*useState/g);
  for (const match of stateMatches) {
    states.push(match[1]);
  }

  return states;
}

/**
 * Extract API calls (fetch, axios, etc.).
 */
function extractApiCalls(body: Node): Array<{ url: string; method?: string }> {
  const calls: Array<{ url: string; method?: string }> = [];
  const text = body.getText();

  // fetch with a method in its options, keyed by where the call starts. Read
  // first so the plain pass below can give each call its real method: it used
  // to record every `fetch(url, { method: 'POST' })` twice, once with no
  // method (reported as GET) and once as POST, inventing a GET call per POST.
  const methodAt = new Map<number, string>();
  for (const match of text.matchAll(/fetch\(\s*[`"']([^`"']*)[`"']\s*,\s*\{[^}]*method:\s*["'](\w+)["']/g)) {
    if (match.index !== undefined) methodAt.set(match.index, match[2].toUpperCase());
  }

  // Pattern: fetch("/api/orders") or fetch(`/api/orders/${id}`), one entry per call
  for (const match of text.matchAll(/fetch\(\s*[`"']([^`"']*)[`"']/g)) {
    const method = match.index !== undefined ? methodAt.get(match.index) : undefined;
    calls.push(method ? { url: match[1], method } : { url: match[1] });
  }

  // Pattern: axios.get("/api/orders"), axios.post(...)
  const axiosMatches = text.matchAll(/axios\.(get|post|put|patch|delete)\(\s*[`"']([^`"']*)[`"']/g);
  for (const match of axiosMatches) {
    calls.push({ url: match[2], method: match[1].toUpperCase() });
  }

  // Pattern: useMutation, useQuery from tRPC/React Query
  const queryMatches = text.matchAll(/(?:useQuery|useMutation)\(\s*\[?\s*["']([^"']+)["']/g);
  for (const match of queryMatches) {
    calls.push({ url: match[1] });
  }

  return calls;
}

/**
 * Extract event handlers from JSX.
 */
function extractEventHandlers(body: Node): Array<{ element: string; event: string; hasHandler: boolean }> {
  const handlers: Array<{ element: string; event: string; hasHandler: boolean }> = [];

  // Find JSX attributes that are event handlers
  const jsxAttributes = body.getDescendantsOfKind(SyntaxKind.JsxAttribute);

  for (const attr of jsxAttributes) {
    const name = attr.getNameNode().getText();
    if (!name.startsWith("on")) continue;

    // Get the parent JSX element's tag name
    // Hierarchy: JsxAttribute -> JsxAttributes -> JsxOpeningElement/JsxSelfClosingElement
    let elementName = "unknown";
    const attrsContainer = attr.getParent(); // JsxAttributes
    const openingElement = attrsContainer?.getParent(); // JsxOpeningElement or JsxSelfClosingElement
    if (openingElement) {
      if (Node.isJsxOpeningElement(openingElement) || Node.isJsxSelfClosingElement(openingElement)) {
        elementName = openingElement.getTagNameNode().getText();
      }
    }

    const initializer = attr.getInitializer();
    const hasHandler = !!initializer && initializer.getText() !== "{undefined}" && initializer.getText() !== "{}";

    handlers.push({
      element: elementName,
      event: name,
      hasHandler,
    });
  }

  return handlers;
}

/** Check if a name follows React component naming convention (PascalCase). */
function isComponentName(name: string): boolean {
  return /^[A-Z][a-zA-Z0-9]*/.test(name);
}

/** Check if the body contains JSX elements. */
function hasJSX(body: Node): boolean {
  return body.getDescendantsOfKind(SyntaxKind.JsxElement).length > 0 ||
    body.getDescendantsOfKind(SyntaxKind.JsxSelfClosingElement).length > 0 ||
    body.getDescendantsOfKind(SyntaxKind.JsxFragment).length > 0;
}

/** Filter out common non-model property accesses. */
function isNonModelAccess(obj: string, field: string): boolean {
  const skipObjects = new Set([
    "console", "Math", "JSON", "Object", "Array", "Promise", "Date",
    "window", "document", "navigator", "localStorage", "sessionStorage",
    "process", "module", "exports", "require", "import",
    "React", "useState", "useEffect", "useRef", "useCallback", "useMemo",
    "router", "pathname", "searchParams", "params",
    "e", "event", "err", "error", "ctx", "context",
    "res", "req", "next", "response", "request",
    "props", "state", "this", "self",
    "style", "styles", "css", "className", "classList",
    // Font/config objects
    "GeistSans", "GeistMono", "Inter", "Roboto",
    // Common non-model patterns
    "Image", "Link", "Head", "Script",
  ]);

  const skipFields = new Set([
    "length", "map", "filter", "reduce", "forEach", "find", "some", "every",
    "push", "pop", "shift", "unshift", "slice", "splice",
    "keys", "values", "entries", "toString", "valueOf",
    "then", "catch", "finally",
    "current", "target", "value", "checked", "disabled",
    "preventDefault", "stopPropagation",
    "log", "error", "warn", "info", "debug",
    "stringify", "parse",
    "prototype", "constructor",
    // Common JS methods called on data
    "toFixed", "toUpperCase", "toLowerCase", "trim", "split", "join",
    "includes", "startsWith", "endsWith", "replace", "match",
    "toISOString", "toLocaleDateString", "toLocaleString", "getTime",
    "variable", "className",
  ]);

  // Skip if object starts with lowercase and is a single common word (loop variable, not model)
  // e.g., "item.name" from items.map((item) => item.name) — "item" is lowercase
  // but "order.name" — "order" is lowercase and could be a model instance
  // We keep lowercase single-word objects but skip very common loop variables
  const commonLoopVars = new Set(["item", "el", "i", "j", "k", "v", "x", "idx", "acc", "prev", "curr", "child"]);
  if (commonLoopVars.has(obj)) return true;

  // Skip URL-like patterns: "Vercel.com", "Nextjs.org", "Next.js"
  if (field.match(/^(com|org|net|io|dev|js|ts|tsx|jsx|css|svg|png|jpg|md|json)$/)) return true;

  return skipObjects.has(obj) || skipFields.has(field) || obj.startsWith("_");
}

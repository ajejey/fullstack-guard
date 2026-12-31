/**
 * extractors/routes-nextjs.ts
 *
 * Extracts Next.js App Router API route definitions.
 * Parses exported GET, POST, PUT, PATCH, DELETE functions in app/api/.../route.ts files.
 *
 * Handles patterns:
 *   - export async function GET(request: NextRequest) { ... }
 *   - export const POST = async (req) => { ... }
 *   - NextResponse.json({...})
 */

import {
  SourceFile,
  SyntaxKind,
  Node,
} from "ts-morph";
import type { RouteField } from "../../db/queries.js";
import * as path from "path";
import { normalizePath, pathContains } from "../../utils/paths.js";

export interface ExtractedNextRoute {
  method: string;
  path: string;
  filePath: string;
  lineNumber: number;
  framework: "nextjs";
  handlerName: string | null;
  inputFields: RouteField[];
  outputFields: RouteField[];
  middleware: string[];
  linkedModel: string | null;
}

const HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"];

/**
 * Exported, decided from the syntax alone: an `export` keyword, or a local
 * `export { NAME }`. ts-morph's `isExported()` asks the type checker whenever
 * the keyword is missing, and building the checker for one helper function in
 * a route file costs the whole program's type graph (~2.8 GB on a large app).
 */
function isExportedSyntactically(node: { hasExportKeyword(): boolean }, name: string, sourceFile: SourceFile): boolean {
  if (node.hasExportKeyword()) return true;
  return sourceFile
    .getExportDeclarations()
    .some((decl) => !decl.getModuleSpecifier() && decl.getNamedExports().some((e) => e.getName() === name));
}

/**
 * Extract all Next.js API route handlers from a source file.
 */
export function extractNextjsRoutes(sourceFile: SourceFile): ExtractedNextRoute[] {
  const routes: ExtractedNextRoute[] = [];
  const filePath = sourceFile.getFilePath();

  // Infer the API path from the file path
  const apiPath = inferApiPath(filePath);
  if (!apiPath) return routes;

  // Find exported functions matching HTTP method names
  // Pattern 1: export async function GET(...) { ... }
  for (const fn of sourceFile.getFunctions()) {
    const name = fn.getName();
    if (!name || !HTTP_METHODS.includes(name)) continue;
    if (!isExportedSyntactically(fn, name, sourceFile)) continue;

    const body = fn.getBody();
    const inputFields = body ? extractNextInputFields(body) : [];
    const outputFields = body ? extractNextOutputFields(body) : [];
    const linkedModel = body ? inferModelFromBody(body) : null;

    routes.push({
      method: name,
      path: apiPath,
      filePath,
      lineNumber: fn.getStartLineNumber(),
      framework: "nextjs",
      handlerName: name,
      inputFields,
      outputFields,
      middleware: [],
      linkedModel,
    });
  }

  // Pattern 2: export const GET = async (req) => { ... }
  for (const varDecl of sourceFile.getVariableDeclarations()) {
    const name = varDecl.getName();
    if (!HTTP_METHODS.includes(name)) continue;

    // Check if the variable statement is exported
    const varStmt = varDecl.getParent()?.getParent();
    if (!varStmt || !Node.isVariableStatement(varStmt)) continue;
    if (!isExportedSyntactically(varStmt, name, sourceFile)) continue;

    const initializer = varDecl.getInitializer();
    if (!initializer) continue;

    let body: Node | null = null;
    if (Node.isArrowFunction(initializer)) {
      body = initializer.getBody();
    } else if (Node.isFunctionExpression(initializer)) {
      body = initializer.getBody();
    }

    const inputFields = body ? extractNextInputFields(body) : [];
    const outputFields = body ? extractNextOutputFields(body) : [];
    const linkedModel = body ? inferModelFromBody(body) : null;

    routes.push({
      method: name,
      path: apiPath,
      filePath,
      lineNumber: varDecl.getStartLineNumber(),
      framework: "nextjs",
      handlerName: name,
      inputFields,
      outputFields,
      middleware: [],
      linkedModel,
    });
  }

  // Pages Router routes use one default-exported handler. Split the handler
  // into one route per method when it branches on req.method.
  if (isPagesApiRouteFile(sourceFile)) {
    const handler = findPagesApiHandler(sourceFile);
    if (handler) {
      const body = handler.body;
      const text = body.getText();
      const methods = new Set<string>();
      for (const match of text.matchAll(/(?:req|request)\.method\s*={2,3}\s*["'](GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)["']/gi)) {
        methods.add(match[1].toUpperCase());
      }
      for (const match of text.matchAll(/case\s*["'](GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)["']\s*:/gi)) {
        methods.add(match[1].toUpperCase());
      }
      // A handler without a visible branch is still useful to index. ANY is
      // explicit about the fact that the method could not be inferred.
      if (methods.size === 0) methods.add("ANY");
      const inputFields = extractPagesInputFields(body);
      const outputFields = extractNextOutputFields(body);
      const linkedModel = inferModelFromBody(body);
      for (const method of methods) {
        routes.push({
          method,
          path: apiPath,
          filePath,
          lineNumber: handler.lineNumber,
          framework: "nextjs",
          handlerName: handler.name,
          inputFields,
          outputFields,
          middleware: [],
          linkedModel,
        });
      }
    }
  }

  return routes;
}

/**
 * Check if a source file is a Next.js API route file.
 */
export function isNextjsRouteFile(sourceFile: SourceFile): boolean {
  const filePath = sourceFile.getFilePath();
  const fileName = path.basename(filePath);

  // App Router files are named route.*. Pages Router files can use any
  // supported source filename under pages/api/.
  const appRoute = (fileName === "route.ts" || fileName === "route.js" ||
    fileName === "route.tsx" || fileName === "route.jsx") && pathContains(filePath, "/api/");
  return appRoute || isPagesApiRouteFile(sourceFile);
}

// ─── Internal helpers ──────────────────────────────────────────────

/**
 * Convert file path to API route path.
 * app/api/orders/[id]/route.ts -> /api/orders/:id
 */
function inferApiPath(filePath: string): string | null {
  // Normalize to forward slashes for consistent matching on all platforms
  const normalized = normalizePath(filePath);
  const appIndex = normalized.indexOf("/app/");
  if (appIndex === -1) {
    const pagesIndex = normalized.indexOf("/pages/api/");
    if (pagesIndex === -1) return null;
    let routePath = normalized.slice(pagesIndex + "/pages/api".length);
    routePath = routePath.replace(/\.(?:tsx?|jsx?)$/, "");
    if (routePath.endsWith("/index")) routePath = routePath.slice(0, -"/index".length);
    routePath = routePath
      .replace(/\[\.\.\.(\w+)\]/g, ":$1*")
      .replace(/\[\[(\.\.\.)?(\w+)\]\]/g, (_all, dots, name) => dots ? `:${name}*?` : `:${name}?`)
      .replace(/\[(\w+)\]/g, ":$1");
    return routePath || "/";
  }

  let routePath = normalized.slice(appIndex + "/app".length);

  // Remove the filename (route.ts)
  routePath = path.dirname(routePath);

  // Convert Next.js dynamic segments: [id] -> :id, [...slug] -> :slug*
  routePath = routePath
    .replace(/\[\.\.\.(\w+)\]/g, ":$1*")   // catch-all
    .replace(/\[(\w+)\]/g, ":$1");          // dynamic segment

  return routePath || "/";
}

function isPagesApiRouteFile(sourceFile: SourceFile): boolean {
  return pathContains(sourceFile.getFilePath(), "/pages/api/") &&
    /\.(?:tsx?|jsx?)$/i.test(path.basename(sourceFile.getFilePath()));
}

function findPagesApiHandler(sourceFile: SourceFile): { body: Node; name: string | null; lineNumber: number } | null {
  for (const fn of sourceFile.getFunctions()) {
    if (fn.isDefaultExport()) {
      const body = fn.getBody();
      if (body) return { body, name: fn.getName() ?? null, lineNumber: fn.getStartLineNumber() };
    }
  }
  const defaultMatch = sourceFile.getFullText().match(/export\s+default\s+(\w+)/);
  if (!defaultMatch) return null;
  const variable = sourceFile.getVariableDeclaration(defaultMatch[1]);
  if (!variable) return null;
  const initializer = variable.getInitializer();
  if (!initializer || !(Node.isArrowFunction(initializer) || Node.isFunctionExpression(initializer))) return null;
  return { body: initializer.getBody(), name: defaultMatch[1], lineNumber: variable.getStartLineNumber() };
}

function extractPagesInputFields(body: Node): RouteField[] {
  const fields = extractExpressLikeInputFields(body);
  return fields;
}

function extractExpressLikeInputFields(body: Node): RouteField[] {
  const fields: RouteField[] = [];
  const seen = new Set<string>();
  const text = body.getText();
  for (const match of text.matchAll(/(?:req|request)\.(body|query|cookies|headers)\.(\w+)/g)) {
    const source = match[1] === "body" ? "body" : match[1];
    const name = match[2];
    if (!seen.has(`${source}.${name}`)) {
      seen.add(`${source}.${name}`);
      fields.push({ name, source });
    }
  }
  for (const match of text.matchAll(/(?:const|let|var)\s*\{([^}]+)\}\s*=\s*(?:req|request)\.(body|query)/g)) {
    for (const part of match[1].split(",")) {
      const name = part.trim().split(":")[0].split("=")[0].trim();
      const source = match[2];
      if (name && !seen.has(`${source}.${name}`)) {
        seen.add(`${source}.${name}`);
        fields.push({ name, source });
      }
    }
  }
  return fields;
}

function extractNextInputFields(body: Node): RouteField[] {
  const fields: RouteField[] = [];
  const text = body.getText();
  const seen = new Set<string>();

  // Pattern: const { field1, field2 } = await request.json()
  const jsonDestructure = text.matchAll(
    /(?:const|let|var)\s*\{([^}]+)\}\s*=\s*await\s+\w+\.json\(\)/g
  );
  for (const match of jsonDestructure) {
    const fieldNames = match[1].split(",").map((f) => f.trim().split(":")[0].split("=")[0].trim());
    for (const name of fieldNames) {
      if (name && !seen.has(name)) {
        seen.add(name);
        fields.push({ name, source: "body" });
      }
    }
  }

  // Pattern: const body = await request.json(); body.fieldName
  const bodyAccessMatches = text.matchAll(/(?:body|data|json|payload)\.(\w+)/g);
  for (const match of bodyAccessMatches) {
    const name = match[1];
    if (!seen.has(name)) {
      seen.add(name);
      fields.push({ name, source: "body" });
    }
  }

  // A body field passed straight to a sanitizer, validator or parser is
  // validated at the boundary: `sanitizeInPerson(body.inPerson, slug)`,
  // `parsePlansForSave(body.standingOrderPlans)`, `Schema.safeParse(body.x)`,
  // `normalizeProductLeadDays<T>(body.products)`. Without this every field
  // checked by a helper (rather than a Zod schema linked to the model) was
  // reported as "missing from validation", which buried the real gaps.
  const validatedMatches = text.matchAll(
    /[\w.]*(?:[Ss]anitiz|[Vv]alidat|[Pp]arse|[Nn]ormaliz)\w*(?:<[^()]*>)?\(\s*(?:body|data|json|payload)\.(\w+)/g
  );
  const validated = new Set<string>();
  for (const match of validatedMatches) validated.add(match[1]);
  for (const f of fields) if (f.source === "body" && validated.has(f.name)) f.validated = true;

  // Pattern: searchParams.get("fieldName") or params.id
  const paramMatches = text.matchAll(/(?:searchParams|params)\.(?:get\(["'](\w+)["']\)|(\w+))/g);
  for (const match of paramMatches) {
    const name = match[1] || match[2];
    if (name && name !== "get" && !seen.has(name)) {
      seen.add(name);
      fields.push({ name, source: "params" });
    }
  }

  return fields;
}

function extractNextOutputFields(body: Node): RouteField[] {
  const fields: RouteField[] = [];
  const text = body.getText();

  // Find NextResponse.json({...}) or Response.json({...})
  const callExprs = body.getDescendantsOfKind(SyntaxKind.CallExpression);

  for (const call of callExprs) {
    const callText = call.getExpression().getText();
    if (!callText.includes("json") || (!callText.includes("Response") && !callText.includes("response"))) {
      continue;
    }

    const args = call.getArguments();
    if (args.length === 0) continue;

    const responseArg = args[0];

    if (Node.isObjectLiteralExpression(responseArg)) {
      for (const prop of responseArg.getProperties()) {
        if (Node.isPropertyAssignment(prop)) {
          fields.push({ name: prop.getName() });
          // A list response, `{ standingOrders: rows.map(so => ({ id, label, ... })) }`:
          // the model's fields are the keys of the object each row maps to. Read
          // only at the top level, a list GET looked like it returned nothing.
          const init = prop.getInitializer();
          if (init) fields.push(...mappedObjectFields(init))
        } else if (Node.isShorthandPropertyAssignment(prop)) {
          fields.push({ name: prop.getName() });
        } else if (Node.isSpreadAssignment(prop)) {
          fields.push({ name: `...${prop.getExpression().getText()}` });
        }
      }
    } else if (Node.isIdentifier(responseArg)) {
      // Response is a variable reference like NextResponse.json(response)
      // Try to find where this variable was built: const response = items.map(x => ({...}))
      const varName = responseArg.getText();
      const varBuildPattern = new RegExp(
        `(?:const|let|var)\\s+${varName}\\s*=.*\\.map\\(.*?=>\\s*\\(\\{([^}]+)\\}\\)`, "s"
      );
      const mapMatch = text.match(varBuildPattern);
      if (mapMatch) {
        // Extract keys from the mapped object: { _id: x._id, name: x.name }
        const objContent = mapMatch[1];
        const seen = new Set<string>();
        const keyMatches = objContent.matchAll(/(\w+)\s*:/g);
        for (const km of keyMatches) {
          const key = km[1];
          if (!seen.has(key) && /^[a-zA-Z_$]/.test(key)) {
            seen.add(key);
            fields.push({ name: key });
          }
        }
      } else {
        // Can't resolve — mark as variable reference
        fields.push({ name: `[${varName}]` });
      }
    }
  }

  return fields;
}

/**
 * The keys of the object a `.map(...)` callback returns, for a response
 * property built as `rows.map(r => ({ ... }))` or `rows.map(r => { ...; return { ... } })`.
 * Empty for anything else.
 */
function mappedObjectFields(expr: Node): RouteField[] {
  let call: Node = expr;
  while (Node.isParenthesizedExpression(call) || Node.isAsExpression(call)) call = call.getExpression();
  if (!Node.isCallExpression(call)) return [];
  const callee = call.getExpression();
  if (!Node.isPropertyAccessExpression(callee) || callee.getName() !== "map") return [];
  const cb = call.getArguments()[0];
  if (!cb || !(Node.isArrowFunction(cb) || Node.isFunctionExpression(cb))) return [];

  const objects: Node[] = [];
  let cbBody: Node = cb.getBody();
  while (Node.isParenthesizedExpression(cbBody)) cbBody = cbBody.getExpression();
  if (Node.isObjectLiteralExpression(cbBody)) {
    objects.push(cbBody);
  } else if (Node.isBlock(cbBody)) {
    for (const ret of cbBody.getDescendantsOfKind(SyntaxKind.ReturnStatement)) {
      // Only this callback's own returns, not a nested function's.
      const owner = ret.getFirstAncestor(a => Node.isArrowFunction(a) || Node.isFunctionExpression(a) || Node.isFunctionDeclaration(a) || Node.isMethodDeclaration(a));
      if (owner !== cb) continue;
      let value: Node | undefined = ret.getExpression();
      while (value && Node.isParenthesizedExpression(value)) value = value.getExpression();
      if (value && Node.isObjectLiteralExpression(value)) objects.push(value);
    }
  }

  const fields: RouteField[] = [];
  const seen = new Set<string>();
  for (const obj of objects) {
    if (!Node.isObjectLiteralExpression(obj)) continue;
    for (const prop of obj.getProperties()) {
      let name: string | undefined;
      if (Node.isPropertyAssignment(prop) || Node.isShorthandPropertyAssignment(prop)) name = prop.getName();
      else if (Node.isSpreadAssignment(prop)) name = `...${prop.getExpression().getText()}`;
      if (name && !seen.has(name)) {
        seen.add(name);
        fields.push({ name });
      }
    }
  }
  return fields;
}

function inferModelFromBody(body: Node): string | null {
  const text = body.getText();

  const modelMatch = text.match(/(\w+)\.(find|findOne|findById|create|updateOne|deleteOne|aggregate|countDocuments|findOneAndUpdate|findOneAndDelete|insertMany)\(/);
  if (modelMatch) {
    const name = modelMatch[1];
    if (!["req", "res", "next", "this", "console", "Promise", "Array", "Object", "JSON", "request", "response"].includes(name)) {
      return name;
    }
  }

  return null;
}

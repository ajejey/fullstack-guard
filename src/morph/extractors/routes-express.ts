/**
 * extractors/routes-express.ts
 *
 * Extracts Express route definitions from source files.
 * Analyzes handler bodies to find input fields (req.body) and output fields (res.json).
 *
 * Handles patterns:
 *   - router.get("/path", handler)
 *   - router.post("/path", middleware, handler)
 *   - app.get("/path", handler)
 */

import {
  SourceFile,
  SyntaxKind,
  Node,
  CallExpression,
} from "ts-morph";
import type { RouteField } from "../../db/queries.js";

export interface ExtractedRoute {
  method: string;
  path: string;
  filePath: string;
  lineNumber: number;
  framework: "express";
  handlerName: string | null;
  inputFields: RouteField[];
  outputFields: RouteField[];
  middleware: string[];
  linkedModel: string | null;
}

const HTTP_METHODS = ["get", "post", "put", "patch", "delete", "options", "head"];

/**
 * Extract all Express route definitions from a source file.
 */
export function extractExpressRoutes(sourceFile: SourceFile): ExtractedRoute[] {
  const routes: ExtractedRoute[] = [];
  const filePath = sourceFile.getFilePath();

  const callExprs = sourceFile.getDescendantsOfKind(SyntaxKind.CallExpression);

  for (const callExpr of callExprs) {
    const exprText = callExpr.getExpression().getText();

    // Match: router.get(...), app.post(...), etc.
    const methodMatch = exprText.match(/^(\w+)\.(get|post|put|patch|delete|options|head)$/);
    if (!methodMatch) continue;

    const [, receiver, method] = methodMatch;
    // Only match common router/app variable names
    if (!["router", "app", "route", "server", "api"].includes(receiver) &&
        !receiver.endsWith("Router") && !receiver.endsWith("router")) {
      continue;
    }

    const args = callExpr.getArguments();
    if (args.length < 2) continue;

    // First arg is the path
    const pathArg = args[0];
    let routePath = "unknown";
    if (Node.isStringLiteral(pathArg)) {
      routePath = pathArg.getLiteralText();
    } else if (Node.isTemplateExpression(pathArg) || Node.isNoSubstitutionTemplateLiteral(pathArg)) {
      routePath = pathArg.getText().replace(/`/g, "");
    }

    // Last arg is the handler, middle args are middleware
    const handlerArg = args[args.length - 1];
    const middlewareArgs = args.slice(1, -1);

    const middleware = middlewareArgs.map((m) => m.getText().replace(/\s+/g, " ").slice(0, 50));

    // Analyze handler body
    const handlerBody = getHandlerBody(handlerArg);
    const inputFields = handlerBody ? extractInputFields(handlerBody) : [];
    const outputFields = handlerBody ? extractOutputFields(handlerBody) : [];
    const linkedModel = handlerBody ? inferModelFromHandler(handlerBody) : null;
    const handlerName = inferHandlerName(handlerArg);

    routes.push({
      method: method.toUpperCase(),
      path: routePath,
      filePath,
      lineNumber: callExpr.getStartLineNumber(),
      framework: "express",
      handlerName,
      inputFields,
      outputFields,
      middleware,
      linkedModel,
    });
  }

  return routes;
}

/**
 * Check if a source file contains Express routes.
 */
export function isExpressRouteFile(sourceFile: SourceFile): boolean {
  const text = sourceFile.getFullText();
  return (text.includes("express") || text.includes("Router")) &&
    HTTP_METHODS.some((m) => text.includes(`.${m}(`));
}

// ─── Internal helpers ──────────────────────────────────────────────

function getHandlerBody(node: Node): Node | null {
  // Arrow function: (req, res) => { ... }
  if (Node.isArrowFunction(node)) {
    return node.getBody();
  }
  // Function expression: function(req, res) { ... }
  if (Node.isFunctionExpression(node)) {
    return node.getBody();
  }
  // Reference to a named function: someHandler
  if (Node.isIdentifier(node)) {
    // We could resolve the reference, but for now return null
    return null;
  }
  return null;
}

/**
 * Extract fields read from req.body, req.params, req.query.
 */
function extractInputFields(handlerBody: Node): RouteField[] {
  const fields: RouteField[] = [];
  const seen = new Set<string>();

  const text = handlerBody.getText();

  // Pattern 1: Destructuring — const { name, email, ... } = req.body
  const destructureMatches = text.matchAll(
    /(?:const|let|var)\s*\{([^}]+)\}\s*=\s*req\.(body|params|query)/g
  );
  for (const match of destructureMatches) {
    const fieldNames = match[1].split(",").map((f) => f.trim().split(":")[0].split("=")[0].trim());
    const source = match[2];
    for (const name of fieldNames) {
      if (name && !seen.has(`${source}.${name}`)) {
        seen.add(`${source}.${name}`);
        fields.push({ name, source });
      }
    }
  }

  // Pattern 2: Property access — req.body.fieldName
  const accessMatches = text.matchAll(/req\.(body|params|query)\.(\w+)/g);
  for (const match of accessMatches) {
    const source = match[1];
    const name = match[2];
    if (!seen.has(`${source}.${name}`)) {
      seen.add(`${source}.${name}`);
      fields.push({ name, source });
    }
  }

  // Pattern 3: Bracket access — req.body["fieldName"]
  const bracketMatches = text.matchAll(/req\.(body|params|query)\[["'](\w+)["']\]/g);
  for (const match of bracketMatches) {
    const source = match[1];
    const name = match[2];
    if (!seen.has(`${source}.${name}`)) {
      seen.add(`${source}.${name}`);
      fields.push({ name, source });
    }
  }

  return fields;
}

/**
 * Extract fields included in the response (res.json, res.send).
 */
function extractOutputFields(handlerBody: Node): RouteField[] {
  const fields: RouteField[] = [];
  const text = handlerBody.getText();

  // Find res.json({...}) or res.send({...}) or return NextResponse.json({...})
  // For object literals, extract the keys
  const jsonCalls = handlerBody.getDescendantsOfKind(SyntaxKind.CallExpression);

  for (const call of jsonCalls) {
    const callText = call.getExpression().getText();
    if (!callText.includes("json") && !callText.includes("send")) continue;
    if (!callText.includes("res") && !callText.includes("Response")) continue;

    const args = call.getArguments();
    if (args.length === 0) continue;

    const responseArg = args[0];

    // Direct object literal: res.json({ id, name, email })
    if (Node.isObjectLiteralExpression(responseArg)) {
      for (const prop of responseArg.getProperties()) {
        if (Node.isPropertyAssignment(prop)) {
          fields.push({ name: prop.getName() });
        } else if (Node.isShorthandPropertyAssignment(prop)) {
          fields.push({ name: prop.getName() });
        } else if (Node.isSpreadAssignment(prop)) {
          // Spread: ...order — we note it but can't enumerate fields
          fields.push({ name: `...${prop.getExpression().getText()}` });
        }
      }
    }
    // If it's a variable reference like res.json(order), we can't enumerate fields statically
    // but we note it
    else if (Node.isIdentifier(responseArg)) {
      fields.push({ name: `[${responseArg.getText()}]` });
    }
  }

  return fields;
}

/**
 * Infer which model a route handler uses by looking for Model.find(), Model.create(), etc.
 */
function inferModelFromHandler(handlerBody: Node): string | null {
  const text = handlerBody.getText();

  // Pattern: Order.find(), Order.findById(), Order.create(), etc.
  const modelMatch = text.match(/(\w+)\.(find|findOne|findById|create|updateOne|deleteOne|aggregate|countDocuments|findOneAndUpdate|findOneAndDelete|insertMany)\(/);
  if (modelMatch) {
    const name = modelMatch[1];
    // Filter out common non-model names
    if (!["req", "res", "next", "this", "console", "Promise", "Array", "Object", "JSON"].includes(name)) {
      return name;
    }
  }

  return null;
}

function inferHandlerName(node: Node): string | null {
  if (Node.isIdentifier(node)) {
    return node.getText();
  }
  // Check if it's assigned to a named variable
  const parent = node.getParent();
  if (parent && Node.isVariableDeclaration(parent)) {
    return parent.getName();
  }
  return null;
}

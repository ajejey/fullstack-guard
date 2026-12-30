/**
 * extractors/zod.ts
 *
 * Extracts Zod validation schema definitions from source files.
 *
 * Handles patterns:
 *   - z.object({ field: z.string(), ... })
 *   - export const xxxSchema = z.object(...)
 *   - Nested objects, arrays, optionals, enums
 */

import {
  SourceFile,
  SyntaxKind,
  ObjectLiteralExpression,
  Node,
} from "ts-morph";
import { singular } from "../../utils/words.js";

export interface ExtractedValidation {
  name: string;
  filePath: string;
  lineNumber: number;
  framework: "zod";
  fields: Array<{ name: string; type: string; required: boolean }>;
  linkedModel: string | null;
}

/**
 * Extract all Zod schema definitions from a source file.
 */
export function extractZodSchemas(sourceFile: SourceFile): ExtractedValidation[] {
  const results: ExtractedValidation[] = [];
  const filePath = sourceFile.getFilePath();

  // Find all call expressions that are z.object(...)
  // We only want top-level schemas (assigned to a variable), not nested z.object() calls
  // inside z.array(z.object({...})) etc.
  const callExprs = sourceFile.getDescendantsOfKind(SyntaxKind.CallExpression);

  for (const callExpr of callExprs) {
    const exprText = callExpr.getExpression().getText();

    // Match z.object(...) — could be chained: z.object({...}).strict()
    if (exprText !== "z.object") continue;

    // Skip nested z.object calls — only extract ones assigned to a variable
    // Check if this z.object is an argument to z.array() or another z.object()
    const parent = callExpr.getParent();
    if (parent && Node.isCallExpression(parent)) {
      const parentExpr = parent.getExpression().getText();
      // This z.object is inside z.array(), z.union(), z.intersection(), etc.
      if (parentExpr.startsWith("z.") && parentExpr !== "z.object") continue;
    }
    // Also skip if this z.object is a property value inside another z.object
    // (i.e., it's nested as a field definition, not a top-level schema)
    const grandParent = parent?.getParent();
    if (grandParent && Node.isPropertyAssignment(grandParent)) {
      const greatGrandParent = grandParent.getParent();
      if (greatGrandParent && Node.isObjectLiteralExpression(greatGrandParent)) {
        // This is a nested z.object inside a parent z.object's field
        continue;
      }
    }

    const args = callExpr.getArguments();
    if (args.length === 0) continue;

    const objArg = args[0];
    if (!Node.isObjectLiteralExpression(objArg)) continue;

    const fields = extractZodFields(objArg as ObjectLiteralExpression);
    const name = inferZodSchemaName(callExpr);

    // Only include if we can determine a variable name (skip anonymous nested objects)
    if (name === "UnknownSchema") continue;

    results.push({
      name,
      filePath,
      lineNumber: callExpr.getStartLineNumber(),
      framework: "zod",
      fields,
      linkedModel: inferLinkedModelFromZod(name),
    });
    results.push(...nestedSchemas(objArg as ObjectLiteralExpression, name, inferLinkedModelFromZod(name), filePath));
  }

  return results;
}

/**
 * Check if a source file contains Zod schemas.
 */
export function isZodFile(sourceFile: SourceFile): boolean {
  const text = sourceFile.getFullText();
  return text.includes("from \"zod\"") || text.includes("from 'zod'") || text.includes("z.object");
}

// ─── Internal helpers ──────────────────────────────────────────────

/**
 * `items: z.array(z.object({ … }))` in orderSchema validates the fields of an
 * order's items: kept as "orderSchema.items", linked to OrderItem. Without it
 * every field of a sub-document looked unvalidated.
 */
function nestedSchemas(obj: ObjectLiteralExpression, name: string, model: string | null, filePath: string): ExtractedValidation[] {
  const out: ExtractedValidation[] = [];
  for (const prop of obj.getProperties()) {
    if (!Node.isPropertyAssignment(prop)) continue;
    const inner = prop.getInitializer()?.getDescendantsOfKind(SyntaxKind.CallExpression).concat(Node.isCallExpression(prop.getInitializer()) ? [prop.getInitializer() as any] : [])
      .filter((c) => c.getExpression().getText() === "z.object" && Node.isObjectLiteralExpression(c.getArguments()[0]))
      .sort((a, b) => a.getStart() - b.getStart())[0];
    if (!inner) continue;
    const key = prop.getName().replace(/^["']|["']$/g, "");
    const item = singular(key);
    const linked = model && item ? model + item[0].toUpperCase() + item.slice(1) : null;
    const body = inner.getArguments()[0] as ObjectLiteralExpression;
    out.push({ name: `${name}.${key}`, filePath, lineNumber: inner.getStartLineNumber(), framework: "zod", fields: extractZodFields(body), linkedModel: linked });
    out.push(...nestedSchemas(body, `${name}.${key}`, linked, filePath));
  }
  return out;
}

function extractZodFields(obj: ObjectLiteralExpression): Array<{ name: string; type: string; required: boolean }> {
  const fields: Array<{ name: string; type: string; required: boolean }> = [];

  for (const prop of obj.getProperties()) {
    if (!Node.isPropertyAssignment(prop)) continue;

    const name = prop.getName();
    const initializer = prop.getInitializer();
    if (!initializer) continue;

    const { type, required } = parseZodType(initializer.getText());
    fields.push({ name, type, required });
  }

  return fields;
}

/**
 * Parse a Zod type expression to extract the base type and whether it's required.
 *
 * z.string()                 -> { type: "string", required: true }
 * z.string().optional()      -> { type: "string", required: false }
 * z.number().min(0)          -> { type: "number", required: true }
 * z.array(z.string())        -> { type: "string[]", required: true }
 * z.enum(["a", "b"])         -> { type: "enum(a,b)", required: true }
 * z.object({...})            -> { type: "object", required: true }
 * z.string().nullable()      -> { type: "string | null", required: true }
 */
function parseZodType(text: string): { type: string; required: boolean } {
  const trimmed = text.trim();
  let required = true;
  let type = "unknown";

  // Check for .optional() or .nullish() on the field itself, not on something inside z.object({ … }) or z.array( … )
  let outer = trimmed;
  for (let prev = ""; prev !== outer; ) { prev = outer; outer = outer.replace(/\([^()]+\)/g, "()"); }
  if (/\.(optional|nullish|default)\(\)/.test(outer)) {
    required = false;
  }

  // Extract base type
  if (trimmed.startsWith("z.string")) {
    type = "string";
  } else if (trimmed.startsWith("z.number")) {
    type = "number";
  } else if (trimmed.startsWith("z.boolean")) {
    type = "boolean";
  } else if (trimmed.startsWith("z.date")) {
    type = "Date";
  } else if (trimmed.startsWith("z.bigint")) {
    type = "bigint";
  } else if (trimmed.startsWith("z.literal")) {
    type = "literal";
  } else if (trimmed.startsWith("z.enum")) {
    // Extract enum values: z.enum(["a", "b", "c"])
    const enumMatch = trimmed.match(/z\.enum\(\[([^\]]*)\]\)/);
    if (enumMatch) {
      const values = enumMatch[1]
        .split(",")
        .map((v) => v.trim().replace(/['"]/g, ""))
        .join(",");
      type = `enum(${values})`;
    } else {
      type = "enum";
    }
  } else if (trimmed.startsWith("z.nativeEnum")) {
    type = "nativeEnum";
  } else if (trimmed.startsWith("z.array")) {
    // Try to extract inner type
    const innerMatch = trimmed.match(/z\.array\(z\.(\w+)/);
    if (innerMatch) {
      type = `${innerMatch[1]}[]`;
    } else {
      type = "array";
    }
  } else if (trimmed.startsWith("z.object")) {
    type = "object";
  } else if (trimmed.startsWith("z.union")) {
    type = "union";
  } else if (trimmed.startsWith("z.any")) {
    type = "any";
  } else if (trimmed.startsWith("z.unknown")) {
    type = "unknown";
  } else if (trimmed.startsWith("z.coerce.number")) {
    type = "number";
  } else if (trimmed.startsWith("z.coerce.string")) {
    type = "string";
  } else if (trimmed.startsWith("z.coerce.date")) {
    type = "Date";
  }

  // Check for nullable
  if (outer.includes(".nullable()")) {
    type = `${type} | null`;
  }

  return { type, required };
}

function inferZodSchemaName(callExpr: Node): string {
  // Walk up to find variable declaration: const orderSchema = z.object(...)
  let current: Node | undefined = callExpr.getParent();
  while (current) {
    if (Node.isVariableDeclaration(current)) {
      return current.getName();
    }
    // Stop if we hit a statement boundary
    if (Node.isExpressionStatement(current) || Node.isBlock(current)) {
      break;
    }
    current = current.getParent();
  }
  return "UnknownSchema";
}

function inferLinkedModelFromZod(schemaName: string): string | null {
  let name = schemaName;

  // Remove common suffixes
  const suffixes = [
    "Schema", "Validation", "Validator", "Input", "Output",
    "Form", "Create", "Update", "Body", "Params", "Query",
  ];

  // Suffixes stack ("promoCodeInputSchema", "orderUpdateBodySchema"), so keep
  // stripping until none is left; one pass left "PromoCodeInput", which links
  // to no model.
  let stripped = true;
  while (stripped) {
    stripped = false;
    for (const suffix of suffixes) {
      if (name.endsWith(suffix) && name.length > suffix.length) {
        name = name.slice(0, -suffix.length);
        stripped = true;
        break;
      }
    }
  }

  // Remove common prefixes
  const prefixes = ["create", "update", "delete", "validate"];
  for (const prefix of prefixes) {
    if (name.toLowerCase().startsWith(prefix) && name.length > prefix.length) {
      name = name.slice(prefix.length);
      break;
    }
  }

  // Capitalize first letter
  if (name.length > 0) {
    name = name[0].toUpperCase() + name.slice(1);
  }

  if (name !== schemaName && name.length > 0 && /^[A-Z]/.test(name)) {
    return name;
  }

  return null;
}

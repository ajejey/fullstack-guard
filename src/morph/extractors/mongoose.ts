/**
 * extractors/mongoose.ts
 *
 * Parses Mongoose schema definitions using ts-morph AST analysis.
 * Extracts field names, types, required flags, enums, refs, defaults.
 *
 * Handles patterns:
 *   - new Schema({ field: Type })
 *   - new Schema({ field: { type: Type, required: true, ... } })
 *   - new mongoose.Schema(...)
 *   - Nested objects and arrays
 *   - { timestamps: true } options
 */

import {
  SourceFile,
  SyntaxKind,
  ObjectLiteralExpression,
  PropertyAssignment,
  Node,
} from "ts-morph";
import type { ModelField } from "../../db/queries.js";

export interface ExtractedModel {
  name: string;
  filePath: string;
  lineNumber: number;
  fields: ModelField[];
  options: Record<string, unknown>;
}

/**
 * Extract all Mongoose model definitions from a source file.
 */
export function extractMongooseModels(sourceFile: SourceFile): ExtractedModel[] {
  const models: ExtractedModel[] = [];
  const filePath = sourceFile.getFilePath();

  // Find all `new Schema(...)` and `new mongoose.Schema(...)` calls
  const newExpressions = sourceFile.getDescendantsOfKind(SyntaxKind.NewExpression);

  for (const newExpr of newExpressions) {
    const exprText = newExpr.getExpression().getText();

    // Match: new Schema(...) or new mongoose.Schema(...)
    if (exprText !== "Schema" && exprText !== "mongoose.Schema") {
      continue;
    }

    const args = newExpr.getArguments();
    if (args.length === 0) continue;

    // First argument is the schema definition object
    const schemaArg = args[0];
    if (!Node.isObjectLiteralExpression(schemaArg)) continue;

    // Second argument (optional) is the options object
    let options: Record<string, unknown> = {};
    if (args.length >= 2 && Node.isObjectLiteralExpression(args[1])) {
      options = parseOptionsObject(args[1] as ObjectLiteralExpression);
    }

    // Extract fields from the schema definition
    const fields = extractFieldsFromObject(schemaArg as ObjectLiteralExpression);

    // Add implicit _id field
    if (!fields.some((f) => f.name === "_id")) {
      fields.unshift({
        name: "_id",
        type: "ObjectId",
        required: true,
        isArray: false,
        auto: true,
      });
    }

    // Add timestamp fields if enabled
    if (options.timestamps) {
      if (!fields.some((f) => f.name === "createdAt")) {
        fields.push({ name: "createdAt", type: "Date", required: false, isArray: false, auto: true });
      }
      if (!fields.some((f) => f.name === "updatedAt")) {
        fields.push({ name: "updatedAt", type: "Date", required: false, isArray: false, auto: true });
      }
    }

    // Determine model name from variable assignment or model() call
    const modelName = inferModelName(newExpr, sourceFile);

    models.push({
      name: modelName,
      filePath,
      lineNumber: newExpr.getStartLineNumber(),
      fields,
      options,
    });
  }

  // Also find model() calls to capture names we might have missed
  // e.g., mongoose.model("Order", OrderSchema) or model("Order", OrderSchema)
  const modelCalls = findModelCalls(sourceFile);
  for (const call of modelCalls) {
    const existing = models.find((m) => m.name === "UnknownModel" || m.name.endsWith("Schema"));
    if (existing && call.name) {
      existing.name = call.name;
    }
  }

  return models;
}

/**
 * Check if a source file contains Mongoose schema definitions.
 */
export function isMongooseFile(sourceFile: SourceFile): boolean {
  const text = sourceFile.getFullText();
  return (
    (text.includes("mongoose") || text.includes("Schema")) &&
    (text.includes("new Schema") || text.includes("new mongoose.Schema"))
  );
}

// ─── Internal helpers ──────────────────────────────────────────────

function extractFieldsFromObject(obj: ObjectLiteralExpression): ModelField[] {
  const fields: ModelField[] = [];

  for (const prop of obj.getProperties()) {
    if (!Node.isPropertyAssignment(prop)) continue;

    const name = prop.getName();
    const initializer = prop.getInitializer();
    if (!initializer) continue;

    const field = parseFieldDefinition(name, initializer);
    if (field) {
      fields.push(field);
    }
  }

  return fields;
}

function parseFieldDefinition(name: string, node: Node): ModelField | null {
  // Pattern 1: field: Type (shorthand)
  // e.g., name: String, age: Number
  if (Node.isIdentifier(node)) {
    return {
      name,
      type: mapMongooseType(node.getText()),
      required: false,
      isArray: false,
    };
  }

  // Pattern 2: field: { type: Type, required: true, ... }
  if (Node.isObjectLiteralExpression(node)) {
    return parseFullFieldDefinition(name, node as ObjectLiteralExpression);
  }

  // Pattern 3: field: [Type] or field: [{ ... }] (arrays)
  if (Node.isArrayLiteralExpression(node)) {
    const elements = node.getElements();
    if (elements.length === 0) {
      return { name, type: "Mixed[]", required: false, isArray: true };
    }

    const first = elements[0];

    // [String], [Number], etc.
    if (Node.isIdentifier(first)) {
      return {
        name,
        type: mapMongooseType(first.getText()),
        required: false,
        isArray: true,
      };
    }

    // [{ name: String, quantity: Number }] — embedded subdocument array
    if (Node.isObjectLiteralExpression(first)) {
      const subFields = extractFieldsFromObject(first as ObjectLiteralExpression);
      const subType = subFields.map((f) => `${f.name}: ${f.type}`).join(", ");
      return {
        name,
        type: `{${subType}}`,
        required: false,
        isArray: true,
      };
    }

    return { name, type: "Mixed[]", required: false, isArray: true };
  }

  // Pattern 4: field: "String" (string literal type)
  if (Node.isStringLiteral(node)) {
    return {
      name,
      type: mapMongooseType(node.getLiteralText()),
      required: false,
      isArray: false,
    };
  }

  return null;
}

function parseFullFieldDefinition(name: string, obj: ObjectLiteralExpression): ModelField {
  const field: ModelField = {
    name,
    type: "Mixed",
    required: false,
    isArray: false,
  };

  for (const prop of obj.getProperties()) {
    if (!Node.isPropertyAssignment(prop)) continue;

    const key = prop.getName();
    const value = prop.getInitializer();
    if (!value) continue;

    switch (key) {
      case "type": {
        // type: String, type: Number, type: [String], type: Schema.Types.ObjectId
        if (Node.isArrayLiteralExpression(value)) {
          field.isArray = true;
          const elements = value.getElements();
          if (elements.length > 0) {
            if (Node.isIdentifier(elements[0])) {
              field.type = mapMongooseType(elements[0].getText());
            } else if (Node.isObjectLiteralExpression(elements[0])) {
              const subFields = extractFieldsFromObject(elements[0] as ObjectLiteralExpression);
              const subType = subFields.map((f) => `${f.name}: ${f.type}`).join(", ");
              field.type = `{${subType}}`;
            }
          } else {
            field.type = "Mixed";
          }
        } else {
          field.type = mapMongooseType(value.getText());
        }
        break;
      }

      case "required":
        field.required = parseBooleanish(value);
        break;

      case "enum": {
        if (Node.isArrayLiteralExpression(value)) {
          field.enum = value.getElements().map((e) => {
            if (Node.isStringLiteral(e)) return e.getLiteralText();
            return e.getText();
          });
        }
        break;
      }

      case "ref": {
        if (Node.isStringLiteral(value)) {
          field.ref = value.getLiteralText();
        } else {
          field.ref = value.getText().replace(/['"]/g, "");
        }
        break;
      }

      case "default": {
        field.default = value.getText();
        break;
      }
    }
  }

  return field;
}

function parseOptionsObject(obj: ObjectLiteralExpression): Record<string, unknown> {
  const options: Record<string, unknown> = {};

  for (const prop of obj.getProperties()) {
    if (!Node.isPropertyAssignment(prop)) continue;

    const key = prop.getName();
    const value = prop.getInitializer();
    if (!value) continue;

    if (key === "timestamps") {
      options.timestamps = parseBooleanish(value);
    } else if (key === "collection") {
      options.collection = Node.isStringLiteral(value) ? value.getLiteralText() : value.getText();
    } else if (key === "versionKey") {
      options.versionKey = parseBooleanish(value);
    }
  }

  return options;
}

function mapMongooseType(raw: string): string {
  // Clean up common patterns
  const cleaned = raw
    .replace(/^mongoose\.Schema\.Types\./, "")
    .replace(/^Schema\.Types\./, "")
    .replace(/^Types\./, "");

  const map: Record<string, string> = {
    String: "String",
    Number: "Number",
    Boolean: "Boolean",
    Date: "Date",
    ObjectId: "ObjectId",
    Buffer: "Buffer",
    Mixed: "Mixed",
    Map: "Map",
    Decimal128: "Decimal128",
    BigInt: "BigInt",
  };

  return map[cleaned] || cleaned;
}

function parseBooleanish(node: Node): boolean {
  const text = node.getText().trim();
  return text === "true" || text === "1";
}

function isSchemaNew(node: Node): boolean {
  if (!Node.isNewExpression(node)) return false;
  const text = node.getExpression().getText();
  return text === "Schema" || text === "mongoose.Schema";
}

function inferModelName(newExpr: Node, sourceFile: SourceFile): string {
  // Try to find: const XxxSchema = new Schema(...)
  const parent = newExpr.getParent();
  if (parent && Node.isVariableDeclaration(parent)) {
    const varName = parent.getName();
    // "OrderSchema" -> "Order", "orderSchema" -> "order"
    if (varName.endsWith("Schema")) {
      return varName.replace(/Schema$/, "");
    }
    return varName;
  }

  // An anonymous sub-schema written inline inside another schema, e.g.
  // `suppliesDeducted: { type: [new Schema({ supplyId, quantity })] }`.
  // It is named after its parent and field ("Order.suppliesDeducted"). Falling
  // through to the file's model() name made it a second "Order" that shadowed
  // the real one, so every Order lookup returned the sub-schema's 3 fields.
  let property: string | undefined;
  for (let node = newExpr.getParent(); node; node = node.getParent()) {
    // Skip the `type:` key of `field: { type: new Schema(...) }` to reach `field`.
    if (!property && Node.isPropertyAssignment(node) && node.getName() !== "type") property = node.getName();
    if (isSchemaNew(node)) {
      return `${inferModelName(node, sourceFile)}.${property ?? "nested"}`;
    }
  }

  // Try to find: mongoose.model("Order", ...) or model("Order", ...) in the same file
  const modelCalls = findModelCalls(sourceFile);
  if (modelCalls.length > 0) {
    return modelCalls[0].name;
  }

  return "UnknownModel";
}

function findModelCalls(sourceFile: SourceFile): Array<{ name: string; line: number }> {
  const results: Array<{ name: string; line: number }> = [];

  const callExpressions = sourceFile.getDescendantsOfKind(SyntaxKind.CallExpression);
  for (const call of callExpressions) {
    const exprText = call.getExpression().getText();

    // Match: mongoose.model("Name", ...) or model("Name", ...) or models("Name", ...)
    if (
      exprText === "mongoose.model" ||
      exprText === "model" ||
      exprText === "mongoose.models" ||
      exprText.endsWith(".model")
    ) {
      const args = call.getArguments();
      if (args.length >= 1 && Node.isStringLiteral(args[0])) {
        results.push({
          name: (args[0] as any).getLiteralText(),
          line: call.getStartLineNumber(),
        });
      }
    }
  }

  return results;
}

/**
 * extractors/types.ts
 *
 * Extracts TypeScript interfaces and type aliases from source files.
 * Links them to models by name convention (e.g., IOrder -> Order, OrderResponse -> Order).
 */

import {
  SourceFile,
  InterfaceDeclaration,
  TypeAliasDeclaration,
  PropertySignature,
  SyntaxKind,
  Node,
} from "ts-morph";

export interface ExtractedType {
  name: string;
  filePath: string;
  lineNumber: number;
  kind: "interface" | "type";
  fields: Array<{ name: string; type: string; optional: boolean }>;
  extendsTypes: string[];
  linkedModel: string | null;
}

/**
 * Extract all interfaces and type aliases from a source file.
 */
export function extractTypes(sourceFile: SourceFile): ExtractedType[] {
  const results: ExtractedType[] = [];
  const filePath = sourceFile.getFilePath();

  // Extract interfaces
  for (const iface of sourceFile.getInterfaces()) {
    results.push(extractInterface(iface, filePath));
  }

  // Extract type aliases that are object-like
  for (const typeAlias of sourceFile.getTypeAliases()) {
    const extracted = extractTypeAlias(typeAlias, filePath);
    if (extracted) {
      results.push(extracted);
    }
  }

  return results;
}

/**
 * Check if a source file likely contains model-related types.
 * We extract from all .ts files, but this helps prioritize.
 */
export function hasModelTypes(sourceFile: SourceFile): boolean {
  const text = sourceFile.getFullText();
  // Look for common patterns: IOrder, OrderResponse, OrderInput, OrderType, etc.
  return /\b(interface|type)\s+\w*(Response|Input|Output|Props|Type|Data|Payload|DTO)\b/.test(text) ||
    /\binterface\s+I[A-Z]/.test(text);
}

// ─── Internal helpers ──────────────────────────────────────────────

/**
 * A field's type as written, the way the checker would print it (`T | undefined` when optional).
 * Reading the written type instead of `getType()` keeps the TypeScript checker from being built:
 * on a large app that one call costs ~2.8 GB for the server's whole life. Only a member with no
 * written type (rare in interfaces) still asks the checker.
 */
function memberTypeText(member: PropertySignature): string {
  const node = member.getTypeNode();
  if (!node) return member.getType().getText(member);
  const text = node.getText().replace(/\s+/g, " ").trim();
  return member.hasQuestionToken() && !/\bundefined\b/.test(text) ? `${text} | undefined` : text;
}

function extractInterface(iface: InterfaceDeclaration, filePath: string): ExtractedType {
  const fields: Array<{ name: string; type: string; optional: boolean }> = [];

  for (const prop of iface.getProperties()) {
    fields.push({
      name: prop.getName(),
      type: memberTypeText(prop),
      optional: prop.hasQuestionToken(),
    });
  }

  // Get extended interfaces
  const extendsTypes = iface.getExtends().map((e) => e.getText());

  return {
    name: iface.getName(),
    filePath,
    lineNumber: iface.getStartLineNumber(),
    kind: "interface",
    fields,
    extendsTypes,
    linkedModel: inferLinkedModel(iface.getName()),
  };
}

function extractTypeAlias(typeAlias: TypeAliasDeclaration, filePath: string): ExtractedType | null {
  const name = typeAlias.getName();
  const typeNode = typeAlias.getTypeNode();
  if (!typeNode) return null;

  // Only extract object-like type aliases
  // e.g., type OrderResponse = { id: string; name: string }
  if (typeNode.getKind() === SyntaxKind.TypeLiteral) {
    const fields: Array<{ name: string; type: string; optional: boolean }> = [];

    const typeLiteral = typeNode;
    for (const member of typeLiteral.getDescendantsOfKind(SyntaxKind.PropertySignature)) {
      fields.push({
        name: member.getName(),
        type: memberTypeText(member),
        optional: member.hasQuestionToken(),
      });
    }

    return {
      name,
      filePath,
      lineNumber: typeAlias.getStartLineNumber(),
      kind: "type",
      fields,
      extendsTypes: [],
      linkedModel: inferLinkedModel(name),
    };
  }

  // Handle intersection types: type OrderFull = Order & { extraField: string }
  if (typeNode.getKind() === SyntaxKind.IntersectionType) {
    const fields: Array<{ name: string; type: string; optional: boolean }> = [];

    for (const member of typeNode.getDescendantsOfKind(SyntaxKind.PropertySignature)) {
      fields.push({
        name: member.getName(),
        type: memberTypeText(member),
        optional: member.hasQuestionToken(),
      });
    }

    if (fields.length > 0) {
      return {
        name,
        filePath,
        lineNumber: typeAlias.getStartLineNumber(),
        kind: "type",
        fields,
        extendsTypes: [],
        linkedModel: inferLinkedModel(name),
      };
    }
  }

  return null;
}

/**
 * Infer which model a type is related to, by naming convention.
 *
 * IOrder -> Order
 * OrderResponse -> Order
 * OrderInput -> Order
 * CreateOrderInput -> Order
 * UpdateOrderDTO -> Order
 * OrderType -> Order
 * OrderData -> Order
 */
function inferLinkedModel(typeName: string): string | null {
  // Strip common prefixes
  let name = typeName;

  // IOrder -> Order
  if (/^I[A-Z]/.test(name)) {
    name = name.slice(1);
  }

  // Strip common suffixes
  const suffixes = [
    "Response", "Request", "Input", "Output", "Props",
    "Type", "Data", "Payload", "DTO", "Schema", "Form",
    "Create", "Update", "Delete", "Params", "Query",
    "Document", "Doc", "Model", "Entity", "Record",
  ];

  for (const suffix of suffixes) {
    if (name.endsWith(suffix) && name.length > suffix.length) {
      name = name.slice(0, -suffix.length);
      break;
    }
  }

  // Strip common prefixes
  const prefixes = ["Create", "Update", "Delete", "Get", "List", "Find", "Fetch", "New"];
  for (const prefix of prefixes) {
    if (name.startsWith(prefix) && name.length > prefix.length) {
      name = name.slice(prefix.length);
      break;
    }
  }

  // What's left is the model this type describes. That includes a type named
  // exactly like its model (`Order`, `MenuProduct` in a shared types file):
  // it's the domain type itself. Requiring a stripped affix used to leave it
  // unlinked, so every contract check ignored it and reported its fields as
  // "missing from TypeScript type". A name that matches no model links to
  // nothing, since lookups go by model name.
  if (name.length > 0 && /^[A-Z]/.test(name)) {
    return name;
  }

  return null;
}

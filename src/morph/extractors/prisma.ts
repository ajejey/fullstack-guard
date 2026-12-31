import type { ModelField } from "../../db/queries.js";

interface PrismaModel {
  name: string;
  lineNumber: number;
  fields: ModelField[];
}

/**
 * Read model declarations, not arbitrary Prisma client expressions. Mask
 * strings and comments without moving lines, so braces or fake fields in
 * documentation and string-valued attributes cannot become schema syntax.
 */
export function extractPrismaModels(text: string): PrismaModel[] {
  const lines = text.replace(/\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"/g,
    (token) => token.replace(/[^\r\n]/g, " ")).split(/\r?\n/);
  const models: PrismaModel[] = [];
  let model: PrismaModel | undefined;
  let braces = 0;
  let parentheses = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (braces === 0) {
      const header = /^\s*model\s+([A-Za-z_]\w*)\s*\{/.exec(line);
      if (header) model = { name: header[1], lineNumber: i + 1, fields: [] };
    } else if (model && braces === 1 && parentheses === 0) {
      const field = /^\s*([A-Za-z_]\w*)\s+([A-Za-z_]\w*)(\[\]|\?)?(?=\s|$)/.exec(line);
      if (field) model.fields.push({
        name: field[1], type: field[2], required: field[3] !== "?", isArray: field[3] === "[]",
      });
    }
    for (const char of line) {
      if (char === "{") braces++;
      else if (char === "}") braces--;
      else if (char === "(") parentheses++;
      else if (char === ")") parentheses--;
    }
    if (braces === 0 && model) {
      models.push(model);
      model = undefined;
    }
  }
  if (model) throw new Error("Unclosed Prisma model");
  return models;
}

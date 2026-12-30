/**
 * tsserver/tools.ts
 *
 * Registers all 16 tsserver-based tools on the MCP server.
 * Extracted from the original tsserver-mcp index.ts.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { TsServerClient } from "./client.js";
import * as path from "path";
import * as fs from "fs";

// ─── Helper functions ──────────────────────────────────────────────

interface ExportInfo {
  kind: string;
  name: string;
  line: number;
  col: number;
}

function flattenNavTree(
  node: { text: string; kind: string; kindModifiers?: string; childItems?: any[]; spans?: any[] },
  depth = 0,
  topLevelOnly = false
): string[] {
  const lines: string[] = [];
  if (node.text && node.kind !== "module" && node.kind !== "script") {
    const indent = "  ".repeat(depth);
    const loc = node.spans?.[0] ? `:${node.spans[0].start.line}` : "";
    const exportTag = node.kindModifiers?.includes("export") ? "[export] " : "";
    lines.push(`${indent}${exportTag}${node.kind}: ${node.text}${loc}`);
  }
  if (node.childItems && !topLevelOnly) {
    for (const child of node.childItems) {
      lines.push(...flattenNavTree(child, depth + 1, false));
    }
  }
  return lines;
}

function flattenExportsOnly(
  node: { text?: string; kind?: string; kindModifiers?: string; childItems?: any[]; spans?: any[]; nameSpan?: any }
): ExportInfo[] {
  const results: ExportInfo[] = [];
  if (!node.childItems) return results;

  for (const child of node.childItems) {
    const kind = child.kind || "";
    const name = child.text || "";
    if (!name || kind === "module" || kind === "script") {
      results.push(...flattenExportsOnly(child));
      continue;
    }
    const isExport = child.kindModifiers?.includes("export") || false;
    if (isExport) {
      const nameStart = child.nameSpan?.start || child.spans?.[0]?.start;
      results.push({
        kind,
        name,
        line: nameStart?.line || 0,
        col: nameStart?.offset || 1,
      });
    }
  }
  return results;
}

function findInterfaceMembers(
  node: { text?: string; kind?: string; childItems?: any[]; spans?: any[]; nameSpan?: any },
  interfaceName: string
): Array<{ name: string; kind: string; line: number; col: number }> {
  if (node.text === interfaceName && (node.kind === "interface" || node.kind === "type")) {
    if (!node.childItems) return [];
    return node.childItems
      .filter((child: any) => child.text && child.kind === "property" || child.kind === "method")
      .map((child: any) => ({
        name: child.text,
        kind: child.kind,
        line: child.nameSpan?.start?.line || child.spans?.[0]?.start?.line || 0,
        col: child.nameSpan?.start?.offset || child.spans?.[0]?.start?.offset || 1,
      }));
  }
  if (node.childItems) {
    for (const child of node.childItems) {
      const result = findInterfaceMembers(child, interfaceName);
      if (result.length > 0) return result;
    }
  }
  return [];
}

function extractSymbolSummary(node: { text?: string; kind?: string; childItems?: any[] }): string[] {
  const symbols: string[] = [];
  if (!node.childItems) return symbols;

  for (const child of node.childItems) {
    const kind = child.kind || "";
    const name = child.text || "";
    if (!name || kind === "module" || kind === "script") continue;

    const abbrev: Record<string, string> = {
      function: "fn",
      "const": "const",
      interface: "interface",
      type: "type",
      class: "class",
      enum: "enum",
      property: "prop",
      method: "method",
    };
    const prefix = abbrev[kind] || kind;
    symbols.push(`${prefix} ${name}`);
  }

  return symbols;
}

/** Find the accurate column position for a symbol name on a given line. */
function findSymbolColumn(projectRoot: string, file: string, line: number, symbolName: string, fallbackCol: number): number {
  try {
    const absPath = path.isAbsolute(file) ? file : path.join(projectRoot, file);
    const fileContent = fs.readFileSync(absPath, "utf-8");
    const lineText = fileContent.split("\n")[line - 1] || "";
    const nameIndex = lineText.indexOf(symbolName);
    if (nameIndex >= 0) return nameIndex + 1;
  } catch { /* use fallback */ }
  return fallbackCol;
}

// ─── Register all tsserver tools ───────────────────────────────────

export function registerTsServerTools(server: McpServer, tsClient: TsServerClient, projectRoot: string): void {

  // ─── find_symbol ─────────────────────────────────────────────
  server.tool(
    "find_symbol",
    "Search for a symbol (function, component, hook, type, variable) by name across the entire project. Returns file location, kind, and container. Use this INSTEAD of grep to find where things are defined.",
    {
      query: z.string().describe("Symbol name or partial name to search for"),
      maxResults: z.number().optional().default(15).describe("Maximum results to return"),
    },
    async ({ query, maxResults }) => {
      try {
        const results = await tsClient.findSymbol(query, maxResults);
        if (results.length === 0) {
          return { content: [{ type: "text" as const, text: `No symbols matching "${query}" found in the project.` }] };
        }
        const lines = results.map(
          (r) => `${r.kind} ${r.name} — ${r.file}:${r.line}${r.containerName ? ` (in ${r.containerName})` : ""}`
        );
        return { content: [{ type: "text" as const, text: lines.join("\n") }] };
      } catch (err: any) {
        return { content: [{ type: "text" as const, text: `Error: ${err.message}` }], isError: true };
      }
    }
  );

  // ─── file_symbols ────────────────────────────────────────────
  server.tool(
    "file_symbols",
    "Get symbols defined in a file. By default shows only exported/top-level symbols with their type signatures — a concise 'API surface' view. Set exportsOnly=false to see all symbols including locals.",
    {
      file: z.string().describe("File path relative to project root"),
      exportsOnly: z.boolean().optional().default(true).describe("If true (default), show only exported symbols with type signatures."),
    },
    async ({ file, exportsOnly }) => {
      try {
        const tree = await tsClient.getNavTree(file);
        if (exportsOnly) {
          const exports = flattenExportsOnly(tree);
          if (exports.length === 0) {
            return { content: [{ type: "text" as const, text: `No exported symbols found in ${file}. Try with exportsOnly=false to see all symbols.` }] };
          }
          const enriched: string[] = [];
          for (const exp of exports) {
            try {
              const info = await tsClient.getQuickInfo(file, exp.line, exp.col);
              if (info?.displayString) {
                enriched.push(`${exp.kind}: ${exp.name} — ${info.displayString} (line ${exp.line})`);
                continue;
              }
            } catch { /* fall through */ }
            enriched.push(`${exp.kind}: ${exp.name} (line ${exp.line})`);
          }
          return { content: [{ type: "text" as const, text: `Exports in ${file}:\n${enriched.join("\n")}` }] };
        } else {
          const lines = flattenNavTree(tree);
          if (lines.length === 0) {
            return { content: [{ type: "text" as const, text: "No symbols found." }] };
          }
          return { content: [{ type: "text" as const, text: `Symbols in ${file}:\n${lines.join("\n")}` }] };
        }
      } catch (err: any) {
        return { content: [{ type: "text" as const, text: `Error: ${err.message}` }], isError: true };
      }
    }
  );

  // ─── type_info ───────────────────────────────────────────────
  server.tool(
    "type_info",
    "Get the full type signature of a symbol. Can be used with either a symbol name OR a file position. For interfaces/types, also shows all members with their types.",
    {
      symbolName: z.string().optional().describe("Symbol name to look up. If provided, file/line/offset are ignored."),
      file: z.string().optional().describe("File path relative to project root"),
      line: z.number().optional().describe("Line number (1-based)"),
      offset: z.number().optional().describe("Column offset (1-based)"),
    },
    async ({ symbolName, file, line, offset }) => {
      try {
        let targetFile = file;
        let targetLine = line;
        let targetOffset = offset;

        if (symbolName) {
          const symbols = await tsClient.findSymbol(symbolName, 10);
          const exact = symbols.find((s) => s.name === symbolName && !s.file.includes("node_modules"))
            || symbols.find((s) => s.name === symbolName)
            || symbols[0];
          if (!exact) {
            return { content: [{ type: "text" as const, text: `No symbol named "${symbolName}" found.` }] };
          }
          targetFile = exact.file;
          targetLine = exact.line;
          targetOffset = findSymbolColumn(projectRoot, exact.file, exact.line, exact.name, exact.col);
        }

        if (!targetFile || !targetLine || !targetOffset) {
          return { content: [{ type: "text" as const, text: "Provide either symbolName or file+line+offset." }] };
        }

        const info = await tsClient.getQuickInfo(targetFile, targetLine, targetOffset);
        if (!info) {
          return { content: [{ type: "text" as const, text: "No type information at this position." }] };
        }

        let text = `${info.kind}: ${info.displayString}`;
        if (info.documentation) {
          text += `\nDocs: ${info.documentation}`;
        }

        if (info.kind === "interface" || info.kind === "type") {
          try {
            const tree = await tsClient.getNavTree(targetFile);
            const members = findInterfaceMembers(tree, symbolName || info.displayString.split(" ").pop() || "");
            if (members.length > 0) {
              text += `\n\nMembers:`;
              for (const member of members) {
                try {
                  const memberInfo = await tsClient.getQuickInfo(targetFile, member.line, member.col);
                  if (memberInfo?.displayString) {
                    text += `\n  ${member.name}: ${memberInfo.displayString}`;
                  } else {
                    text += `\n  ${member.name} (line ${member.line})`;
                  }
                } catch {
                  text += `\n  ${member.name} (line ${member.line})`;
                }
              }
            }
          } catch { /* nav tree enrichment failed */ }
        }

        return { content: [{ type: "text" as const, text }] };
      } catch (err: any) {
        return { content: [{ type: "text" as const, text: `Error: ${err.message}` }], isError: true };
      }
    }
  );

  // ─── completions ─────────────────────────────────────────────
  server.tool(
    "completions",
    "Get type-aware completions at a position — what can validly be typed here?",
    {
      file: z.string().describe("File path relative to project root"),
      line: z.number().describe("Line number (1-based)"),
      offset: z.number().describe("Column offset (1-based)"),
      maxResults: z.number().optional().default(30).describe("Max completions to return"),
    },
    async ({ file, line, offset, maxResults }) => {
      try {
        const entries = await tsClient.getCompletions(file, line, offset);
        const limited = entries.slice(0, maxResults);
        const lines = limited.map((e) => {
          const modifier = e.kindModifiers ? ` [${e.kindModifiers}]` : "";
          return `${e.kind}: ${e.name}${modifier}`;
        });
        return { content: [{ type: "text" as const, text: `${entries.length} completions (showing ${limited.length}):\n${lines.join("\n")}` }] };
      } catch (err: any) {
        return { content: [{ type: "text" as const, text: `Error: ${err.message}` }], isError: true };
      }
    }
  );

  // ─── go_to_definition ────────────────────────────────────────
  server.tool(
    "go_to_definition",
    "Find where a symbol is defined. Given a usage, returns the file and line where it's originally declared.",
    {
      file: z.string().describe("File where the symbol is used"),
      line: z.number().describe("Line number (1-based)"),
      offset: z.number().describe("Column of the symbol (1-based)"),
    },
    async ({ file, line, offset }) => {
      try {
        const defs = await tsClient.getDefinition(file, line, offset);
        if (defs.length === 0) {
          return { content: [{ type: "text" as const, text: "No definition found." }] };
        }
        const lines = defs.map((d) => `${d.file}:${d.start.line}:${d.start.offset}`);
        return { content: [{ type: "text" as const, text: `Defined at:\n${lines.join("\n")}` }] };
      } catch (err: any) {
        return { content: [{ type: "text" as const, text: `Error: ${err.message}` }], isError: true };
      }
    }
  );

  // ─── find_references ─────────────────────────────────────────
  server.tool(
    "find_references",
    "Find all usages of a symbol at a specific file position. PREFER find_symbol_references instead — it takes just a symbol name.",
    {
      file: z.string().describe("File containing the symbol"),
      line: z.number().describe("Line number (1-based)"),
      offset: z.number().describe("Column (1-based)"),
    },
    async ({ file, line, offset }) => {
      try {
        const result = await tsClient.getReferences(file, line, offset);
        if (result.refs.length === 0) {
          return { content: [{ type: "text" as const, text: "No references found." }] };
        }
        const lines = result.refs.map((r) => {
          const tag = r.isDefinition ? "[DEF]" : "[USE]";
          return `${tag} ${r.file}:${r.line} — ${r.lineText.trim()}`;
        });
        return { content: [{ type: "text" as const, text: `References to "${result.symbolName}" (${result.refs.length} total):\n${lines.join("\n")}` }] };
      } catch (err: any) {
        return { content: [{ type: "text" as const, text: `Error: ${err.message}` }], isError: true };
      }
    }
  );

  // ─── find_symbol_references ──────────────────────────────────
  server.tool(
    "find_symbol_references",
    "PREFERRED way to find all usages of a symbol. Just pass the symbol name — no file/line/column needed.",
    {
      symbolName: z.string().describe("Exact symbol name to find references for"),
    },
    async ({ symbolName }) => {
      try {
        const symbols = await tsClient.findSymbol(symbolName, 20);
        const exactMatches = symbols.filter((s) => s.name === symbolName);
        if (exactMatches.length === 0) {
          return { content: [{ type: "text" as const, text: `No symbol named "${symbolName}" found.` }] };
        }

        const seenRefs = new Set<string>();
        const allRefs: Array<{ file: string; line: number; isDefinition: boolean; lineText: string }> = [];

        for (const sym of exactMatches) {
          try {
            const result = await tsClient.getReferences(sym.file, sym.line, sym.col);
            for (const ref of result.refs) {
              const key = `${ref.file}:${ref.line}`;
              if (!seenRefs.has(key)) {
                seenRefs.add(key);
                allRefs.push(ref);
              }
            }
          } catch { /* skip */ }
        }

        if (allRefs.length === 0) {
          const locs = exactMatches.map((s) => `${s.kind} at ${s.file}:${s.line}`).join(", ");
          return { content: [{ type: "text" as const, text: `Found ${symbolName} (${locs}) but no references.` }] };
        }

        const lines = allRefs.map((r) => {
          const tag = r.isDefinition ? "[DEF]" : "[USE]";
          return `${tag} ${r.file}:${r.line} — ${r.lineText.trim()}`;
        });

        const fileGroups = new Map<string, number>();
        for (const ref of allRefs) {
          fileGroups.set(ref.file, (fileGroups.get(ref.file) || 0) + 1);
        }
        const summary = [...fileGroups.entries()].map(([f, count]) => `  ${f} (${count})`).join("\n");
        const defCount = exactMatches.length > 1 ? ` (${exactMatches.length} definitions)` : "";

        return {
          content: [{
            type: "text" as const,
            text: `References to "${symbolName}"${defCount} (${allRefs.length} total across ${fileGroups.size} files):\n\nFiles:\n${summary}\n\nDetails:\n${lines.join("\n")}`,
          }],
        };
      } catch (err: any) {
        return { content: [{ type: "text" as const, text: `Error: ${err.message}` }], isError: true };
      }
    }
  );

  // ─── diagnostics ─────────────────────────────────────────────
  server.tool(
    "diagnostics",
    "Get all type errors, syntax errors, and suggestions for a file. Run this after editing to verify no errors.",
    {
      file: z.string().describe("File path relative to project root"),
    },
    async ({ file }) => {
      try {
        const diags = await tsClient.getDiagnostics(file);
        if (diags.length === 0) {
          return { content: [{ type: "text" as const, text: `No errors in ${file}` }] };
        }
        const lines = diags.map((d) => {
          const icon = d.category === "error" ? "ERROR" : d.category === "warning" ? "WARN" : "HINT";
          return `${icon} Line ${d.start.line}: ${d.text} (TS${d.code})`;
        });
        return { content: [{ type: "text" as const, text: `Diagnostics for ${file}:\n${lines.join("\n")}` }] };
      } catch (err: any) {
        return { content: [{ type: "text" as const, text: `Error: ${err.message}` }], isError: true };
      }
    }
  );

  // ─── organize_imports ────────────────────────────────────────
  server.tool(
    "organize_imports",
    "Get the edits needed to organize imports in a file — removes unused, sorts, and groups.",
    {
      file: z.string().describe("File path relative to project root"),
    },
    async ({ file }) => {
      try {
        const changes = await tsClient.organizeImports(file);
        if (changes.length === 0 || changes.every((c) => c.textChanges.length === 0)) {
          return { content: [{ type: "text" as const, text: "Imports already clean — no changes needed." }] };
        }
        const descriptions = changes.flatMap((c) =>
          c.textChanges.map((tc) => `Replace lines ${tc.start.line}-${tc.end.line} with:\n${tc.newText}`)
        );
        return { content: [{ type: "text" as const, text: `Import changes for ${file}:\n${descriptions.join("\n\n")}` }] };
      } catch (err: any) {
        return { content: [{ type: "text" as const, text: `Error: ${err.message}` }], isError: true };
      }
    }
  );

  // ─── resolve_import ──────────────────────────────────────────
  server.tool(
    "resolve_import",
    "Given a symbol name, find the correct import statement to add. Use this instead of guessing import paths.",
    {
      file: z.string().describe("File where you want to add the import"),
      symbol: z.string().describe("Name of the symbol to import"),
      line: z.number().optional().default(1),
      offset: z.number().optional().default(1),
    },
    async ({ file, symbol, line, offset }) => {
      try {
        const completions = await tsClient.getCompletions(file, line, offset);
        const match = completions.find((c) => c.name === symbol);
        if (!match) {
          return { content: [{ type: "text" as const, text: `Symbol "${symbol}" not found in completions.` }] };
        }

        const details = await tsClient.getCompletionDetails(file, line, offset, [symbol]);
        if (details.length === 0) {
          return { content: [{ type: "text" as const, text: `Found "${symbol}" but couldn't resolve import details.` }] };
        }

        const detail = details[0];
        const result = [`Symbol: ${detail.name}`, `Type: ${detail.displayParts}`];

        if (detail.codeActions && detail.codeActions.length > 0) {
          for (const action of detail.codeActions) {
            result.push(`\nImport: ${action.description}`);
            for (const change of action.changes) {
              for (const tc of change.textChanges) {
                result.push(`Add to ${change.fileName}: ${tc.newText.trim()}`);
              }
            }
          }
        }

        return { content: [{ type: "text" as const, text: result.join("\n") }] };
      } catch (err: any) {
        return { content: [{ type: "text" as const, text: `Error: ${err.message}` }], isError: true };
      }
    }
  );

  // ─── code_fixes ──────────────────────────────────────────────
  server.tool(
    "code_fixes",
    "Get auto-fix suggestions for errors at a specific location.",
    {
      file: z.string().describe("File path"),
      startLine: z.number().describe("Start line of the error range"),
      startOffset: z.number().describe("Start column"),
      endLine: z.number().describe("End line"),
      endOffset: z.number().describe("End column"),
      errorCodes: z.array(z.number()).describe("Error codes from diagnostics"),
    },
    async ({ file, startLine, startOffset, endLine, endOffset, errorCodes }) => {
      try {
        const fixes = await tsClient.getCodeFixes(file, startLine, startOffset, endLine, endOffset, errorCodes);
        if (fixes.length === 0) {
          return { content: [{ type: "text" as const, text: "No auto-fixes available." }] };
        }
        const descriptions = fixes.map((f) => {
          const changeDesc = f.changes
            .map((c) => c.textChanges.map((tc) => `  ${c.fileName}: ${tc.newText.trim()}`).join("\n"))
            .join("\n");
          return `Fix: ${f.description}\n${changeDesc}`;
        });
        return { content: [{ type: "text" as const, text: descriptions.join("\n\n") }] };
      } catch (err: any) {
        return { content: [{ type: "text" as const, text: `Error: ${err.message}` }], isError: true };
      }
    }
  );

  // ─── call_hierarchy ──────────────────────────────────────────
  server.tool(
    "call_hierarchy",
    "Show who calls a function and what it calls — the full call chain.",
    {
      symbolName: z.string().describe("Function/method name"),
      direction: z.enum(["incoming", "outgoing", "both"]).optional().default("both"),
    },
    async ({ symbolName, direction }) => {
      try {
        const symbols = await tsClient.findSymbol(symbolName, 10);
        const exact = symbols.find((s) => s.name === symbolName && !s.file.includes("node_modules"))
          || symbols.find((s) => s.name === symbolName)
          || symbols[0];
        if (!exact) {
          return { content: [{ type: "text" as const, text: `No symbol named "${symbolName}" found.` }] };
        }

        const col = findSymbolColumn(projectRoot, exact.file, exact.line, exact.name, exact.col);
        const items = await tsClient.prepareCallHierarchy(exact.file, exact.line, col);
        if (items.length === 0) {
          return { content: [{ type: "text" as const, text: `No call hierarchy available for "${symbolName}".` }] };
        }

        const item = items[0];
        const lines: string[] = [`Call hierarchy for ${item.kind} "${item.name}" (${item.file}:${item.line}):\n`];

        if (direction === "incoming" || direction === "both") {
          const incoming = await tsClient.getIncomingCalls(item.file, item.line, item.col);
          lines.push(`Callers (${incoming.length}):`);
          if (incoming.length === 0) lines.push("  (none found)");
          for (const call of incoming) {
            const sites = call.callSites.map((s) => `line ${s.line}`).join(", ");
            lines.push(`  ${call.from} — ${call.fromFile}:${call.fromLine} (calls at ${sites})`);
          }
          lines.push("");
        }

        if (direction === "outgoing" || direction === "both") {
          const outgoing = await tsClient.getOutgoingCalls(item.file, item.line, item.col);
          lines.push(`Calls out to (${outgoing.length}):`);
          if (outgoing.length === 0) lines.push("  (none found)");
          for (const call of outgoing) {
            const sites = call.callSites.map((s) => `line ${s.line}`).join(", ");
            lines.push(`  ${call.to} — ${call.toFile}:${call.toLine} (called at ${sites})`);
          }
        }

        return { content: [{ type: "text" as const, text: lines.join("\n") }] };
      } catch (err: any) {
        return { content: [{ type: "text" as const, text: `Error: ${err.message}` }], isError: true };
      }
    }
  );

  // ─── find_implementations ────────────────────────────────────
  server.tool(
    "find_implementations",
    "Find all concrete implementations of an interface or abstract class.",
    {
      symbolName: z.string().describe("Interface or abstract class name"),
    },
    async ({ symbolName }) => {
      try {
        const symbols = await tsClient.findSymbol(symbolName, 10);
        const exact = symbols.find((s) => s.name === symbolName && !s.file.includes("node_modules"))
          || symbols.find((s) => s.name === symbolName)
          || symbols[0];
        if (!exact) {
          return { content: [{ type: "text" as const, text: `No symbol named "${symbolName}" found.` }] };
        }

        const col = findSymbolColumn(projectRoot, exact.file, exact.line, exact.name, exact.col);
        const impls = await tsClient.getImplementations(exact.file, exact.line, col);
        if (impls.length === 0) {
          return { content: [{ type: "text" as const, text: `No implementations found for "${symbolName}".` }] };
        }

        const lines = impls.map((impl) => `${impl.file}:${impl.start.line}:${impl.start.offset}`);
        return { content: [{ type: "text" as const, text: `Implementations of "${symbolName}" (${impls.length}):\n${lines.join("\n")}` }] };
      } catch (err: any) {
        return { content: [{ type: "text" as const, text: `Error: ${err.message}` }], isError: true };
      }
    }
  );

  // ─── get_refactorings ────────────────────────────────────────
  server.tool(
    "get_refactorings",
    "Get available refactoring actions for a code range — like VS Code's lightbulb menu.",
    {
      file: z.string().describe("File path"),
      startLine: z.number().describe("Start line of the selection"),
      startOffset: z.number().describe("Start column"),
      endLine: z.number().describe("End line"),
      endOffset: z.number().describe("End column"),
      action: z.string().optional().describe("If provided, get edits for this specific refactoring (format: 'refactorName:actionName')"),
    },
    async ({ file, startLine, startOffset, endLine, endOffset, action }) => {
      try {
        if (action) {
          const [refactorName, actionName] = action.split(":");
          const result = await tsClient.getEditsForRefactor(file, startLine, startOffset, endLine, endOffset, refactorName, actionName);
          const lines: string[] = [`Refactoring edits:\n`];
          for (const edit of result.edits) {
            lines.push(`${edit.fileName}:`);
            for (const tc of edit.textChanges) {
              lines.push(`  Replace lines ${tc.start.line}-${tc.end.line}:`);
              lines.push(`  ${tc.newText.trim()}`);
            }
          }
          if (result.renameLocation) {
            lines.push(`\nRename cursor at: ${result.renameLocation.file}:${result.renameLocation.line}:${result.renameLocation.offset}`);
          }
          return { content: [{ type: "text" as const, text: lines.join("\n") }] };
        } else {
          const refactors = await tsClient.getRefactors(file, startLine, startOffset, endLine, endOffset);
          if (refactors.length === 0) {
            return { content: [{ type: "text" as const, text: "No refactorings available for this selection." }] };
          }
          const lines: string[] = ["Available refactorings:\n"];
          for (const r of refactors) {
            for (const a of r.actions) {
              lines.push(`  ${r.name}:${a.name} — ${a.description}`);
            }
          }
          lines.push("\nTo apply one, call again with the action parameter.");
          return { content: [{ type: "text" as const, text: lines.join("\n") }] };
        }
      } catch (err: any) {
        return { content: [{ type: "text" as const, text: `Error: ${err.message}` }], isError: true };
      }
    }
  );

  // ─── rename_symbol ───────────────────────────────────────────
  server.tool(
    "rename_symbol",
    "Safely rename a symbol across the entire project. Returns all exact text edits needed.",
    {
      symbolName: z.string().describe("Current name of the symbol to rename"),
      newName: z.string().describe("New name for the symbol"),
    },
    async ({ symbolName, newName }) => {
      try {
        const symbols = await tsClient.findSymbol(symbolName, 10);
        const exact = symbols.find((s) => s.name === symbolName && !s.file.includes("node_modules"))
          || symbols.find((s) => s.name === symbolName)
          || symbols[0];
        if (!exact) {
          return { content: [{ type: "text" as const, text: `No symbol named "${symbolName}" found.` }] };
        }

        const col = findSymbolColumn(projectRoot, exact.file, exact.line, exact.name, exact.col);
        const result = await tsClient.getRenameLocations(exact.file, exact.line, col);

        if (!result.info.canRename) {
          return { content: [{ type: "text" as const, text: `Cannot rename "${symbolName}".` }] };
        }

        const lines: string[] = [];
        lines.push(`Rename "${result.info.displayName || symbolName}" -> "${newName}"\n`);

        let totalEdits = 0;
        for (const fileLoc of result.locs) {
          lines.push(`${fileLoc.file} (${fileLoc.locs.length} edits):`);
          for (const loc of fileLoc.locs) {
            lines.push(`  line ${loc.start.line}, col ${loc.start.offset}-${loc.end.offset}: replace "${symbolName}" -> "${newName}"`);
            totalEdits++;
          }
        }

        lines.unshift(`${totalEdits} edits across ${result.locs.length} files:\n`);
        return { content: [{ type: "text" as const, text: lines.join("\n") }] };
      } catch (err: any) {
        return { content: [{ type: "text" as const, text: `Error: ${err.message}` }], isError: true };
      }
    }
  );

  // ─── notify_change ───────────────────────────────────────────
  server.tool(
    "notify_change",
    "Tell the server a file was edited and get back any type errors. Call this AFTER every file edit.",
    {
      file: z.string().describe("File that was changed"),
    },
    async ({ file }) => {
      try {
        await tsClient.notifyFileChanged(file);
        const diags = await tsClient.getDiagnostics(file);
        if (diags.length === 0) {
          return { content: [{ type: "text" as const, text: `${file}: reloaded, no errors` }] };
        }

        const errors = diags.filter((d) => d.category === "error");
        const warnings = diags.filter((d) => d.category === "warning");

        const lines: string[] = [];
        if (errors.length > 0) {
          lines.push(`${file}: ${errors.length} error(s) found after edit:\n`);
        } else {
          lines.push(`${file}: reloaded with ${warnings.length} warning(s):\n`);
        }

        for (const d of diags) {
          if (d.category === "suggestion") continue;
          const icon = d.category === "error" ? "ERROR" : "WARN";
          lines.push(`${icon} Line ${d.start.line}: ${d.text} (TS${d.code})`);
        }

        return { content: [{ type: "text" as const, text: lines.join("\n") }] };
      } catch (err: any) {
        return { content: [{ type: "text" as const, text: `Error: ${err.message}` }], isError: true };
      }
    }
  );

  // ─── project_info ────────────────────────────────────────────
  server.tool(
    "project_info",
    "Get project configuration info — which tsconfig a file belongs to, what files are in the project.",
    {
      file: z.string().describe("Any file in the project"),
    },
    async ({ file }) => {
      try {
        const info = await tsClient.getProjectInfo(file);
        return { content: [{ type: "text" as const, text: JSON.stringify(info, null, 2) }] };
      } catch (err: any) {
        return { content: [{ type: "text" as const, text: `Error: ${err.message}` }], isError: true };
      }
    }
  );

  // ─── codebase_map ────────────────────────────────────────────
  server.tool(
    "codebase_map",
    "Get a complete map of the codebase — every source file and its exported symbols. This is the 'table of contents' for the entire project. Call this FIRST before searching individual files.",
    {},
    async () => {
      try {
        // The map is built from the files tsserver has open, so it must be running.
        await tsClient.start();
        const lines: string[] = [];
        lines.push(`Project: ${projectRoot}`);
        lines.push(`Files indexed: ${tsClient.getIndexedFileCount()}`);
        lines.push("");

        const openFiles = tsClient.getOpenFilePaths();
        const filesByDir = new Map<string, string[]>();

        for (const absPath of openFiles) {
          const rel = path.relative(projectRoot, absPath);
          const dir = path.dirname(rel);
          if (!filesByDir.has(dir)) filesByDir.set(dir, []);
          filesByDir.get(dir)!.push(absPath);
        }

        const sortedDirs = [...filesByDir.keys()].sort();

        for (const dir of sortedDirs) {
          lines.push(`${dir}/`);
          const files = filesByDir.get(dir)!.sort();

          for (const absPath of files) {
            const rel = path.relative(projectRoot, absPath);
            const fileName = path.basename(rel);

            try {
              const tree = await tsClient.getNavTree(absPath);
              const symbols = extractSymbolSummary(tree);
              if (symbols.length > 0) {
                lines.push(`  ${fileName}: ${symbols.join(", ")}`);
              } else {
                lines.push(`  ${fileName}`);
              }
            } catch {
              lines.push(`  ${fileName}`);
            }
          }
          lines.push("");
        }

        return { content: [{ type: "text" as const, text: lines.join("\n") }] };
      } catch (err: any) {
        return { content: [{ type: "text" as const, text: `Error: ${err.message}` }], isError: true };
      }
    }
  );

  // ─── describe_type ───────────────────────────────────────────
  // Moved here from the old tsserver-mcp server (retired 2026-10-11), so one server covers it.
  server.tool(
    "describe_type",
    "Get the COMPLETE picture of a type/interface before writing code that uses it. Returns: full shape (all properties with types, optionality), every file that references it, and any related project types. Call this BEFORE building a component or feature that uses a data type — it prevents missing fields and broken data contracts.",
    {
      typeName: z.string().describe("Type or interface name to describe (e.g. 'Order', 'UserProfile', 'CreateOrderInput')"),
      depth: z.number().optional().default(1).describe("How deep to expand nested project types (default 1, max 3)"),
    },
    async ({ typeName, depth: rawDepth }) => {
      const depth = Math.min(rawDepth, 3);
      try {
        const exact = await findTypeDeclaration(tsClient, typeName);
        if (!exact) {
          return { content: [{ type: "text" as const, text: `No type named "${typeName}" found in the project.` }] };
        }

        // navto reports the declaration's start; quickinfo and references need the name itself.
        let col = exact.col;
        try {
          const absPath = path.isAbsolute(exact.file) ? exact.file : path.join(projectRoot, exact.file);
          const lineText = fs.readFileSync(absPath, "utf-8").split("\n")[exact.line - 1] || "";
          const nameIndex = lineText.indexOf(exact.name);
          if (nameIndex >= 0) col = nameIndex + 1;
        } catch { /* use navto's column */ }

        const quickInfo = await tsClient.getQuickInfo(exact.file, exact.line, col);
        const lines: string[] = [`Type: ${typeName} (${exact.file}:${exact.line})`];
        if (quickInfo?.documentation) lines.push(`Docs: ${quickInfo.documentation}`);
        lines.push("");

        const visited = new Set<string>([typeName]);
        const { members, relatedTypes } = await resolveTypeMembers(tsClient, exact.file, typeName, visited);
        if (members.length > 0) {
          lines.push("Shape:");
          for (const m of members) {
            const bare = m.type.replace(/[\[\]?]/g, "").trim();
            lines.push(`  ${m.name}: ${m.type}${m.optional ? " (optional)" : ""}${relatedTypes.has(bare) ? ` → see type ${bare}` : ""}`);
          }
        } else if (quickInfo?.displayString) {
          lines.push(`Signature: ${quickInfo.displayString}`);
        }

        if (depth > 0 && relatedTypes.size > 0) {
          lines.push("", "Related types:");
          for (const [name, file] of relatedTypes) {
            visited.add(name);
            lines.push(`  ${name} (${file})`);
            if (depth > 1) {
              try {
                const { members: sub } = await resolveTypeMembers(tsClient, file, name, visited);
                for (const m of sub) lines.push(`    ${m.name}: ${m.type}${m.optional ? " (optional)" : ""}`);
              } catch { /* skip */ }
            }
          }
        }

        try {
          const refResult = await tsClient.getReferences(exact.file, exact.line, col);
          if (refResult.refs.length > 0) {
            const files = new Set(refResult.refs.map((r) => r.file));
            lines.push("", `Referenced in ${files.size} files (${refResult.refs.length} total references):`);
            for (const ref of refResult.refs) {
              lines.push(`  ${ref.isDefinition ? "[DEF]" : "[USE]"}    ${ref.file}:${ref.line} — ${ref.lineText.trim()}`);
            }
          }
        } catch { /* references failed: still return the shape */ }

        return { content: [{ type: "text" as const, text: lines.join("\n") }] };
      } catch (err: any) {
        return { content: [{ type: "text" as const, text: `Error: ${err.message}` }], isError: true };
      }
    }
  );
}

/**
 * The project's own declaration of a type, by exact name.
 *
 * navto returns fuzzy matches, and a common name ("Order") has hundreds of them
 * (OrderItem, OrderStatus, node_modules' Order...). Asking for 20, as this used to,
 * could drop the exact interface entirely and report "No type named Order". Ask for
 * many and prefer a project interface/type over an import alias or a library type.
 */
async function findTypeDeclaration(tsClient: TsServerClient, name: string) {
  const symbols = (await tsClient.findSymbol(name, 500)).filter((s) => s.name === name);
  const inProject = symbols.filter((s) => !s.file.includes("node_modules"));
  const isDeclaration = (s: { kind: string }) => ["interface", "type", "class", "enum"].includes(s.kind);
  return inProject.find(isDeclaration) ?? inProject[0] ?? symbols.find(isDeclaration) ?? symbols[0];
}

// Built-in names that are never project types worth expanding.
const BUILTIN_TYPES = new Set([
  "Date", "Array", "Map", "Set", "Promise", "Record", "Partial", "Required", "Pick", "Omit", "Exclude",
  "Extract", "Readonly", "String", "Number", "Boolean", "Object", "Function", "RegExp", "Error", "Buffer", "URL", "JSON",
]);

/** Members of an interface/type with their quick-info types, plus project types they mention (name → file). */
async function resolveTypeMembers(
  tsClient: TsServerClient,
  filePath: string,
  typeName: string,
  visited: Set<string>
): Promise<{ members: Array<{ name: string; type: string; optional: boolean }>; relatedTypes: Map<string, string> }> {
  const members: Array<{ name: string; type: string; optional: boolean }> = [];
  const relatedTypes = new Map<string, string>();
  const tree = await tsClient.getNavTree(filePath);

  for (const member of findInterfaceMembers(tree, typeName)) {
    try {
      const info = await tsClient.getQuickInfo(filePath, member.line, member.col);
      if (!info?.displayString) {
        members.push({ name: member.name, type: "unknown", optional: false });
        continue;
      }
      // Typical display string: "(property) Order.userId: string"
      const typeMatch = info.displayString.match(/:\s*(.+)$/);
      const typeStr = typeMatch ? typeMatch[1].trim() : info.displayString;
      members.push({ name: member.name, type: typeStr, optional: info.displayString.includes("?:") || typeStr.includes("undefined") });

      for (const ref of typeStr.match(/\b([A-Z][a-zA-Z0-9]+)\b/g) ?? []) {
        if (BUILTIN_TYPES.has(ref) || visited.has(ref) || relatedTypes.has(ref)) continue;
        try {
          const found = await findTypeDeclaration(tsClient, ref);
          if (found && !found.file.includes("node_modules")) relatedTypes.set(ref, found.file);
        } catch { /* skip */ }
      }
    } catch {
      members.push({ name: member.name, type: "unknown", optional: false });
    }
  }
  return { members, relatedTypes };
}

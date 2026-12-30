#!/usr/bin/env node

/**
 * init/prompt-hook.ts
 *
 * Runs on every UserPromptSubmit. Two-tier output:
 *
 *   ALWAYS  — a one-line header with DB freshness + counts (~30 tokens).
 *             Cheap to fire on every prompt; sets the trust baseline.
 *
 *   GATED   — when the prompt mentions data/contract keywords OR a known
 *             indexed entity name, also injects a compact get_project_context
 *             result (~300 tokens). Replaces 5–15 file reads.
 *
 *   SILENT  — for unrelated prompts (CSS, infra, etc.) we print only the
 *             header. The cost of always-firing has to stay tiny.
 *
 * Claude Code passes the user prompt via stdin as JSON: { prompt, ... }.
 * Anything we print to stdout is injected into Claude's context.
 */

import Database from "better-sqlite3";
import * as path from "path";
import * as fs from "fs";

interface HookInput {
  prompt?: string;
  hook_event_name?: string;
  session_id?: string;
}

const DATA_KEYWORDS = [
  "model", "models", "schema", "schemas", "field", "fields",
  "route", "routes", "endpoint", "endpoints", "api", "controller",
  "component", "components", "props", "form", "submit", "fetch",
  "validation", "validate", "zod", "joi", "yup",
  "type", "types", "interface", "dto", "entity",
  "mongo", "mongoose", "prisma", "sequelize", "typeorm",
  "crud", "create", "update", "delete", "post", "patch", "put", "get",
  "request", "response", "body", "params", "query",
  "contract", "gap", "missing",
];

function readStdin(): HookInput {
  try {
    const data = fs.readFileSync(0, "utf-8");
    if (!data) return {};
    return JSON.parse(data) as HookInput;
  } catch {
    return {};
  }
}

function findDb(): string | null {
  let dir = process.cwd();
  while (dir !== path.dirname(dir)) {
    const candidate = path.join(dir, ".fullstack-guard", "data.db");
    if (fs.existsSync(candidate)) return candidate;
    dir = path.dirname(dir);
  }
  return null;
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 2);
}

function main() {
  const dbPath = findDb();
  if (!dbPath) process.exit(0);

  const input = readStdin();
  const prompt = input.prompt ?? "";

  let db: Database.Database;
  try {
    db = new Database(dbPath, { readonly: true });
  } catch {
    process.exit(0);
  }

  try {
    // ─── ALWAYS: lightweight header ──────────────────────────────
    const counts = {
      models: (db.prepare("SELECT COUNT(*) c FROM models").get() as any).c,
      routes: (db.prepare("SELECT COUNT(*) c FROM routes").get() as any).c,
      components: (db.prepare("SELECT COUNT(*) c FROM components").get() as any).c,
      gaps: (db.prepare("SELECT COUNT(*) c FROM contract_status WHERE has_gap = 1").get() as any).c,
    };

    if (counts.models === 0 && counts.routes === 0 && counts.components === 0) {
      // DB exists but nothing indexed. Stay silent — the server hasn't run yet.
      process.exit(0);
    }

    // Freshness: is file_index populated? If yes, surface drift count.
    let driftNote = "";
    try {
      const totalIndexed = (db.prepare("SELECT COUNT(*) c FROM file_index").get() as any).c;
      const failed = (db.prepare("SELECT COUNT(*) c FROM file_index WHERE status != 'ok'").get() as any).c;
      if (totalIndexed > 0 && failed > 0) {
        driftNote = ` · ${failed} files with extraction warnings`;
      }
    } catch {
      // file_index table may not exist on older DBs
    }

    const header =
      `[fullstack-guard] DB: ${counts.models} models · ${counts.routes} routes · ` +
      `${counts.components} components · ${counts.gaps} unresolved gaps${driftNote}. ` +
      `Prefer get_project_context / describe_model over grep/Read for data-flow questions.`;

    // ─── GATE: should we auto-inject get_project_context? ────────
    const promptTokens = tokenize(prompt);
    const promptLower = prompt.toLowerCase();

    const matchedKeyword = promptTokens.some((t) => DATA_KEYWORDS.includes(t));

    // Also check whether prompt mentions any known entity by name (case-insensitive)
    const entityNames: { kind: string; name: string }[] = [];
    try {
      const names = db.prepare(
        "SELECT 'model' kind, name FROM models UNION ALL " +
        "SELECT 'component' kind, name FROM components UNION ALL " +
        "SELECT 'type' kind, name FROM types UNION ALL " +
        "SELECT 'validation' kind, name FROM validations"
      ).all() as Array<{ kind: string; name: string }>;
      for (const n of names) {
        if (n.name && promptLower.includes(n.name.toLowerCase())) {
          entityNames.push(n);
        }
      }
    } catch {
      // ignore
    }

    if (!matchedKeyword && entityNames.length === 0) {
      // Unrelated prompt. Header only.
      console.log(header);
      process.exit(0);
    }

    // ─── INJECTED: compact project context ───────────────────────

    const lines: string[] = [header, ""];

    // If specific entities matched the prompt, prioritize those.
    const focusedModels = entityNames.filter((e) => e.kind === "model").map((e) => e.name);
    const focusedComponents = entityNames.filter((e) => e.kind === "component").map((e) => e.name);

    // Models — focused or top-by-relevance
    let modelRows: any[];
    if (focusedModels.length > 0) {
      const placeholders = focusedModels.map(() => "?").join(",");
      modelRows = db.prepare(`SELECT name, file_path, fields FROM models WHERE name IN (${placeholders})`).all(...focusedModels) as any[];
    } else {
      // Match by keyword overlap with name
      const all = db.prepare("SELECT name, file_path, fields FROM models").all() as any[];
      modelRows = all.filter((r) => promptTokens.some((t) => r.name.toLowerCase().includes(t))).slice(0, 5);
      if (modelRows.length === 0 && matchedKeyword) modelRows = all.slice(0, 3);
    }

    if (modelRows.length > 0) {
      lines.push("Relevant models:");
      for (const m of modelRows) {
        let fields: any[] = [];
        try { fields = JSON.parse(m.fields); } catch {}
        const summary = fields.slice(0, 8).map((f: any) =>
          `${f.name}${f.required ? "" : "?"}:${f.type}`
        ).join(", ");
        const more = fields.length > 8 ? ` +${fields.length - 8} more` : "";
        lines.push(`  ${m.name} (${m.file_path}): ${summary}${more}`);
      }
      lines.push("");
    }

    // Routes — by linked model OR path-keyword
    let routeRows: any[] = [];
    if (focusedModels.length > 0) {
      const placeholders = focusedModels.map(() => "?").join(",");
      routeRows = db.prepare(
        `SELECT method, path, file_path, input_fields, output_fields FROM routes WHERE linked_model IN (${placeholders}) LIMIT 8`
      ).all(...focusedModels) as any[];
    } else if (matchedKeyword) {
      const all = db.prepare("SELECT method, path, file_path, input_fields, output_fields FROM routes").all() as any[];
      routeRows = all.filter((r) => promptTokens.some((t) => r.path.toLowerCase().includes(t))).slice(0, 8);
    }
    if (routeRows.length > 0) {
      lines.push("Relevant routes:");
      for (const r of routeRows) {
        let inFields: any[] = []; let outFields: any[] = [];
        try { inFields = JSON.parse(r.input_fields); } catch {}
        try { outFields = JSON.parse(r.output_fields); } catch {}
        const io = r.method === "GET"
          ? `returns:[${outFields.map((f: any) => f.name).slice(0, 6).join(",")}]`
          : `accepts:[${inFields.map((f: any) => f.name).slice(0, 6).join(",")}]`;
        lines.push(`  ${r.method} ${r.path} — ${io}`);
      }
      lines.push("");
    }

    // Components — focused or by name keyword
    let componentRows: any[] = [];
    if (focusedComponents.length > 0) {
      const placeholders = focusedComponents.map(() => "?").join(",");
      componentRows = db.prepare(
        `SELECT name, file_path, used_fields FROM components WHERE name IN (${placeholders})`
      ).all(...focusedComponents) as any[];
    } else if (matchedKeyword) {
      const all = db.prepare("SELECT name, file_path, used_fields FROM components").all() as any[];
      componentRows = all.filter((r) => promptTokens.some((t) => r.name.toLowerCase().includes(t))).slice(0, 5);
    }
    if (componentRows.length > 0) {
      lines.push("Relevant components:");
      for (const c of componentRows) {
        let used: any[] = [];
        try { used = JSON.parse(c.used_fields); } catch {}
        const fields = used.slice(0, 5).map((f: any) => `${f.model}.${f.field}`).join(", ");
        lines.push(`  ${c.name} (${c.file_path})${fields ? ` uses: ${fields}` : ""}`);
      }
      lines.push("");
    }

    // Gaps for any in-focus model
    if (focusedModels.length > 0) {
      const placeholders = focusedModels.map(() => "?").join(",");
      const gaps = db.prepare(
        `SELECT model_name, field_name, gap_details FROM contract_status WHERE has_gap = 1 AND model_name IN (${placeholders}) LIMIT 8`
      ).all(...focusedModels) as any[];
      if (gaps.length > 0) {
        lines.push("Existing contract gaps for these models:");
        for (const g of gaps) {
          lines.push(`  ${g.model_name}.${g.field_name}: ${g.gap_details ?? "missing"}`);
        }
        lines.push("");
      }
    }

    // Recent changes (last hour) — relevant if user is iterating
    const recent = db.prepare(
      "SELECT file_path, change_type, entity_name FROM change_log " +
      "WHERE timestamp > datetime('now', '-1 hour') ORDER BY timestamp DESC LIMIT 5"
    ).all() as any[];
    if (recent.length > 0) {
      lines.push("Recent changes (last hour):");
      for (const r of recent) {
        lines.push(`  ${r.change_type} ${r.file_path}${r.entity_name ? ` (${r.entity_name})` : ""}`);
      }
      lines.push("");
    }

    lines.push("(injected by fullstack-guard — call describe_model / check_contracts / impact_of_change for deeper detail)");

    console.log(lines.join("\n"));
  } catch {
    // Any failure — print just the header if we have it, else silent
    process.exit(0);
  } finally {
    try { db.close(); } catch {}
  }
}

main();

#!/usr/bin/env node

/**
 * init/postedit-hook.ts
 *
 * Runs after Edit / Write / MultiEdit completes (PostToolUse hook).
 * If the file is indexed by fullstack-guard, surfaces the consequences
 * of the edit so Claude doesn't move on while contracts are broken:
 *
 *   - Model file edited → list dependent routes / types / components and
 *                          any newly-detected gaps
 *   - Route file edited → list the linked model + sibling routes
 *   - Component file edited → list which model fields it now references
 *
 * For unrelated files (CSS, configs, docs, etc.) we exit silently so
 * non-data edits don't pay any token cost.
 *
 * Claude Code passes tool details via stdin: { tool_name, tool_input, ... }.
 */

import { Database } from "../db/sqlite.js";
import * as path from "path";
import * as fs from "fs";
import { isGateEnabled } from "./gates-config.js";
import { sharesModelShape } from "../analyzer/type-link.js";

/** Field names from a stored JSON `fields` column; none when it can't be read. */
function fieldNames(json: unknown): string[] {
  try {
    const parsed = typeof json === "string" ? JSON.parse(json) : json;
    return Array.isArray(parsed) ? parsed.map((f: any) => f?.name).filter((n: unknown): n is string => typeof n === "string") : [];
  } catch {
    return [];
  }
}

interface HookInput {
  tool_name?: string;
  tool_input?: { file_path?: string; [k: string]: any };
  hook_event_name?: string;
}

function readStdin(): HookInput {
  try {
    const data = fs.readFileSync(0, "utf-8");
    if (!data) return {};
    return JSON.parse(data) as HookInput;
  } catch {
    return {};
  }
}

function findDb(): { dbPath: string; projectRoot: string } | null {
  let dir = process.cwd();
  while (dir !== path.dirname(dir)) {
    const candidate = path.join(dir, ".fullstack-guard", "data.db");
    if (fs.existsSync(candidate)) return { dbPath: candidate, projectRoot: dir };
    dir = path.dirname(dir);
  }
  return null;
}

function safeParse<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string") return fallback;
  try { return JSON.parse(raw) as T; } catch { return fallback; }
}

// ─── What did the edit actually change? ──────────────────────────
// The hook used to hard-block on ANY edit to a model or route file (a comment,
// a log line, internal matching logic) and to report every model in the file
// when one schema changed. These read the edit's before/after text so the
// gate fires only when a field or a request/response shape really changed.

interface EditPair { before: string; after: string }

/** before/after text of the edit, or null for a whole-file Write (can't diff). */
function editPairs(input: HookInput): EditPair[] | null {
  const ti = input.tool_input ?? {};
  if (input.tool_name === "Edit") return [{ before: String(ti.old_string ?? ""), after: String(ti.new_string ?? "") }];
  if (input.tool_name === "MultiEdit" && Array.isArray(ti.edits)) {
    return ti.edits.map((e: any) => ({ before: String(e?.old_string ?? ""), after: String(e?.new_string ?? "") }));
  }
  return null;
}

/** Identifiers used as keys: `field:` / `field?:` (schema fields, interface members). */
function keyNames(text: string): Set<string> {
  const out = new Set<string>();
  // Skip `import type { X } from …` and similar: those aren't keys.
  const body = text.split("\n").filter((l) => !/^\s*(import|export\s+\{)/.test(l)).join("\n");
  for (const m of body.matchAll(/(?:^|[\s{,(])([A-Za-z_$][\w$]*)\??\s*:/gm)) out.add(m[1]);
  return out;
}

function linesMatching(text: string, re: RegExp): Set<string> {
  return new Set(text.split("\n").map((l) => l.trim()).filter((l) => re.test(l)));
}

function setsDiffer(a: Set<string>, b: Set<string>): boolean {
  if (a.size !== b.size) return true;
  for (const x of a) if (!b.has(x)) return true;
  return false;
}

const SCHEMA_ATTR = /\b(type|required|enum|default|ref|index|unique)\s*:/;

/** Did a model edit add/remove/rename a field or change a field's definition? */
function schemaChanged(pairs: EditPair[]): boolean {
  return pairs.some((p) =>
    setsDiffer(keyNames(p.before), keyNames(p.after)) ||
    setsDiffer(linesMatching(p.before, SCHEMA_ATTR), linesMatching(p.after, SCHEMA_ATTR))
  );
}

const ATTR_KEYS = new Set(["type", "required", "default", "ref", "index", "unique", "enum", "_id", "min", "max", "trim", "lowercase", "validate", "of", "timestamps"]);

/** The key each line starts with (`  suppliesDeducted?: {…` → suppliesDeducted). */
function leadingKeys(text: string): Set<string> {
  const out = new Set<string>();
  for (const line of text.split("\n")) {
    const m = line.match(/^\s*([A-Za-z_$][\w$]*)\??\s*:/);
    if (m && !ATTR_KEYS.has(m[1])) out.add(m[1]);
  }
  return out;
}

/**
 * The model whose schema or interface the edit sits inside, by position in the
 * file: the nearest `interface IOrder` / `const OrderSchema = new Schema` above
 * the edited text. Right even for a brand-new field the index hasn't seen yet.
 */
function enclosingModel(fileText: string, pairs: EditPair[], modelNames: Set<string>): string | null {
  for (const p of pairs) {
    const firstLine = p.after.split("\n").find((l) => l.trim().length > 0)?.trim();
    if (!firstLine) continue;
    const idx = fileText.indexOf(firstLine);
    if (idx < 0) continue;
    const before = fileText.slice(0, idx);
    let found: string | null = null;
    for (const m of before.matchAll(/\binterface\s+(\w+)|\b(?:const|let|var)\s+(\w+?)Schema\s*=\s*new\s+(?:mongoose\.)?Schema\b/g)) {
      const raw = m[1] ?? m[2];
      const name = modelNames.has(raw) ? raw : (raw.startsWith("I") && modelNames.has(raw.slice(1)) ? raw.slice(1) : null);
      if (name) found = name;
    }
    if (found) return found;
  }
  return null;
}

function pickTouchedModels(models: any[], pairs: EditPair[], fileText = ""): any[] {
  const changedLines = (p: EditPair) => {
    const before = new Set(p.before.split("\n").map((l) => l.trim()));
    const after = new Set(p.after.split("\n").map((l) => l.trim()));
    return [
      ...p.before.split("\n").filter((l) => !after.has(l.trim())),
      ...p.after.split("\n").filter((l) => !before.has(l.trim())),
      // The line before a change is usually the field being edited.
      ...p.before.split("\n").slice(0, 1),
    ].join("\n");
  };
  const lead = new Set(pairs.flatMap((p) => [...leadingKeys(changedLines(p))]));
  const all = new Set(pairs.flatMap((p) => [...keyNames(p.before), ...keyNames(p.after)].filter((k) => !ATTR_KEYS.has(k))));
  // Where the edit sits wins: names alone mislead (a sub-schema's `quantity`
  // looks like OrderItem's), and a brand-new field isn't in the index yet.
  const enclosing = enclosingModel(fileText, pairs, new Set(models.map((m) => m.name)));
  if (enclosing) return models.filter((m) => m.name === enclosing);
  for (const names of [lead, all]) {
    const scored = models
      .map((m) => ({ m, n: safeParse<Array<{ name: string }>>(m.fields, []).filter((f) => names.has(f.name)).length }))
      .filter((s) => s.n > 0);
    if (scored.length > 0) {
      const best = Math.max(...scored.map((s) => s.n));
      return scored.filter((s) => s.n === best).map((s) => s.m);
    }
  }
  return models;
}

const ROUTE_SHAPE =/NextResponse\.json\(|Response\.json\(|res\.(json|send)\(|await\s+\w+\.(json|formData)\(\)|\}\s*=\s*(body|await)|searchParams\.get\(|\bbody\.\w+/;

/** Did a route edit touch what it reads from the request or puts in the response? */
function routeShapeChanged(pairs: EditPair[]): boolean {
  return pairs.some((p) => setsDiffer(linesMatching(p.before, ROUTE_SHAPE), linesMatching(p.after, ROUTE_SHAPE)));
}

function main() {
  const found = findDb();
  if (!found) process.exit(0);
  const { dbPath, projectRoot } = found;

  // Kill switch — gate is bypassable (see gates-config.ts).
  if (!isGateEnabled("postEditBlock", projectRoot)) process.exit(0);

  const input = readStdin();
  const tool = input.tool_name;
  if (tool !== "Edit" && tool !== "Write" && tool !== "MultiEdit") process.exit(0);

  const absPath = input.tool_input?.file_path;
  if (!absPath) process.exit(0);

  const relPath = path.relative(projectRoot, absPath).split(path.sep).join("/");

  let db: Database;
  try {
    db = new Database(dbPath, { readonly: true });
  } catch {
    process.exit(0);
  }

  try {
    // Is this file indexed at all? If not, stay silent — most edits are
    // CSS / configs / unrelated and we don't want to spam.
    const tracked = db.prepare("SELECT 1 FROM file_index WHERE file_path = ?").get(relPath);
    if (!tracked) {
      // Fallback: maybe it's indexed but file_index isn't populated yet.
      const inAny = db.prepare(
        "SELECT 1 FROM models WHERE file_path = ? UNION ALL " +
        "SELECT 1 FROM routes WHERE file_path = ? UNION ALL " +
        "SELECT 1 FROM components WHERE file_path = ? UNION ALL " +
        "SELECT 1 FROM types WHERE file_path = ? UNION ALL " +
        "SELECT 1 FROM validations WHERE file_path = ? LIMIT 1"
      ).get(relPath, relPath, relPath, relPath, relPath);
      if (!inAny) process.exit(0);
    }

    const lines: string[] = [];
    // Contract-defining edits (models, routes) get a HARD gate: we return
    // decision:"block" so the impact analysis is mandatory feedback Claude
    // must address, not an ignorable system-reminder. Component edits stay
    // soft (additionalContext) to avoid blocking routine UI work.
    let hardGate = false;

    const pairs = editPairs(input);

    // ─── Model file? ─────────────────────────────────────────────
    const models = db.prepare("SELECT name, fields FROM models WHERE file_path = ?").all(relPath) as any[];
    if (models.length > 0 && pairs && !schemaChanged(pairs)) {
      // Comments, helpers, logic: no field added, removed or redefined.
      process.exit(0);
    }
    // Only the models the edit touched. A file with five sub-schemas used to
    // report all five for a one-field edit: schema attribute keys (`type`,
    // `required`, `_id`) matched every model, and sub-fields of a nested type
    // (`{ supplyId; quantity }`) matched an unrelated sibling schema. Prefer the
    // field each changed line starts with, then the models matching the most.
    let fileText = "";
    try { fileText = fs.readFileSync(absPath, "utf-8"); } catch { /* deleted or unreadable */ }
    const reportedModels = pairs ? pickTouchedModels(models, pairs, fileText) : models;
    if (models.length > 0) {
      hardGate = true;
      for (const m of reportedModels) {
        lines.push(`[fullstack-guard] You edited model "${m.name}". Verify downstream:`);

        // Dependent types
        const modelFields = fieldNames(m.fields);
        const types = (db.prepare("SELECT name, file_path, fields FROM types WHERE linked_model = ?").all(m.name) as any[])
          .filter((t) => sharesModelShape(fieldNames(t.fields), modelFields));
        if (types.length > 0) {
          lines.push("  Linked TypeScript types:");
          for (const t of types) lines.push(`    ${t.name} (${t.file_path})`);
        }

        // Dependent validations
        const vals = db.prepare("SELECT name, file_path FROM validations WHERE linked_model = ?").all(m.name) as any[];
        if (vals.length > 0) {
          lines.push("  Linked validation schemas:");
          for (const v of vals) lines.push(`    ${v.name} (${v.file_path})`);
        }

        // Dependent routes
        const routes = db.prepare("SELECT method, path, file_path FROM routes WHERE linked_model = ?").all(m.name) as any[];
        if (routes.length > 0) {
          lines.push("  Linked routes:");
          for (const r of routes) lines.push(`    ${r.method} ${r.path} — ${r.file_path}`);
        }

        // Components using any field of this model
        const components = db.prepare("SELECT name, file_path, used_fields FROM components").all() as any[];
        const using = components.filter((c) => {
          const used = safeParse<Array<{ model: string; field: string }>>(c.used_fields, []);
          return used.some((f) => f.model.toLowerCase() === m.name.toLowerCase());
        });
        if (using.length > 0) {
          lines.push("  Components rendering this model:");
          for (const c of using.slice(0, 8)) lines.push(`    ${c.name} (${c.file_path})`);
          if (using.length > 8) lines.push(`    ... and ${using.length - 8} more`);
        }

        // Existing gaps for this model
        const gaps = db.prepare(
          "SELECT field_name, gap_details FROM contract_status WHERE model_name = ? AND has_gap = 1"
        ).all(m.name) as any[];
        if (gaps.length > 0) {
          lines.push("  Pre-existing gaps (re-check after this edit):");
          for (const g of gaps.slice(0, 6)) lines.push(`    ${g.field_name}: ${g.gap_details ?? "missing"}`);
          if (gaps.length > 6) lines.push(`    ... and ${gaps.length - 6} more`);
        }

        lines.push("  → Call check_contracts and impact_of_change for the full picture.");
        lines.push("");
      }
    }

    // ─── Route file? ─────────────────────────────────────────────
    const routesInFile = db.prepare(
      "SELECT method, path, linked_model, input_fields, output_fields FROM routes WHERE file_path = ?"
    ).all(relPath) as any[];
    if (routesInFile.length > 0 && models.length === 0 && pairs && !routeShapeChanged(pairs)) {
      // Internal logic (matching, logging, cost math): request and response
      // shape untouched, so there is no contract to re-check.
      process.exit(0);
    }
    if (routesInFile.length > 0 && models.length === 0) {
      hardGate = true;
      lines.push(`[fullstack-guard] You edited route file ${relPath}:`);
      for (const r of routesInFile.slice(0, 6)) {
        const linked = r.linked_model ? ` → model: ${r.linked_model}` : " (no linked model detected)";
        lines.push(`  ${r.method} ${r.path}${linked}`);
      }
      const linkedModels = [...new Set(routesInFile.map((r) => r.linked_model).filter(Boolean))];
      if (linkedModels.length > 0) {
        lines.push(`  → Verify request/response shape matches: ${linkedModels.join(", ")}.`);
        lines.push("  → Call check_contracts on those models.");
      }
      lines.push("");
    }

    // ─── Component file? ─────────────────────────────────────────
    const compsInFile = db.prepare(
      "SELECT name, used_fields, api_calls FROM components WHERE file_path = ?"
    ).all(relPath) as any[];
    if (compsInFile.length > 0 && models.length === 0 && routesInFile.length === 0) {
      const isModel = new Set((db.prepare("SELECT name FROM models").all() as any[]).map((m) => String(m.name).toLowerCase()));
      lines.push(`[fullstack-guard] You edited component file ${relPath}:`);
      for (const c of compsInFile) {
        const used = safeParse<Array<{ model: string; field: string }>>(c.used_fields, []);
        const calls = safeParse<Array<{ url: string; method?: string }>>(c.api_calls, []);
        const fieldsByModel = new Map<string, string[]>();
        for (const f of used) {
          // `ids.add`, `inv.id`: variables, not models.
          if (!isModel.has(f.model.toLowerCase())) continue;
          if (!fieldsByModel.has(f.model)) fieldsByModel.set(f.model, []);
          fieldsByModel.get(f.model)!.push(f.field);
        }
        lines.push(`  ${c.name}:`);
        for (const [model, fields] of fieldsByModel) {
          lines.push(`    uses ${model}.{${fields.join(", ")}}`);
        }
        if (calls.length > 0) {
          for (const call of calls.slice(0, 4)) {
            lines.push(`    calls ${call.method ?? "GET"} ${call.url}`);
          }
        }
      }
      lines.push("  → Call verify_implementation to confirm props/handlers/state are wired.");
      lines.push("");
    }

    if (lines.length > 0) {
      const body = lines.join("\n");

      if (hardGate) {
        // HARD GATE — model/route edit. Use the PostToolUse decision channel.
        // decision:"block" surfaces `reason` to Claude as mandatory feedback
        // it must engage with (NOT an ignorable system-reminder). The edit
        // itself already succeeded — block here only injects the follow-up.
        const reason =
          "✓ Your edit was applied successfully — this is NOT an error.\n\n" +
          "MANDATORY post-edit verification (you changed a data contract; the " +
          "data path in this app is long and branched, so downstream breakage " +
          "is easy to miss):\n\n" +
          body +
          "\nDo this now, before any other work:\n" +
          "  1. Call impact_of_change for the edited model/route to get the MUST-update list.\n" +
          "  2. Update every MUST-update file.\n" +
          "  3. Call check_contracts to confirm no new gaps were introduced.\n" +
          "Only treat the task as done once check_contracts is clean. " +
          "The index doesn't see logic outside React components (hooks, lib, server " +
          "helpers, serializers that copy fields one by one): grep the changed fields " +
          "for those too.\n\n" +
          "(This gate is advisory and fallible — if a flagged gap is a false positive, " +
          "say so and proceed; you are the decider. Silence it for the session with " +
          "FSG_POST_EDIT_OFF=1 or FSG_GATES_OFF=1.)";

        process.stdout.write(JSON.stringify({ decision: "block", reason }));
      } else {
        // SOFT — component/other indexed edit. Inform via additionalContext
        // (system-reminder) without blocking routine UI work.
        process.stdout.write(
          JSON.stringify({
            hookSpecificOutput: {
              hookEventName: "PostToolUse",
              additionalContext: body,
            },
          })
        );
      }
    }
  } catch {
    process.exit(0);
  } finally {
    try { db.close(); } catch {}
  }
}

main();

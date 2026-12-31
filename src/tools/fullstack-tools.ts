/**
 * tools/fullstack-tools.ts
 *
 * The tools that answer from the index: data contracts across models, routes,
 * types and components, component checks, and session recovery.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import * as fs from "fs";
import * as path from "path";
import * as crypto from "crypto";
import type { DbQueries, ModelField } from "../db/queries.js";
import type { Engine } from "../engine/client.js";
import { checkContractsForModel, checkAllContracts, missingLayers } from "../analyzer/contract-checker.js";
import { findFieldReferences, findFieldListFiles, formatRef, isTooCommonToScan, type FieldRef } from "../analyzer/code-refs.js";
import { inlineTypeKeys, parseNestedChange, resolveFieldPath, subDocumentFields, type NestedChange } from "../analyzer/nested-change.js";
import { fieldFamily, isSecretField, routeCarriesModel, routePathNamesModel } from "../analyzer/route-scope.js";

/** Who reads and writes the field, by following types; a plain text scan when that isn't available. */
async function fieldUseLines(engine: Engine | undefined, projectRoot: string, model: string, field: string, skipFiles: string[]): Promise<string[]> {
  if (engine) {
    try { return ["", ...(await engine.fieldReads(model, field))]; } catch (err: any) {
      process.stderr.write(`fullstack-guard: field reads failed, using a text scan: ${err?.message ?? err}\n`);
    }
  }
  return codeReferenceLines(projectRoot, field, skipFiles);
}

function codeReferenceLines(projectRoot: string, field: string, skipFiles: string[]): string[] {
  if (isTooCommonToScan(field)) {
    return [`  Code refs:  (skipped: "${field}" is too common a name for a text scan; grep with context instead)`];
  }
  const refs = findFieldReferences(projectRoot, field, skipFiles);
  if (refs.length === 0) return [`  Code refs:  none found in source (text scan of .${field} / ${field}:)`];
  const lines = [`  Code refs:  ${refs.length} file${refs.length === 1 ? "" : "s"} read or write .${field} (text scan; includes hooks, lib, server code):`];
  for (const r of refs.slice(0, 15)) lines.push(`    ${formatRef(r)}`);
  if (refs.length > 15) lines.push(`    ... and ${refs.length - 15} more`);
  return lines;
}

export function registerFullstackTools(
  server: Pick<McpServer, "tool">,
  queries: DbQueries,
  sessionId: string,
  projectRoot: string,
  engine?: Engine
): void {

  // ─── describe_model ──────────────────────────────────────────
  server.tool(
    "describe_model",
    "Deep dive into a single data model. Shows every field in the schema and where each field appears or is missing across routes, types, validations, and components. Call this to understand a model's full lifecycle.",
    {
      model: z.string().describe("Model name (e.g. 'Order', 'User', 'Product')"),
    },
    async ({ model }) => {
      try {
        const modelData = queries.getModel(model);
        if (!modelData) {
          // Try case-insensitive search
          const allModels = queries.getAllModels();
          const match = allModels.find((m) => m.name.toLowerCase() === model.toLowerCase());
          if (!match) {
            const names = allModels.map((m) => m.name).join(", ");
            return { content: [{ type: "text" as const, text: `Model "${model}" not found. Available models: ${names || "(none indexed yet)"}` }] };
          }
          return describeModelOutput(match.name, queries);
        }
        return describeModelOutput(model, queries);
      } catch (err: any) {
        return { content: [{ type: "text" as const, text: `Error: ${err.message}` }], isError: true };
      }
    }
  );

  // ─── check_contracts ─────────────────────────────────────────
  server.tool(
    "check_contracts",
    "Run gap analysis across all models (or a specific model). Reports every field that exists in the schema but is missing from routes, types, validations, or components. Call this AFTER any edit to verify data contracts are intact.",
    {
      model: z.string().optional().describe("Specific model to check. Omit to check all models."),
    },
    async ({ model }) => {
      try {
        const gaps = model
          ? checkContractsForModel(model, queries)
          : checkAllContracts(queries);

        // Layers a whole model lacks: said once, not once per field.
        const lacking = (model ? [model] : queries.getAllModels().map((m) => m.name))
          .map((name) => ({ name, layers: missingLayers(name, queries) }))
          .filter((m) => m.layers.length > 0);
        const notes = lacking.length === 0 ? "" : model
          ? `\n\n${model} has no ${lacking[0].layers.join(" and no ")} linked to it, so those layers weren't checked.`
          : "\n\nNot checked, because the model has none linked to it:" + ["a validation schema", "a TypeScript type"]
              .map((layer) => ({ layer, names: lacking.filter((m) => m.layers.includes(layer)).map((m) => m.name) }))
              .filter((x) => x.names.length > 0)
              .map((x) => `\n  ${x.layer} (${x.names.length} model${x.names.length === 1 ? "" : "s"}): ${x.names.slice(0, 12).join(", ")}${x.names.length > 12 ? ", …" : ""}`).join("");

        if (gaps.length === 0) {
          const scope = model ? `Model "${model}"` : "All models";
          return { content: [{ type: "text" as const, text: `${scope}: no contract gaps found in the layers there are.${notes}` }] };
        }

        // Fields with the same gap share a line.
        const byModel = new Map<string, Map<string, string[]>>();
        for (const gap of gaps) {
          const groups = byModel.get(gap.modelName) ?? byModel.set(gap.modelName, new Map()).get(gap.modelName)!;
          groups.set(gap.gapDetails, [...(groups.get(gap.gapDetails) ?? []), gap.fieldName]);
        }
        const lines: string[] = [`Contract gaps: ${gaps.length} fields in ${byModel.size} model${byModel.size === 1 ? "" : "s"}. A gap can be on purpose; check before "fixing" it.\n`];
        for (const [modelName, groups] of byModel) {
          lines.push(`${modelName}:`);
          for (const [details, fields] of groups) lines.push(`  ${details}: ${fields.join(", ")}`);
        }
        return { content: [{ type: "text" as const, text: lines.join("\n") + notes }] };
      } catch (err: any) {
        return { content: [{ type: "text" as const, text: `Error: ${err.message}` }], isError: true };
      }
    }
  );

  // ─── get_field_lifecycle ─────────────────────────────────────
  server.tool(
    "get_field_lifecycle",
    "Trace a single field through every layer of the stack — schema, validation, routes, types, components. The 'skewer' view showing exactly where a field appears and where it's missing.",
    {
      model: z.string().describe("Model name"),
      field: z.string().describe("Field name to trace; a nested one as a path, e.g. payments.depositPercent"),
    },
    async ({ model: askedModel, field: askedField }) => {
      try {
        if (!queries.getModel(askedModel)) {
          return { content: [{ type: "text" as const, text: `Model "${askedModel}" not found.` }] };
        }
        // A path inside a sub-document is traced where its last field lives.
        const nested = askedField.includes(".") ? resolveFieldPath(askedField, askedModel, (n) => queries.getModel(n)) : undefined;
        const model = nested?.model ?? askedModel;
        const field = nested?.field ?? askedField;
        const modelData = queries.getModel(model)!;

        const schemaField = modelData.fields.find((f) => f.name === field);
        const routes = queries.getRoutesByModel(model);
        const allRoutes = queries.getAllRoutes();
        const linkedTypes = queries.getTypesByModel(model);
        const components = queries.getAllComponents();

        const lines: string[] = [`Field lifecycle: ${askedModel}.${askedField}\n`];
        if (nested?.model) lines.push(`  Path:       ${askedModel}.${nested.parent} holds ${model}; tracing ${model}.${field}`);

        // Schema
        if (schemaField) {
          lines.push(`  Schema:     ✓ defined in ${modelData.filePath} — type ${schemaField.type}${schemaField.required ? ", required" : ""}${schemaField.auto ? " (auto)" : ""}`);
        } else if (nested) {
          lines.push(`  Schema:     ✓ defined inline inside ${askedModel}.${nested.parent} (${modelData.filePath})`);
        } else {
          lines.push(`  Schema:     ✗ NOT in ${model} schema`);
        }

        // Validation
        const validationStatus = checkFieldInAllValidations(field, model, queries);
        lines.push(`  Validation: ${validationStatus}`);

        // Types
        let typeFound = false;
        for (const type of linkedTypes) {
          const typeField = type.fields.find((f) => f.name === field);
          if (typeField) {
            lines.push(`  Type:       ✓ in ${type.name} (${type.filePath}) — ${typeField.type}${typeField.optional ? "?" : ""}`);
            typeFound = true;
          }
        }
        if (!typeFound) {
          const typeNames = linkedTypes.map((t) => t.name).join(", ") || "(no linked types)";
          lines.push(`  Type:       ✗ NOT in any linked type interface (${typeNames})`);
        }

        // Routes: only those that return or accept the model itself can be
        // missing the field. A secret is never expected in either.
        const modelFieldNames = modelData.fields.map((f) => f.name);
        const allRelevant = findRelevantRoutes(model, routes, allRoutes);
        const secretField = isSecretField(field);
        const relevantRoutes = secretField ? [] : allRelevant.filter((r) => routeSpeaksForModel(r, modelFieldNames));
        if (secretField) {
          lines.push(`  Routes:     - secret field: never sent to or accepted from a client, so routes aren't checked`);
        } else if (allRelevant.length > relevantRoutes.length) {
          lines.push(`  Routes:     ${allRelevant.length - relevantRoutes.length} other route(s) read ${model} without returning or accepting it (not checked)`);
        }
        for (const route of relevantRoutes) {
          const isWrite = ["POST", "PUT", "PATCH"].includes(route.method);
          if (isWrite) {
            const found = route.inputFields.some((f) => f.name === field);
            lines.push(`  ${route.method} ${route.path}: ${found ? "✓ accepted in request body" : "✗ NOT in request body"}`);
          } else {
            const found = route.outputFields.some((f) => f.name === field || f.name.startsWith("[") || f.name.startsWith("..."));
            const isSpread = route.outputFields.some((f) => f.name.startsWith("[") || f.name.startsWith("..."));
            if (isSpread) {
              lines.push(`  ${route.method} ${route.path}: ? response spreads object (field may be included)`);
            } else {
              lines.push(`  ${route.method} ${route.path}: ${found ? "✓ in response" : "✗ NOT in response"}`);
            }
          }
        }
        if (allRelevant.length === 0) {
          lines.push(`  Routes:     (no routes found for ${model})`);
        }

        // Components
        const usingComponents: string[] = [];
        for (const comp of components) {
          if (comp.usedFields.some((f) => f.field === field)) {
            usingComponents.push(comp.name);
          }
        }
        if (usingComponents.length > 0) {
          lines.push(`  Components: ✓ used in ${usingComponents.join(", ")} (React components the extractor recognised)`);
        } else {
          lines.push(`  Components: - none recognised by the component extractor`);
        }

        // Every read and write in the code: hooks, lib functions, server helpers and
        // loop variables included, which the component index can't see.
        lines.push(...await fieldUseLines(engine, projectRoot, model, field, [modelData.filePath]));

        return { content: [{ type: "text" as const, text: lines.join("\n") }] };
      } catch (err: any) {
        return { content: [{ type: "text" as const, text: `Error: ${err.message}` }], isError: true };
      }
    }
  );

  // ─── impact_of_change ────────────────────────────────────────
  server.tool(
    "impact_of_change",
    "After a schema change, reports which files need updating. Prioritized as MUST/SHOULD/MAY. Call this after editing any model or schema file.",
    {
      model: z.string().describe("Model that was changed"),
      change: z.string().describe("Description of the change (e.g. 'added estimatedDelivery: Date')"),
    },
    async ({ model, change }) => {
      try {
        const routes = queries.getRoutesByModel(model);
        const allRoutes = queries.getAllRoutes();
        const linkedTypes = queries.getTypesByModel(model);
        const components = queries.getAllComponents();

        const relevantRoutes = findRelevantRoutes(model, routes, allRoutes);
        const relevantComponents = components.filter((c) =>
          c.usedFields.some((f) => f.model.toLowerCase() === model.toLowerCase())
        );

        const lines: string[] = [`Impact of change to ${model}: ${change}\n`];
        const modelData = queries.getModel(model);
        const getModel = (name: string) => queries.getModel(name);
        const sameNameTypes = queries.getTypesByName(model).filter((t) =>
          !linkedTypes.some((lt) => lt.filePath === t.filePath && lt.name === t.name)
        );

        // A change inside a sub-document only reaches files that touch its parent field.
        const nested = modelData ? parseNestedChange(change, modelData.fields, model, getModel) : [];
        if (modelData && nested.length > 0) {
          lines.push(...nestedImpactLines(
            model, nested, modelData, [...linkedTypes, ...sameNameTypes], relevantRoutes, relevantComponents, projectRoot, getModel
          ));
          return { content: [{ type: "text" as const, text: lines.join("\n") }] };
        }

        // A field that is there already is renamed, removed or changed: what matters
        // then is every line that uses it, not where a new one would go.
        const existing = modelData && !/^\s*(add|added|adding|new)\b/i.test(change)
          ? modelData.fields.map((f) => f.name).filter((n) => mentionsField(change, n)).slice(0, 4)
          : [];
        if (modelData && existing.length > 0) {
          for (const field of existing) {
            lines.push(`${model}.${field} today:`);
            const types = [...linkedTypes, ...sameNameTypes].filter((t) => t.fields.some((f) => f.name === field));
            const checks = queries.getValidationsByModel(model).filter((v) => v.fields.some((f) => f.name === field));
            lines.push(`  Schema: ${modelData.filePath}`);
            if (types.length > 0) lines.push(`  Types: ${types.map((t) => `${t.name} (${t.filePath})`).join(", ")}`);
            if (checks.length > 0) lines.push(`  Validation: ${checks.map((v) => `${v.name} (${v.filePath})`).join(", ")}`);
            lines.push(...await fieldUseLines(engine, projectRoot, model, field, [modelData.filePath]), "");
          }
          lines.push(
            "Change the certain lines with the schema; look at each likely one (~) first. Documents already saved keep the old field: " +
            "a rename or a new required field needs a migration or a fallback when reading."
          );
          return { content: [{ type: "text" as const, text: lines.join("\n") }] };
        }

        // The field(s) the change is about decide which shapes should carry them.
        // A secret, or a field whose family (`square_*`) a shape carries none of,
        // belongs to the server: that shape leaves its siblings out on purpose,
        // so it is a CHECK, not a MUST (route-scope.ts).
        const allModelFields = modelData?.fields.map((f) => f.name) ?? [];
        const touched = changedFields(change, allModelFields);
        const secret = touched.length > 0 && touched.every(isSecretField);
        const families = touched.flatMap((f) => fieldFamily(f, allModelFields));
        const leavesOut = (names: Iterable<string>): string | null => {
          if (secret) return `would carry a secret (${touched.join(", ")}): keep it out of what reaches the browser`;
          if (families.length === 0) return null;
          const have = new Set(names);
          if (families.some((f) => have.has(f))) return null;
          const head = touched[0].split(/_|(?=[A-Z])/)[0];
          return `carries none of the other ${head}* fields (${families.slice(0, 3).join(", ")}${families.length > 3 ? ", …" : ""}), so they are server-only there; add it only if the client needs it`;
        };
        const demoted: string[] = [];

        // MUST update: TypeScript types
        lines.push("MUST update:");
        if (linkedTypes.length > 0) {
          for (const type of linkedTypes) {
            // The model file's own interface always mirrors the schema.
            const why = type.filePath === modelData?.filePath ? null : leavesOut(type.fields.map((f) => f.name));
            if (why) demoted.push(`  ${type.filePath} → ${type.name} ${why}`);
            else lines.push(`  ${type.filePath} → update ${type.name} interface`);
          }
        } else {
          lines.push("  (no linked TypeScript types found)");
        }

        // MUST/CHECK: files that handle this model's fields one at a time.
        // A serializer that copies `orderNumber: o.orderNumber, …` drops any
        // field it doesn't list (on every pull, and a full replace then wipes it
        // from the DB); an allow/deny list of field names may need it too. The
        // structural index has no link to these files, so scan for them.
        const modelFields = modelData?.fields.map((f) => f.name) ?? [];
        const fieldLists = findFieldListFiles(projectRoot, modelFields, modelData ? [modelData.filePath] : []);
        // Heavy copiers are the model's serializers: they drop what they don't list.
        const serializers = fieldLists.filter((fl) => fl.copied >= Math.max(10, Math.floor(modelFields.length / 3)));
        for (const fl of serializers) {
          let text = "";
          try { text = fs.readFileSync(path.join(projectRoot, fl.file), "utf-8"); } catch { /* unreadable: keep it a MUST */ }
          const why = text ? leavesOut(allModelFields.filter((f) => mentionsField(text, f))) : null;
          if (why) demoted.push(`  ${fl.file} → copies ${fl.copied} ${model} fields but ${why}`);
          else lines.push(`  ${fl.file} → copies ${fl.copied} ${model} fields one by one (serializer): add the new field or it is dropped`);
        }
        const toCheck = fieldLists.filter((fl) => !serializers.includes(fl)).slice(0, 6);
        for (const t of sameNameTypes) {
          lines.push(`  ${t.filePath} → client/domain type ${t.name}: add the field so the app can read and write it`);
        }

        if (demoted.length > 0) {
          lines.push(`\nCHECK (server-only by the look of it; not a MUST):`);
          lines.push(...demoted);
        }

        if (toCheck.length > 0) {
          lines.push(`\nCHECK (handle several ${model} fields one at a time; text scan):`);
          for (const fl of toCheck) {
            const what = fl.copied >= fl.named
              ? `copies ${fl.copied} fields into another shape`
              : `names ${fl.named} fields as strings (allow/deny list)`;
            lines.push(`  ${fl.file} → ${what}: does the new field belong?`);
          }
        }

        // SHOULD update: routes that return or accept the model itself (not ones
        // that only look it up). A secret is never sent or accepted.
        lines.push("\nSHOULD update:");
        const speaking = secret ? [] : relevantRoutes.filter((r) => routeSpeaksForModel(r, allModelFields));
        const getRoutes = speaking.filter((r) => r.method === "GET");
        const writeRoutes = speaking.filter((r) => ["POST", "PUT", "PATCH"].includes(r.method));
        if (secret) lines.push(`  (secret field: no route should return or accept it)`);
        if (getRoutes.length > 0) {
          for (const route of getRoutes) {
            lines.push(`  ${route.filePath} → include new field in ${route.method} ${route.path} response`);
          }
        }
        if (writeRoutes.length > 0) {
          for (const route of writeRoutes) {
            lines.push(`  ${route.filePath} → accept new field in ${route.method} ${route.path} input (if user-submittable)`);
          }
        }
        if (getRoutes.length === 0 && writeRoutes.length === 0 && !secret) {
          lines.push(relevantRoutes.length > 0
            ? `  (none: the ${relevantRoutes.length} route(s) touching ${model} only look it up or update part of it)`
            : "  (no routes found for this model)");
        }

        // MAY update: components. For a field in a family (`square_*`), only the
        // components that already show one of its siblings; a secret, none.
        lines.push("\nMAY want to update:");
        const familySet = new Set(families);
        const showing = secret
          ? []
          : families.length > 0
            ? relevantComponents.filter((c) => c.usedFields.some((f) => familySet.has(f.field)))
            : relevantComponents;
        if (showing.length > 0) {
          for (const comp of showing) {
            lines.push(`  ${comp.filePath} → display new field in ${comp.name}`);
          }
        } else if (relevantComponents.length > 0) {
          lines.push(secret
            ? "  (none: a secret is never shown)"
            : `  (none: no component shows the other ${touched[0]?.split(/_|(?=[A-Z])/)[0] ?? ""}* fields)`);
        } else {
          lines.push("  (no components currently use this model's fields)");
        }

        lines.push(
          "\nNot covered by this list: logic that reads the model outside React components " +
          "(hooks, lib functions, server helpers). grep the fields the change touches for those, " +
          "or call get_field_lifecycle on a sibling field to see its code references."
        );

        return { content: [{ type: "text" as const, text: lines.join("\n") }] };
      } catch (err: any) {
        return { content: [{ type: "text" as const, text: `Error: ${err.message}` }], isError: true };
      }
    }
  );

  // ─── get_session_state ───────────────────────────────────────
  server.tool(
    "get_session_state",
    "Recover context after compaction. Returns what task was in progress, what files were changed this session, what's complete and what's pending. Call this when you suspect context has been lost or at the start of any continuation.",
    {},
    async () => {
      try {
        const session = queries.getActiveSession();
        if (!session) {
          return { content: [{ type: "text" as const, text: "No active session found." }] };
        }

        const changes = queries.getSessionChanges(session.id);

        const lines: string[] = [];
        lines.push(`Session: started ${session.startedAt}, last activity ${session.lastActivity}`);
        if (session.taskDescription) {
          lines.push(`Task: ${session.taskDescription}`);
        }

        if (changes.length === 0) {
          lines.push("\nNo file changes recorded this session.");
        } else {
          // Group changes by type
          const created = changes.filter((c) => c.changeType === "created");
          const modified = changes.filter((c) => c.changeType === "modified");
          const deleted = changes.filter((c) => c.changeType === "deleted");

          lines.push(`\nChanges this session (${changes.length} events):`);

          if (created.length > 0) {
            lines.push("  CREATED:");
            // Deduplicate by file path
            const uniqueFiles = [...new Set(created.map((c) => c.filePath))];
            for (const file of uniqueFiles) {
              const entityInfo = created.find((c) => c.filePath === file && c.entityName);
              lines.push(`    ${file}${entityInfo?.entityName ? ` (${entityInfo.entityType}: ${entityInfo.entityName})` : ""}`);
            }
          }

          if (modified.length > 0) {
            lines.push("  MODIFIED:");
            const uniqueFiles = [...new Set(modified.map((c) => c.filePath))];
            for (const file of uniqueFiles) {
              const fileChanges = modified.filter((c) => c.filePath === file);
              const lastChange = fileChanges[fileChanges.length - 1];
              lines.push(`    ${file} (${fileChanges.length}x)${lastChange?.entityName ? ` — ${lastChange.entityName}` : ""}`);
            }
          }

          if (deleted.length > 0) {
            lines.push("  DELETED:");
            for (const d of deleted) {
              lines.push(`    ${d.filePath}`);
            }
          }
        }

        // Show current contract status if models exist
        const models = queries.getAllModels();
        if (models.length > 0) {
          const allGaps = checkAllContracts(queries);
          if (allGaps.length > 0) {
            lines.push(`\nContract status: ${allGaps.length} field gaps across ${new Set(allGaps.map((g) => g.modelName)).size} models`);
            // Show top 5 gaps
            for (const gap of allGaps.slice(0, 5)) {
              lines.push(`  ${gap.modelName}.${gap.fieldName}: ${gap.gapDetails}`);
            }
            if (allGaps.length > 5) {
              lines.push(`  ... and ${allGaps.length - 5} more`);
            }
          } else {
            lines.push("\nContract status: All fields consistent across all layers.");
          }
        }

        return { content: [{ type: "text" as const, text: lines.join("\n") }] };
      } catch (err: any) {
        return { content: [{ type: "text" as const, text: `Error: ${err.message}` }], isError: true };
      }
    }
  );

  // ─── get_project_context ─────────────────────────────────────
  server.tool(
    "get_project_context",
    "CALL THIS FIRST before any task involving data, APIs, components, or models. Returns a complete summary of relevant models, routes, types, components, and known issues in ~300 tokens. Replaces reading 20+ files. If you skip this and read files manually, you WILL miss data contract gaps that this tool detects automatically.",
    {
      task: z.string().describe("What you're about to work on (e.g. 'build orders dashboard', 'fix user authentication')"),
    },
    async ({ task }) => {
      try {
        // Update session with task description
        queries.updateSessionActivity(sessionId, task);

        // Extract keywords from task
        const keywords = extractKeywords(task);

        // Search across all entity types
        const allModels = queries.getAllModels();
        const allRoutes = queries.getAllRoutes();
        const allComponents = queries.getAllComponents();

        // Rank by keyword relevance and cap each list. A long task description
        // ("product", "order", "storefront"...) used to match hundreds of
        // entities by substring and return 80k characters instead of ~300 tokens.
        const MODEL_CAP = 8, ROUTE_CAP = 12, COMPONENT_CAP = 12;
        const rank = <T,>(items: T[], text: (item: T) => string, cap: number) => {
          const scored = items
            .map((item) => {
              const hay = text(item).toLowerCase();
              const score = keywords.reduce((n, kw) => n + (hay.includes(kw) ? 1 : 0), 0);
              return { item, score };
            })
            .filter((x) => x.score > 0)
            .sort((a, b) => b.score - a.score);
          return { shown: scored.slice(0, cap).map((x) => x.item), total: scored.length };
        };
        const matchedModels = rank(allModels, (m) => m.name, MODEL_CAP);
        const matchedRoutes = rank(allRoutes, (r) => `${r.path} ${r.linkedModel ?? ""}`, ROUTE_CAP);
        const matchedComponents = rank(allComponents, (c) => c.name, COMPONENT_CAP);

        // If no matches, return a few of everything (small projects)
        const models = matchedModels.total > 0 ? matchedModels.shown : allModels.slice(0, 5);
        const routes = matchedRoutes.total > 0 ? matchedRoutes.shown : allRoutes.slice(0, 10);
        const components = matchedComponents.total > 0 ? matchedComponents.shown : allComponents.slice(0, 5);
        const more = (total: number, shown: number, what: string) =>
          total > shown
            ? [`  ... and ${total - shown} more ${what} matched (narrow the task wording, or use describe_model / find_symbol)`]
            : [];

        const lines: string[] = [`Project context for: "${task}"\n`];

        // Models
        if (models.length > 0) {
          lines.push("Models:");
          for (const model of models) {
            const fieldSummary = model.fields
              .map((f) => `${f.name}(${f.type}${f.required ? ",req" : ""}${f.auto ? ",auto" : ""})`)
              .join(", ");
            lines.push(`  ${model.name}: ${fieldSummary}`);
          }
          lines.push(...more(matchedModels.total, models.length, "models"));
          lines.push("");
        }

        // Routes
        if (routes.length > 0) {
          lines.push("Routes:");
          for (const route of routes) {
            const input = route.inputFields.length > 0
              ? ` accepts: [${route.inputFields.map((f) => f.name).join(", ")}]`
              : "";
            const output = route.outputFields.length > 0
              ? ` returns: [${route.outputFields.map((f) => f.name).join(", ")}]`
              : "";
            lines.push(`  ${route.method} ${route.path}${input}${output}`);
          }
          lines.push(...more(matchedRoutes.total, routes.length, "routes"));
          lines.push("");
        }

        // Components
        if (components.length > 0) {
          lines.push("Components:");
          for (const comp of components) {
            const fields = comp.usedFields.filter((f) => queries.getModel(f.model)).map((f) => `${f.model}.${f.field}`).slice(0, 10).join(", ");
            const apis = comp.apiCalls.map((a) => a.url).join(", ");
            lines.push(`  ${comp.name} (${comp.filePath})${fields ? ` uses: ${fields}` : ""}${apis ? ` calls: ${apis}` : ""}`);
          }
          lines.push(...more(matchedComponents.total, components.length, "components"));
          lines.push("");
        }

        // Contract gaps
        const modelNames = models.map((m) => m.name);
        const gaps: Array<{ modelName: string; fieldName: string; gapDetails: string }> = [];
        for (const name of modelNames) {
          const modelGaps = checkContractsForModel(name, queries);
          gaps.push(...modelGaps);
        }
        if (gaps.length > 0) {
          lines.push(`Contract gaps (${gaps.length}):`);
          for (const gap of gaps.slice(0, 10)) {
            lines.push(`  ${gap.modelName}.${gap.fieldName}: ${gap.gapDetails}`);
          }
          if (gaps.length > 10) {
            lines.push(`  ... and ${gaps.length - 10} more`);
          }
          lines.push("");
        }

        // Recent changes
        const recentChanges = queries.getRecentChanges(5);
        if (recentChanges.length > 0) {
          lines.push("Recent changes:");
          for (const change of recentChanges) {
            lines.push(`  ${change.changeType} ${change.filePath}${change.entityName ? ` (${change.entityName})` : ""}`);
          }
        }

        // Summary stats
        lines.push(`\nIndexed: ${allModels.length} models, ${allRoutes.length} routes, ${allComponents.length} components`);

        return { content: [{ type: "text" as const, text: lines.join("\n") }] };
      } catch (err: any) {
        return { content: [{ type: "text" as const, text: `Error: ${err.message}` }], isError: true };
      }
    }
  );

  // ─── verify_integrity ────────────────────────────────────────
  // The trust signal. Walks every file recorded in file_index, re-hashes
  // its current bytes from disk, and reports drift. Use this when you suspect
  // the DB is stale (after an interrupted indexing, after a git checkout,
  // before relying on the DB for high-stakes decisions like a refactor).
  server.tool(
    "verify_integrity",
    "Audit whether the indexed DB matches what's actually on disk. Hashes every tracked file and reports drift, missing files, or files modified since last index. Call this when you suspect the DB has gotten out of sync with reality, or before trusting it for high-stakes decisions like a wide refactor.",
    {},
    async () => {
      try {
        const tracked = queries.getAllFileIndex();
        if (tracked.length === 0) {
          return { content: [{ type: "text" as const, text: "file_index is empty — DB has not been indexed yet." }] };
        }

        const drifted: Array<{ file: string; reason: string }> = [];
        const missing: string[] = [];
        const failed: string[] = [];
        let okCount = 0;

        for (const entry of tracked) {
          const abs = path.isAbsolute(entry.filePath)
            ? entry.filePath
            : path.join(projectRoot, entry.filePath);

          if (!fs.existsSync(abs)) {
            missing.push(entry.filePath);
            continue;
          }

          let currentHash: string;
          try {
            const buf = fs.readFileSync(abs);
            currentHash = crypto.createHash("sha1").update(buf).digest("hex");
          } catch (err: any) {
            drifted.push({ file: entry.filePath, reason: `read failed: ${err?.message || err}` });
            continue;
          }

          if (currentHash !== entry.contentHash) {
            drifted.push({ file: entry.filePath, reason: `hash mismatch (indexed at ${entry.indexedAt})` });
          } else if (entry.status === "extraction_failed") {
            failed.push(entry.filePath);
          } else {
            okCount++;
          }
        }

        const lines: string[] = [];
        const total = tracked.length;
        const driftPct = ((drifted.length + missing.length) / total * 100).toFixed(1);
        const verdict = drifted.length === 0 && missing.length === 0
          ? failed.length === 0 ? "TRUSTED" : "TRUSTED-WITH-WARNINGS"
          : driftPct === "0.0" ? "TRUSTED" : `DRIFTED (${driftPct}% of files)`;

        lines.push(`Integrity verdict: ${verdict}`);
        lines.push(`  ${okCount} / ${total} files match indexed hash`);
        if (drifted.length > 0) {
          lines.push(`  ${drifted.length} drifted (file changed since last index — re-indexing needed):`);
          for (const d of drifted.slice(0, 20)) lines.push(`    ${d.file} — ${d.reason}`);
          if (drifted.length > 20) lines.push(`    ... and ${drifted.length - 20} more`);
        }
        if (missing.length > 0) {
          lines.push(`  ${missing.length} missing (deleted from disk but still in DB — orphan rows):`);
          for (const m of missing.slice(0, 20)) lines.push(`    ${m}`);
          if (missing.length > 20) lines.push(`    ... and ${missing.length - 20} more`);
        }
        if (failed.length > 0) {
          lines.push(`  ${failed.length} files were indexed with extractor failures (data may be incomplete):`);
          for (const f of failed.slice(0, 10)) lines.push(`    ${f}`);
          if (failed.length > 10) lines.push(`    ... and ${failed.length - 10} more`);
        }
        if (drifted.length === 0 && missing.length === 0 && failed.length === 0) {
          lines.push("  No issues. DB faithfully reflects current source files.");
        }

        return { content: [{ type: "text" as const, text: lines.join("\n") }] };
      } catch (err: any) {
        return { content: [{ type: "text" as const, text: `Error: ${err.message}` }], isError: true };
      }
    }
  );

  // ─── verify_implementation ───────────────────────────────────
  server.tool(
    "verify_implementation",
    "Analyze a React component to check: are all props actually used? Do interactive elements have handlers? Are there real API calls? Is state being managed? Detects hollow shell implementations.",
    {
      component: z.string().describe("Component name (e.g. 'OrderCard', 'Dashboard')"),
    },
    async ({ component }) => {
      try {
        const allComponents = queries.getAllComponents();
        const comp = allComponents.find((c) => c.name === component || c.name.toLowerCase() === component.toLowerCase());

        if (!comp) {
          const names = allComponents.map((c) => c.name).join(", ");
          return { content: [{ type: "text" as const, text: `Component "${component}" not found. Available: ${names || "(none indexed)"}` }] };
        }

        const lines: string[] = [`Implementation verification: ${comp.name} (${comp.filePath})\n`];

        // Props analysis — check usedProps (bare identifier references) and usedFields (dot access)
        if (comp.props.length > 0) {
          const usedPropSet = new Set(comp.usedProps);
          const usedFieldSet = new Set(comp.usedFields.map((f) => f.field));
          lines.push(`Props (${comp.props.length}):`);
          for (const prop of comp.props) {
            const used = usedPropSet.has(prop.name) || usedFieldSet.has(prop.name);
            lines.push(`  ${used ? "✓" : "✗"} ${prop.name}${prop.type ? `: ${prop.type}` : ""}${prop.required ? " (required)" : ""} — ${used ? "used in component" : "UNUSED"}`);
          }
          lines.push("");
        }

        // State
        if (comp.stateVariables.length > 0) {
          lines.push(`State (${comp.stateVariables.length}): ${comp.stateVariables.join(", ")}`);
        } else {
          lines.push("State: none (no useState calls found)");
        }

        // API calls
        if (comp.apiCalls.length > 0) {
          lines.push(`\nAPI calls (${comp.apiCalls.length}):`);
          for (const call of comp.apiCalls) {
            lines.push(`  ${call.method || "GET"} ${call.url}`);
          }
        } else {
          lines.push("\nAPI calls: none (no fetch/axios calls found)");
        }

        // Event handlers
        if (comp.eventHandlers.length > 0) {
          lines.push(`\nEvent handlers (${comp.eventHandlers.length}):`);
          for (const handler of comp.eventHandlers) {
            lines.push(`  ${handler.hasHandler ? "✓" : "✗"} ${handler.element}.${handler.event} — ${handler.hasHandler ? "wired" : "NOT WIRED"}`);
          }
        }

        // Field usage
        if (comp.usedFields.length > 0) {
          lines.push(`\nModel fields accessed (${comp.usedFields.length}):`);
          const byModel = new Map<string, string[]>();
          for (const f of comp.usedFields) {
            if (!byModel.has(f.model)) byModel.set(f.model, []);
            byModel.get(f.model)!.push(f.field);
          }
          for (const [model, fields] of byModel) {
            lines.push(`  ${model}: ${fields.join(", ")}`);
          }
        }

        // Verdict
        lines.push("\n--- Verdict ---");
        const issues: string[] = [];
        const usedPropNames = new Set([...comp.usedProps, ...comp.usedFields.map((f) => f.field)]);
        const unusedProps = comp.props.filter((p) => !usedPropNames.has(p.name));
        if (unusedProps.length > 0) issues.push(`${unusedProps.length} unused props`);
        if (comp.apiCalls.length === 0 && comp.stateVariables.length === 0) issues.push("no API calls and no state (static component?)");
        const unwiredHandlers = comp.eventHandlers.filter((h) => !h.hasHandler);
        if (unwiredHandlers.length > 0) issues.push(`${unwiredHandlers.length} event handlers not wired`);

        if (issues.length === 0) {
          lines.push("Implementation looks solid.");
        } else {
          lines.push(`Issues: ${issues.join("; ")}`);
        }

        return { content: [{ type: "text" as const, text: lines.join("\n") }] };
      } catch (err: any) {
        return { content: [{ type: "text" as const, text: `Error: ${err.message}` }], isError: true };
      }
    }
  );
}

// ─── Helpers ───────────────────────────────────────────────────────

function describeModelOutput(modelName: string, queries: DbQueries) {
  const model = queries.getModel(modelName)!;
  const routes = queries.getRoutesByModel(modelName);
  const allRoutes = queries.getAllRoutes();
  const linkedTypes = queries.getTypesByModel(modelName);
  const contractStatus = queries.getFullContractStatus(modelName);

  const lines: string[] = [`Model: ${modelName} (${model.filePath})\n`];
  if (model.framework === "prisma") lines.push("Prisma schema fields only; client calls and relations are not traced.");

  // Fields
  lines.push(`Fields (${model.fields.length}):`);
  for (const field of model.fields) {
    const status = contractStatus.find((s) => s.fieldName === field.name);
    const statusIcon = status ? (status.hasGap ? "⚠" : "✓") : "?";
    lines.push(`  ${statusIcon} ${field.name}: ${field.type}${model.framework === "prisma" && field.isArray ? "[]" : ""}${field.required ? " (required)" : ""}${field.auto ? " (auto)" : ""}${field.enum ? ` enum: ${field.enum.join("|")}` : ""}${field.ref ? ` ref: ${field.ref}` : ""}`);
  }

  // Linked types
  if (linkedTypes.length > 0) {
    lines.push(`\nLinked types (${linkedTypes.length}):`);
    for (const type of linkedTypes) {
      const fieldNames = type.fields.map((f) => f.name).join(", ");
      lines.push(`  ${type.kind} ${type.name} (${type.filePath}): ${fieldNames}`);
    }
  }

  // Routes
  const relevantRoutes = findRelevantRoutes(modelName, routes, allRoutes);
  if (relevantRoutes.length > 0) {
    lines.push(`\nRoutes (${relevantRoutes.length}):`);
    for (const route of relevantRoutes) {
      const io = route.method === "GET"
        ? `returns: [${route.outputFields.map((f) => f.name).join(", ")}]`
        : `accepts: [${route.inputFields.map((f) => f.name).join(", ")}]`;
      lines.push(`  ${route.method} ${route.path} — ${io}`);
    }
  }

  // Contract gaps
  const gaps = contractStatus.filter((s) => s.hasGap);
  if (gaps.length > 0) {
    lines.push(`\nContract gaps (${gaps.length}):`);
    for (const gap of gaps) {
      const missing: string[] = [];
      if (!gap.inValidation) missing.push("validation");
      if (!gap.inTypeInterface) missing.push("type");
      if (!gap.inGetRoute) missing.push("GET response");
      if (!gap.inPostRoute) missing.push("POST input");
      lines.push(`  ${gap.fieldName}: missing from ${missing.join(", ")}`);
    }
  } else if (contractStatus.length > 0) {
    lines.push("\nContracts: All fields consistent across all layers.");
  }

  return { content: [{ type: "text" as const, text: lines.join("\n") }] };
}

/**
 * impact_of_change for a change inside a sub-document (`additionalCosts[].unit`).
 * Routes, components and serializers that never touch the parent field can't be
 * affected: a route or serializer that carries `additionalCosts` whole carries
 * the new subfield too. What can drop it is code that rebuilds the parent's
 * items field by field, so those are the MUST list.
 */
function nestedImpactLines(
  model: string,
  nested: NestedChange[],
  modelData: { filePath: string; fields: ModelField[] },
  types: Array<{ filePath: string; name: string; fields?: Array<{ name: string; type: string }> }>,
  routes: Array<{ method: string; path: string; filePath: string }>,
  components: Array<{ filePath: string; name: string }>,
  projectRoot: string,
  getModel: (name: string) => { fields: ModelField[] } | undefined
): string[] {
  const parents = nested.map((n) => n.parent).join(", ");
  const describe = (n: NestedChange) =>
    `${model}.${n.parent}${n.subfields.length > 0 ? ` (${n.subfields.join(", ")})` : ""}`;
  const lines = [
    `Nested change inside ${nested.map(describe).join(" and ")}. Only files that touch ${parents} can be affected; ` +
      `routes and components that never read it are left out.\n`,
  ];

  // Every file that reads or writes a parent field, most references first.
  const skip = [modelData.filePath];
  const touching = new Map<string, FieldRef>();
  for (const n of nested) {
    for (const ref of findFieldReferences(projectRoot, n.parent, skip)) {
      if (!touching.has(ref.file)) touching.set(ref.file, ref);
    }
  }
  const listed = new Set<string>();

  // A type whose copy of the parent already leaves out some of its sub-fields
  // is a chosen subset (what reaches devices, say): the server keeps the rest.
  // A new sub-field there is a question, not a must.
  const subsetNotes: string[] = [];
  const leftOutBy = (t: { fields?: Array<{ name: string; type: string }> }): { carried: number; total: number; missing: string[] } | null => {
    for (const n of nested) {
      const own = t.fields?.find((f) => f.name === n.parent);
      const carried = own ? inlineTypeKeys(own.type) : [];
      if (carried.length === 0) continue;
      const field = modelData.fields.find((f) => f.name === n.parent);
      const siblings = (field ? subDocumentFields(field, model, getModel) : []).filter((s) => !n.subfields.includes(s));
      const missing = siblings.filter((s) => !carried.includes(s));
      if (missing.length > 0) return { carried: carried.length, total: siblings.length, missing };
    }
    return null;
  };

  lines.push("MUST update:");
  lines.push(`  ${modelData.filePath} → the ${parents} sub-schema`);
  listed.add(modelData.filePath);
  for (const t of types) {
    if (t.filePath !== modelData.filePath && !touching.has(t.filePath)) continue;
    const subset = t.filePath !== modelData.filePath ? leftOutBy(t) : null;
    if (subset) {
      const added = nested.flatMap((n) => n.subfields).join(", ") || "the new field";
      subsetNotes.push(`  ${t.filePath} → ${t.name} carries ${subset.carried} of the ${subset.total} ${parents} fields (leaves out ${subset.missing.slice(0, 4).join(", ")}${subset.missing.length > 4 ? ", …" : ""}): add ${added} only if this shape should see it`);
    } else {
      lines.push(`  ${t.filePath} → the type inside ${parents} in ${t.name}`);
    }
    listed.add(t.filePath);
  }
  const allowLists: string[] = [];
  for (const n of nested) {
    const field = modelData.fields.find((f) => f.name === n.parent);
    const siblings = field ? subDocumentFields(field, model, getModel) : [];
    const added = n.subfields.length > 0 ? n.subfields.join(", ") : "the new field";
    for (const fl of findFieldListFiles(projectRoot, siblings, skip, { copied: 3, named: 3 })) {
      if (!touching.has(fl.file) || listed.has(fl.file)) continue;
      if (fl.copied >= fl.named && fl.copied >= Math.ceil(siblings.length / 2)) {
        // Copies most of the item: a serializer or a form that round-trips it.
        lines.push(`  ${fl.file} → rebuilds ${n.parent} items field by field (${fl.copied} of its ${siblings.length} fields): add ${added} or ${n.subfields.length > 1 ? "they are" : "it is"} dropped`);
      } else if (fl.copied >= fl.named) {
        // Copies a few: usually a smaller shape for display or a payload.
        allowLists.push(`  ${fl.file} → copies ${fl.copied} of the ${siblings.length} ${n.parent} item fields into another shape: does ${added} belong?`);
      } else {
        allowLists.push(`  ${fl.file} → names ${fl.named} ${n.parent} fields as strings (allow/deny list): does ${added} belong?`);
      }
      listed.add(fl.file);
    }
  }

  const rest = [...touching.values()].filter((r) => !listed.has(r.file));
  if (subsetNotes.length > 0 || allowLists.length > 0 || rest.length > 0) {
    lines.push(`\nCHECK (read or write ${parents}; text scan, includes hooks, lib and server code):`);
    lines.push(...subsetNotes);
    lines.push(...allowLists);
    for (const r of rest.slice(0, 15)) lines.push(`  ${formatRef(r)}`);
    if (rest.length > 15) lines.push(`  ... and ${rest.length - 15} more`);
  }

  const touchingRoutes = routes.filter((r) => touching.has(r.filePath));
  lines.push(`\nSHOULD update (routes that mention ${parents}):`);
  if (touchingRoutes.length > 0) {
    for (const r of touchingRoutes) lines.push(`  ${r.filePath} → ${r.method} ${r.path}: does it build ${parents} items itself?`);
  } else {
    lines.push(`  (none: routes that save or return ${parents} whole carry the new fields as they are)`);
  }

  const touchingComponents = components.filter((c) => touching.has(c.filePath));
  lines.push(`\nMAY want to update (components that mention ${parents}):`);
  if (touchingComponents.length > 0) {
    for (const c of touchingComponents) lines.push(`  ${c.filePath} → display new field in ${c.name}`);
  } else {
    lines.push(`  (none)`);
  }

  return lines;
}

function findRelevantRoutes(
  modelName: string,
  linkedRoutes: Array<{ method: string; path: string; filePath: string; inputFields: any[]; outputFields: any[] }>,
  allRoutes: Array<{ method: string; path: string; filePath: string; inputFields: any[]; outputFields: any[]; linkedModel: string | null }>
): Array<{ method: string; path: string; filePath: string; inputFields: any[]; outputFields: any[] }> {
  const result = [...linkedRoutes];

  // Also find routes by path convention: a whole segment must name the model
  // ("/api/email/unsubscribe-user" is not User's; route-scope.ts).
  for (const route of allRoutes) {
    if (routePathNamesModel(route.path, modelName)) {
      if (!result.some((r) => r.method === route.method && r.path === route.path)) {
        result.push(route);
      }
    }
  }

  return result;
}

type RouteShape = { method: string; inputFields: any[]; outputFields: any[] };

/**
 * The route returns (GET) or accepts (write) the model itself, not just a
 * lookup, a projection or a one-field update of it. Only these can be "missing"
 * a field (route-scope.ts).
 */
function routeSpeaksForModel(route: RouteShape, modelFields: readonly string[]): boolean {
  const spread = (n: string) => n.startsWith("...") || n.startsWith("[");
  const names: string[] = route.method === "GET"
    ? route.outputFields.map((f) => f.name)
    : route.inputFields.filter((f) => f.source === "body").map((f) => f.name);
  return routeCarriesModel(names, modelFields, names.some(spread));
}

/**
 * The model fields a change description names: identifiers in the text that
 * are fields of the (already re-indexed) model. "added square_location_chosen_at: Date" -> that field.
 */
function changedFields(change: string, modelFields: readonly string[]): string[] {
  const fields = new Set(modelFields);
  const out: string[] = [];
  for (const m of change.matchAll(/[A-Za-z_$][\w$]*/g)) {
    if (fields.has(m[0]) && !out.includes(m[0])) out.push(m[0]);
  }
  return out;
}

/** Whole-word test for a field name in source text. */
function mentionsField(text: string, field: string): boolean {
  return new RegExp(`\\b${field.replace(/\$/g, "\\$")}\\b`).test(text);
}

function checkFieldInAllValidations(fieldName: string, modelName: string, queries: DbQueries): string {
  try {
    const db = (queries as any).db;
    const rows = db.prepare(
      "SELECT name, file_path, fields FROM validations WHERE linked_model = ?"
    ).all(modelName) as any[];

    for (const row of rows) {
      const fields = JSON.parse(row.fields) as Array<{ name: string }>;
      const found = fields.find((f) => f.name === fieldName);
      if (found) {
        return `✓ present in ${row.name} (${row.file_path})`;
      }
    }

    if (rows.length === 0) {
      return `- no validation schemas linked to ${modelName}`;
    }

    return `✗ NOT in any validation schema for ${modelName}`;
  } catch {
    return "? could not check validations";
  }
}

function extractKeywords(task: string): string[] {
  const words = task.toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 2);

  // Remove common stop words
  const stopWords = new Set([
    "the", "and", "for", "with", "that", "this", "from", "have", "has",
    "not", "but", "all", "can", "are", "was", "were", "been", "being",
    "build", "create", "make", "add", "update", "fix", "show", "display",
    "page", "feature", "new", "using", "into",
  ]);

  return words.filter((w) => !stopWords.has(w));
}

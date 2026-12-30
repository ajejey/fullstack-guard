#!/usr/bin/env node

/**
 * cli/check-contracts.ts
 *
 * Pre-push contract gate (Gate 3 of the fullstack-guard enforcement model).
 *
 * Re-indexes the project into an ISOLATED temp database — it never touches the
 * live MCP `data.db`, so there's no WAL contention with a running server, and
 * the result is accurate even when no MCP server is running (e.g. in CI).
 *
 * Fails (exit 1) only when NEW contract gaps were introduced relative to a
 * committed baseline of already-accepted gaps. Existing debt does not block;
 * only regressions do. This is the standard "ratchet" pattern.
 *
 * Usage:
 *   node dist/cli/check-contracts.js                  → check; exit 1 if new gaps
 *   node dist/cli/check-contracts.js --update-baseline → snapshot current gaps as accepted
 *
 * Project root: $PROJECT_ROOT, else walk up from cwd to the nearest tsconfig/package.json.
 *
 * Failure policy: FAIL OPEN. If the gate itself crashes, the push is ALLOWED
 * (exit 0) with a loud warning — a buggy gate must never wedge every push for a
 * solo dev. Flip ENFORCE_STRICT=1 to fail closed instead.
 */

import * as path from "path";
import * as fs from "fs";

import { MorphProject } from "../morph/project.js";
import { initDatabase } from "../db/schema.js";
import { DbQueries } from "../db/queries.js";
import { indexAllFiles } from "../morph/indexer.js";
import { checkAllContracts, type ContractGap } from "../analyzer/contract-checker.js";
import { isGateEnabled } from "../init/gates-config.js";

function findProjectRoot(): string {
  if (process.env.PROJECT_ROOT) return path.resolve(process.env.PROJECT_ROOT);
  let dir = process.cwd();
  while (dir !== path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, "tsconfig.json"))) return dir;
    if (fs.existsSync(path.join(dir, "package.json"))) return dir;
    dir = path.dirname(dir);
  }
  return process.cwd();
}

/** Stable identity of a gap, as the baseline file records it. */
function gapKey(g: ContractGap): string {
  return `${g.modelName}::${g.fieldName}::${g.gapDetails}`;
}

/** The layers a gap's text names: "Missing from: validation, GET response; uncertain: …" → both. */
function missingLayers(details: string): string[] {
  const m = details.match(/^Missing from: ([^;]*)/);
  return m ? m[1].split(",").map((s) => s.trim()).filter(Boolean) : [];
}

/**
 * What the baseline accepts for each model::field: the layers it was already
 * missing from. Compared per layer, not by the gap's whole text: a gap that
 * gets SMALLER (a layer fixed, or a type the indexer now links) used to read as
 * a brand-new gap and block the push. Only a layer missing now that wasn't
 * missing then is new. Reads the existing full-text keys, so baselines written
 * before this keep working.
 */
function acceptedLayers(keys: Iterable<string>): Map<string, Set<string>> {
  const accepted = new Map<string, Set<string>>();
  for (const key of keys) {
    const first = key.indexOf("::");
    const second = first < 0 ? -1 : key.indexOf("::", first + 2);
    if (second < 0) continue;
    const field = key.slice(0, second);
    if (!accepted.has(field)) accepted.set(field, new Set());
    for (const layer of missingLayers(key.slice(second + 2))) accepted.get(field)!.add(layer);
  }
  return accepted;
}

/** The layers this gap is missing from that the baseline never accepted. */
function newLayers(g: ContractGap, accepted: Map<string, Set<string>>): string[] {
  const known = accepted.get(`${g.modelName}::${g.fieldName}`);
  return missingLayers(g.gapDetails).filter((layer) => !known?.has(layer));
}

function rmrf(p: string): void {
  try { fs.rmSync(p, { recursive: true, force: true }); } catch { /* ignore */ }
}

async function computeCurrentGaps(projectRoot: string): Promise<ContractGap[]> {
  // Isolated throwaway index dir — keeps the live MCP data.db untouched.
  const tmpDir = path.join(projectRoot, ".fullstack-guard", "precheck");
  rmrf(tmpDir);

  process.stderr.write("[fullstack-guard] Checking data contracts (re-indexing project, ~45s)…\n");

  const db = initDatabase({ projectRoot, dataDir: tmpDir });
  try {
    const queries = new DbQueries(db);
    const morph = new MorphProject(projectRoot);

    // Bulk-add source files in ONE fast-glob pass (no chokidar, no per-file
    // O(n^2) dedup). tsserver isn't needed — the contract check only reads the
    // ts-morph structural index. Globs need forward slashes on Windows.
    const root = projectRoot.replace(/\\/g, "/");
    morph.getRawProject().addSourceFilesAtPaths([
      `${root}/**/*.{ts,tsx,js,jsx,mts,cts}`,
      `!${root}/**/node_modules/**`,
      `!${root}/**/.next/**`,
      `!${root}/**/dist/**`,
      `!${root}/**/build/**`,
      `!${root}/**/out/**`,
      `!${root}/**/coverage/**`,
      `!${root}/**/.fullstack-guard/**`,
      `!${root}/**/*.test.*`,
      `!${root}/**/*.spec.*`,
      `!${root}/**/*.stories.*`,
    ]);

    indexAllFiles(morph, queries, projectRoot);
    return checkAllContracts(queries);
  } finally {
    try { db.close(); } catch { /* ignore */ }
    rmrf(tmpDir);
  }
}

async function main() {
  const projectRoot = findProjectRoot();
  const updateBaseline = process.argv.includes("--update-baseline");
  const baselinePath = path.join(projectRoot, ".fullstack-guard", "contract-baseline.json");

  // Kill switch — gate is bypassable (see gates-config.ts). --update-baseline
  // still works while disabled, so you can prep the baseline before re-enabling.
  if (!updateBaseline && !isGateEnabled("prePushGate", projectRoot)) {
    console.error("[fullstack-guard] Contract gate disabled (kill switch) — push allowed without checking.");
    process.exit(0);
  }

  const current = await computeCurrentGaps(projectRoot);

  // ─── --update-baseline: accept current gaps as the new baseline ───
  if (updateBaseline) {
    const keys = current.map(gapKey).sort();
    fs.mkdirSync(path.dirname(baselinePath), { recursive: true });
    fs.writeFileSync(
      baselinePath,
      JSON.stringify({ count: keys.length, gaps: keys }, null, 2) + "\n"
    );
    console.log(
      `[fullstack-guard] Baseline updated — ${keys.length} accepted contract gaps recorded at ` +
      `${path.relative(projectRoot, baselinePath)}.\n` +
      `Commit this file. From now on, only NEWLY introduced gaps block a push.`
    );
    process.exit(0);
  }

  // ─── First run: no baseline yet → adopt current as baseline, allow push ───
  if (!fs.existsSync(baselinePath)) {
    console.error(
      `[fullstack-guard] No contract baseline found (${current.length} existing gaps).\n` +
      `  Push ALLOWED this time. To activate the gate, record the baseline:\n` +
      `    node "${path.join(import.meta.dirname ?? __dirname, "check-contracts.js")}" --update-baseline\n` +
      `  After that, only newly introduced gaps will block a push.`
    );
    process.exit(0);
  }

  let baselineKeys = new Set<string>();
  try {
    const parsed = JSON.parse(fs.readFileSync(baselinePath, "utf-8"));
    baselineKeys = new Set<string>(parsed.gaps || []);
  } catch {
    console.error(`[fullstack-guard] Baseline unreadable — failing open, push allowed.`);
    process.exit(0);
  }

  const accepted = acceptedLayers(baselineKeys);
  const newGaps = current
    .map((g) => ({ ...g, gapDetails: `Missing from: ${newLayers(g, accepted).join(", ")}` }))
    .filter((g) => g.gapDetails !== "Missing from: ");

  if (newGaps.length === 0) {
    console.log(
      `[fullstack-guard] ✓ Contract gate passed — no new gaps ` +
      `(${current.length} current, ${baselineKeys.size} accepted in baseline).`
    );
    process.exit(0);
  }

  // ─── Block: new gaps introduced ───
  console.error(`\n[fullstack-guard] ✗ PUSH BLOCKED — ${newGaps.length} NEW contract gap(s) introduced:\n`);
  const byModel = new Map<string, ContractGap[]>();
  for (const g of newGaps) {
    if (!byModel.has(g.modelName)) byModel.set(g.modelName, []);
    byModel.get(g.modelName)!.push(g);
  }
  for (const [model, gaps] of byModel) {
    console.error(`  ${model}:`);
    for (const g of gaps) console.error(`    ${g.fieldName} — ${g.gapDetails}`);
  }
  console.error(
    `\nA field now exists in one layer but is missing from another — this is exactly\n` +
    `how data silently breaks in production. Either fix the gaps, or if intentional,\n` +
    `accept them into the baseline:\n` +
    `    node "<fullstack-guard>/dist/cli/check-contracts.js" --update-baseline\n` +
    `Emergency bypass (discouraged): git push --no-verify\n` +
    `Turn the gate off entirely: FSG_GATES_OFF=1 or FSG_PRE_PUSH_OFF=1, ` +
    `or .fullstack-guard/gates.json {"prePushGate": false}.\n`
  );
  process.exit(1);
}

main().catch((err) => {
  const strict = process.env.ENFORCE_STRICT === "1";
  console.error(
    `[fullstack-guard] contract gate errored${strict ? " (STRICT: blocking push)" : " (failing open: push allowed)"}: ` +
    `${err?.message ?? err}`
  );
  process.exit(strict ? 1 : 0);
});

/**
 * init/setup.ts
 *
 * Sets up fullstack-guard in a project:
 * 1. Detects the stack
 * 2. Creates .fullstack-guard/ directory
 * 3. Adds to .mcp.json
 * 4. Appends rules to CLAUDE.md
 * 5. Optionally sets up Claude Code hooks
 */

import * as fs from "fs";
import * as path from "path";
import { detectStack, formatStack, type DetectedStack } from "./detect-stack.js";

export interface InitOptions {
  projectRoot: string;
  skipMcp?: boolean;
  skipClaude?: boolean;
  skipHooks?: boolean;
}

export function runInit(options: InitOptions): void {
  const { projectRoot } = options;

  console.log("fullstack-guard init\n");

  // ─── Step 1: Detect stack ────────────────────────────────────
  const stack = detectStack(projectRoot);
  console.log("Detected stack:");
  console.log(`  ${formatStack(stack)}\n`);

  // ─── Step 2: Create .fullstack-guard/ ────────────────────────
  const dataDir = path.join(projectRoot, ".fullstack-guard");
  if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true });
    console.log("Created .fullstack-guard/ directory");
  } else {
    console.log(".fullstack-guard/ already exists");
  }

  // Add to .gitignore
  addToGitignore(projectRoot);

  // ─── Step 3: Configure .mcp.json ────────────────────────────
  if (!options.skipMcp) {
    configureMcpJson(projectRoot);
  }

  // ─── Step 4: Append to CLAUDE.md ─────────────────────────────
  if (!options.skipClaude) {
    appendClaudeRules(projectRoot, stack);
  }

  // ─── Step 5: Set up Claude Code hooks ────────────────────────
  if (!options.skipHooks) {
    setupHooks(projectRoot);
  }

  console.log("\nDone! fullstack-guard is ready.");
  console.log("Start Claude Code in this project and the 23 tools will be available.");
}

// ─── .mcp.json ─────────────────────────────────────────────────────

function configureMcpJson(projectRoot: string): void {
  const mcpPath = path.join(projectRoot, ".mcp.json");

  let config: any = { mcpServers: {} };
  if (fs.existsSync(mcpPath)) {
    try {
      config = JSON.parse(fs.readFileSync(mcpPath, "utf-8"));
      if (!config.mcpServers) config.mcpServers = {};
    } catch {
      // Invalid JSON, overwrite
    }
  }

  if (config.mcpServers["fullstack-guard"]) {
    console.log(".mcp.json already has fullstack-guard configured");
    return;
  }

  config.mcpServers["fullstack-guard"] = {
    command: "npx",
    args: ["fullstack-guard"],
    env: {
      PROJECT_ROOT: projectRoot,
    },
  };

  fs.writeFileSync(mcpPath, JSON.stringify(config, null, 2) + "\n");
  console.log("Added fullstack-guard to .mcp.json");
}

// ─── CLAUDE.md ─────────────────────────────────────────────────────

function appendClaudeRules(projectRoot: string, stack: DetectedStack): void {
  const claudePath = path.join(projectRoot, "CLAUDE.md");
  const marker = "## Fullstack Guard";

  // Check if already added
  if (fs.existsSync(claudePath)) {
    const existing = fs.readFileSync(claudePath, "utf-8");
    if (existing.includes(marker)) {
      console.log("CLAUDE.md already has fullstack-guard rules");
      return;
    }
  }

  const rules = generateClaudeRules(stack);

  if (fs.existsSync(claudePath)) {
    fs.appendFileSync(claudePath, "\n\n" + rules);
  } else {
    fs.writeFileSync(claudePath, rules + "\n");
  }

  console.log("Added fullstack-guard rules to CLAUDE.md");
}

function generateClaudeRules(stack: DetectedStack): string {
  const stackDesc = [
    stack.database.length > 0 ? `${stack.database.join("/")} for database` : null,
    stack.backend.length > 0 ? `${stack.backend.join("/")} for backend` : null,
    stack.frontend.length > 0 ? `${stack.frontend.join("/")} for frontend` : null,
    stack.validation.length > 0 ? `${stack.validation.join("/")} for validation` : null,
  ].filter(Boolean).join(", ");

  return `## Fullstack Guard

This project uses fullstack-guard MCP for codebase intelligence.
Stack: ${stackDesc || "TypeScript project"}.

### Decision rule (the core)

Are you looking for a *named symbol* in this codebase (model, route, component, type, validation, field)?
  → Use the fullstack-guard MCP tool. Do NOT grep or read files first.

Are you looking for arbitrary text (string literals, error messages, config values, CSS, comments)?
  → Grep is fine.

### Hooks already running for you

Two hooks fire automatically — you don't need to call them:

  * On every prompt mentioning data/contract terms or a known entity name,
    project context is auto-injected. Use it; don't fetch it yourself.
  * After every Edit / Write of an indexed file, the dependent routes,
    types, components, and existing gaps are surfaced. Read that output
    before moving on.

### When to call tools yourself

  * \`describe_model\` — when you need full detail on one model
  * \`get_field_lifecycle\` — when tracing one field through every layer
  * \`check_contracts\` — after a schema edit, to confirm no new gaps
  * \`impact_of_change\` — after a schema edit, to plan downstream work
  * \`verify_implementation\` — when reviewing a component for hollow-shell issues
  * \`verify_integrity\` — when you suspect the DB has drifted from disk
  * \`get_session_state\` — at the start of a continuation, or after compaction

### Hard rules

  * Do NOT grep for a model / component / route / type / validation name. Use \`describe_model\` or \`find_symbol_references\`.
  * Do NOT read a schema file just to see its fields. The model row already has them.
  * Do NOT skip the auto-injected context. If the prompt-hook gave you models/routes, they ARE the relevant ones.
  * Trust the hook output, but if it says "DRIFTED" or "extraction warnings", call \`verify_integrity\` before relying on the DB for high-stakes decisions.

### Available tools
- \`get_project_context\` — compact summary of relevant models, routes, types, components, and gaps (~300 tokens)
- \`describe_model\` — deep dive into one model across all layers
- \`check_contracts\` — gap analysis across all models
- \`get_field_lifecycle\` — trace one field through every layer
- \`impact_of_change\` — what needs updating after a schema change
- \`verify_implementation\` — check if a component is properly wired up
- \`get_session_state\` — recover context after compaction`;
}

// ─── Hooks ─────────────────────────────────────────────────────────

function setupHooks(projectRoot: string): void {
  const claudeDir = path.join(projectRoot, ".claude");
  if (!fs.existsSync(claudeDir)) {
    fs.mkdirSync(claudeDir, { recursive: true });
  }

  const settingsPath = path.join(claudeDir, "settings.json");

  let settings: any = {};
  if (fs.existsSync(settingsPath)) {
    try {
      settings = JSON.parse(fs.readFileSync(settingsPath, "utf-8"));
    } catch {
      // Invalid JSON — overwrite. We log this so the user notices.
      console.log("warn: existing .claude/settings.json was unparseable; replacing");
    }
  }

  if (!settings.hooks) settings.hooks = {};

  // Resolve hook script paths (compiled to dist/init/*.js when shipped via npm).
  // We fall back gracefully if the package isn't installed yet.
  // Quoting matters: on Windows projects whose path contains a space
  // ("C:\Users\Some User\..."), an unquoted command fails silently because
  // the shell splits on whitespace.
  const promptHookCmd = quotedNodeCmd(resolveHookPath(projectRoot, "prompt-hook.js"));
  const posteditHookCmd = quotedNodeCmd(resolveHookPath(projectRoot, "postedit-hook.js"));
  const compactHookCmd = quotedNodeCmd(resolveHookPath(projectRoot, "compact-hook.js"));

  // ── UserPromptSubmit: gated auto-inject of project context ────
  ensureHook(
    settings.hooks,
    "UserPromptSubmit",
    /prompt-hook\.js/,
    [{ hooks: [{ type: "command", command: promptHookCmd }] }],
    "UserPromptSubmit (gated context auto-inject)"
  );

  // ── PostToolUse: contract guard on Edit/Write/MultiEdit of indexed files ──
  // The matcher narrows it to tools that mutate files, so unrelated tool
  // calls (Bash, Read, Grep, MCP tools) don't pay the per-call cost.
  ensureHook(
    settings.hooks,
    "PostToolUse",
    /postedit-hook\.js/,
    [{
      matcher: "Edit|Write|MultiEdit",
      hooks: [{ type: "command", command: posteditHookCmd }],
    }],
    "PostToolUse Edit|Write|MultiEdit (contract guard)"
  );

  // ── PostCompact: remind Claude to recover task context ────────
  // Uses a real script (compact-hook.js) instead of a bare `echo` so the
  // output is identical on cmd.exe, PowerShell, and POSIX shells. cmd.exe's
  // echo prints the surrounding quotes, which we don't want.
  ensureHook(
    settings.hooks,
    "PostCompact",
    /compact-hook\.js/,
    [{ hooks: [{ type: "command", command: compactHookCmd }] }],
    "PostCompact (context recovery reminder)"
  );

  fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + "\n");
}

/**
 * Locate a compiled hook script. Prefers the installed npm package; falls
 * back to a stable path so the entry survives even if the user runs init
 * before the package is materialized in node_modules.
 */
function resolveHookPath(projectRoot: string, scriptName: string): string {
  const installed = path.join(projectRoot, "node_modules", "fullstack-guard", "dist", "init", scriptName);
  if (fs.existsSync(installed)) return installed;
  // Fall back to the canonical path; the user's package manager will
  // populate it on `npm install`.
  return `./node_modules/fullstack-guard/dist/init/${scriptName}`;
}

/**
 * Build a shell-safe `node <path>` invocation. Wraps the path in double
 * quotes so it survives Windows project directories with spaces
 * ("C:\Users\Some User\..."). Forward slashes are preferred even on
 * Windows because cmd.exe, PowerShell, and POSIX shells all accept them
 * for path arguments — this avoids JSON-escaping pain too.
 */
function quotedNodeCmd(scriptPath: string): string {
  const forward = scriptPath.replace(/\\/g, "/");
  return `node "${forward}"`;
}

/**
 * Idempotent hook registration. If an entry whose command matches `marker`
 * already exists, leave it alone. Otherwise append our entry.
 */
function ensureHook(
  hooksRoot: Record<string, any[]>,
  event: string,
  marker: RegExp,
  entries: any[],
  label: string,
): void {
  if (!Array.isArray(hooksRoot[event])) hooksRoot[event] = [];
  const arr = hooksRoot[event];

  const alreadyPresent = arr.some((group: any) =>
    Array.isArray(group?.hooks) && group.hooks.some((h: any) =>
      typeof h?.command === "string" && marker.test(h.command)
    )
  );

  if (alreadyPresent) {
    console.log(`${label}: already configured`);
    return;
  }

  arr.push(...entries);
  console.log(`Added hook: ${label}`);
}

// ─── .gitignore ────────────────────────────────────────────────────

function addToGitignore(projectRoot: string): void {
  const gitignorePath = path.join(projectRoot, ".gitignore");
  const entry = ".fullstack-guard/";

  if (fs.existsSync(gitignorePath)) {
    const content = fs.readFileSync(gitignorePath, "utf-8");
    if (content.includes(entry)) return;
    fs.appendFileSync(gitignorePath, `\n# fullstack-guard data\n${entry}\n`);
  } else {
    fs.writeFileSync(gitignorePath, `# fullstack-guard data\n${entry}\n`);
  }
  console.log("Added .fullstack-guard/ to .gitignore");
}

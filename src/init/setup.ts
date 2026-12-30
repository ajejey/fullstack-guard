/**
 * init/setup.ts
 *
 * `fullstack-guard init`: sets the server up in one project. It adds
 *   1. the server to .mcp.json
 *   2. three hooks to .claude/settings.json (when the package is installed here)
 *   3. a short section to CLAUDE.md or AGENTS.md
 *   4. the index folder to .gitignore
 *
 * What it writes is meant to be committed, so nothing in it is an absolute
 * path. It adds and never rewrites: a file it can't read is left alone, with a
 * message, and running it twice changes nothing.
 */

import * as fs from "fs";
import * as path from "path";
import { describeSupport, detectStack } from "./detect-stack.js";

export interface InitOptions {
  projectRoot: string;
}

/** What `npx` fetches when the package isn't installed in the project. */
const PACKAGE_SPEC = "github:ajejey/fullstack-guard";
const NAME = "fullstack-guard";

const say = (text: string) => console.log(text);

export function runInit({ projectRoot }: InitOptions): void {
  say("Setting up fullstack-guard\n");
  for (const line of describeSupport(detectStack(projectRoot))) say(`  ${line}`);
  say("");

  const installed = installedAt(projectRoot);
  addServer(projectRoot, installed);
  if (installed) addHooks(projectRoot, installed);
  else {
    say("-  .claude/settings.json: hooks left out, because fullstack-guard isn't installed in this project.");
    say(`     To have them: npm install -D ${PACKAGE_SPEC} && npx fullstack-guard init`);
  }
  addRules(projectRoot);
  ignoreIndex(projectRoot);

  say("\nRestart your AI tool in this project. The first start reads the whole project once; after that only what changed.");
}

/** Where the package sits in node_modules, here or in a parent (monorepos), relative to the project. */
function installedAt(projectRoot: string): string | undefined {
  for (let dir = projectRoot; ; dir = path.dirname(dir)) {
    const candidate = path.join(dir, "node_modules", NAME, "dist", "server.js");
    if (fs.existsSync(candidate)) return path.relative(projectRoot, path.join(dir, "node_modules", NAME)).split(path.sep).join("/");
    if (dir === path.dirname(dir)) return undefined;
  }
}

/** The file as JSON; {} when there is none; undefined, with a message, when it can't be read as JSON. */
function readJson(file: string, label: string): Record<string, any> | undefined {
  if (!fs.existsSync(file)) return {};
  try {
    const text = fs.readFileSync(file, "utf-8").replace(/^\uFEFF/, "");
    const parsed = text.trim() ? JSON.parse(text) : {};
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
  } catch { /* said below */ }
  say(`!  ${label}: isn't plain JSON (comments count), so it was left as it is. Add fullstack-guard by hand: see the README.`);
  return undefined;
}

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + "\n");
}

// ─── .mcp.json ─────────────────────────────────────────────────────

function addServer(projectRoot: string, installed: string | undefined): void {
  const file = path.join(projectRoot, ".mcp.json");
  const config = readJson(file, ".mcp.json");
  if (!config) return;
  config.mcpServers ??= {};
  if (config.mcpServers[NAME]) { say("=  .mcp.json: already there"); return; }
  config.mcpServers[NAME] = installed
    ? { command: "node", args: [`\${CLAUDE_PROJECT_DIR:-.}/${installed}/dist/server.js`] }
    : { command: "npx", args: ["-y", PACKAGE_SPEC] };
  writeJson(file, config);
  say("+  .mcp.json: added the server");
}

// ─── Hooks ─────────────────────────────────────────────────────────

function addHooks(projectRoot: string, installed: string): void {
  const file = path.join(projectRoot, ".claude", "settings.json");
  const settings = readJson(file, ".claude/settings.json");
  if (!settings) return;
  settings.hooks ??= {};
  const run = (script: string) => ({ type: "command", command: `node "\${CLAUDE_PROJECT_DIR}/${installed}/dist/init/${script}"` });
  const wanted: Array<{ event: string; script: string; matcher?: string }> = [
    // The models, routes and components a prompt names.
    { event: "UserPromptSubmit", script: "prompt-hook.js" },
    // What depends on a schema or a route, right after it was edited.
    { event: "PostToolUse", script: "postedit-hook.js", matcher: "Edit|Write|MultiEdit" },
    // A reminder after the conversation was compacted. (PostCompact output never reaches the model.)
    { event: "SessionStart", script: "compact-hook.js", matcher: "compact" },
  ];
  let added = 0;
  for (const { event, script, matcher } of wanted) {
    const groups: any[] = Array.isArray(settings.hooks[event]) ? settings.hooks[event] : (settings.hooks[event] = []);
    if (groups.some((g) => g?.hooks?.some?.((h: any) => JSON.stringify(h ?? "").includes(script)))) continue;
    groups.push({ ...(matcher ? { matcher } : {}), hooks: [run(script)] });
    added++;
  }
  if (added === 0) { say("=  .claude/settings.json: hooks already there"); return; }
  writeJson(file, settings);
  say(`+  .claude/settings.json: added ${added} hook${added === 1 ? "" : "s"}`);
}

// ─── CLAUDE.md / AGENTS.md ─────────────────────────────────────────

const RULES = `## Fullstack Guard

The fullstack-guard MCP server knows how this codebase connects: component → request → API route → function → database model, and back.

- **\`explore\` first** for how something works, who uses something, or what a change would affect. Ask it a question, or name a function, route, component, file or \`Model.field\`. One answer has the source, the path through the layers and what depends on it.
- **\`describe_model\`** for a model's fields and where each one is used.
- **After changing a schema:** \`impact_of_change\` for what to update, then \`check_contracts\` for fields a layer is missing.
- **After the conversation was compacted:** \`get_session_state\`.
- **grep is still right** for text, copied logic, and anything these answers don't cover. Links marked "(inferred)" were worked out from names: check them.
`;

function addRules(projectRoot: string): void {
  const at = (name: string) => path.join(projectRoot, name);
  const targets = ["CLAUDE.md", "AGENTS.md"].filter((name) => fs.existsSync(at(name)));
  for (const name of targets.length > 0 ? targets : ["CLAUDE.md"]) {
    const before = fs.existsSync(at(name)) ? fs.readFileSync(at(name), "utf-8") : "";
    if (/^#+ Fullstack Guard/mi.test(before)) { say(`=  ${name}: already there`); continue; }
    // A CLAUDE.md that only imports AGENTS.md gets the section from there.
    if (name === "CLAUDE.md" && targets.includes("AGENTS.md") && /@AGENTS\.md/.test(before)) continue;
    fs.writeFileSync(at(name), before ? before.replace(/\s*$/, "\n\n") + RULES : RULES);
    say(`+  ${name}: added a short section on when to use it`);
  }
}

// ─── .gitignore ────────────────────────────────────────────────────

function ignoreIndex(projectRoot: string): void {
  const file = path.join(projectRoot, ".gitignore");
  const before = fs.existsSync(file) ? fs.readFileSync(file, "utf-8") : "";
  if (/^\/?\.fullstack-guard\/?\s*$/m.test(before)) { say("=  .gitignore: already there"); return; }
  fs.writeFileSync(file, `${before ? before.replace(/\s*$/, "\n\n") : ""}# fullstack-guard's index of this project\n.fullstack-guard/\n`);
  say("+  .gitignore: added .fullstack-guard/");
}

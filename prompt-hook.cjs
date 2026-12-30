/**
 * prompt-hook.cjs
 *
 * Standalone CommonJS script that runs on every user prompt (UserPromptSubmit hook).
 * Reads from SQLite and outputs a short context nudge.
 * CommonJS so it works with plain `node prompt-hook.cjs` on all platforms.
 */

const path = require("path");
const fs = require("fs");

function main() {
  // Find the .fullstack-guard directory
  let dir = process.cwd();
  let dbPath = "";

  while (dir !== path.dirname(dir)) {
    const candidate = path.join(dir, ".fullstack-guard", "data.db");
    if (fs.existsSync(candidate)) {
      dbPath = candidate;
      break;
    }
    dir = path.dirname(dir);
  }

  if (!dbPath) {
    process.exit(0);
  }

  let Database;
  try {
    // Try to find better-sqlite3 from the fullstack-guard installation
    Database = require("better-sqlite3");
  } catch {
    // better-sqlite3 not available — try relative to the db path
    try {
      const fgRoot = path.dirname(path.dirname(dbPath));
      Database = require(path.join(fgRoot, "node_modules", "better-sqlite3"));
    } catch {
      process.exit(0);
    }
  }

  try {
    const db = new Database(dbPath, { readonly: true });

    const models = db.prepare("SELECT COUNT(*) as c FROM models").get().c;
    const routes = db.prepare("SELECT COUNT(*) as c FROM routes").get().c;
    const components = db.prepare("SELECT COUNT(*) as c FROM components").get().c;
    const gaps = db.prepare("SELECT COUNT(*) as c FROM contract_status WHERE has_gap = 1").get().c;

    const session = db.prepare(
      "SELECT task_description FROM sessions WHERE status = 'active' ORDER BY last_activity DESC LIMIT 1"
    ).get();

    const recentChanges = db.prepare(
      "SELECT COUNT(*) as c FROM change_log"
    ).get().c;

    db.close();

    if (models === 0 && routes === 0) {
      process.exit(0);
    }

    const parts = [];
    parts.push(`[fullstack-guard] Indexed: ${models} models, ${routes} routes, ${components} components.`);

    if (gaps > 0) {
      parts.push(`${gaps} contract gaps.`);
    }

    if (session && session.task_description) {
      parts.push(`Task: "${session.task_description}".`);
    }

    if (recentChanges > 0) {
      parts.push(`${recentChanges} changes logged.`);
    }

    parts.push("Call get_project_context or check_contracts INSTEAD of reading files manually.");

    console.log(parts.join(" "));
  } catch {
    process.exit(0);
  }
}

main();

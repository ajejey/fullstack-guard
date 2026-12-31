/**
 * utils/source-dirs.ts
 *
 * Which folders hold a project's own source. The file watcher, the text scan
 * and the code graph each used to keep their own list, and each list missed
 * something different (`contexts/` was scanned for text but never indexed).
 */

import * as fs from "fs";
import * as path from "path";

/** Top-level folders that hold source in the usual project layouts, monorepos included. */
const SOURCE_DIRS = [
  "src", "app", "pages", "lib", "libs", "components", "contexts", "context", "providers",
  "hooks", "utils", "helpers", "types", "models", "schemas", "db", "database",
  "routes", "api", "server", "backend", "client", "frontend", "web", "prisma",
  "controllers", "services", "middleware", "middlewares", "actions", "store", "stores",
  "features", "modules", "core", "common", "shared", "config",
  "packages", "apps",
];

/** Top-level folders that hold only tests: read for "which tests mention this", never as source. */
const TEST_DIRS = ["test", "tests", "__tests__", "e2e", "spec", "cypress", "playwright"];

export const SKIP_DIRS = new Set([
  "node_modules", "dist", "build", "out", "coverage", "vendor",
  "storybook-static", "playwright-report", "test-results", "__generated__", "generated",
]);

/** Skipped only beside a package.json: `public/` holds served files there, but `app/api/public/` is source. */
export const ASSET_DIRS = new Set(["public", "static", "assets"]);

export const SOURCE_EXT = /\.(ts|tsx|js|jsx|mts|cts|mjs|cjs)$/;
const INDEX_EXT = /\.(ts|tsx|js|jsx|mts|cts|mjs|cjs|prisma)$/;
/** `tests/` counts at the top of a project or package only: `app/api/push/test/route.ts` is a real route. */
export const TEST_FILE = /\.(test|spec)\.[cm]?[jt]sx?$|(^|\/)(__tests__|__mocks__|e2e)\/|^((packages|apps)\/[^/]+\/)?(src\/)?tests?\//;
export const STORY_FILE = /\.(stories|story)\.[cm]?[jt]sx?$/;

/** The project's source folders that exist, as absolute paths; the root itself when none match. */
export function sourceDirs(projectRoot: string): string[] {
  const found = SOURCE_DIRS
    .map((d) => path.join(projectRoot, d))
    .filter((p) => {
      try { return fs.statSync(p).isDirectory(); } catch { return false; }
    });
  // A Prisma folder alone must not remove the previous root-walk fallback.
  return found.some((dir) => path.basename(dir) !== "prisma") ? found : [projectRoot];
}

/**
 * Source files that sit directly in the project root (`server.js`, `proxy.ts`,
 * `middleware.ts`): the entry point of many Express apps. Tool configs are left out.
 */
export function rootSourceFiles(projectRoot: string): string[] {
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(projectRoot, { withFileTypes: true }); } catch { return []; }
  return entries
    .filter((e) => e.isFile() && INDEX_EXT.test(e.name) && !e.name.startsWith(".") && !/\.config\.|\.setup\.|\.d\.ts$|^next-env/.test(e.name))
    .map((e) => path.join(projectRoot, e.name));
}

const MAX_FILE_BYTES = 1_000_000; // generated bundles, not source

export interface SourceFileInfo {
  /** Relative to the project, with forward slashes. */
  rel: string;
  abs: string;
  mtimeMs: number;
  size: number;
}

/** Source by its path alone: not a test, a story or a type declaration file. */
export function isSourcePath(rel: string): boolean {
  return INDEX_EXT.test(rel) && !rel.endsWith(".d.ts") && !TEST_FILE.test(rel) && !STORY_FILE.test(rel);
}

/** Whether a folder is one the walk never enters. `beside` says if a package.json sits next to it. */
export function isSkippedDir(name: string, beside: boolean): boolean {
  return name.startsWith(".") || SKIP_DIRS.has(name) || (beside && ASSET_DIRS.has(name));
}

/** Every source file of the project, and its test files' paths. Reads folders and sizes, not contents. */
export function walkSource(projectRoot: string): { files: SourceFileInfo[]; tests: string[] } {
  const found = new Set<string>(rootSourceFiles(projectRoot));
  const walk = (dir: string, depth: number) => {
    if (depth > 14) return;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    const beside = entries.some((e) => e.name === "package.json");
    for (const e of entries) {
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) { if (!isSkippedDir(e.name, beside)) walk(abs, depth + 1); }
      else if (e.isFile() && !e.name.startsWith(".") && INDEX_EXT.test(e.name)) found.add(abs);
    }
  };
  for (const d of sourceDirs(projectRoot)) walk(d, 0);
  const source = new Set(found);
  for (const d of TEST_DIRS) walk(path.join(projectRoot, d), 0);

  const files: SourceFileInfo[] = [];
  const tests: string[] = [];
  for (const abs of found) {
    const rel = path.relative(projectRoot, abs).split(path.sep).join("/");
    if (TEST_FILE.test(rel) || !source.has(abs)) {
      if (SOURCE_EXT.test(rel)) tests.push(abs);
      continue;
    }
    if (!isSourcePath(rel)) continue;
    let stat: fs.Stats;
    try { stat = fs.statSync(abs); } catch { continue; }
    if (stat.size <= MAX_FILE_BYTES) files.push({ rel, abs, mtimeMs: stat.mtimeMs, size: stat.size });
  }
  return { files, tests };
}

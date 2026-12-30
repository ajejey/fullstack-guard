/**
 * analyzer/code-refs.ts
 *
 * A plain text scan of the project's source for a field, to complement the
 * structural index.
 *
 * The index only records a field as "used" when the React-component extractor
 * saw it on a recognised model variable. Reads inside hooks, lib functions,
 * server helpers and loop variables (`order.items.forEach(item => item.variantId)`)
 * never register, so get_field_lifecycle reported OrderItem.variantId as "not
 * referenced in any component" while ten files read it, and impact_of_change
 * missed the field-by-field serializer that drops any field it doesn't list.
 * These scans are honest about being textual and say so in their output.
 */

import * as fs from "fs";
import * as path from "path";

const SOURCE_DIRS = ["app", "lib", "src", "components", "contexts", "hooks", "pages", "server", "utils"];
const SKIP_DIRS = new Set(["node_modules", ".next", "dist", "build", "out", "coverage", "__tests__", "__mocks__"]);
const SOURCE_EXT = /\.(ts|tsx|js|jsx|mts|cts)$/;

/** Field names too common for a text scan to mean anything. */
const TOO_COMMON = new Set(["id", "_id", "name", "type", "status", "value", "data", "title", "label", "key", "url", "date", "price", "quantity", "notes", "description"]);

interface SourceFile {
  rel: string;
  text: string;
}

let cache: { root: string; at: number; files: SourceFile[] } | null = null;

/** Every source file under the usual source dirs, cached for a few seconds. */
export function projectSources(projectRoot: string): SourceFile[] {
  if (cache && cache.root === projectRoot && Date.now() - cache.at < 5000) return cache.files;
  const files: SourceFile[] = [];
  const walk = (dir: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name.startsWith(".")) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) walk(full);
      } else if (SOURCE_EXT.test(e.name) && !/\.(test|spec|stories)\./.test(e.name)) {
        try {
          const stat = fs.statSync(full);
          if (stat.size > 1_000_000) continue; // generated bundles, not source
          files.push({ rel: path.relative(projectRoot, full).split(path.sep).join("/"), text: fs.readFileSync(full, "utf-8") });
        } catch {
          // unreadable: skip
        }
      }
    }
  };
  for (const d of SOURCE_DIRS) {
    const full = path.join(projectRoot, d);
    if (fs.existsSync(full)) walk(full);
  }
  cache = { root: projectRoot, at: Date.now(), files };
  return files;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export interface FieldRef {
  file: string;
  lines: number[];
}

export function isTooCommonToScan(field: string): boolean {
  return TOO_COMMON.has(field) || field.length < 4;
}

/**
 * Files that read or write `field` as a property (`x.field`, `x?.field`) or an
 * object key (`field: …`), most references first. Excludes `skipFiles`.
 */
export function findFieldReferences(projectRoot: string, field: string, skipFiles: string[] = []): FieldRef[] {
  const re = new RegExp(`(?:\\?\\.|\\.)${escapeRe(field)}\\b|(?:^|[\\s{,(])${escapeRe(field)}\\??\\s*:`);
  const skip = new Set(skipFiles);
  const out: FieldRef[] = [];
  for (const f of projectSources(projectRoot)) {
    if (skip.has(f.rel) || !f.text.includes(field)) continue;
    const lines: number[] = [];
    f.text.split("\n").forEach((line, i) => {
      if (re.test(line)) lines.push(i + 1);
    });
    if (lines.length > 0) out.push({ file: f.rel, lines });
  }
  return out.sort((a, b) => b.lines.length - a.lines.length);
}

export interface FieldListFile {
  file: string;
  /** How many of the model's fields the file copies one by one (`f: o.f`). */
  copied: number;
  /** How many it names as quoted strings (allow/deny lists). */
  named: number;
}

/**
 * Files that handle a model's fields one at a time: serializers that copy
 * `orderNumber: o.orderNumber, …` and allow/deny lists of field names. A new
 * field that isn't added to these is silently dropped (or not protected), and
 * nothing in the structural index points at them.
 */
export function findFieldListFiles(
  projectRoot: string,
  fields: string[],
  skipFiles: string[] = [],
  /** A sub-document has few fields, so a copier of one lists fewer: lower these for it. */
  min: { copied: number; named: number } = { copied: 5, named: 4 }
): FieldListFile[] {
  const names = fields.filter((f) => f && !f.startsWith("_") && f.length >= 3);
  if (names.length < Math.min(4, min.copied)) return [];
  const skip = new Set(skipFiles);
  const out: FieldListFile[] = [];
  for (const f of projectSources(projectRoot)) {
    if (skip.has(f.rel)) continue;
    let copied = 0;
    let named = 0;
    for (const n of names) {
      if (!f.text.includes(n)) continue;
      const e = escapeRe(n);
      if (new RegExp(`\\b${e}\\s*:\\s*[\\w$]+\\??\\.${e}\\b`).test(f.text)) copied++;
      if (new RegExp(`['"\`]${e}['"\`]`).test(f.text)) named++;
    }
    if (copied >= min.copied || named >= min.named) out.push({ file: f.rel, copied, named });
  }
  return out.sort((a, b) => b.copied + b.named - (a.copied + a.named));
}

/** "lib/x.ts (lines 12, 40, 88 +3)" */
export function formatRef(ref: FieldRef): string {
  const shown = ref.lines.slice(0, 3).join(", ");
  const more = ref.lines.length > 3 ? ` +${ref.lines.length - 3}` : "";
  return `${ref.file} (line${ref.lines.length > 1 ? "s" : ""} ${shown}${more})`;
}

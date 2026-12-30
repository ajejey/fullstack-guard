/**
 * engine/freshness.ts
 *
 * Which files changed since they were indexed. Compares dates and sizes first
 * and reads only the files where those differ, so opening a project whose
 * files haven't changed costs a folder walk and nothing more.
 */

import * as fs from "fs";
import type { DbQueries } from "../db/queries.js";
import { hashSource } from "../morph/hash.js";
import { walkSource } from "../utils/source-dirs.js";

export interface Freshness {
  total: number;
  /** To index: new, changed, failed last time, or described through a file that changed. */
  stale: string[];
}

/** Drops files that are gone from the index, and lists the ones to read again. */
export function findStale(projectRoot: string, queries: DbQueries): Freshness {
  const { files } = walkSource(projectRoot);
  const known = queries.getFileStamps();
  const stale = new Set<string>();
  for (const f of files) {
    const k = known.get(f.rel);
    if (!k || !k.ok) { stale.add(f.rel); continue; }
    if (k.mtimeMs === f.mtimeMs && k.size === f.size) continue;
    let hash = "";
    try { hash = hashSource(fs.readFileSync(f.abs)); } catch { continue; }
    if (hash === k.hash) queries.touchFileStamp(f.rel, f.mtimeMs, f.size);
    else stale.add(f.rel);
  }
  const live = new Set(files.map((f) => f.rel));
  const gone = queries.purgeFilesNotIn(live);
  const changed = new Set([...stale, ...gone]);
  for (const [rel, k] of known) if (live.has(rel) && k.deps.some((d) => changed.has(d))) stale.add(rel);
  return { total: files.length, stale: [...stale] };
}

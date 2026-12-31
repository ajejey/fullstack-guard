/**
 * engine/index-files.ts
 *
 * Reads source files into the index, a few at a time.
 *
 * All the files of a 1,900 file app in one ts-morph project take 2.3 GB; sixty
 * at a time takes a third of that and the same number of seconds. Runs in the
 * helper process (worker.ts), so even that is given back when it exits.
 */

import * as fs from "fs";
import * as path from "path";
import type { DbQueries } from "../db/queries.js";
import { hashSource, indexFile, indexPrismaFile } from "../morph/indexer.js";
import { MorphProject } from "../morph/project.js";
import { diffSnapshots, snapshotFile, type ChangeSummary } from "../watcher/change-log.js";

const BATCH = 60;

export interface IndexReport {
  /** Files read into the index. Files whose content was already indexed are not in it. */
  indexed: string[];
  /** What each one changed, for the change log. Only when asked for. */
  changes: Record<string, ChangeSummary>;
}

export async function indexFiles(
  projectRoot: string,
  queries: DbQueries,
  /** Relative to the project. */
  files: readonly string[],
  opts: { describe?: boolean; force?: boolean; onProgress?: (done: number, total: number) => void } = {}
): Promise<IndexReport> {
  const report: IndexReport = { indexed: [], changes: {} };
  const root = path.resolve(projectRoot);
  const morph = new MorphProject(root);
  for (let i = 0; i < files.length; i += BATCH) {
    for (const rel of files.slice(i, i + BATCH)) {
      const abs = path.join(root, rel);
      let bytes: Buffer, stat: fs.Stats;
      try { stat = fs.statSync(abs); bytes = fs.readFileSync(abs); } catch { continue; } // deleted meanwhile
      const hash = hashSource(bytes);
      // Another session's server may have got to it first.
      const known = queries.getFileIndex(rel);
      if (!opts.force && known?.contentHash === hash && known.status === "ok") {
        queries.touchFileStamp(rel, stat.mtimeMs, stat.size);
        continue;
      }
      try {
        const before = opts.describe ? snapshotFile(rel, queries) : undefined;
        const text = bytes.toString("utf-8").replace(/^\uFEFF/, "");
        const stamp = { hash, mtimeMs: stat.mtimeMs, size: stat.size };
        if (rel.endsWith(".prisma")) indexPrismaFile(text, rel, queries, stamp);
        else indexFile(morph.addSourceText(abs, text), queries, root, stamp);
        report.indexed.push(rel);
        if (before) report.changes[rel] = diffSnapshots(before, snapshotFile(rel, queries));
      } catch (err: any) {
        process.stderr.write(`fullstack-guard: could not index ${rel}: ${err?.message ?? err}\n`);
      }
    }
    morph.release();
    opts.onProgress?.(Math.min(files.length, i + BATCH), files.length);
    await new Promise((r) => setImmediate(r)); // a question can be answered between batches
  }
  return report;
}

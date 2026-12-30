/**
 * engine/index-keeper.ts
 *
 * Keeps the index in step with the files: a catch-up when the server starts,
 * then each change as it is saved.
 *
 * Several sessions can be open on one project, each with its own server. They
 * share one database, so only one of them reads a changed file; the others
 * wait for it and log what it found.
 */

import * as fs from "fs";
import type { DbQueries } from "../db/queries.js";
import { hashSource } from "../morph/hash.js";
import { diffSnapshots, snapshotFile, type ChangeSummary } from "../watcher/change-log.js";
import type { FileChangeEvent } from "../watcher/file-watcher.js";
import type { Engine } from "./client.js";
import { findStale } from "./freshness.js";

const CATCH_UP = "*";
const CLAIM_MS = 10 * 60_000;
const FILE_CLAIM_MS = 30_000;
const GATHER_MS = 250; // a checkout or a rename saves many files at once
const ASK_AGAIN_MS = 1_500;

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const alive = (pid: number) => {
  try { process.kill(pid, 0); return true; } catch (err: any) { return err?.code === "EPERM"; }
};

export class IndexKeeper {
  /** Resolves when the index matches the files for the first time. */
  readonly ready: Promise<void>;
  private becomeReady!: () => void;
  private progress: { done: number; total: number } | null = null;
  private waiting = new Map<string, FileChangeEvent>();
  private timer: NodeJS.Timeout | null = null;
  private working: Promise<void> = Promise.resolve();

  constructor(
    private readonly projectRoot: string,
    private readonly queries: DbQueries,
    private readonly engine: Engine,
    private readonly sessionId: string,
  ) {
    this.ready = new Promise((r) => { this.becomeReady = r; });
  }

  /** "Reading the project: 420 of 1,919 files", or null when there is nothing to wait for. */
  status(): string | null {
    return this.progress ? `Reading the project: ${this.progress.done} of ${this.progress.total} files so far.` : null;
  }

  async catchUp(): Promise<void> {
    const started = Date.now();
    try {
      let { total, stale } = findStale(this.projectRoot, this.queries);
      if (stale.length > 0) {
        this.progress = { done: 0, total: stale.length };
        // Another session's server is on it: wait, then see what is left.
        while (!this.queries.claim(CATCH_UP, CATCH_UP, CLAIM_MS, alive)) {
          await wait(ASK_AGAIN_MS);
          stale = findStale(this.projectRoot, this.queries).stale;
          this.progress = { done: 0, total: stale.length };
          if (stale.length === 0) break;
        }
        // Whoever had the turn may have finished between the list above and this turn.
        if (stale.length > 0) stale = findStale(this.projectRoot, this.queries).stale;
        if (stale.length > 0) await this.engine.index(stale, { onProgress: (done, all) => { this.progress = { done, total: all }; } });
      }
      process.stderr.write(`fullstack-guard: index ready, ${stale.length} of ${total} files read in ${Date.now() - started} ms\n`);
    } finally {
      this.queries.releaseClaim(CATCH_UP);
      this.progress = null;
      this.becomeReady();
    }
  }

  onChange(event: FileChangeEvent): void {
    this.waiting.set(event.relativePath, event);
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      const events = [...this.waiting.values()];
      this.waiting.clear();
      this.working = this.working.then(() => this.take(events)).catch((err) => {
        process.stderr.write(`fullstack-guard: could not index a change: ${err?.message ?? err}\n`);
      });
    }, GATHER_MS);
  }

  /** Everything handed over so far has been dealt with. */
  async settled(): Promise<void> {
    while (this.timer) await wait(50);
    await this.working;
  }

  private async take(events: FileChangeEvent[]): Promise<void> {
    await this.ready;
    const mine: FileChangeEvent[] = [];
    const others: FileChangeEvent[] = [];
    const follow = new Set<string>();
    for (const e of events) {
      const rel = e.relativePath;
      let bytes: Buffer | null = null;
      try { bytes = fs.readFileSync(e.filePath); } catch { /* gone */ }
      if (!bytes) {
        const before = snapshotFile(rel, this.queries);
        this.queries.getDependents(rel).forEach((d) => follow.add(d));
        this.queries.deleteFile(rel);
        this.log(e, "deleted", diffSnapshots(before, { models: [], routes: [], components: [], types: [], validations: [] }));
        continue;
      }
      const hash = hashSource(bytes);
      if (this.queries.getFileIndex(rel)?.contentHash === hash) others.push(e);
      else if (this.queries.claim(rel, hash, FILE_CLAIM_MS, alive)) mine.push(e);
      else others.push(e);
    }

    if (mine.length > 0) {
      const files = mine.map((e) => e.relativePath);
      const { indexed, changes } = await this.engine.index(files, { describe: true })
        .finally(() => files.forEach((f) => this.queries.releaseClaim(f)));
      for (const e of mine) this.log(e, e.type, changes[e.relativePath]);
      for (const f of indexed) this.queries.getDependents(f).forEach((d) => follow.add(d));
      files.forEach((f) => follow.delete(f));
    }
    if (follow.size > 0) await this.engine.index([...follow].map((f) => (this.queries.forgetFileStamp(f), f)));

    for (const e of others) {
      // Read by another session's server: give it a moment, then log what it found.
      if (!this.queries.getLatestChange(e.relativePath, 10_000)) await wait(ASK_AGAIN_MS);
      const seen = this.queries.getLatestChange(e.relativePath, 60_000);
      this.log(e, e.type, seen ? { entityType: seen.entityType ?? "", entityNames: seen.entityName ? [seen.entityName] : [], details: (seen.details?.changes as string[]) ?? [] } : undefined);
    }
    this.queries.updateSessionActivity(this.sessionId);
  }

  private log(e: FileChangeEvent, type: FileChangeEvent["type"], diff?: ChangeSummary): void {
    this.queries.logChange({
      sessionId: this.sessionId,
      filePath: e.relativePath,
      changeType: type,
      entityType: diff?.entityType || undefined,
      entityName: diff?.entityNames.join(", ") || undefined,
      details: diff?.details.length ? { changes: diff.details } : undefined,
    });
  }
}

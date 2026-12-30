/**
 * engine/client.ts
 *
 * The server's side of the helper process: starts it on the first request,
 * stops it when it has been idle for a while, and starts it with more memory
 * once if a very large project runs it out.
 */

import { fork, type ChildProcess } from "child_process";
import * as path from "path";
import { fileURLToPath } from "url";
import type { EngineMessage, EngineRequest } from "./worker.js";
import type { IndexReport } from "./index-files.js";

const WORKER = path.join(path.dirname(fileURLToPath(import.meta.url)), "worker.js");
const HEAPS_MB = [768, 4096];

/** How long the helper stays after its last job. FSG_HELPER_IDLE_SEC overrides it. */
const IDLE_MS = (() => {
  const raw = Number(process.env.FSG_HELPER_IDLE_SEC);
  return Number.isFinite(raw) && raw > 0 ? raw * 1000 : 120_000;
})();

interface Pending {
  req: EngineRequest;
  resolve: (value: any) => void;
  reject: (err: Error) => void;
  onProgress?: (done: number, total: number) => void;
  retried: boolean;
}

export class Engine {
  private child: ChildProcess | null = null;
  private pending = new Map<number, Pending>();
  private nextId = 1;
  private heap = 0;
  private idle: NodeJS.Timeout | null = null;

  constructor(private readonly projectRoot: string, private readonly dataDir?: string) {}

  index(files: string[], opts: { describe?: boolean; onProgress?: (done: number, total: number) => void } = {}): Promise<IndexReport> {
    return this.send({ op: "index", files, describe: opts.describe }, opts.onProgress);
  }

  explore(question: string, maxChars?: number): Promise<string> {
    return this.send({ op: "explore", question, maxChars });
  }

  /** Lines ready to print: every read and write of a model's field. */
  fieldReads(model: string, field: string, max?: number): Promise<string[]> {
    return this.send({ op: "fieldReads", model, field, max });
  }

  /** Declarations with this in their name, one per line. */
  findSymbol(query: string, max: number): Promise<string[]> {
    return this.send({ op: "findSymbol", query, max });
  }

  /** Every use of a top-level name; null when only the type checker can tell. */
  references(name: string): Promise<string | null> {
    return this.send({ op: "references", name });
  }

  map(folder?: string): Promise<string> {
    return this.send({ op: "map", folder });
  }

  isRunning(): boolean {
    return this.child !== null;
  }

  stop(): void {
    if (this.idle) clearTimeout(this.idle);
    this.idle = null;
    const child = this.child;
    this.child = null;
    child?.kill();
  }

  private send(req: EngineRequest, onProgress?: Pending["onProgress"]): Promise<any> {
    return new Promise((resolve, reject) => this.post({ req, resolve, reject, onProgress, retried: false }));
  }

  private post(job: Pending): void {
    if (this.idle) { clearTimeout(this.idle); this.idle = null; }
    const id = this.nextId++;
    this.pending.set(id, job);
    const child = this.running();
    this.hold(child, true);
    child.send({ id, req: job.req }, (err) => { if (err) this.settle(id, (p) => p.reject(err)); });
  }

  private running(): ChildProcess {
    if (this.child) return this.child;
    const child = fork(WORKER, [], {
      cwd: this.projectRoot,
      env: { ...process.env, PROJECT_ROOT: this.projectRoot, ...(this.dataDir ? { FSG_DATA_DIR: this.dataDir } : {}) },
      execArgv: [`--max-old-space-size=${HEAPS_MB[this.heap]}`],
      // stdout belongs to the MCP connection: nothing else may write to it.
      stdio: ["ignore", "ignore", "inherit", "ipc"],
      windowsHide: true,
    } as Parameters<typeof fork>[2]);
    this.child = child;
    child.on("message", (msg: EngineMessage) => {
      if ("progress" in msg) { this.pending.get(msg.id)?.onProgress?.(msg.progress.done, msg.progress.total); return; }
      this.settle(msg.id, (p) => (msg.ok ? p.resolve(msg.result) : p.reject(new Error(msg.error))));
    });
    child.on("error", (err) => this.gone(child, `could not start: ${err.message}`));
    child.on("exit", (code, signal) => this.gone(child, `stopped (${signal ?? `code ${code}`})`));
    return child;
  }

  /** An idle helper must not keep the server alive; one with work must. */
  private hold(child: ChildProcess, on: boolean): void {
    const channel = child.channel as { ref?: () => void; unref?: () => void } | null | undefined;
    if (on) { child.ref(); channel?.ref?.(); } else { child.unref(); channel?.unref?.(); }
  }

  private settle(id: number, use: (p: Pending) => void): void {
    const job = this.pending.get(id);
    if (!job) return;
    this.pending.delete(id);
    use(job);
    if (this.pending.size === 0 && this.child) {
      this.hold(this.child, false);
      this.idle = setTimeout(() => this.stop(), IDLE_MS);
      this.idle.unref();
    }
  }

  /** It died with work in hand: usually out of memory. Try each job once more, with room. */
  private gone(child: ChildProcess, why: string): void {
    if (this.child !== child) return;
    this.child = null;
    const jobs = [...this.pending.values()];
    this.pending.clear();
    if (jobs.length === 0) return;
    process.stderr.write(`fullstack-guard: the helper ${why}${this.heap === 0 ? "; trying again with more memory" : ""}\n`);
    this.heap = HEAPS_MB.length - 1;
    for (const job of jobs) {
      if (job.retried) job.reject(new Error(`the helper process ${why}`));
      else this.post({ ...job, retried: true });
    }
  }
}

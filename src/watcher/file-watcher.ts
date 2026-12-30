/**
 * watcher/file-watcher.ts
 *
 * Watches the project for file changes using chokidar.
 * On change, triggers re-extraction and logs to the change log.
 */

import { watch, type FSWatcher } from "chokidar";
import * as path from "path";
import * as fs from "fs";
import { normalizePath } from "../utils/paths.js";
import { isSkippedDir, isSourcePath, rootSourceFiles, sourceDirs } from "../utils/source-dirs.js";

export type FileChangeType = "created" | "modified" | "deleted";

export interface FileChangeEvent {
  type: FileChangeType;
  filePath: string;        // absolute path
  relativePath: string;    // relative to project root
}

export type FileChangeHandler = (event: FileChangeEvent) => void | Promise<void>;

export class FileWatcher {
  private watcher: FSWatcher | null = null;
  private projectRoot: string;
  private handlers: FileChangeHandler[] = [];

  constructor(projectRoot: string) {
    this.projectRoot = path.resolve(projectRoot);
  }

  onFileChange(handler: FileChangeHandler): void {
    this.handlers.push(handler);
  }

  /** Starts watching. What is already there is not reported: engine/freshness.ts compares that with the index. */
  start(): Promise<void> {
    const rel = (p: string) => normalizePath(path.relative(this.projectRoot, p));
    const ignored = (filePath: string, stats?: fs.Stats) => {
      if (stats?.isDirectory()) {
        if (path.resolve(filePath) === this.projectRoot) return false;
        return isSkippedDir(path.basename(filePath), fs.existsSync(path.join(path.dirname(filePath), "package.json")));
      }
      if (stats?.isFile()) return !isSourcePath(rel(filePath));
      return false; // unknown: let chokidar look
    };
    return new Promise((resolve) => {
      this.watcher = watch([...sourceDirs(this.projectRoot), ...rootSourceFiles(this.projectRoot)], {
        ignored,
        persistent: true,
        ignoreInitial: true,
        awaitWriteFinish: { stabilityThreshold: 150, pollInterval: 50 },
        followSymlinks: false,
      });
      const report = (type: FileChangeType) => (filePath: string) => {
        const abs = path.isAbsolute(filePath) ? filePath : path.join(this.projectRoot, filePath);
        const relativePath = rel(abs);
        if (isSourcePath(relativePath)) void this.fireEvent({ type, filePath: abs, relativePath });
      };
      this.watcher.on("add", report("created"));
      this.watcher.on("change", report("modified"));
      this.watcher.on("unlink", report("deleted"));
      this.watcher.on("ready", () => resolve());
      this.watcher.on("error", (error) => {
        process.stderr.write(`fullstack-guard watcher error: ${error}\n`);
      });
    });
  }

  async stop(): Promise<void> {
    if (this.watcher) {
      await this.watcher.close();
      this.watcher = null;
    }
  }

  private async fireEvent(event: FileChangeEvent): Promise<void> {
    for (const handler of this.handlers) {
      try {
        await handler(event);
      } catch (err) {
        process.stderr.write(`fullstack-guard handler error: ${err}\n`);
      }
    }
  }
}

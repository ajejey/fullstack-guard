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

export type FileChangeType = "created" | "modified" | "deleted";

export interface FileChangeEvent {
  type: FileChangeType;
  filePath: string;        // absolute path
  relativePath: string;    // relative to project root
}

export type FileChangeHandler = (event: FileChangeEvent) => void | Promise<void>;

const SKIP_DIRS = new Set([
  "node_modules", "dist", "build", ".next", ".nuxt", "coverage",
  ".git", ".svn", ".turbo", ".cache", "out", ".vercel", ".output",
  "storybook-static", ".fullstack-guard",
]);

const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".mts", ".cts"]);

/**
 * Find source directories to watch.
 * Looks for common conventions: src/, app/, pages/, lib/, components/, etc.
 */
function findWatchDirs(projectRoot: string): string[] {
  const candidates = ["src", "app", "pages", "lib", "components", "hooks", "utils", "types", "models", "routes", "api"];
  const dirs: string[] = [];

  for (const dir of candidates) {
    const fullPath = path.join(projectRoot, dir);
    if (fs.existsSync(fullPath) && fs.statSync(fullPath).isDirectory()) {
      dirs.push(fullPath);
    }
  }

  // If no standard dirs found, watch the project root
  if (dirs.length === 0) {
    dirs.push(projectRoot);
  }

  return dirs;
}

export class FileWatcher {
  private watcher: FSWatcher | null = null;
  private projectRoot: string;
  private handlers: FileChangeHandler[] = [];
  private ready = false;

  constructor(projectRoot: string) {
    this.projectRoot = projectRoot;
  }

  onFileChange(handler: FileChangeHandler): void {
    this.handlers.push(handler);
  }

  async start(onInitialFile?: (filePath: string) => void): Promise<string[]> {
    const initialFiles: string[] = [];
    const watchDirs = findWatchDirs(this.projectRoot);

    // chokidar v4 ignored function: receives (filePath, stats).
    // Use stats to distinguish directories from files.
    const ignored = (filePath: string, stats?: fs.Stats) => {
      const baseName = path.basename(filePath);

      // Skip hidden files/dirs (except .mts, .cts)
      if (baseName.startsWith(".") && !SOURCE_EXTENSIONS.has(path.extname(baseName))) {
        return true;
      }

      // For directories, check against skip list
      if (stats?.isDirectory()) {
        return SKIP_DIRS.has(baseName);
      }

      // For files, only allow source extensions
      if (stats?.isFile()) {
        const ext = path.extname(baseName).toLowerCase();
        return !SOURCE_EXTENSIONS.has(ext);
      }

      // Unknown — don't skip (let chokidar stat it)
      return false;
    };

    return new Promise((resolve) => {
      this.watcher = watch(watchDirs, {
        ignored,
        persistent: true,
        ignoreInitial: false,
        awaitWriteFinish: {
          stabilityThreshold: 150,
          pollInterval: 50,
        },
        followSymlinks: false,
      });

      this.watcher.on("add", (filePath) => {
        const absPath = path.isAbsolute(filePath) ? filePath : path.join(this.projectRoot, filePath);
        if (!this.ready) {
          initialFiles.push(absPath);
          onInitialFile?.(absPath);
        } else {
          this.fireEvent({
            type: "created",
            filePath: absPath,
            relativePath: normalizePath(path.relative(this.projectRoot, absPath)),
          });
        }
      });

      this.watcher.on("change", (filePath) => {
        const absPath = path.isAbsolute(filePath) ? filePath : path.join(this.projectRoot, filePath);
        if (this.ready) {
          this.fireEvent({
            type: "modified",
            filePath: absPath,
            relativePath: normalizePath(path.relative(this.projectRoot, absPath)),
          });
        }
      });

      this.watcher.on("unlink", (filePath) => {
        const absPath = path.isAbsolute(filePath) ? filePath : path.join(this.projectRoot, filePath);
        if (this.ready) {
          this.fireEvent({
            type: "deleted",
            filePath: absPath,
            relativePath: normalizePath(path.relative(this.projectRoot, absPath)),
          });
        }
      });

      this.watcher.on("ready", () => {
        this.ready = true;
        resolve(initialFiles);
      });

      this.watcher.on("error", (error) => {
        process.stderr.write(`fullstack-guard watcher error: ${error}\n`);
      });
    });
  }

  async stop(): Promise<void> {
    if (this.watcher) {
      await this.watcher.close();
      this.watcher = null;
      this.ready = false;
    }
  }

  isReady(): boolean {
    return this.ready;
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

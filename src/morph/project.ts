/**
 * morph/project.ts
 *
 * Initializes and manages the ts-morph Project instance.
 * This is the shared entry point for all AST analysis.
 *
 * Memory: a Project holds every file's syntax tree and, once anything asks for a
 * resolved type, the TypeScript checker's caches for the whole program. The index
 * lives in SQLite, so the server does not need either after indexing: `release()`
 * drops the Project, and the next refresh builds a small one with just the changed file.
 */

import { Project, SourceFile } from "ts-morph";
import * as path from "path";
import * as fs from "fs";

export class MorphProject {
  private project: Project | null = null;
  private projectRoot: string;

  constructor(projectRoot: string) {
    this.projectRoot = projectRoot;
    this.project = this.createProject();
  }

  private createProject(): Project {
    const tsconfigPath = path.join(this.projectRoot, "tsconfig.json");
    const hasTsConfig = fs.existsSync(tsconfigPath);

    return new Project({
      tsConfigFilePath: hasTsConfig ? tsconfigPath : undefined,
      skipAddingFilesFromTsConfig: true, // We add files ourselves for control
      compilerOptions: hasTsConfig ? undefined : {
        target: 99,       // ESNext
        module: 99,        // ESNext
        jsx: 4,            // ReactJSX
        esModuleInterop: true,
        strict: true,
      },
    });
  }

  /** The live Project, recreated (empty) if it was released. */
  private get current(): Project {
    if (!this.project) this.project = this.createProject();
    return this.project;
  }

  /**
   * Drop every syntax tree and checker cache. Call once the index has been
   * written; anything that needs a file afterwards re-reads it from disk.
   */
  release(): void {
    this.project = null;
  }

  /**
   * Add source files to the project for analysis.
   * Call this during initial indexing.
   */
  addSourceFiles(filePaths: string[]): void {
    const project = this.current;
    for (const filePath of filePaths) {
      const absPath = this.resolvePath(filePath);
      if (!project.getSourceFile(absPath)) {
        try {
          project.addSourceFileAtPath(absPath);
        } catch {
          // Skip files that can't be parsed
        }
      }
    }
  }

  /** Add a file whose text was already read, so what is indexed is exactly what was hashed. */
  addSourceText(absPath: string, text: string): SourceFile {
    return this.current.createSourceFile(absPath, text, { overwrite: true });
  }

  /**
   * Get a source file for analysis. Returns undefined if not found.
   */
  getSourceFile(filePath: string): SourceFile | undefined {
    if (!this.project) return undefined;
    const absPath = this.resolvePath(filePath);
    return this.project.getSourceFile(absPath);
  }

  /**
   * Refresh a single file after it was changed on disk.
   * Removes the old version and re-adds it.
   */
  refreshFile(filePath: string): SourceFile | undefined {
    const project = this.current;
    const absPath = this.resolvePath(filePath);

    // Remove old version if it exists
    const existing = project.getSourceFile(absPath);
    if (existing) {
      project.removeSourceFile(existing);
    }

    // Re-add from disk if file still exists
    if (fs.existsSync(absPath)) {
      try {
        return project.addSourceFileAtPath(absPath);
      } catch {
        return undefined;
      }
    }
    return undefined;
  }

  /**
   * Remove a file from the project (e.g., when deleted).
   */
  removeFile(filePath: string): void {
    if (!this.project) return; // released: nothing held for it
    const absPath = this.resolvePath(filePath);
    const sourceFile = this.project.getSourceFile(absPath);
    if (sourceFile) {
      this.project.removeSourceFile(sourceFile);
    }
  }

  /**
   * Get all source files currently in the project.
   */
  getSourceFiles(): SourceFile[] {
    return this.project ? this.project.getSourceFiles() : [];
  }

  /**
   * Get the underlying ts-morph Project (for advanced use cases).
   */
  getRawProject(): Project {
    return this.current;
  }

  getProjectRoot(): string {
    return this.projectRoot;
  }

  private resolvePath(filePath: string): string {
    if (path.isAbsolute(filePath)) return filePath;
    return path.join(this.projectRoot, filePath);
  }
}

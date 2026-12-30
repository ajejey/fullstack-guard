/**
 * tsserver-client.ts
 *
 * Manages a tsserver child process and provides a typed async API
 * over its stdin/stdout JSON protocol.
 */

import { spawn, ChildProcess } from "child_process";
import * as path from "path";
import * as fs from "fs";

// ─── Types matching tsserver's protocol ──────────────────────────

export interface TsServerRequest {
  seq: number;
  type: "request";
  command: string;
  arguments?: Record<string, unknown>;
}

export interface TsServerResponse {
  seq: number;
  type: "response";
  command: string;
  request_seq: number;
  success: boolean;
  body?: unknown;
  message?: string;
}

export interface NavTreeItem {
  text: string;
  kind: string;
  spans: Array<{ start: { line: number; offset: number }; end: { line: number; offset: number } }>;
  childItems?: NavTreeItem[];
}

export interface CompletionEntry {
  name: string;
  kind: string;
  sortText: string;
  insertText?: string;
  kindModifiers?: string;
}

export interface QuickInfoBody {
  displayString: string;
  kind: string;
  kindModifiers: string;
  documentation: string;
}

export interface ReferenceEntry {
  file: string;
  start: { line: number; offset: number };
  end: { line: number; offset: number };
  isDefinition: boolean;
  isWriteAccess: boolean;
  lineText: string;
}

export interface DiagnosticEntry {
  start: { line: number; offset: number };
  end: { line: number; offset: number };
  text: string;
  code: number;
  category: string;
}

export interface FileSpan {
  file: string;
  start: { line: number; offset: number };
  end: { line: number; offset: number };
}

export interface TextChange {
  start: { line: number; offset: number };
  end: { line: number; offset: number };
  newText: string;
}

export interface FileTextChanges {
  fileName: string;
  textChanges: TextChange[];
}

// ─── TsServer Client ────────────────────────────────────────────

export class TsServerClient {
  private process: ChildProcess | null = null;
  private seq = 0;
  private responseBuffer = "";
  private pendingCallbacks = new Map<number, (response: TsServerResponse) => void>();
  private openFiles = new Set<string>();
  /**
   * On-disk mtime of each open file when tsserver last read it. tsserver stops
   * reading a file from disk once it is open, so anything that rewrites the file
   * without the watcher noticing (`sed -i` replaces it by rename, scripts,
   * another editor) leaves every query answering from the old contents.
   */
  private openFileMtimes = new Map<string, number>();
  private projectRoot: string;
  private tsserverPath: string;
  private projectFiles: string[] = [];
  private initialized = false;
  /** In-flight start, so concurrent callers share one spawn. */
  private starting: Promise<void> | null = null;
  private restarts = 0;
  /** How the last tsserver process died, for the error the next call returns. */
  private lastExit: string | null = null;
  private stderrTail = "";
  private fatalLine: string | null = null;
  static readonly MAX_RESTARTS = 3;
  /**
   * Opening every source file of an 800+ file Next.js app in one inferred
   * project outgrows Node's default heap, and tsserver dies silently.
   */
  static readonly HEAP_MB = Number(process.env.FSG_TSSERVER_HEAP_MB) || 4096;
  /**
   * tsserver holds a second full copy of the project's type graph (about 2.5 GB
   * on a 1,400 file Next.js app), and most sessions never call a type tool. So
   * it starts on first use and is stopped after this much idle time; the next
   * call starts it again. FSG_TSSERVER_IDLE_MIN overrides the 10 minutes, 0 keeps
   * it running for the whole session.
   */
  static readonly IDLE_MS = (() => {
    const raw = process.env.FSG_TSSERVER_IDLE_MIN;
    const minutes = raw === undefined || raw.trim() === "" ? 10 : Number(raw);
    return Number.isFinite(minutes) && minutes >= 0 ? minutes * 60_000 : 10 * 60_000;
  })();
  /** Whether tsserver has ever been spawned: the first start is lazy, not a crash restart. */
  private everStarted = false;
  /** Set when an idle stop (not a crash) ended the process, so the wake-up is free. */
  private stoppedForIdle = false;
  private idleTimer: NodeJS.Timeout | null = null;

  constructor(projectRoot: string) {
    this.projectRoot = projectRoot;

    // Find tsserver — check project-local first, then global.
    // On Windows, .bin contains .cmd wrappers, not direct executables.
    // Instead of running the .bin wrapper, run the JS file directly via node
    // for cross-platform reliability.
    const localTsserverJs = path.join(
      projectRoot, "node_modules", "typescript", "lib", "tsserver.js"
    );
    if (fs.existsSync(localTsserverJs)) {
      this.tsserverPath = localTsserverJs;
    } else {
      // Fall back — try .bin (works on macOS/Linux)
      const localBin = path.join(projectRoot, "node_modules", ".bin", "tsserver");
      if (fs.existsSync(localBin)) {
        this.tsserverPath = localBin;
      } else {
        this.tsserverPath = "tsserver";
      }
    }
  }

  async start(): Promise<void> {
    if (this.process) return;
    if (this.starting) return this.starting;
    this.starting = this.doStart().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  private async doStart(): Promise<void> {
    // If path ends in .js, run it via node for cross-platform support.
    // On Windows, spawning .cmd/.sh wrappers from .bin requires shell: true
    // which can cause issues. Running the .js file directly via node is safer.
    const isJsFile = this.tsserverPath.endsWith(".js");
    const command = isJsFile ? process.execPath : this.tsserverPath;
    const args = isJsFile
      ? [`--max-old-space-size=${TsServerClient.HEAP_MB}`, this.tsserverPath, "--useSingleInferredProject"]
      : ["--useSingleInferredProject"];

    const child = spawn(command, args, {
      cwd: this.projectRoot,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.process = child;
    this.everStarted = true;
    this.stoppedForIdle = false;
    this.stderrTail = "";
    this.fatalLine = null;

    child.stdout!.on("data", (data: Buffer) => {
      this.handleData(data.toString());
    });
    // Keep the reason a crash gives. V8 prints "FATAL ERROR: … heap out of
    // memory" first and a long native stack after it, so remember that line
    // separately from the tail.
    child.stderr!.on("data", (data: Buffer) => {
      const text = data.toString();
      const fatal = text.split("\n").find((l) => /FATAL ERROR|out of memory|heap limit/i.test(l));
      if (fatal) this.fatalLine = fatal.trim();
      this.stderrTail = (this.stderrTail + text).slice(-600);
    });

    // A spawn failure (tsserver not found) emits "error", and unhandled it
    // takes the whole MCP server down with it.
    child.on("error", (err) => {
      if (this.process !== child) return;
      this.process = null;
      this.initialized = false;
      this.lastExit = `failed to start: ${err.message}`;
      process.stderr.write(`fullstack-guard: tsserver ${this.lastExit}\n`);
    });

    child.on("exit", (code, signal) => {
      // A stale exit from a process we've already replaced must not null the new one.
      if (this.process !== child) return;
      this.process = null;
      this.initialized = false;
      this.openFiles.clear();
      this.openFileMtimes.clear();
      const reason = this.fatalLine ?? this.stderrTail.trim().split("\n").slice(-2).join(" | ");
      this.lastExit = `exited with code ${code}${signal ? ` (${signal})` : ""}${reason ? `: ${reason}` : ""}`;
      process.stderr.write(`fullstack-guard: tsserver ${this.lastExit}\n`);
      for (const [, cb] of this.pendingCallbacks) {
        cb({ seq: 0, type: "response", command: "", request_seq: 0, success: false, message: `tsserver ${this.lastExit}` });
      }
      this.pendingCallbacks.clear();
    });

    // Give tsserver a moment to initialize
    await new Promise((resolve) => setTimeout(resolve, 1000));

    // Discover and eagerly open all project source files so that
    // cross-file queries (navto/find_symbol, references) work immediately
    await this.indexProject();
    this.armIdleTimer();
  }

  /**
   * Discover all TS/JS source files in the project and open them in tsserver.
   * This is what makes cross-file queries work — tsserver only knows about files
   * it has been told about.
   */
  private async indexProject(): Promise<void> {
    // Discover source files by walking the directory
    this.projectFiles = this.discoverSourceFiles(this.projectRoot);

    // With a tsconfig, opening ONE file makes tsserver load the whole
    // configured project, and project-wide queries (navto, references) then
    // cover every file in it. Opening every file as well (as this used to)
    // made each one an open document on top of the program: on an 800+ file
    // Next.js app tsserver ran out of heap during warm-up (exit 134) and every
    // tool reported "tsserver not running" for the rest of the session.
    // (Opening tsconfig.json itself loads nothing; it isn't a source file.)
    const tsconfigPath = path.join(this.projectRoot, "tsconfig.json");
    const seed = this.projectFiles.find((f) => /\.(ts|tsx)$/.test(f));
    if (fs.existsSync(tsconfigPath) && seed) {
      await this.rawSend("open", { file: seed, projectRootPath: this.projectRoot });
      this.openFiles.add(seed);
      this.initialized = true;
      return;
    }

    // No tsconfig: open files in batches so the inferred project sees them all.
    const BATCH_SIZE = 50;
    for (let i = 0; i < this.projectFiles.length; i += BATCH_SIZE) {
      const batch = this.projectFiles.slice(i, i + BATCH_SIZE);
      await Promise.all(
        batch.map((file) =>
          this.rawSend("open", {
            file,
            projectRootPath: this.projectRoot,
          }).then(() => this.openFiles.add(file))
        )
      );
    }

    this.initialized = true;
  }

  /**
   * Walk the project directory and find all TS/JS source files,
   * skipping node_modules, dist, build, coverage, etc.
   */
  private discoverSourceFiles(dir: string, maxDepth = 10): string[] {
    const SKIP_DIRS = new Set([
      "node_modules", "dist", "build", ".next", ".nuxt", "coverage",
      ".git", ".svn", "__pycache__", ".turbo", ".cache", "out",
      ".vercel", ".output", "storybook-static",
    ]);
    const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".mts", ".cts"]);
    const files: string[] = [];

    const walk = (currentDir: string, depth: number) => {
      if (depth > maxDepth) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(currentDir, { withFileTypes: true });
      } catch {
        return; // Skip unreadable directories
      }

      for (const entry of entries) {
        if (entry.name.startsWith(".")) continue;

        const fullPath = path.join(currentDir, entry.name);

        if (entry.isDirectory()) {
          if (!SKIP_DIRS.has(entry.name)) {
            walk(fullPath, depth + 1);
          }
        } else if (entry.isFile()) {
          const ext = path.extname(entry.name).toLowerCase();
          if (SOURCE_EXTENSIONS.has(ext)) {
            // Skip test/spec/story files for initial indexing (reduces overhead)
            if (!entry.name.includes(".test.") &&
                !entry.name.includes(".spec.") &&
                !entry.name.includes(".stories.") &&
                !entry.name.includes(".story.")) {
              files.push(fullPath);
            }
          }
        }
      }
    };

    walk(dir, 0);
    return files;
  }

  /**
   * Get the number of indexed project files.
   */
  getIndexedFileCount(): number {
    return this.projectFiles.length;
  }

  /**
   * Check if the project has been fully indexed.
   */
  isInitialized(): boolean {
    return this.initialized;
  }

  /**
   * Get all currently open file paths (absolute).
   */
  getOpenFilePaths(): string[] {
    return [...this.openFiles];
  }

  /** Restarts the idle clock; called around every request. */
  private armIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    if (!(TsServerClient.IDLE_MS > 0) || !this.process) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      // A request or a start in flight means it is not idle after all.
      if (this.pendingCallbacks.size > 0 || this.starting) {
        this.armIdleTimer();
        return;
      }
      process.stderr.write("fullstack-guard: stopping idle tsserver to free memory (it restarts on the next type query)\n");
      this.stoppedForIdle = true;
      void this.stop();
    }, TsServerClient.IDLE_MS);
    this.idleTimer.unref(); // never keeps the MCP server alive on its own
  }

  async stop(): Promise<void> {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (this.process) {
      const child = this.process;
      this.process = null;
      child.kill();
    }
    this.openFiles.clear();
    this.openFileMtimes.clear();
    this.pendingCallbacks.clear();
  }

  private handleData(data: string): void {
    this.responseBuffer += data;

    while (true) {
      // Skip any leading whitespace/newlines before the Content-Length header
      const clIndex = this.responseBuffer.indexOf("Content-Length:");
      if (clIndex === -1) break;

      // Discard anything before the Content-Length header
      if (clIndex > 0) {
        this.responseBuffer = this.responseBuffer.substring(clIndex);
      }

      const headerEnd = this.responseBuffer.indexOf("\r\n\r\n");
      if (headerEnd === -1) break;

      const header = this.responseBuffer.substring(0, headerEnd);
      const lengthMatch = header.match(/Content-Length: (\d+)/);
      if (!lengthMatch) {
        this.responseBuffer = this.responseBuffer.substring(headerEnd + 4);
        continue;
      }

      const contentLength = parseInt(lengthMatch[1]);
      const contentStart = headerEnd + 4;

      if (this.responseBuffer.length < contentStart + contentLength) break;

      const content = this.responseBuffer.substring(contentStart, contentStart + contentLength);
      this.responseBuffer = this.responseBuffer.substring(contentStart + contentLength);

      try {
        // tsserver's Content-Length may include trailing newlines and partial next-message
        // headers beyond the actual JSON. Find the real end of the JSON object.
        const jsonEnd = content.lastIndexOf("}");
        const jsonContent = jsonEnd >= 0 ? content.substring(0, jsonEnd + 1) : content;
        const msg = JSON.parse(jsonContent);
        if (msg.type === "response" && this.pendingCallbacks.has(msg.request_seq)) {
          const cb = this.pendingCallbacks.get(msg.request_seq)!;
          this.pendingCallbacks.delete(msg.request_seq);
          cb(msg);
        }
      } catch {
        // Ignore parse errors on non-JSON lines
      }
    }
  }

  /**
   * Send a request, bringing tsserver back first if it has died.
   *
   * It used to stay dead: the exit handler nulled the process, nothing ever
   * restarted it, and every later tool call failed with "Call start() first"
   * for the rest of the session, with no hint why it had exited. Now a dead
   * server is restarted on demand (capped, so a crash loop can't spin), and
   * the error says how it died.
   */
  private async sendCommand(command: string, args?: Record<string, unknown>): Promise<TsServerResponse> {
    // A start in flight (the first query after startup or an idle stop) must finish
    // before anything is sent, or the query would run against a half-loaded project.
    if (this.starting) await this.starting;

    if (!this.process || !this.process.stdin) {
      if (!this.everStarted || this.stoppedForIdle) {
        // The lazy first start, or a wake-up after an idle stop: neither is a crash,
        // so neither counts against MAX_RESTARTS.
        this.stoppedForIdle = false;
        await this.start();
      } else {
        if (this.restarts >= TsServerClient.MAX_RESTARTS) {
          throw new Error(
            `tsserver is down (${this.lastExit ?? "never started"}) and was restarted ` +
            `${TsServerClient.MAX_RESTARTS} times already; restart the fullstack-guard MCP server.`
          );
        }
        this.restarts++;
        process.stderr.write(
          `fullstack-guard: tsserver not running (${this.lastExit ?? "not started yet"}), ` +
          `restarting ${this.restarts}/${TsServerClient.MAX_RESTARTS}\n`
        );
        await this.start();
      }
    }
    this.armIdleTimer();
    try {
      return await this.rawSend(command, args);
    } finally {
      this.armIdleTimer();
    }
  }

  private rawSend(command: string, args?: Record<string, unknown>): Promise<TsServerResponse> {
    return new Promise((resolve, reject) => {
      if (!this.process || !this.process.stdin) {
        reject(new Error(`tsserver not running (${this.lastExit ?? "not started yet"})`));
        return;
      }

      this.seq++;
      const request: TsServerRequest = {
        seq: this.seq,
        type: "request",
        command,
        arguments: args,
      };

      this.pendingCallbacks.set(this.seq, resolve);

      const body = JSON.stringify(request);
      this.process.stdin.write(body + "\n");

      // Timeout after 30 seconds
      setTimeout(() => {
        if (this.pendingCallbacks.has(request.seq)) {
          this.pendingCallbacks.delete(request.seq);
          reject(new Error(`Timeout waiting for tsserver response to ${command}`));
        }
      }, 30000);
    });
  }

  // ─── File Management ──────────────────────────────────────────

  async ensureFileOpen(filePath: string): Promise<void> {
    const absPath = this.resolvePath(filePath);
    const mtime = this.diskMtime(absPath);
    if (!this.openFiles.has(absPath)) {
      // Hand tsserver the text on disk now. Opened without it, tsserver reuses the copy it
      // already holds for a project file, and that copy is stale whenever its file watcher
      // missed a write (seen on Windows with files written by scripts): notify_change then
      // kept reporting errors on lines that no longer existed.
      let fileContent: string | undefined;
      try { fileContent = fs.readFileSync(absPath, "utf8"); } catch { fileContent = undefined; }
      await this.sendCommand("open", {
        file: absPath,
        projectRootPath: this.projectRoot,
        ...(fileContent !== undefined ? { fileContent } : {}),
      });
      this.openFiles.add(absPath);
      this.openFileMtimes.set(absPath, mtime);
      return;
    }
    // Changed on disk since tsserver read it: make it read the file again.
    if (mtime !== this.openFileMtimes.get(absPath)) {
      await this.sendCommand("reload", { file: absPath, tmpfile: absPath });
      this.openFileMtimes.set(absPath, mtime);
    }
  }

  private diskMtime(absPath: string): number {
    try {
      return fs.statSync(absPath).mtimeMs;
    } catch {
      return -1;
    }
  }

  private resolvePath(filePath: string): string {
    if (path.isAbsolute(filePath)) return filePath;
    return path.join(this.projectRoot, filePath);
  }

  private relativePath(absPath: string): string {
    // Always use forward slashes for consistent cross-platform paths
    return path.relative(this.projectRoot, absPath).replace(/\\/g, "/");
  }

  // ─── High-Level Queries ───────────────────────────────────────

  /**
   * Get the full navigation tree of a file — all symbols, their kinds, and nesting.
   * This is the "table of contents" of a file.
   */
  async getNavTree(filePath: string): Promise<NavTreeItem> {
    const absPath = this.resolvePath(filePath);
    await this.ensureFileOpen(absPath);
    const response = await this.sendCommand("navtree", { file: absPath });
    return response.body as NavTreeItem;
  }

  /**
   * Search for symbols across the entire project by name.
   * Like "Go to Symbol in Workspace" (Ctrl+T).
   */
  async findSymbol(searchValue: string, maxResults = 20): Promise<Array<{
    name: string;
    kind: string;
    file: string;
    line: number;
    col: number;
    containerName?: string;
  }>> {
    const response = await this.sendCommand("navto", {
      searchValue,
      maxResultCount: maxResults,
    });

    const items = (response.body || []) as Array<{
      name: string;
      kind: string;
      file: string;
      start: { line: number; offset: number };
      containerName?: string;
    }>;

    return items.map((item) => ({
      name: item.name,
      kind: item.kind,
      file: this.relativePath(item.file),
      line: item.start.line,
      col: item.start.offset,
      containerName: item.containerName,
    }));
  }

  /**
   * Get completions at a specific position in a file.
   */
  async getCompletions(filePath: string, line: number, offset: number): Promise<CompletionEntry[]> {
    const absPath = this.resolvePath(filePath);
    await this.ensureFileOpen(absPath);
    const response = await this.sendCommand("completionInfo", {
      file: absPath,
      line,
      offset,
      includeExternalModuleExports: true,
      includeInsertTextCompletions: true,
    });
    return ((response.body as { entries?: CompletionEntry[] })?.entries || []);
  }

  /**
   * Get type information at a position (hover info).
   */
  async getQuickInfo(filePath: string, line: number, offset: number): Promise<QuickInfoBody | null> {
    const absPath = this.resolvePath(filePath);
    await this.ensureFileOpen(absPath);
    const response = await this.sendCommand("quickinfo", { file: absPath, line, offset });
    return (response.body as QuickInfoBody) || null;
  }

  /**
   * Find where a symbol is defined.
   */
  async getDefinition(filePath: string, line: number, offset: number): Promise<FileSpan[]> {
    const absPath = this.resolvePath(filePath);
    await this.ensureFileOpen(absPath);
    const response = await this.sendCommand("definition", { file: absPath, line, offset });
    const spans = (response.body || []) as FileSpan[];
    return spans.map((s) => ({ ...s, file: this.relativePath(s.file) }));
  }

  /**
   * Find all references to a symbol across the project.
   */
  async getReferences(filePath: string, line: number, offset: number): Promise<{
    symbolName: string;
    refs: Array<{
      file: string;
      line: number;
      col: number;
      isDefinition: boolean;
      lineText: string;
    }>;
  }> {
    const absPath = this.resolvePath(filePath);
    await this.ensureFileOpen(absPath);
    const response = await this.sendCommand("references", { file: absPath, line, offset });
    const body = response.body as { symbolName: string; refs: ReferenceEntry[] } | undefined;
    if (!body) return { symbolName: "", refs: [] };

    return {
      symbolName: body.symbolName,
      refs: body.refs.map((r) => ({
        file: this.relativePath(r.file),
        line: r.start.line,
        col: r.start.offset,
        isDefinition: r.isDefinition,
        lineText: r.lineText,
      })),
    };
  }

  /**
   * Get type errors and other diagnostics for a file.
   */
  async getDiagnostics(filePath: string): Promise<DiagnosticEntry[]> {
    const absPath = this.resolvePath(filePath);
    await this.ensureFileOpen(absPath);

    const [semantic, syntactic, suggestion] = await Promise.all([
      this.sendCommand("semanticDiagnosticsSync", { file: absPath }),
      this.sendCommand("syntacticDiagnosticsSync", { file: absPath }),
      this.sendCommand("suggestionDiagnosticsSync", { file: absPath }).catch(() => ({ body: [] })),
    ]);

    return [
      ...((semantic.body || []) as DiagnosticEntry[]),
      ...((syntactic.body || []) as DiagnosticEntry[]),
      ...((suggestion.body || []) as DiagnosticEntry[]),
    ];
  }

  /**
   * Get organize-imports edits for a file.
   */
  async organizeImports(filePath: string): Promise<FileTextChanges[]> {
    const absPath = this.resolvePath(filePath);
    await this.ensureFileOpen(absPath);
    const response = await this.sendCommand("organizeImports", {
      scope: { type: "file", args: { file: absPath } },
    });
    const changes = (response.body || []) as FileTextChanges[];
    return changes.map((c) => ({
      ...c,
      fileName: this.relativePath(c.fileName),
    }));
  }

  /**
   * Get the correct import statement for a symbol that's available but not yet imported.
   */
  async getCompletionDetails(
    filePath: string,
    line: number,
    offset: number,
    entryNames: string[]
  ): Promise<Array<{
    name: string;
    displayParts: string;
    codeActions?: Array<{ description: string; changes: FileTextChanges[] }>;
  }>> {
    const absPath = this.resolvePath(filePath);
    await this.ensureFileOpen(absPath);
    const response = await this.sendCommand("completionEntryDetails", {
      file: absPath,
      line,
      offset,
      entryNames,
    });
    const details = (response.body || []) as Array<{
      name: string;
      displayParts: Array<{ text: string }>;
      codeActions?: Array<{ description: string; changes: FileTextChanges[] }>;
    }>;

    return details.map((d) => ({
      name: d.name,
      displayParts: d.displayParts.map((p) => p.text).join(""),
      codeActions: d.codeActions?.map((a) => ({
        description: a.description,
        changes: a.changes.map((c) => ({ ...c, fileName: this.relativePath(c.fileName) })),
      })),
    }));
  }

  /**
   * Get applicable refactors for a range.
   */
  async getRefactors(
    filePath: string,
    startLine: number,
    startOffset: number,
    endLine: number,
    endOffset: number
  ): Promise<Array<{ name: string; description: string; actions: Array<{ name: string; description: string }> }>> {
    const absPath = this.resolvePath(filePath);
    await this.ensureFileOpen(absPath);
    const response = await this.sendCommand("getApplicableRefactors", {
      file: absPath,
      startLine,
      startOffset,
      endLine,
      endOffset,
    });
    return (response.body || []) as Array<{
      name: string;
      description: string;
      actions: Array<{ name: string; description: string }>;
    }>;
  }

  /**
   * Get code fixes for errors at a position.
   */
  async getCodeFixes(
    filePath: string,
    startLine: number,
    startOffset: number,
    endLine: number,
    endOffset: number,
    errorCodes: number[]
  ): Promise<Array<{ description: string; changes: FileTextChanges[] }>> {
    const absPath = this.resolvePath(filePath);
    await this.ensureFileOpen(absPath);
    const response = await this.sendCommand("getCodeFixes", {
      file: absPath,
      startLine,
      startOffset,
      endLine,
      endOffset,
      errorCodes,
    });
    const fixes = (response.body || []) as Array<{
      description: string;
      changes: FileTextChanges[];
    }>;

    return fixes.map((f) => ({
      description: f.description,
      changes: f.changes.map((c) => ({
        ...c,
        fileName: this.relativePath(c.fileName),
      })),
    }));
  }

  /**
   * Get signature help (parameter hints) at a position.
   */
  async getSignatureHelp(filePath: string, line: number, offset: number): Promise<unknown> {
    const absPath = this.resolvePath(filePath);
    await this.ensureFileOpen(absPath);
    const response = await this.sendCommand("signatureHelp", { file: absPath, line, offset });
    return response.body;
  }

  /**
   * Get rename locations for a symbol at a position.
   * Returns the text edits needed to rename the symbol across all files.
   */
  async getRenameLocations(
    filePath: string,
    line: number,
    offset: number,
    findInComments = false,
    findInStrings = false
  ): Promise<{
    info: { canRename: boolean; displayName?: string; fullDisplayName?: string; triggerSpan?: { start: { line: number; offset: number }; end: { line: number; offset: number } } };
    locs: Array<{ file: string; locs: Array<{ start: { line: number; offset: number }; end: { line: number; offset: number } }> }>;
  }> {
    const absPath = this.resolvePath(filePath);
    await this.ensureFileOpen(absPath);

    // First check if rename is possible
    const infoResponse = await this.sendCommand("rename", {
      file: absPath,
      line,
      offset,
      findInComments,
      findInStrings,
    });

    const body = infoResponse.body as {
      info: { canRename: boolean; displayName?: string; fullDisplayName?: string; triggerSpan?: any };
      locs: Array<{ file: string; locs: Array<{ start: { line: number; offset: number }; end: { line: number; offset: number } }> }>;
    };

    return {
      info: body.info,
      locs: (body.locs || []).map((loc) => ({
        file: this.relativePath(loc.file),
        locs: loc.locs,
      })),
    };
  }

  /**
   * Notify tsserver that a file has changed (after the AI edits it).
   */
  async notifyFileChanged(filePath: string): Promise<void> {
    const absPath = this.resolvePath(filePath);
    if (this.openFiles.has(absPath)) {
      // Close and reopen to force reload
      await this.sendCommand("close", { file: absPath });
      this.openFiles.delete(absPath);
      this.openFileMtimes.delete(absPath);
      await this.ensureFileOpen(absPath);
    }
  }

  /**
   * Prepare a call hierarchy item at a position.
   */
  async prepareCallHierarchy(filePath: string, line: number, offset: number): Promise<Array<{
    name: string;
    kind: string;
    file: string;
    line: number;
    col: number;
  }>> {
    const absPath = this.resolvePath(filePath);
    await this.ensureFileOpen(absPath);
    const response = await this.sendCommand("prepareCallHierarchy", { file: absPath, line, offset });
    // Response can be a single item or an array
    const body = response.body;
    const items = Array.isArray(body) ? body : body ? [body] : [];
    return (items as Array<{
      name: string;
      kind: string;
      file: string;
      selectionSpan: { start: { line: number; offset: number } };
    }>).map((item) => ({
      name: item.name,
      kind: item.kind,
      file: this.relativePath(item.file),
      line: item.selectionSpan.start.line,
      col: item.selectionSpan.start.offset,
    }));
  }

  /**
   * Get incoming calls (who calls this function).
   */
  async getIncomingCalls(filePath: string, line: number, offset: number): Promise<Array<{
    from: string;
    fromFile: string;
    fromLine: number;
    callSites: Array<{ line: number; col: number }>;
  }>> {
    const absPath = this.resolvePath(filePath);
    await this.ensureFileOpen(absPath);
    const response = await this.sendCommand("provideCallHierarchyIncomingCalls", { file: absPath, line, offset });
    const calls = (response.body || []) as Array<{
      from: { name: string; file: string; selectionSpan: { start: { line: number; offset: number } } };
      fromSpans: Array<{ start: { line: number; offset: number } }>;
    }>;
    return calls.map((c) => ({
      from: c.from.name,
      fromFile: this.relativePath(c.from.file),
      fromLine: c.from.selectionSpan.start.line,
      callSites: c.fromSpans.map((s) => ({ line: s.start.line, col: s.start.offset })),
    }));
  }

  /**
   * Get outgoing calls (what does this function call).
   */
  async getOutgoingCalls(filePath: string, line: number, offset: number): Promise<Array<{
    to: string;
    toFile: string;
    toLine: number;
    callSites: Array<{ line: number; col: number }>;
  }>> {
    const absPath = this.resolvePath(filePath);
    await this.ensureFileOpen(absPath);
    const response = await this.sendCommand("provideCallHierarchyOutgoingCalls", { file: absPath, line, offset });
    const calls = (response.body || []) as Array<{
      to: { name: string; file: string; selectionSpan: { start: { line: number; offset: number } } };
      fromSpans: Array<{ start: { line: number; offset: number } }>;
    }>;
    return calls.map((c) => ({
      to: c.to.name,
      toFile: this.relativePath(c.to.file),
      toLine: c.to.selectionSpan.start.line,
      callSites: c.fromSpans.map((s) => ({ line: s.start.line, col: s.start.offset })),
    }));
  }

  /**
   * Find implementations of an interface or abstract method.
   */
  async getImplementations(filePath: string, line: number, offset: number): Promise<FileSpan[]> {
    const absPath = this.resolvePath(filePath);
    await this.ensureFileOpen(absPath);
    const response = await this.sendCommand("implementation", { file: absPath, line, offset });
    const spans = (response.body || []) as FileSpan[];
    return spans.map((s) => ({ ...s, file: this.relativePath(s.file) }));
  }

  /**
   * Get the edits for a specific refactoring action (e.g., extract function).
   */
  async getEditsForRefactor(
    filePath: string,
    startLine: number,
    startOffset: number,
    endLine: number,
    endOffset: number,
    refactorName: string,
    actionName: string
  ): Promise<{ edits: FileTextChanges[]; renameLocation?: { file: string; line: number; offset: number } }> {
    const absPath = this.resolvePath(filePath);
    await this.ensureFileOpen(absPath);
    const response = await this.sendCommand("getEditsForRefactor", {
      file: absPath,
      startLine,
      startOffset,
      endLine,
      endOffset,
      refactor: refactorName,
      action: actionName,
    });
    const body = response.body as {
      edits: FileTextChanges[];
      renameLocation?: { file: string; line: number; offset: number };
    };
    return {
      edits: (body.edits || []).map((e) => ({ ...e, fileName: this.relativePath(e.fileName) })),
      renameLocation: body.renameLocation ? {
        ...body.renameLocation,
        file: this.relativePath(body.renameLocation.file),
      } : undefined,
    };
  }

  /**
   * Get project info for a file (which tsconfig it belongs to, etc.)
   */
  async getProjectInfo(filePath: string): Promise<unknown> {
    const absPath = this.resolvePath(filePath);
    await this.ensureFileOpen(absPath);
    const response = await this.sendCommand("projectInfo", {
      file: absPath,
      needFileNameList: true,
    });
    return response.body;
  }
}

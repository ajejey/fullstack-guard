/**
 * init/detect-stack.ts
 *
 * Detects the project's technology stack by scanning package.json
 * and looking for framework-specific files/patterns.
 */

import * as fs from "fs";
import * as path from "path";

export interface DetectedStack {
  database: Array<"mongoose" | "prisma" | "typeorm">;
  backend: Array<"express" | "nextjs" | "fastify">;
  frontend: Array<"react" | "vue" | "svelte">;
  validation: Array<"zod" | "joi" | "yup">;
  language: "typescript" | "javascript";
}

export function detectStack(projectRoot: string): DetectedStack {
  const stack: DetectedStack = {
    database: [],
    backend: [],
    frontend: [],
    validation: [],
    language: "javascript",
  };

  // Read package.json
  const pkgPath = path.join(projectRoot, "package.json");
  let deps: Record<string, string> = {};
  let devDeps: Record<string, string> = {};

  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf-8"));
      deps = pkg.dependencies || {};
      devDeps = pkg.devDependencies || {};
    } catch {
      // Invalid package.json
    }
  }

  const allDeps = { ...deps, ...devDeps };

  // ─── Database / ORM ──────────────────────────────────────────
  if (allDeps["mongoose"]) stack.database.push("mongoose");
  if (allDeps["@prisma/client"] || allDeps["prisma"]) stack.database.push("prisma");
  if (allDeps["typeorm"]) stack.database.push("typeorm");

  // ─── Backend ─────────────────────────────────────────────────
  if (allDeps["next"]) stack.backend.push("nextjs");
  if (allDeps["express"]) stack.backend.push("express");
  if (allDeps["fastify"]) stack.backend.push("fastify");

  // ─── Frontend ────────────────────────────────────────────────
  if (allDeps["react"] || allDeps["react-dom"]) stack.frontend.push("react");
  if (allDeps["vue"]) stack.frontend.push("vue");
  if (allDeps["svelte"]) stack.frontend.push("svelte");

  // ─── Validation ──────────────────────────────────────────────
  if (allDeps["zod"]) stack.validation.push("zod");
  if (allDeps["joi"]) stack.validation.push("joi");
  if (allDeps["yup"]) stack.validation.push("yup");

  // ─── Language ────────────────────────────────────────────────
  if (allDeps["typescript"] || fs.existsSync(path.join(projectRoot, "tsconfig.json"))) {
    stack.language = "typescript";
  }

  return stack;
}

export function formatStack(stack: DetectedStack): string {
  const parts: string[] = [];

  if (stack.database.length > 0) parts.push(`Database: ${stack.database.join(", ")}`);
  if (stack.backend.length > 0) parts.push(`Backend: ${stack.backend.join(", ")}`);
  if (stack.frontend.length > 0) parts.push(`Frontend: ${stack.frontend.join(", ")}`);
  if (stack.validation.length > 0) parts.push(`Validation: ${stack.validation.join(", ")}`);
  parts.push(`Language: ${stack.language}`);

  return parts.join("\n  ");
}

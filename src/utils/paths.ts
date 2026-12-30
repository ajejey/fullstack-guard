/**
 * utils/paths.ts
 *
 * Cross-platform path utilities.
 * Normalizes all stored paths to use forward slashes ("/") regardless of OS.
 * This ensures SQLite queries and string comparisons work on both macOS and Windows.
 */

import * as path from "path";

/**
 * Normalize a path to always use forward slashes.
 * Windows paths like "src\\models\\Order.ts" become "src/models/Order.ts".
 * Already-normalized paths pass through unchanged.
 */
export function normalizePath(filePath: string): string {
  return filePath.replace(/\\/g, "/");
}

/**
 * Get a normalized relative path from projectRoot to filePath.
 * Always uses forward slashes regardless of OS.
 */
export function normalizedRelative(projectRoot: string, filePath: string): string {
  return normalizePath(path.relative(projectRoot, filePath));
}

/**
 * Check if a normalized path contains a segment.
 * Uses forward-slash comparison so it works on both platforms.
 */
export function pathContains(filePath: string, segment: string): boolean {
  return normalizePath(filePath).includes(segment);
}

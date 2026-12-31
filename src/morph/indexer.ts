/**
 * morph/indexer.ts
 *
 * The indexing pipeline that runs the appropriate extractors on a file
 * and stores results in SQLite. Used during initial scan and on file changes.
 */

import type { SourceFile } from "ts-morph";
import type { DbQueries } from "../db/queries.js";
import * as path from "path";
import { normalizePath } from "../utils/paths.js";
import { takeConsulted } from "./props-resolver.js";
import { hashSource } from "./hash.js";

import { extractPrismaModels } from "./extractors/prisma.js";
import { extractMongooseModels, isMongooseFile } from "./extractors/mongoose.js";
import { extractTypes } from "./extractors/types.js";
import { extractZodSchemas, isZodFile } from "./extractors/zod.js";
import { extractExpressRoutes, isExpressRouteFile } from "./extractors/routes-express.js";
import { extractNextjsRoutes, isNextjsRouteFile } from "./extractors/routes-nextjs.js";
import { extractReactComponents, isReactComponentFile } from "./extractors/components-react.js";

export { hashSource };

/** What was on disk when the file was read, so an unchanged file is never read again. */
export interface FileStamp {
  hash: string;
  mtimeMs: number;
  size: number;
}

// Run an extractor; if it throws, return [] and surface the failure to stderr
// instead of letting it abort the whole indexing pass for this file.
// Why: a single malformed extractor on one file used to leave the DB in a
// half-deleted state, with rows wiped but never re-inserted.
function safeExtract<T>(label: string, filePath: string, fn: () => T[]): { items: T[]; ok: boolean } {
  try {
    return { items: fn(), ok: true };
  } catch (err: any) {
    process.stderr.write(`fullstack-guard: extractor "${label}" failed on ${filePath} — ${err?.message || err}\n`);
    return { items: [], ok: false };
  }
}

/** Index Prisma syntax without sending a non-TypeScript file through ts-morph. */
export function indexPrismaFile(text: string, relPath: string, queries: DbQueries, stamp: FileStamp): void {
  const extracted = safeExtract("prisma", relPath, () => extractPrismaModels(text));
  queries.transaction(() => {
    if (extracted.ok) {
      queries.deleteModelsByFile(relPath);
      for (const model of extracted.items) queries.upsertModel({ ...model, filePath: relPath, framework: "prisma" });
    }
    queries.recordFileIndex(relPath, stamp.hash, extracted.items.length, extracted.ok ? "ok" : "extraction_failed", stamp);
  });
}

export interface IndexResult {
  modelsFound: number;
  typesFound: number;
  validationsFound: number;
  routesFound: number;
  componentsFound: number;
}

/**
 * Run all applicable extractors on a source file and store results in the database.
 * Returns what was found.
 */
export function indexFile(
  sourceFile: SourceFile,
  queries: DbQueries,
  projectRoot: string,
  stamp?: FileStamp
): IndexResult {
  const filePath = sourceFile.getFilePath();
  const relPath = normalizePath(path.relative(projectRoot, filePath));

  const result: IndexResult = {
    modelsFound: 0,
    typesFound: 0,
    validationsFound: 0,
    routesFound: 0,
    componentsFound: 0,
  };

  takeConsulted();

  // Run extractors FIRST (outside the transaction). If any throws, we
  // catch it and mark that extractor's section as failed — but we never
  // delete rows we can't replace.
  const mongoose = isMongooseFile(sourceFile)
    ? safeExtract("mongoose", relPath, () => extractMongooseModels(sourceFile))
    : null;
  const zod = isZodFile(sourceFile)
    ? safeExtract("zod", relPath, () => extractZodSchemas(sourceFile))
    : null;
  const expressRoutes = isExpressRouteFile(sourceFile)
    ? safeExtract("express-routes", relPath, () => extractExpressRoutes(sourceFile))
    : null;
  const nextjsRoutes = isNextjsRouteFile(sourceFile)
    ? safeExtract("nextjs-routes", relPath, () => extractNextjsRoutes(sourceFile))
    : null;
  const reactComponents = isReactComponentFile(sourceFile)
    ? safeExtract("react-components", relPath, () => extractReactComponents(sourceFile))
    : null;
  const types = safeExtract("types", relPath, () => extractTypes(sourceFile));

  const deps = takeConsulted()
    .map((f) => normalizePath(path.relative(projectRoot, f)))
    .filter((f) => f !== relPath && !f.startsWith("..") && !f.includes("node_modules/"));

  const allOk = [mongoose, zod, expressRoutes, nextjsRoutes, reactComponents, types]
    .filter((x): x is NonNullable<typeof x> => x !== null)
    .every((x) => x.ok);

  // Now do all writes atomically. If any upsert throws we roll back —
  // the previous state survives instead of leaving partially-deleted rows.
  queries.transaction(() => {
    // A file that no longer holds a kind of thing must not keep its old rows.
    if (!mongoose) queries.deleteModelsByFile(relPath);
    if (!zod) queries.deleteValidationsByFile(relPath);
    if (!expressRoutes && !nextjsRoutes) queries.deleteRoutesByFile(relPath);
    if (!reactComponents) queries.deleteComponentsByFile(relPath);

    if (mongoose && mongoose.ok) {
      queries.deleteModelsByFile(relPath);
      for (const model of mongoose.items) {
        queries.upsertModel({
          name: model.name,
          filePath: relPath,
          lineNumber: model.lineNumber,
          framework: "mongoose",
          fields: model.fields,
          rawOptions: model.options,
        });
      }
      result.modelsFound = mongoose.items.length;
    }

    if (zod && zod.ok) {
      queries.deleteValidationsByFile(relPath);
      for (const schema of zod.items) {
        queries.upsertValidation({
          name: schema.name,
          filePath: relPath,
          lineNumber: schema.lineNumber,
          framework: "zod",
          fields: schema.fields,
          linkedModel: schema.linkedModel ?? undefined,
        });
      }
      result.validationsFound = zod.items.length;
    }

    if ((expressRoutes && expressRoutes.ok) || (nextjsRoutes && nextjsRoutes.ok)) {
      queries.deleteRoutesByFile(relPath);
      if (expressRoutes && expressRoutes.ok) {
        for (const route of expressRoutes.items) {
          queries.upsertRoute({
            method: route.method,
            path: route.path,
            filePath: relPath,
            lineNumber: route.lineNumber,
            framework: "express",
            handlerName: route.handlerName ?? undefined,
            inputFields: route.inputFields,
            outputFields: route.outputFields,
            middleware: route.middleware,
            linkedModel: route.linkedModel ?? undefined,
          });
        }
        result.routesFound += expressRoutes.items.length;
      }
      if (nextjsRoutes && nextjsRoutes.ok) {
        for (const route of nextjsRoutes.items) {
          queries.upsertRoute({
            method: route.method,
            path: route.path,
            filePath: relPath,
            lineNumber: route.lineNumber,
            framework: "nextjs",
            handlerName: route.handlerName ?? undefined,
            inputFields: route.inputFields,
            outputFields: route.outputFields,
            middleware: route.middleware,
            linkedModel: route.linkedModel ?? undefined,
          });
        }
        result.routesFound += nextjsRoutes.items.length;
      }
    }

    if (reactComponents && reactComponents.ok) {
      queries.deleteComponentsByFile(relPath);
      for (const component of reactComponents.items) {
        queries.upsertComponent({
          name: component.name,
          filePath: relPath,
          lineNumber: component.lineNumber,
          framework: "react",
          props: component.props,
          usedProps: component.usedProps,
          usedFields: component.usedFields,
          stateVariables: component.stateVariables,
          apiCalls: component.apiCalls,
          eventHandlers: component.eventHandlers,
        });
      }
      result.componentsFound = reactComponents.items.length;
    }

    if (types.ok) {
      queries.deleteTypesByFile(relPath);
      for (const type of types.items) {
        queries.upsertType({
          name: type.name,
          filePath: relPath,
          lineNumber: type.lineNumber,
          kind: type.kind,
          fields: type.fields,
          extendsTypes: type.extendsTypes,
          linkedModel: type.linkedModel ?? undefined,
        });
      }
      result.typesFound = types.items.length;
    }

    // Freshness signal: record what we indexed and from what source bytes.
    // verify_integrity reads the file from disk and compares this hash.
    const totalEntities =
      result.modelsFound + result.typesFound + result.validationsFound +
      result.routesFound + result.componentsFound;
    queries.recordFileIndex(
      relPath,
      stamp?.hash ?? hashSource(sourceFile.getFullText()),
      totalEntities,
      allOk ? "ok" : "extraction_failed",
      { mtimeMs: stamp?.mtimeMs, size: stamp?.size, deps }
    );
  });

  return result;
}

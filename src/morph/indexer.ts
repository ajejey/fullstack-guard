/**
 * morph/indexer.ts
 *
 * The indexing pipeline that runs the appropriate extractors on a file
 * and stores results in SQLite. Used during initial scan and on file changes.
 */

import type { SourceFile } from "ts-morph";
import type { MorphProject } from "./project.js";
import type { DbQueries } from "../db/queries.js";
import * as path from "path";
import * as crypto from "crypto";
import { normalizePath } from "../utils/paths.js";

import { extractMongooseModels, isMongooseFile } from "./extractors/mongoose.js";
import { extractTypes } from "./extractors/types.js";
import { extractZodSchemas, isZodFile } from "./extractors/zod.js";
import { extractExpressRoutes, isExpressRouteFile } from "./extractors/routes-express.js";
import { extractNextjsRoutes, isNextjsRouteFile } from "./extractors/routes-nextjs.js";
import { extractReactComponents, isReactComponentFile } from "./extractors/components-react.js";

function hashSource(text: string): string {
  return crypto.createHash("sha1").update(text).digest("hex");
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
  projectRoot: string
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

  const allOk = [mongoose, zod, expressRoutes, nextjsRoutes, reactComponents, types]
    .filter((x): x is NonNullable<typeof x> => x !== null)
    .every((x) => x.ok);

  // Now do all writes atomically. If any upsert throws we roll back —
  // the previous state survives instead of leaving partially-deleted rows.
  queries.transaction(() => {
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
      hashSource(sourceFile.getFullText()),
      totalEntities,
      allOk ? "ok" : "extraction_failed"
    );
  });

  return result;
}

/**
 * Run the full indexing pipeline on all files in the project.
 */
export function indexAllFiles(
  morph: MorphProject,
  queries: DbQueries,
  projectRoot: string
): IndexResult {
  const totals: IndexResult = {
    modelsFound: 0,
    typesFound: 0,
    validationsFound: 0,
    routesFound: 0,
    componentsFound: 0,
  };

  const livePaths = new Set<string>();
  for (const sourceFile of morph.getSourceFiles()) {
    livePaths.add(normalizePath(path.relative(projectRoot, sourceFile.getFilePath())));
    const result = indexFile(sourceFile, queries, projectRoot);
    totals.modelsFound += result.modelsFound;
    totals.typesFound += result.typesFound;
    totals.validationsFound += result.validationsFound;
    totals.routesFound += result.routesFound;
    totals.componentsFound += result.componentsFound;
  }

  // Files deleted while the server was down never fired an unlink event.
  const purged = queries.purgeFilesNotIn(livePaths);
  if (purged.length > 0) {
    process.stderr.write(`fullstack-guard: purged ${purged.length} file(s) no longer on disk from the index\n`);
  }

  return totals;
}

/**
 * analyzer/contract-checker.ts
 *
 * Compares model fields across all boundaries (schema, validation, types, routes, components).
 * Flags gaps where a field exists in one layer but is missing from another.
 */

import type { DbQueries, ModelField } from "../db/queries.js";
import { isSecretField, routeCarriesModel, routePathNamesModel } from "./route-scope.js";

export interface ContractGap {
  modelName: string;
  fieldName: string;
  inSchema: boolean;
  inValidation: boolean;
  inTypeInterface: boolean;
  inPostRoute: boolean;
  inGetRoute: boolean;
  inComponents: string[];
  gapDetails: string;
}

/**
 * Recompute contract status for a single model.
 * Compares schema fields against all other layers.
 */
export function checkContractsForModel(
  modelName: string,
  queries: DbQueries,
  /** Already loaded by checkAllContracts, so 150 models don't read every component 150 times. */
  loaded?: { routes: ReturnType<DbQueries["getAllRoutes"]>; components: ReturnType<DbQueries["getAllComponents"]> }
): ContractGap[] {
  const model = queries.getModel(modelName);
  if (!model) return [];

  // Clear old status
  queries.clearContractStatus(modelName);

  const gaps: ContractGap[] = [];

  // Get all related data
  const routes = queries.getRoutesByModel(modelName);
  const allRoutes = loaded?.routes ?? queries.getAllRoutes();
  const components = loaded?.components ?? queries.getAllComponents();

  // Also find routes linked by path convention (e.g., /api/orders -> Order)
  // A whole path segment must name the model: "/api/email/unsubscribe-user" is not User's.
  const conventionRoutes = allRoutes.filter((r) => routePathNamesModel(r.path, modelName));

  const linkedRoutes = [...routes];
  for (const cr of conventionRoutes) {
    if (!linkedRoutes.some((r) => r.method === cr.method && r.path === cr.path)) {
      linkedRoutes.push({
        method: cr.method,
        path: cr.path,
        filePath: cr.filePath,
        inputFields: cr.inputFields,
        outputFields: cr.outputFields,
      });
    }
  }

  // Find GET and POST/PUT routes. Only routes that carry a real share of the
  // model's fields (or spread a document) define what the model's API returns
  // or accepts: a route that just looks the model up, a projection, or a
  // one-field update can't say which of the others are missing (route-scope.ts).
  const modelFieldList = model.fields.map((f) => f.name);
  const isSpread = (name: string) => name.startsWith("...") || name.startsWith("[");
  const getRoutes = linkedRoutes.filter((r) =>
    r.method === "GET" &&
    routeCarriesModel(r.outputFields.map((f) => f.name), modelFieldList, r.outputFields.some((f) => isSpread(f.name)))
  );
  const writeRoutes = linkedRoutes.filter((r) => {
    if (!["POST", "PUT", "PATCH"].includes(r.method)) return false;
    const body = r.inputFields.filter((f) => f.source === "body");
    return routeCarriesModel(body.map((f) => f.name), modelFieldList, body.some((f) => isSpread(f.name)));
  });

  // Get GET route output field names.
  // If a response spreads (`res.json({...order})`) we cannot statically know
  // which fields are returned. We must NOT pretend "no gaps" — that's the
  // most dangerous lie this tool can tell. Instead mark getRoute coverage
  // as "unknown" and surface it explicitly in the gap details.
  const getFieldNames = new Set<string>();
  let getRouteSpread = false;
  for (const route of getRoutes) {
    for (const f of route.outputFields) {
      if (f.name.startsWith("...") || f.name.startsWith("[")) {
        getRouteSpread = true;
      } else {
        getFieldNames.add(f.name);
      }
    }
  }

  // Get POST/PUT route input field names. Same spread caveat as GET.
  const writeFieldNames = new Set<string>();
  let writeRouteSpread = false;
  for (const route of writeRoutes) {
    for (const f of route.inputFields) {
      if (f.source === "body") {
        if (f.name.startsWith("...") || f.name.startsWith("[")) {
          writeRouteSpread = true;
        } else {
          writeFieldNames.add(f.name);
        }
      }
    }
  }

  // Body fields some write route runs through a sanitizer or schema.
  const validatedBodyFields = new Set<string>();
  for (const route of writeRoutes) {
    for (const f of route.inputFields) {
      if (f.source === "body" && f.validated) validatedBodyFields.add(f.name);
    }
  }

  // Get TypeScript type field names linked to this model
  const linkedTypes = queries.getTypesByModel(modelName);
  const typeFieldNames = new Set<string>();
  for (const type of linkedTypes) {
    for (const f of type.fields) {
      typeFieldNames.add(f.name);
    }
  }

  const hasValidation = validatedBodyFields.size > 0 || hasLinkedValidation(modelName, queries);

  // Get components that use this model's fields
  const modelFieldNames = model.fields.map((f) => f.name);

  // Check each schema field across all layers
  for (const field of model.fields) {
    // Skip auto-generated fields from gap analysis (they're expected to be absent from input)
    const isAuto = field.auto || false;
    // Secrets (password hashes, tokens, keys) are never sent to or accepted from a client.
    const isSecret = isSecretField(field.name);

    const inSchema = true;
    const inValidation = checkFieldInValidations(field.name, modelName, queries) || validatedBodyFields.has(field.name);
    const inTypeInterface = typeFieldNames.has(field.name);

    // GET coverage: if any GET response spreads, we can't prove inclusion
    // OR exclusion — record it as covered but flag the uncertainty in gapDetails.
    const noGetRoutes = getFieldNames.size === 0 && !getRouteSpread;
    const inGetRoute = noGetRoutes || getRouteSpread || getFieldNames.has(field.name);

    // POST/PUT coverage: same spread treatment.
    const noWriteRoutes = writeFieldNames.size === 0 && !writeRouteSpread;
    const inPostRoute = isAuto || noWriteRoutes || writeRouteSpread || writeFieldNames.has(field.name);

    const inComponentsList = findComponentsUsingField(field.name, modelName, components);

    // Build gap description
    const missing: string[] = [];
    const uncertain: string[] = [];
    // A layer the model doesn't have at all is one fact about the model
    // (missingLayers), not a gap in each of its fields.
    if (hasValidation && !inValidation && !isAuto && !isSecret) missing.push("validation");
    if (linkedTypes.length > 0 && !inTypeInterface && !isAuto) missing.push("TypeScript type");
    if (isSecret) {
      // Never expected in a response or a request body.
    } else if (!getRouteSpread && getFieldNames.size > 0 && !getFieldNames.has(field.name)) {
      missing.push("GET response");
    } else if (getRouteSpread && !getFieldNames.has(field.name)) {
      uncertain.push("GET response (uses spread — cannot verify)");
    }
    if (!isAuto && !isSecret) {
      if (!writeRouteSpread && writeFieldNames.size > 0 && !writeFieldNames.has(field.name)) {
        missing.push("POST/PUT input");
      } else if (writeRouteSpread && !writeFieldNames.has(field.name)) {
        uncertain.push("POST/PUT input (uses spread — cannot verify)");
      }
    }

    const hasGap = missing.length > 0;
    const gapDetails = hasGap
      ? `Missing from: ${missing.join(", ")}${uncertain.length ? `; uncertain: ${uncertain.join(", ")}` : ""}`
      : uncertain.length > 0
        ? `Fully connected (with caveats — ${uncertain.join("; ")})`
        : "Fully connected";

    // Store in database
    queries.upsertContractStatus({
      modelName,
      fieldName: field.name,
      inSchema,
      inValidation,
      inTypeInterface,
      inPostRoute,
      inGetRoute,
      inComponents: inComponentsList,
      gapDetails: hasGap ? gapDetails : undefined,
    });

    if (hasGap) {
      gaps.push({
        modelName,
        fieldName: field.name,
        inSchema,
        inValidation,
        inTypeInterface,
        inPostRoute,
        inGetRoute,
        inComponents: inComponentsList,
        gapDetails,
      });
    }
  }

  return gaps;
}

/**
 * Run contract checking for all models.
 */
export function checkAllContracts(queries: DbQueries): ContractGap[] {
  const allGaps: ContractGap[] = [];
  const models = queries.getAllModels();

  const loaded = { routes: queries.getAllRoutes(), components: queries.getAllComponents() };
  queries.transaction(() => {
    for (const model of models) allGaps.push(...checkContractsForModel(model.name, queries, loaded));
  });

  return allGaps;
}

// ─── Internal helpers ──────────────────────────────────────────────

function hasLinkedValidation(modelName: string, queries: DbQueries): boolean {
  return queries.getValidationsByModel(modelName).length > 0;
}

/** Layers a model has nothing in: said once per model instead of once per field. */
export function missingLayers(modelName: string, queries: DbQueries): string[] {
  const out: string[] = [];
  if (!hasLinkedValidation(modelName, queries)) out.push("a validation schema");
  if (queries.getTypesByModel(modelName).length === 0) out.push("a TypeScript type");
  return out;
}

function checkFieldInValidations(fieldName: string, modelName: string, queries: DbQueries): boolean {
  return queries.getValidationsByModel(modelName).some((v) => v.fields.some((f) => f.name === fieldName));
}

function findComponentsUsingField(
  fieldName: string,
  modelName: string,
  components: Array<{ name: string; usedFields: Array<{ model: string; field: string }> }>
): string[] {
  const using: string[] = [];

  for (const component of components) {
    const usesField = component.usedFields.some(
      (f) => f.field === fieldName &&
        (f.model === modelName || f.model.toLowerCase() === modelName.toLowerCase())
    );
    if (usesField) {
      using.push(component.name);
    }
  }

  return using;
}

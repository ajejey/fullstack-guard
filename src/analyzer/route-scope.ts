/**
 * analyzer/route-scope.ts
 *
 * Which routes speak for a model, and which of its fields never should.
 *
 * check_contracts and impact_of_change used to treat every route whose path
 * contained the model's name as the model's own API ("/api/email/unsubscribe-user"
 * for User, "/api/standing-orders" for Order), and every route that merely
 * queried the model as returning it (an email-stats route that looks up the
 * user). Each such route's few outputs then made every other field "missing
 * from GET response": 65 gaps on User, password hash and OAuth tokens included,
 * with the advice to send them to the browser. impact_of_change likewise told
 * you to add a server-only Square field to the client's User type and its
 * serializer, neither of which carries any Square field on purpose.
 *
 * Three rules fix that:
 * - A route is the model's by path only when a whole path segment names it.
 * - A route counts toward a model's GET/POST contract only when it carries a
 *   real share of the model's fields (or spreads a document): a projection or a
 *   partial update can't say what the full shape is missing.
 * - Secret fields (passwords, hashes, tokens, keys) are never expected in a
 *   response, a request body or client validation.
 */

/** Naive pluralization, enough for route paths. */
export function pluralize(word: string): string {
  if (word.endsWith("s")) return word;
  if (word.endsWith("y")) return word.slice(0, -1) + "ies";
  return word + "s";
}

/** "StandingOrder" → "standing-order". */
function kebab(name: string): string {
  return name.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase();
}

/**
 * A route path names this model as a whole segment: `/api/orders/[id]` and
 * `/api/standing-orders` are Order's and StandingOrder's; `/api/email/unsubscribe-user`
 * is not User's.
 */
export function routePathNamesModel(routePath: string, modelName: string): boolean {
  const lower = modelName.toLowerCase();
  const k = kebab(modelName);
  const names = new Set([lower, pluralize(lower), k, pluralize(k)]);
  return routePath.toLowerCase().split("/").some((seg) => names.has(seg));
}

/**
 * The route's field names carry a real share of the model: a document spread,
 * or at least 30% of the model's fields (and never fewer than two). Anything
 * less is a projection or a partial update, which says nothing about which of
 * the model's other fields are missing.
 */
export function routeCarriesModel(fieldNames: Iterable<string>, modelFields: readonly string[], spreads: boolean): boolean {
  if (spreads) return true;
  const model = new Set(modelFields);
  let overlap = 0;
  for (const f of fieldNames) if (model.has(f)) overlap++;
  return overlap >= Math.max(2, Math.ceil(modelFields.length * 0.3));
}

const SECRET_WORDS = new Set(["password", "passwd", "secret", "token", "tokens", "hash", "salt", "otp", "apikey"]);

/** The words of a field name: "google_refresh_token" / "approvalToken" → [..., "token"]. */
export function fieldWords(name: string): string[] {
  return name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase().split(/[_\-.$]+/).filter(Boolean);
}

/**
 * A field that holds a secret or a server-made credential: password hashes,
 * access/refresh tokens, reset tokens and their expiry, API keys. It must never
 * be sent to the browser or accepted from it, so "missing from GET response /
 * POST input / validation" is never a gap for it.
 */
export function isSecretField(name: string): boolean {
  const words = fieldWords(name);
  if (words.some((w) => SECRET_WORDS.has(w))) return true;
  return words.some((w, i) => (w === "api" || w === "private") && words[i + 1] === "key");
}

/**
 * The other model fields in the same family as `field`, by its first word:
 * `square_location_chosen_at` → the other `square_*` fields. Empty when the
 * family is too small to say anything (fewer than two siblings).
 */
export function fieldFamily(field: string, modelFields: readonly string[]): string[] {
  const head = fieldWords(field)[0];
  if (!head || head.length < 3) return [];
  const siblings = modelFields.filter((f) => f !== field && fieldWords(f)[0] === head);
  return siblings.length >= 2 ? siblings : [];
}

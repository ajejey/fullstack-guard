/**
 * Whether a type linked to a model by name (extractors/types.ts
 * inferLinkedModel) really carries that model's shape.
 *
 * Naming alone links any `OrderItem` to the OrderItem model, including an
 * email template's `{ name, quantity, price }` line that shares one field with
 * it. Those then showed up as "MUST update" after every schema change. A type
 * counts when it shares at least two of the model's fields, or at least half
 * of its own (a small `{ id }` reference type). With no fields known on either
 * side there is nothing to judge by, so it stays linked.
 */
export function sharesModelShape(typeFields: readonly string[], modelFields: readonly string[]): boolean {
  if (typeFields.length === 0 || modelFields.length === 0) return true;
  const model = new Set(modelFields);
  const shared = typeFields.filter((f) => model.has(f)).length;
  return shared >= 2 || shared * 2 >= typeFields.length;
}

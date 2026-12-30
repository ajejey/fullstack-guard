export function orderTotal(items: Array<{ quantity: number }>) {
  let total = 0;
  for (const line of items) total += line.quantity;
  return total;
}

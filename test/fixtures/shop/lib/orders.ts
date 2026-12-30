import Order from "@/lib/models/Order";
import { orderTotal } from "./totals";

/** Saves a new order with its total worked out here, never taken from the client. */
export async function placeOrder(input: { items: Array<{ name: string; quantity: number; sizeId?: string }> }) {
  const number = nextNumber();
  return Order.create({ number, items: input.items, total: orderTotal(input.items) });
}

function nextNumber() {
  return String(Date.now());
}

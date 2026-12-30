import { orderTotal } from "../lib/totals";

if (orderTotal([{ quantity: 2 }]) !== 2) throw new Error("orderTotal");

import { z } from "zod";

export const orderSchema = z.object({
  items: z.array(z.object({ name: z.string(), quantity: z.number(), sizeId: z.string().optional() })),
});

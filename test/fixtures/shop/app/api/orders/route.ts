import { NextResponse } from "next/server";
import Order from "@/lib/models/Order";
import { placeOrder } from "@/lib/orders";
import { orderSchema } from "@/lib/validation";

export async function GET() {
  const orders = await Order.find({}).lean();
  return NextResponse.json({ orders });
}

export async function POST(request: Request) {
  const body = await request.json();
  const parsed = orderSchema.parse(body);
  const order = await placeOrder(parsed);
  return NextResponse.json({ order });
}

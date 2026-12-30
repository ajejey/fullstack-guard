import { NextResponse } from "next/server";
import Order from "@/lib/models/Order";

export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { status } = await request.json();
  const order = await Order.findByIdAndUpdate(id, { status }, { new: true });
  return NextResponse.json({ order });
}

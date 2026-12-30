import mongoose, { Schema } from "mongoose";

export interface IOrder {
  number: string;
  status: string;
  total: number;
  giftNote?: string;
  items: IOrderItem[];
}

export interface IOrderItem {
  name: string;
  quantity: number;
  sizeId?: string;
}

const OrderItemSchema = new Schema<IOrderItem>({
  name: { type: String, required: true },
  quantity: { type: Number, required: true },
  sizeId: { type: String },
});

const OrderSchema = new Schema<IOrder>({
  number: { type: String, required: true },
  status: { type: String, enum: ["open", "done"], default: "open" },
  total: { type: Number, required: true },
  giftNote: { type: String },
  items: [OrderItemSchema],
});

export default mongoose.models.Order || mongoose.model<IOrder>("Order", OrderSchema);

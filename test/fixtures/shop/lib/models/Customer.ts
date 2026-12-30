import mongoose, { Schema } from "mongoose";

const CustomerSchema = new Schema({
  email: { type: String, required: true },
  name: { type: String },
});

export const Customer = mongoose.model("Customer", CustomerSchema);

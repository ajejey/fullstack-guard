import type { NextApiRequest, NextApiResponse } from "next";
import Order from "@/lib/models/Order";

export default function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method === "GET") {
    return res.status(200).json({ order: Order.findById(req.query.id) });
  }
  if (req.method === "POST") {
    const { giftNote } = req.body;
    return res.status(201).json({ order: Order.create({ giftNote }) });
  }
  return res.status(405).json({ error: "method not allowed" });
}

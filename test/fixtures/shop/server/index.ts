import express from "express";
import { Customer } from "../lib/models/Customer";

const app = express();

app.get("/customers", async (_req, res) => {
  const customers = await Customer.find();
  res.json(customers);
});

export default app;

"use client";
import { useEffect, useState } from "react";
import type { Order } from "@/types";
import { OrderCard } from "./OrderCard";

export function OrderList() {
  const [orders, setOrders] = useState<Order[]>([]);

  useEffect(() => {
    fetch("/api/orders").then((r) => r.json()).then((d) => setOrders(d.orders));
  }, []);

  const finish = async (id: string) => {
    await fetch(`/api/orders/${id}`, { method: "PATCH", body: JSON.stringify({ status: "done" }) });
  };

  const sizes = orders.flatMap((o) => o.items.map((line) => line.sizeId));

  return (
    <ul>
      {orders.map((o) => (
        <OrderCard key={o.number} order={o} sizes={sizes} onFinish={o.status === "open" ? finish : undefined} />
      ))}
    </ul>
  );
}

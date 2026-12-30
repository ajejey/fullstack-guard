import type { Order } from "@/types";

interface OrderCardProps {
  order: Order;
  sizes: Array<string | undefined>;
  onFinish?: (id: string) => void;
}

export function OrderCard({ order, sizes, onFinish }: OrderCardProps) {
  return (
    <li>
      {order.number}: {order.total} ({order.items.length}, {sizes.length} sizes)
      <button onClick={() => onFinish?.(order.number)}>Done</button>
    </li>
  );
}

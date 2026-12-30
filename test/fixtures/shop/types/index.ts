export interface OrderItem {
  name: string;
  quantity: number;
  sizeId?: string;
}

export interface Order {
  number: string;
  status: string;
  total: number;
  items: OrderItem[];
}

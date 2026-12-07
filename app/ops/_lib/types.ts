export type Role = "owner" | "ops" | "logistics" | "sav";

export type Channel = "shopify" | "galaxus_dd" | "galaxus_wh" | "decathlon";

/** Single per-line state, computed by one function for every channel (spec §0.4). */
export type LineState =
  | "to_buy"
  | "bought"
  | "in_transit"
  | "received"
  | "warehouse_stock"
  | "shipped"
  | "delivered"
  | "cancelled"
  | "returned"
  | "blocked";

export type TaskType =
  | "to_buy"
  | "buyer_refused"
  | "underwater"
  | "unbuyable"
  | "missing_tracking"
  | "delayed"
  | "return"
  | "label_failed"
  | "link_accounting";

export type Severity = "urgent" | "normal" | "low";

export type TaskStatus = "open" | "in_progress" | "snoozed" | "resolved";

export type Product = {
  name: string;
  variant: string;
  sku: string;
  size: string;
  ean: string;
  hue: number;
};

export type Task = {
  id: string;
  type: TaskType;
  severity: Severity;
  status: TaskStatus;
  channel: Channel;
  orderId: string;
  orderRef: string;
  product: Product;
  ageHours: number;
  slaHours: number;
  cause: string;
  explanation: string;
  suggestedAction: string;
  alternatives: string[];
  ownerRole: Role;
  assignee: string | null;
  salePrice: number;
  bestBuyPrice: number | null;
  sourcesChecked: string[];
};

export type OrderLine = {
  id: string;
  product: Product;
  qty: number;
  price: number;
  state: LineState;
  buy: {
    source: string;
    ref: string;
    cost: number;
    tracking: string | null;
    eta: string | null;
  } | null;
};

export type TimelineEvent = {
  id: string;
  at: string;
  kind: "order" | "buy" | "tracking" | "warehouse" | "ship" | "mail" | "task" | "note" | "return" | "alert";
  title: string;
  detail?: string;
  actor?: string;
  tone?: "neutral" | "success" | "warning" | "danger" | "info";
};

export type Order = {
  id: string;
  ref: string;
  channel: Channel;
  createdAt: string;
  customer: { name: string; email: string; city: string; address: string };
  total: number;
  lines: OrderLine[];
  timeline: TimelineEvent[];
  taskIds: string[];
  returnIds: string[];
};

export type ReturnState = "requested" | "in_transit" | "received" | "checked" | "refunded" | "restocked";

export type ReturnCase = {
  id: string;
  ref: string;
  orderId: string;
  orderRef: string;
  channel: Channel;
  customer: string;
  product: Product;
  reason: string;
  state: ReturnState;
  createdAt: string;
  tracking: string | null;
  createdBy: string;
};

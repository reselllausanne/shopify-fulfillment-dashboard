export type Role = "owner" | "sav" | "logistics";

export type Channel = "shopify" | "galaxus_dd" | "galaxus_wh" | "decathlon";

/** Single per-line state, computed by one function for every channel (spec §0.4). */
export type LineState =
  | "to_buy"
  | "incoming"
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
  | "buy_cancelled"
  | "held"
  | "missing_tracking"
  | "delayed"
  | "return"
  | "label_failed"
  | "link_accounting"
  | "galaxus_inquiry"
  | "cancel_request";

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
  /* ---- Real data (api/ops/tasks). Absent on prototype mock tasks. ---- */
  /** Buyer reason code (margin, oos_no_ask, no_slug, rebuy_window…). */
  reason?: string;
  /** Ledger key: shopify:<lineItemId> | galaxus:<lineId>:<unit>. */
  lineKey?: string;
  unitIndex?: number;
  /** Galaxus line id (line-overrides) or Shopify line item id. */
  lineId?: string | null;
  numbers?: TaskNumbers;
  /** Actions the console can trigger for this task (spec §0.10 E). */
  actions?: TaskAction[];
  rank?: number;
  express?: boolean;
  stockxOrderNumber?: string | null;
  links?: { dashboard: string; shopifyAdmin: string | null };
  history?: VerdictHistoryItem[];
  orderCreatedAt?: string;
  live?: boolean;
};

export type TaskNumbers = {
  sellChf: number | null;
  bestBuyChf: number | null;
  bestLane: string | null;
  gapPct: number | null;
  liveLanes: Record<string, number> | null;
  checkedAt: number | null;
};

export type TaskAction = "release" | "accept_cap" | "hold" | "to_sav" | "link_manual" | "delay_mail";

export type VerdictHistoryItem = {
  at: string;
  status: string;
  reason: string | null;
  detail: string | null;
  source: string;
  cheapestChf: number | null;
  chosenLane: string | null;
  pageTotalChf: number | null;
};

export type BuyerStatus = {
  on: boolean;
  halted: string | null;
  alive: boolean;
  heartbeatAt: string | null;
  phase: string | null;
  spentChf: number | null;
  spendCapChf: number | null;
  cardAlert: { orderRef: string; title: string; at: string } | null;
  warehouseInQueue: boolean;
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

/**
 * received = logistics must inspect; ready = inspected, waits for SAV refund.
 * The refund is never automatic: SAV confirms or corrects the amount.
 */
export type ReturnState = "requested" | "in_transit" | "received" | "ready" | "refunded" | "refused";

export type ReturnCondition = "ok" | "worn" | "damaged" | "wrong_item";

export type RefundMethod = "store_credit" | "original";

export type ReturnInspection = {
  condition: ReturnCondition;
  originalBox: boolean;
  tagsAttached: boolean;
  note: string;
  restocked: boolean;
  by: string;
  at: string;
};

export type ReturnRefund = {
  method: RefundMethod;
  gross: number;
  fee: number;
  amount: number;
  correction: string | null;
  by: string;
  at: string;
};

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
  /** Price paid for the returned unit. */
  paid: number;
  receivedAt: string | null;
  inspection: ReturnInspection | null;
  refund: ReturnRefund | null;
  refusal: string | null;
};

export type SupplierOrderState = "draft" | "ordered" | "paid" | "shipped" | "partial" | "received";

export type SupplierOrderLine = {
  product: Product;
  ordered: number;
  received: number;
  /** Units already promised to customer orders (pre-sold). */
  allocated: number;
};

export type SupplierOrder = {
  id: string;
  ref: string;
  supplier: string;
  state: SupplierOrderState;
  orderedAt: string;
  eta: string | null;
  tracking: string | null;
  paid: number;
  lines: SupplierOrderLine[];
  /** Customer orders waiting on this supplier order, oldest first. */
  waitingOrders: { orderId: string; orderRef: string; product: string; size: string; promisedAt: string }[];
  note?: string;
};

export type CancelRequestState = "new" | "pinged" | "confirmed" | "done" | "refused";

export type CancelRequest = {
  id: string;
  from: "Partenaire" | "Client" | "Galaxus";
  via: string;
  orderId: string;
  orderRef: string;
  channel: Channel;
  product: Product;
  reason: string;
  state: CancelRequestState;
  createdAt: string;
  lastPingAt: string | null;
};

export type AutoEvent = {
  id: string;
  at: string;
  kind: "buy" | "tracking" | "mail" | "closed" | "link";
  title: string;
  detail: string;
  orderId: string;
  orderRef: string;
  channel?: Channel;
};

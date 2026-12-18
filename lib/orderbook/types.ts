/**
 * The order book: one row per unit to ship, whatever the channel, with its state and its history.
 *
 * Channels are doors. They write what they know into the book (feeders) and read back what left; every
 * screen reads the book and never a channel directly.
 */

export const CHANNELS = ["SHOPIFY", "GALAXUS_DIRECT", "GALAXUS_WAREHOUSE", "DECATHLON"] as const;
export type Channel = (typeof CHANNELS)[number];

export const CHANNEL_LABEL: Record<Channel, string> = {
  SHOPIFY: "Shopify",
  GALAXUS_DIRECT: "Galaxus direct",
  GALAXUS_WAREHOUSE: "Galaxus entrepôt",
  DECATHLON: "Decathlon",
};

/** Where the parcel label of a unit of this channel is made: the packing desk, whatever the channel (lot 8). */
export const CHANNEL_LABEL_SCREEN: Record<Channel, string> = {
  SHOPIFY: "/warehouse/emballage",
  GALAXUS_DIRECT: "/warehouse/emballage",
  GALAXUS_WAREHOUSE: "/warehouse/emballage",
  DECATHLON: "/warehouse/emballage",
};

/**
 * The life of one unit. Each step is a dated event. CANCELLED and RETURNED can happen from anywhere.
 *
 *   ORDERED      nothing bought for it, nothing taken from the shelves
 *   BOUGHT       bought (StockX or another supplier), no parcel on the way yet
 *   IN_TRANSIT   a parcel is on its way to us
 *   ARRIVED      the bought pair is here
 *   IN_STOCK     served by a pair of our own stock
 *   PICKED       the pair was taken from its shelf for this unit
 *   PACKED       in its parcel
 *   LABELLED     the parcel label exists
 *   HANDED_OVER  scanned out to the carrier
 *   CONFIRMED    the channel was told it left (fulfilment, DELR, Mirakl)
 *   DELIVERED    the carrier delivered it
 */
export const UNIT_STATES = ["ORDERED", "BOUGHT", "IN_TRANSIT", "ARRIVED", "IN_STOCK", "PICKED", "PACKED", "LABELLED", "HANDED_OVER", "CONFIRMED", "DELIVERED", "CANCELLED", "RETURNED"] as const;
export type UnitState = (typeof UNIT_STATES)[number];

export const STATE_RANK: Record<UnitState, number> = {
  CANCELLED: 0,
  ORDERED: 10,
  BOUGHT: 20,
  IN_TRANSIT: 30,
  ARRIVED: 40,
  IN_STOCK: 40,
  PICKED: 50,
  PACKED: 60,
  LABELLED: 70,
  HANDED_OVER: 80,
  CONFIRMED: 90,
  DELIVERED: 100,
  RETURNED: 110,
};

export const STATE_LABEL: Record<UnitState, string> = {
  ORDERED: "Commandée",
  BOUGHT: "Achetée",
  IN_TRANSIT: "En route vers nous",
  ARRIVED: "Arrivée",
  IN_STOCK: "En stock",
  PICKED: "Prélevée",
  PACKED: "Emballée",
  LABELLED: "Étiquette faite",
  HANDED_OVER: "Remise au transporteur",
  CONFIRMED: "Expédition confirmée au canal",
  DELIVERED: "Livrée",
  CANCELLED: "Annulée",
  RETURNED: "Retournée",
};

/** Still to prepare on our side. */
export const OPEN_STATES: readonly UnitState[] = ["ORDERED", "BOUGHT", "IN_TRANSIT", "ARRIVED", "IN_STOCK", "PICKED", "PACKED"];
/** The parcel left, as far as anyone knows. */
export const LEFT_STATES: readonly UnitState[] = ["LABELLED", "HANDED_OVER", "CONFIRMED", "DELIVERED"];

export type StateSource = "CHANNEL" | "SCAN" | "OPERATOR" | "SYSTEM";

/** What the purchase side of a unit looks like, as a channel reports it. */
export type SupplyStage = "NONE" | "BOUGHT" | "IN_TRANSIT" | "ARRIVED" | "IN_STOCK" | "CANCELLED" | "OTHER_SUPPLIER";

export type Supply = {
  stage: SupplyStage;
  /** STOCKX, NER, REI… null when nothing is bought. */
  supplierName: string | null;
  supplierRef: string | null;
  tracking: string | null;
  eta: Date | null;
  purchasedAt: Date | null;
};

export const NO_SUPPLY: Supply = { stage: "NONE", supplierName: null, supplierRef: null, tracking: null, eta: null, purchasedAt: null };

/** What the channel says about the unit itself. */
export type ChannelState = "OPEN" | "LABELLED" | "CONFIRMED" | "CANCELLED";

/** One unit as a channel sees it right now. */
export type UnitObservation = {
  channel: Channel;
  orderRef: string;
  orderKey: string;
  /** The channel's own order number when it differs from orderRef (Galaxus order id, Shopify numeric id). */
  channelOrderId: string | null;
  lineRef: string;
  unitIndex: number;
  productName: string;
  sizeLabel: string | null;
  gtin: string | null;
  sku: string | null;
  imageUrl: string | null;
  customerName: string | null;
  countryCode: string | null;
  express: boolean;
  orderedAt: Date;
  channelState: ChannelState;
  /** Why, in the channel's words ("Commande annulée", "Article retiré"). */
  channelNote: string | null;
  outTracking: string | null;
  supply: Supply;
};

export type CodeKind = "ORDER" | "SUPPLIER" | "TRACKING" | "OUT_TRACKING" | "GTIN";

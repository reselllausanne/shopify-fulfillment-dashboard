/** Stages of « Commandes ouvertes », safe for the browser (no database import). */

export type OpenStage = "PROBLEM" | "TO_BUY" | "BOUGHT" | "IN_TRANSIT" | "TO_PACK" | "SHIPPED";

export const OPEN_STAGE_LABEL: Record<OpenStage, string> = {
  PROBLEM: "Problème",
  TO_BUY: "À acheter",
  BOUGHT: "Acheté",
  IN_TRANSIT: "En transit",
  TO_PACK: "À emballer",
  SHIPPED: "Expédié, en attente de suivi",
};

export type OpenOrderRow = {
  key: string;
  channel: string;
  channelLabel: string;
  orderRef: string;
  orderName: string;
  /** Galaxus order id of a direct delivery, when it differs from the order number shown. */
  galaxusRef: string | null;
  orderedAt: string;
  items: number;
  stage: OpenStage;
  /** Where the slowest pair stands, late or not: a late order is also listed under this step. */
  base: Exclude<OpenStage, "PROBLEM">;
  stageLabel: string;
  /** Why the order is a problem (the first late pair), null otherwise. */
  problem: string | null;
  ageDays: number;
  express: boolean;
  customerName: string | null;
  detailHref: string;
};

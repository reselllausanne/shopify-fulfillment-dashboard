import { isGalaxusLineExpress } from "@/galaxus/orders/expressDelivery";

type LabelLine = { id?: string | null; arrivalDateEnd?: Date | string | null };
export type LabelOrder = {
  expressDelivery?: boolean | null;
  orderDate?: Date | string | null;
  lines?: LabelLine[] | null;
};

/**
 * True when the parcel carries at least one line Galaxus sold as fast delivery. With `lineIds`, only the lines
 * put in this parcel count: the slow lines of a mixed order stay in Economy. Lines not loaded = the order flag.
 */
export function isExpressGalaxusParcel(order: LabelOrder | null | undefined, lineIds?: string[] | null): boolean {
  if (!order?.expressDelivery) return false;
  const lines = order.lines ?? [];
  if (lines.length === 0) return true;
  const wanted = new Set((lineIds ?? []).filter(Boolean));
  const inParcel = wanted.size ? lines.filter((l) => wanted.has(String(l.id ?? ""))) : lines;
  return inParcel.some((l) => isGalaxusLineExpress(true, order.orderDate, l.arrivalDateEnd));
}

/**
 * Swiss Post product of a Galaxus parcel: PRI (PostPac Priority, A-Post, next working day) for a fast
 * delivery, else what SWISS_POST_PRZL says (ECO by default). Extra services of the setting are kept.
 */
export function galaxusLabelProduct(express: boolean, setting: string | undefined = process.env.SWISS_POST_PRZL): string[] {
  const base = String(setting || "ECO").split(",").map((v) => v.trim()).filter(Boolean);
  const values = base.length ? base : ["ECO"];
  if (!express || values.includes("PRI")) return values;
  return values.includes("ECO") ? values.map((v) => (v === "ECO" ? "PRI" : v)) : [...values, "PRI"];
}

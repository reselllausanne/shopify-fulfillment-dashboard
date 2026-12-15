import type { PrismaClient } from "@prisma/client";
import { bookTablesExist, cancelUnitSupply, setUnitSupply } from "@/lib/orderbook/book";
import { OPEN_STATES, type UnitState } from "@/lib/orderbook/types";
import { planBookSteps } from "./bookPlan";
import type { LineStatus, PoStatus } from "./types";

/**
 * A supplier order tells the order book what happened to the customer pairs it buys, with the book's own writers
 * (setUnitSupply, cancelUnitSupply: source OPERATOR, the role as actor). Runs after the order's own transaction:
 * a write that fails here leaves the order as it is and is reported; running it again catches up (idempotent).
 *
 * When the order is sent, the automatic StockX buyer is told to leave those lines alone, exactly like « Saisir
 * l'achat » on the Commandes page: a pair ordered in China must not be bought a second time on StockX. Nothing is
 * ever released here (releasing makes the buyer spend money): a person does it from Commandes.
 */

export type BookReport = {
  /** False when the order book tables are not installed on this database. */
  available: boolean;
  written: number;
  cancelled: number;
  skipped: { lineNo: number; text: string }[];
  errors: string[];
  held: number;
  holdErrors: string[];
};

const emptyReport = (): BookReport => ({ available: true, written: 0, cancelled: 0, skipped: [], errors: [], held: 0, holdErrors: [] });

type BuyerChannel = "shopify" | "galaxus_dd" | "galaxus_wh";
const BUYER_CHANNEL: Partial<Record<string, BuyerChannel>> = { SHOPIFY: "shopify", GALAXUS_DIRECT: "galaxus_dd", GALAXUS_WAREHOUSE: "galaxus_wh" };

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

export async function syncOrderToBook(db: PrismaClient, orderId: string, actor: string | null, opts: { holdBuyer?: boolean } = {}, now: Date = new Date()): Promise<BookReport> {
  const report = emptyReport();
  const order = await db.supplierPurchaseOrder.findUnique({ where: { id: orderId }, include: { supplier: true, lines: { orderBy: { lineNo: "asc" } } } });
  if (!order) return report;
  const linked = order.lines.filter((l) => l.orderBookUnitId);
  if (!linked.length) return report;
  if (!(await bookTablesExist(db).catch(() => false))) return { ...report, available: false };

  const units = await db.orderBookUnit.findMany({ where: { id: { in: linked.map((l) => l.orderBookUnitId as string) } } });
  const byId = new Map(units.map((u) => [u.id, u]));
  const lineNo = new Map(order.lines.map((l) => [l.id, l.lineNo]));
  const steps = planBookSteps(
    {
      reference: order.reference,
      status: order.status as PoStatus,
      supplierName: order.supplier.name,
      orderedAt: order.orderedAt,
      expectedAt: order.expectedAt,
      shippedAt: order.shippedAt,
      trackingNumber: order.trackingNumber,
    },
    order.lines.map((l) => ({ id: l.id, status: l.status as LineStatus, receivedAt: l.receivedAt, orderBookUnitId: l.orderBookUnitId })),
    byId,
    now
  );

  for (const step of steps) {
    const no = lineNo.get(step.lineId) ?? 0;
    try {
      if (step.kind === "supply") {
        await setUnitSupply(db, { unitId: step.unitId, source: "OPERATOR", actor, ...step.write }, now);
        report.written += 1;
      } else if (step.kind === "cancel") {
        await cancelUnitSupply(db, { unitId: step.unitId, actor, note: step.note }, now);
        report.cancelled += 1;
      } else {
        report.skipped.push({ lineNo: no, text: step.text });
      }
    } catch (err) {
      report.errors.push(`Ligne ${no} : ${message(err)}`);
    }
  }

  if (opts.holdBuyer) {
    const expected = new Set(order.lines.filter((l) => l.status === "OPEN" && l.orderBookUnitId).map((l) => l.orderBookUnitId as string));
    const toHold = units.filter((u) => expected.has(u.id) && OPEN_STATES.includes(u.state as UnitState) && BUYER_CHANNEL[u.channel]);
    if (toHold.length) {
      try {
        // Loaded here only: the buyer's control files are not needed by any other supplier-order request.
        const [{ runOpsAction }, { jobKey }] = await Promise.all([import("@/lib/ops/opsActions"), import("@/lib/stockxBuyer/policy")]);
        const seen = new Set<string>();
        for (const u of toHold) {
          const channel = BUYER_CHANNEL[u.channel] as BuyerChannel;
          const lineKey =
            channel === "shopify" ? jobKey("shopify", { lineItemId: u.lineRef, orderRef: u.orderRef }) : jobKey("galaxus", { orderRef: u.orderRef, lineId: u.lineRef, unitIndex: u.unitIndex });
          if (seen.has(lineKey)) continue;
          seen.add(lineKey);
          try {
            const r = await runOpsAction({
              action: "hold",
              lineKey,
              channel,
              orderRef: u.orderRef.slice(0, 64),
              by: `${actor ?? "staff"}:fournisseurs`,
              reason: `Commandée chez ${order.supplier.name} (${order.reference})`,
            });
            if (r.ok) report.held += 1;
            else report.holdErrors.push(`${u.orderRef} : ${r.error}`);
          } catch (err) {
            report.holdErrors.push(`${u.orderRef} : ${message(err)}`);
          }
        }
      } catch (err) {
        report.holdErrors.push(`Acheteur automatique injoignable : ${message(err)}`);
      }
    }
  }
  return report;
}

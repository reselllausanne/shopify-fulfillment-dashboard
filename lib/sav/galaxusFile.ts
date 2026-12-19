import { prisma } from "@/app/lib/prisma";
import { buildSwissPostTrackingUrl, looksLikeSwissPostIdent } from "@/app/lib/swissPostCustomerTracking";
import { matchPayloadItemToOrderLineId, type InvoicePayloadItem } from "@/galaxus/edi/invoiceCoverage";
import { CREDIT_NOTE_ACTION, SETTLED_MODE } from "./galaxusCreditNote";
import { listSavRequests, type SavRequestRow } from "./requests";
import { UNIT_LEFT_STATES, assessGalaxusOrder, type GalaxusAssessment, type GalaxusFacts, type GalaxusLineFacts, type GalaxusUnitFacts } from "./galaxusRules";

/**
 * The SAV file of one Galaxus order: what Galaxus's customer service asks about (where is it, when, can it be
 * cancelled, was it invoiced, is a credit note owed), read from our database only. Read-only: nothing here writes,
 * and the order route of the admin screens (which repairs and reserves on read) is not used.
 *
 * Galaxus quotes either number: the order number the customer sees, or the order id of the EDI files.
 */

export type GalaxusFile = GalaxusFacts & {
  assessment: GalaxusAssessment;
  requests: SavRequestRow[];
};

/** Numbers that can be a Galaxus order in a text (subject, mail): 8 to 10 digits, not part of a longer number. */
export function galaxusRefsInText(text: string): string[] {
  const out: string[] = [];
  for (const m of String(text ?? "").matchAll(/(?<![\d.,'])(\d{8,10})(?![\d.,']?\d)/g)) {
    if (!out.includes(m[1])) out.push(m[1]);
  }
  return out.slice(0, 10);
}

/** What was typed in the order search, when it can be a Galaxus order number. */
export function galaxusRefOfQuery(input: string): string | null {
  const raw = String(input ?? "").trim().replace(/^#/, "");
  return /^\d{7,12}$/.test(raw) ? raw : null;
}

const num = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
const r2 = (n: number) => Math.round(n * 100) / 100;

function invoiceIdOf(payload: unknown): string | null {
  const xml = String((payload as { rawXml?: unknown } | null)?.rawXml ?? "");
  const m = xml.match(/<(?:\w+:)?INVOICE_ID>([^<]+)<\//);
  return m ? m[1].trim() : null;
}

function itemsOf(payload: unknown): InvoicePayloadItem[] {
  const items = (payload as { items?: unknown } | null)?.items;
  return Array.isArray(items) ? (items as InvoicePayloadItem[]) : [];
}

const ORDER_SELECT = {
  id: true,
  galaxusOrderId: true,
  orderNumber: true,
  orderDate: true,
  deliveryType: true,
  expressDelivery: true,
  cancelledAt: true,
  cancelReason: true,
  archivedAt: true,
  customerName: true,
  customerCity: true,
  recipientName: true,
  recipientCity: true,
  language: true,
  lines: {
    orderBy: { lineNumber: "asc" as const },
    select: {
      id: true,
      lineNumber: true,
      productName: true,
      size: true,
      gtin: true,
      supplierPid: true,
      buyerPid: true,
      quantity: true,
      vatRate: true,
      taxAmountPerUnit: true,
      unitNetPrice: true,
      lineNetAmount: true,
      arrivalDateEnd: true,
      closedAt: true,
      closedReason: true,
      warehouseMarkedShippedAt: true,
    },
  },
  shipments: {
    orderBy: { createdAt: "asc" as const },
    select: { id: true, trackingNumber: true, carrierFinal: true, carrierRaw: true, shippedAt: true, delrSentAt: true, delrStatus: true, items: { select: { gtin14: true, quantity: true } } },
  },
  statusEvents: { orderBy: { createdAt: "asc" as const }, select: { type: true, createdAt: true, payloadJson: true } },
  ediFiles: {
    where: { direction: "OUT" as const, docType: { in: ["INVO", "CANR", "EOLN"] as ("INVO" | "CANR" | "EOLN")[] }, status: "uploaded" },
    orderBy: { createdAt: "asc" as const },
    select: { docType: true, createdAt: true, payloadJson: true },
  },
};

/** Up to five Galaxus orders named by these numbers (order number or EDI order id), newest first. */
export async function loadGalaxusFiles(refsRaw: string[], opts: { now?: Date } = {}): Promise<GalaxusFile[]> {
  const now = opts.now ?? new Date();
  const refs = Array.from(new Set(refsRaw.map((r) => String(r).trim()).filter((r) => /^\d{5,14}$/.test(r))));
  if (!refs.length) return [];
  const orders = await prisma.galaxusOrder.findMany({
    where: { OR: [{ galaxusOrderId: { in: refs } }, { orderNumber: { in: refs } }] },
    orderBy: { orderDate: "desc" },
    take: 5,
    select: ORDER_SELECT,
  });
  return buildFiles(orders, now);
}

/** Galaxus orders by their database ids, in chunks (the list of credit notes still to make). */
export async function loadGalaxusFilesByIds(ids: string[], opts: { now?: Date } = {}): Promise<GalaxusFile[]> {
  const now = opts.now ?? new Date();
  const out: GalaxusFile[] = [];
  for (let i = 0; i < ids.length; i += 40) {
    const orders = await prisma.galaxusOrder.findMany({ where: { id: { in: ids.slice(i, i + 40) } }, select: ORDER_SELECT });
    out.push(...(await buildFiles(orders, now)));
  }
  return out;
}

/** Galaxus orders of a customer e-mail (direct deliveries carry the end customer's address). */
export async function loadGalaxusFilesByEmail(email: string, opts: { now?: Date } = {}): Promise<GalaxusFile[]> {
  const now = opts.now ?? new Date();
  const e = String(email ?? "").trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) return [];
  const orders = await prisma.galaxusOrder.findMany({
    where: { OR: [{ customerEmail: { equals: e, mode: "insensitive" } }, { recipientEmail: { equals: e, mode: "insensitive" } }] },
    orderBy: { orderDate: "desc" },
    take: 5,
    select: ORDER_SELECT,
  });
  return buildFiles(orders, now);
}

type OrderRow = Awaited<ReturnType<typeof prisma.galaxusOrder.findMany<{ select: typeof ORDER_SELECT }>>>[number];

async function buildFiles(orders: OrderRow[], now: Date): Promise<GalaxusFile[]> {
  if (!orders.length) return [];
  const names = orders.flatMap((o) => [o.orderNumber, o.galaxusOrderId].filter((v): v is string => Boolean(v)));
  const [units, requests, returns, notes] = await Promise.all([
    prisma.orderBookUnit.findMany({
      where: { orderKey: { in: orders.map((o) => o.id) } },
      orderBy: [{ lineRef: "asc" }, { unitIndex: "asc" }],
      select: { lineRef: true, unitIndex: true, state: true, stateAt: true, supplierName: true, purchasedAt: true, eta: true, tracking: true, outTracking: true, supplyCancelledAt: true },
    }),
    listSavRequests({ orderNames: names, limit: 50 }).catch(() => [] as SavRequestRow[]),
    prisma.marketplaceReturn.findMany({
      where: { platform: "galaxus", externalOrderId: { in: names } },
      select: { externalOrderId: true, externalReturnId: true, localStatus: true, createdAt: true, returnLabelNumber: true },
    }),
    prisma.savAction.findMany({
      where: { action: CREDIT_NOTE_ACTION, status: "DONE", shopifyOrderId: { in: orders.map((o) => o.galaxusOrderId) } },
      orderBy: { createdAt: "asc" },
      select: { shopifyOrderId: true, mode: true, note: true, amount: true, createdAt: true, result: true, requestId: true },
    }),
  ]);
  return orders.map((o) => {
    const file = factsOf(o, units, returns, notes);
    // Questions are stored under "#<number>" (normalizeOrderName), whichever of the two numbers was typed.
    const mine = requests.filter((r) => [o.orderNumber, o.galaxusOrderId].some((n) => n && r.orderName.replace(/^#/, "") === n));
    return { ...file, assessment: assessGalaxusOrder(file, now), requests: mine };
  });
}

type UnitRow = {
  lineRef: string;
  unitIndex: number;
  state: string;
  stateAt: Date;
  supplierName: string | null;
  purchasedAt: Date | null;
  eta: Date | null;
  tracking: string | null;
  outTracking: string | null;
  supplyCancelledAt: Date | null;
};
type NoteRow = { shopifyOrderId: string | null; mode?: string | null; note: string | null; amount: unknown; createdAt: Date; result: unknown; requestId: string | null };
type ReturnRow = { externalOrderId: string; externalReturnId: string; localStatus: string; createdAt: Date; returnLabelNumber: string | null };

const gtinKey = (g: string | null | undefined) => String(g ?? "").replace(/\D/g, "").replace(/^0+/, "");

/** Pure once the rows are read: the order as the SAV needs it. Exported for the tests. */
export function factsOf(o: OrderRow, allUnits: UnitRow[], allReturns: ReturnRow[], allNotes: NoteRow[] = []): GalaxusFacts {
  const lineRows = o.lines as unknown as Array<Record<string, any>>;
  // What was invoiced, line by line, and under which invoice number.
  const invoicedQty = new Map<string, number>();
  const invoices: GalaxusFacts["invoices"] = [];
  let invoicedShipping = 0;
  for (const f of o.ediFiles.filter((f) => f.docType === "INVO")) {
    const lineIds: string[] = [];
    for (const item of itemsOf(f.payloadJson)) {
      const lineId = matchPayloadItemToOrderLineId(item, lineRows as any);
      if (!lineId) continue;
      invoicedQty.set(lineId, (invoicedQty.get(lineId) ?? 0) + Math.max(0, num(item.quantity)));
      lineIds.push(lineId);
    }
    const charge = num((f.payloadJson as { deliveryCharge?: unknown } | null)?.deliveryCharge);
    invoicedShipping += charge;
    invoices.push({ number: invoiceIdOf(f.payloadJson), at: f.createdAt.toISOString(), lineIds, shipping: r2(charge) });
  }
  const shippedByLine = new Map<string, number>();
  for (const l of lineRows) {
    const byGtin = o.shipments.reduce((n, s) => n + s.items.filter((i) => gtinKey(i.gtin14) === gtinKey(l.gtin)).reduce((m, i) => m + i.quantity, 0), 0);
    shippedByLine.set(l.id, l.warehouseMarkedShippedAt ? l.quantity : Math.min(l.quantity, byGtin));
  }
  const lines: GalaxusLineFacts[] = lineRows.map((l) => {
    const net = num(l.unitNetPrice);
    // The stored rate is often 0 while Galaxus gave the tax per unit: the invoice derives the rate from it (galaxus/edi/mapper.ts).
    const taxPerUnit = l.taxAmountPerUnit === null || l.taxAmountPerUnit === undefined ? null : num(l.taxAmountPerUnit);
    const vat = num(l.vatRate) === 0 && taxPerUnit !== null && taxPerUnit > 0 && net > 0 ? r2((taxPerUnit / net) * 100) : num(l.vatRate);
    const unitVat = taxPerUnit !== null && taxPerUnit > 0 ? r2(taxPerUnit) : r2((net * vat) / 100);
    const units: GalaxusUnitFacts[] = allUnits
      .filter((u) => u.lineRef === l.id)
      .map((u) => ({ index: u.unitIndex, state: u.state, since: u.stateAt.toISOString(), supplier: u.supplierName, purchasedAt: iso(u.purchasedAt), eta: iso(u.eta), inboundTracking: u.tracking, outTracking: u.outTracking }));
    return {
      id: l.id,
      lineNumber: l.lineNumber,
      title: String(l.productName),
      size: l.size ? String(l.size) : null,
      gtin: l.gtin ? String(l.gtin) : null,
      quantity: num(l.quantity),
      vatRate: vat,
      unitNet: net,
      unitVat,
      unitGross: r2(net + unitVat),
      promisedBy: iso(l.arrivalDateEnd),
      closedAt: iso(l.closedAt),
      closedReason: l.closedReason ? String(l.closedReason) : null,
      // The parcels' GTINs, or the order book when its units say they left (a line split over several parcels).
      shipped: Math.min(num(l.quantity), Math.max(shippedByLine.get(l.id) ?? 0, units.filter((u) => UNIT_LEFT_STATES.has(u.state)).length)),
      invoiced: invoicedQty.get(l.id) ?? 0,
      units,
    };
  });
  const cancelRequests = o.statusEvents
    .filter((e) => e.type === "CANCEL_REQUEST")
    .map((e) => {
      const answer = o.ediFiles.find((f) => f.docType === "CANR" && f.createdAt >= e.createdAt);
      const accepted = answer ? Boolean((answer.payloadJson as { anyAccepted?: unknown } | null)?.anyAccepted) : null;
      return { at: e.createdAt.toISOString(), answeredAt: iso(answer?.createdAt), accepted };
    });
  const eoln = o.ediFiles.filter((f) => f.docType === "EOLN").map((f) => f.createdAt.toISOString());
  const direct = o.deliveryType !== "warehouse_delivery";
  const names = [o.orderNumber, o.galaxusOrderId].filter((v): v is string => Boolean(v));
  return {
    id: o.id,
    orderNumber: o.orderNumber ?? o.galaxusOrderId,
    galaxusOrderId: o.galaxusOrderId,
    direct,
    express: Boolean(o.expressDelivery),
    orderedAt: o.orderDate.toISOString(),
    customer: direct ? [o.recipientName ?? o.customerName, o.recipientCity ?? o.customerCity].filter(Boolean).join(", ") : "Entrepôt Galaxus",
    language: o.language ?? null,
    cancelledAt: iso(o.cancelledAt),
    cancelReason: o.cancelReason ?? null,
    lines,
    shipments: o.shipments
      .filter((s) => s.trackingNumber || s.shippedAt || s.delrSentAt)
      .map((s) => ({
        tracking: s.trackingNumber,
        carrier: s.carrierFinal ?? s.carrierRaw ?? null,
        trackingUrl: s.trackingNumber && looksLikeSwissPostIdent(s.trackingNumber) ? buildSwissPostTrackingUrl(s.trackingNumber) : null,
        shippedAt: iso(s.shippedAt ?? s.delrSentAt),
        toldGalaxusAt: s.delrStatus === "UPLOADED" ? iso(s.delrSentAt) : null,
      })),
    invoices,
    invoicedShipping: r2(invoicedShipping),
    cancelRequests,
    supplierCancelsSentAt: eoln,
    returns: allReturns
      .filter((r) => names.includes(r.externalOrderId))
      .map((r) => ({ kind: r.externalReturnId.startsWith("undeliverable:") ? ("UNDELIVERABLE" as const) : ("RETURN" as const), status: r.localStatus, at: r.createdAt.toISOString(), parcel: r.returnLabelNumber })),
    creditNotes: allNotes
      .filter((n) => n.shopifyOrderId === o.galaxusOrderId)
      .map((n) => {
        const res = (n.result ?? {}) as { lines?: { lineId?: unknown; quantity?: unknown }[]; shipping?: unknown };
        const settled = n.mode === SETTLED_MODE;
        return {
          number: settled ? "" : String(n.note ?? ""),
          settled,
          at: n.createdAt.toISOString(),
          amount: num(String(n.amount ?? 0)),
          lines: (Array.isArray(res.lines) ? res.lines : []).map((l) => ({ lineId: String(l.lineId ?? ""), quantity: num(l.quantity) })),
          shipping: res.shipping === true,
          requestId: n.requestId ?? null,
        };
      }),
  };
}

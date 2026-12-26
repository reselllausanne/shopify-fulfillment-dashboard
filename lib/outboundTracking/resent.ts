import { prisma } from "@/app/lib/prisma";
import { shopifyGraphQL } from "@/lib/shopifyAdmin";
import { closeReturnTasksForFile } from "@/lib/sav/tasks";
import { UNDELIVERABLE_KIND } from "./rules";

/**
 * A parcel that came back undelivered (wrong address) and was sent again is not a return: the customer has, or will
 * have, his article. Often the second label is made outside the app and its number added to the Shopify fulfillment, so
 * nothing here knew: the file stayed « à rembourser », its SAV task stayed open, the order sheet refused a real return
 * and gave the customer the old number (order #7901, 2026-12-26).
 *
 * Read from Shopify, the only place that always has the second number. Once seen, our file is closed (canceled, with
 * the new number), its task too, and the new parcel is followed like any other.
 */

export type ShippedParcel = { createdAt: string | null; status?: string | null; trackingInfo?: ({ number?: string | null } | null)[] | null };
export type ResentParcel = { trackingNumber: string };

export const compactNumber = (v: string | null | undefined): string => String(v ?? "").replace(/[^0-9A-Za-z]/g, "").toUpperCase();

/**
 * Pure. The number the order left with again, or null.
 * - another number beside the one that came back, on the same fulfillment: that is how a resend is written by hand;
 * - or a fulfillment made after the parcel was announced back to us.
 * Another parcel of the same order sent before that is not a resend (an order in two parcels).
 */
export function resentParcel(input: { returnedNumber: string | null | undefined; returnedAt: string | Date | null | undefined; fulfillments: ShippedParcel[] }): ResentParcel | null {
  const back = compactNumber(input.returnedNumber);
  if (!back) return null;
  const returnedAt = input.returnedAt ? new Date(input.returnedAt).getTime() : NaN;
  const live = input.fulfillments.filter((f) => !/^(cancelled|error|failure)$/i.test(String(f.status ?? "")));
  const numbers = (f: ShippedParcel) => (f.trackingInfo ?? []).map((t) => String(t?.number ?? "").trim()).filter(Boolean);
  for (const f of live) {
    const all = numbers(f);
    if (!all.some((n) => compactNumber(n) === back)) continue;
    const others = all.filter((n) => compactNumber(n) !== back);
    if (others.length) return { trackingNumber: others[others.length - 1] };
  }
  if (Number.isNaN(returnedAt)) return null;
  const later = live
    .filter((f) => f.createdAt && new Date(f.createdAt).getTime() > returnedAt)
    .sort((a, b) => new Date(b.createdAt!).getTime() - new Date(a.createdAt!).getTime())
    .flatMap(numbers)
    .filter((n) => compactNumber(n) !== back);
  return later.length ? { trackingNumber: later[0] } : null;
}

const FULFILLMENTS = /* GraphQL */ `
  query ResentParcel($q: String!) {
    orders(first: 1, query: $q) { nodes { name fulfillments { createdAt status trackingInfo { number } } } }
  }
`;

/** A file nobody has refunded or refused yet. */
const OPEN_STATUSES = ["pending_receipt", "failed", "inspected"];

export type SettledResend = { orderName: string; returnedNumber: string; trackingNumber: string };

/**
 * Closes the « colis revenu » files of Shopify orders that left again. One order when `orderName` is given (the SAV is
 * looking at it), else every open one. Never throws for one order: the others go on, the next pass tries again.
 */
export async function settleResentParcels(opts: { orderName?: string; now?: Date } = {}): Promise<SettledResend[]> {
  const now = opts.now ?? new Date();
  const files = await prisma.marketplaceReturn.findMany({
    where: { platform: "shopify", returnReasonCode: UNDELIVERABLE_KIND, localStatus: { in: OPEN_STATUSES }, ...(opts.orderName ? { externalOrderId: opts.orderName } : {}) },
    select: { id: true, externalOrderId: true, returnLabelNumber: true, localStatus: true, rawJson: true, auditLogJson: true },
    orderBy: { createdAt: "asc" },
    take: 50,
  });
  const settled: SettledResend[] = [];
  for (const file of files) {
    try {
      const raw = (file.rawJson && typeof file.rawJson === "object" && !Array.isArray(file.rawJson) ? file.rawJson : {}) as Record<string, any>;
      const res = await shopifyGraphQL<{ orders?: { nodes?: { name: string; fulfillments?: ShippedParcel[] }[] } }>(FULFILLMENTS, { q: `name:${file.externalOrderId}` });
      const order = res.data?.orders?.nodes?.find((o) => o.name === file.externalOrderId);
      if (res.errors?.length || !order) continue;
      const again = resentParcel({ returnedNumber: file.returnLabelNumber, returnedAt: raw.parcel?.returnedAt ?? null, fulfillments: order.fulfillments ?? [] });
      if (!again) continue;
      const at = now.toISOString();
      const done = await prisma.marketplaceReturn.updateMany({
        where: { id: file.id, localStatus: file.localStatus },
        data: {
          localStatus: "canceled",
          completedAt: now,
          rawJson: { ...raw, resent: { trackingNumber: again.trackingNumber, seenAt: at } },
          auditLogJson: [...(Array.isArray(file.auditLogJson) ? (file.auditLogJson as object[]) : []), { at, step: "undeliverable_resent", ok: true, source: "shopify-fulfillment", trackingNumber: again.trackingNumber }],
        },
      });
      if (done.count !== 1) continue;
      await closeReturnTasksForFile(file.id, `Renvoyé au client, colis ${again.trackingNumber}.`, "suivi-colis");
      await followAgain(file.externalOrderId, again.trackingNumber, now);
      settled.push({ orderName: file.externalOrderId, returnedNumber: String(file.returnLabelNumber ?? ""), trackingNumber: again.trackingNumber });
    } catch (err) {
      console.warn("[outbound-tracking] resend not settled", file.externalOrderId, err instanceof Error ? err.message.split("\n")[0] : String(err));
    }
  }
  return settled;
}

/** The second parcel is followed at Swiss Post like the first one: it can come back too. */
async function followAgain(orderName: string, trackingNumber: string, now: Date): Promise<void> {
  const key = compactNumber(trackingNumber);
  if (!/^99\d{16}$/.test(key)) return;
  await prisma.outboundParcelTracking.createMany({ data: [{ key, trackingNumber, channel: "SHOPIFY", orderName, orderRef: orderName, portalRef: null, shippedAt: now }], skipDuplicates: true });
}

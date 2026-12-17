/**
 * Galaxus Partner Integration Tests (PIT): answer the test orders Galaxus placed in the TEST folder.
 *
 * Reads GORDP_* and GCANP_* from the test inbox, builds ORDR (with arrival dates), CANR, EOLN, DELR and INVO in
 * memory and uploads them to the test outbox. Nothing is written in our database and the inbox files are left in
 * place (Galaxus keeps test files; the validation report comes by mail within ~15 minutes).
 *
 * Quantities tell one coherent story per order: units Galaxus asked to cancel (CANP) and that we accept (CANR) and
 * units we cancel ourselves (EOLN, `--eoln N` on the `--order`) are not shipped: DELR and INVO carry the rest.
 *
 * Galaxus registers the dispatch note before it accepts the invoice ("send the DELR before the invoice", PIT 2026-12-17):
 * when DELR and INVO are both sent, the INVO is uploaded only once the DELR has left the outbox, plus a delay.
 *
 * Run inside the EDI worker container, with the TEST directories:
 *   GALAXUS_SFTP_IN_DIR=/OrderData_CH/Test/dg2partner GALAXUS_SFTP_OUT_DIR=/OrderData_CH/Test/partner2dg \
 *     npx tsx scripts/galaxus-edi-pit.ts [--dry-run] [--out /tmp/pit] [--only ORDR,CANR,EOLN,DELR,INVO] [--order 106445643]
 *                                        [--eoln 1] [--wait-min 30] [--invo-delay-min 10]
 *
 * Refuses to run unless both directories contain "/Test/".
 */
import fs from "node:fs/promises";
import path from "node:path";
import {
  buildCancelResponse,
  buildDispatchNotification,
  buildInvoice,
  buildOrderResponse,
  buildOutOfStockNotice,
  cancelItemsFromLines,
} from "@/galaxus/edi/documents";
import { parseOrderFromXml } from "@/galaxus/edi/service";
import { decideCancelRequest, parseCancelRequestFromXml, type CancelLineFacts } from "@/galaxus/edi/cancelRequest";
import { GALAXUS_SFTP_HOST, GALAXUS_SFTP_IN_DIR, GALAXUS_SFTP_OUT_DIR, GALAXUS_SFTP_PASSWORD, GALAXUS_SFTP_PORT, GALAXUS_SFTP_USER, GALAXUS_SUPPLIER_ID, assertSftpConfig } from "@/galaxus/edi/config";
import { downloadRemoteFile, listRemoteFiles, uploadTempThenRename, withSftp } from "@/galaxus/edi/sftpClient";
import type { GalaxusOrderInput } from "@/galaxus/orders/types";
import type { GalaxusOrder, GalaxusOrderLine, Shipment } from "@prisma/client";

type Args = { dryRun: boolean; out: string; only: Set<string>; order: string | null; eoln: number; waitMin: number; invoDelayMin: number };

const ALL_TYPES = ["ORDR", "CANR", "EOLN", "DELR", "INVO"] as const;

function parseArgs(argv: string[]): Args {
  const args: Args = { dryRun: false, out: "/tmp/galaxus-pit", only: new Set(["ORDR", "DELR", "INVO", "CANR"]), order: null, eoln: 0, waitMin: 30, invoDelayMin: 10 };
  let onlyGiven = false;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--dry-run") args.dryRun = true;
    else if (a === "--out") args.out = argv[++i];
    else if (a === "--only") {
      args.only = new Set(argv[++i].split(",").map((s) => s.trim().toUpperCase()));
      onlyGiven = true;
    } else if (a === "--order") args.order = argv[++i];
    else if (a === "--eoln") args.eoln = Math.max(0, Math.floor(Number(argv[++i]) || 0));
    else if (a === "--wait-min") args.waitMin = Math.max(0, Number(argv[++i]) || 0);
    else if (a === "--invo-delay-min") args.invoDelayMin = Math.max(0, Number(argv[++i]) || 0);
    else throw new Error(`Unknown argument ${a}`);
  }
  for (const t of args.only) if (!(ALL_TYPES as readonly string[]).includes(t)) throw new Error(`Unknown document type ${t} (use ${ALL_TYPES.join(",")})`);
  if (args.eoln > 0 && !args.order) throw new Error("--eoln needs --order <galaxusOrderId>: the units come off that order's first open line");
  if (args.eoln > 0 && !onlyGiven) args.only.add("EOLN");
  return args;
}

const addDays = (d: Date, n: number) => new Date(d.getTime() + n * 86_400_000);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const r2 = (n: number) => Math.round(n * 100) / 100;

/** An order as the builders read it, from the parsed ORDP; ids are local to this run. */
function orderFromInput(input: GalaxusOrderInput): GalaxusOrder & { lines: GalaxusOrderLine[]; shipments: Shipment[] } {
  const now = new Date();
  const orderId = `pit-${input.galaxusOrderId}`;
  const lines = input.lines.map((l, i) => ({
    id: `${orderId}-l${l.lineNumber ?? i + 1}`,
    orderId,
    lineNumber: l.lineNumber ?? i + 1,
    supplierPid: l.supplierPid ?? null,
    buyerPid: l.buyerPid ?? null,
    orderUnit: l.orderUnit ?? "C62",
    supplierSku: l.supplierSku ?? null,
    supplierVariantId: l.supplierVariantId ?? null,
    productName: l.productName,
    description: l.description ?? null,
    size: l.size ?? null,
    gtin: l.gtin ?? null,
    providerKey: l.providerKey ?? l.supplierPid ?? null,
    quantity: l.quantity,
    qtyConfirmed: l.quantity,
    vatRate: l.vatRate,
    taxAmountPerUnit: l.taxAmountPerUnit ?? null,
    unitNetPrice: l.unitNetPrice,
    lineNetAmount: l.lineNetAmount,
    priceLineAmount: l.priceLineAmount ?? null,
    currencyCode: l.currencyCode ?? input.currencyCode ?? "CHF",
    arrivalDateStart: null,
    arrivalDateEnd: null,
    closedAt: null,
    closedReason: null,
    warehouseMarkedShippedAt: null,
    createdAt: now,
    updatedAt: now,
  })) as unknown as GalaxusOrderLine[];
  const order = {
    id: orderId,
    galaxusOrderId: input.galaxusOrderId,
    orderNumber: input.orderNumber ?? null,
    orderDate: new Date(input.orderDate),
    generationDate: input.generationDate ? new Date(input.generationDate) : null,
    language: input.language ?? null,
    deliveryDate: input.deliveryDate ? new Date(input.deliveryDate) : null,
    currencyCode: input.currencyCode ?? "CHF",
    customerName: input.customerName,
    customerAddress1: input.customerAddress1,
    customerAddress2: input.customerAddress2 ?? null,
    customerPostalCode: input.customerPostalCode,
    customerCity: input.customerCity,
    customerCountry: input.customerCountry,
    customerCountryCode: input.customerCountryCode ?? null,
    customerEmail: input.customerEmail ?? null,
    customerVatId: input.customerVatId ?? null,
    recipientName: input.recipientName ?? null,
    recipientAddress1: input.recipientAddress1 ?? null,
    recipientAddress2: input.recipientAddress2 ?? null,
    recipientPostalCode: input.recipientPostalCode ?? null,
    recipientCity: input.recipientCity ?? null,
    recipientCountry: input.recipientCountry ?? null,
    recipientCountryCode: input.recipientCountryCode ?? null,
    recipientEmail: input.recipientEmail ?? null,
    recipientPhone: input.recipientPhone ?? null,
    referencePerson: input.referencePerson ?? null,
    yourReference: input.yourReference ?? null,
    afterSalesHandling: Boolean(input.afterSalesHandling),
    customerType: input.customerType ?? null,
    deliveryType: input.deliveryType ?? null,
    expressDelivery: false,
    isCollectiveOrder: input.isCollectiveOrder ?? null,
    physicalDeliveryNoteRequired: input.physicalDeliveryNoteRequired ?? null,
    saturdayDeliveryAllowed: input.saturdayDeliveryAllowed ?? null,
    endCustomerOrderReference: input.endCustomerOrderReference ?? null,
    buyerIdRef: input.buyerIdRef ?? null,
    supplierIdRef: input.supplierIdRef ?? null,
    supplierOrderId: `PIT-${input.galaxusOrderId}`,
    ordrSentAt: null,
    ordrMode: null,
    ingestedAt: null,
    ordrStatus: null,
    ordrLastAttemptAt: null,
    ordrLastError: null,
    archivedAt: null,
    cancelledAt: null,
    cancelReason: null,
    buyerPartyId: input.buyerPartyId ?? null,
    buyerPartyGln: input.buyerPartyGln ?? null,
    supplierPartyId: input.supplierPartyId ?? null,
    deliveryPartyId: input.deliveryPartyId ?? null,
    marketplacePartyId: input.marketplacePartyId ?? null,
    createdAt: now,
    updatedAt: now,
    lines,
    shipments: [],
  } as unknown as GalaxusOrder & { lines: GalaxusOrderLine[]; shipments: Shipment[] };
  return order;
}

/** A Swiss Post style parcel number for the test dispatch note (18 digits, as on a real label). */
function testParcelNumber(orderId: string): string {
  const digits = orderId.replace(/\D/g, "").padStart(10, "0").slice(-10);
  return `99002${digits}123`.padEnd(18, "0").slice(0, 18);
}

/** The same line with fewer units; amounts follow the quantity so the invoice adds up. */
function lineWithQuantity(line: GalaxusOrderLine, quantity: number): GalaxusOrderLine {
  const unitNet = Number(line.unitNetPrice);
  const net = r2(unitNet * quantity);
  return { ...line, quantity, qtyConfirmed: quantity, lineNetAmount: net, priceLineAmount: net } as unknown as GalaxusOrderLine;
}

type Doc = { docType: string; filename: string; content: string; order: string };

async function main() {
  const args = parseArgs(process.argv.slice(2));
  assertSftpConfig();
  if (!/\/Test\//.test(GALAXUS_SFTP_IN_DIR) || !/\/Test\//.test(GALAXUS_SFTP_OUT_DIR)) {
    throw new Error(`PIT runs only against the Test folders (in=${GALAXUS_SFTP_IN_DIR}, out=${GALAXUS_SFTP_OUT_DIR}).`);
  }
  const sftp = { host: GALAXUS_SFTP_HOST, port: GALAXUS_SFTP_PORT, username: GALAXUS_SFTP_USER, password: GALAXUS_SFTP_PASSWORD };
  const now = new Date();

  const files = await withSftp(sftp, async (client) => {
    const list = await listRemoteFiles(client, GALAXUS_SFTP_IN_DIR);
    const out: Array<{ name: string; xml: string }> = [];
    for (const f of list) {
      if (!/^G(ORDP|CANP)_/i.test(f.name)) continue;
      out.push({ name: f.name, xml: await downloadRemoteFile(client, f.path) });
    }
    return out;
  });
  const ordps = files.filter((f) => f.name.startsWith("GORDP_"));
  const canps = files.filter((f) => f.name.startsWith("GCANP_"));
  console.log(`[PIT] inbox ${GALAXUS_SFTP_IN_DIR}: ${ordps.length} ORDP, ${canps.length} CANP`);

  const documents: Doc[] = [];
  for (const f of ordps) {
    const input = parseOrderFromXml(f.xml, f.name.split("_")[2]?.replace(/\.xml$/i, "") ?? "");
    if (args.order && input.galaxusOrderId !== args.order) continue;
    const order = orderFromInput(input);
    const label = `${input.galaxusOrderId} (${input.deliveryType ?? "?"}, ${order.lines.length} line${order.lines.length > 1 ? "s" : ""})`;
    const gtins = order.lines.map((l) => l.gtin).filter((g): g is string => Boolean(g));

    // 1. What Galaxus asked to cancel (CANP) and what we answer (CANR). Test orders: nothing bought, so every
    //    requested item is accepted, and those units are not shipped.
    const facts: CancelLineFacts[] = order.lines.map((l) => ({
      id: l.id, lineNumber: l.lineNumber, supplierPid: l.supplierPid, providerKey: l.providerKey, gtin: l.gtin, quantity: l.quantity, closedAt: null, boughtUnits: 0, shippedUnits: 0,
    }));
    const cancelledByLine = new Map<string, number>();
    for (const c of canps) {
      const request = parseCancelRequestFromXml(c.xml, "");
      if (request.orderId !== input.galaxusOrderId) continue;
      const decisions = decideCancelRequest(request, facts);
      for (const d of decisions) if (d.accepted && d.lineId) cancelledByLine.set(d.lineId, (cancelledByLine.get(d.lineId) ?? 0) + d.quantity);
      if (args.only.has("CANR")) {
        const canr = buildCancelResponse(order, decisions.map((d) => ({ supplierPid: d.item.supplierPid, gtin: d.item.gtin, buyerPid: d.item.buyerPid, quantity: d.quantity, accepted: d.accepted, comment: d.comment })), { supplierId: GALAXUS_SUPPLIER_ID });
        documents.push({ ...canr, order: `${label} ← ${c.name}` });
      }
    }

    // 2. Units we cannot deliver (EOLN), off the first line that still has open units.
    const eolnByLine = new Map<string, number>();
    if (args.eoln > 0 && args.order === input.galaxusOrderId) {
      const target = order.lines.find((l) => l.quantity - (cancelledByLine.get(l.id) ?? 0) > 0);
      if (!target) throw new Error(`[PIT] ${input.galaxusOrderId}: no open unit left for the EOLN`);
      const open = target.quantity - (cancelledByLine.get(target.id) ?? 0);
      if (args.eoln > open) throw new Error(`[PIT] ${input.galaxusOrderId}: --eoln ${args.eoln} but only ${open} open unit(s) on line ${target.lineNumber}`);
      eolnByLine.set(target.id, args.eoln);
      if (args.only.has("EOLN")) {
        const eoln = buildOutOfStockNotice(order, cancelItemsFromLines([target], { [target.id]: args.eoln }), { supplierId: GALAXUS_SUPPLIER_ID });
        documents.push({ ...eoln, order: label });
      }
    }

    // 3. What is shipped and invoiced: the rest.
    const shipLines = order.lines
      .map((l) => lineWithQuantity(l, l.quantity - (cancelledByLine.get(l.id) ?? 0) - (eolnByLine.get(l.id) ?? 0)))
      .filter((l) => l.quantity > 0);
    for (const l of order.lines) {
      const c = cancelledByLine.get(l.id) ?? 0;
      const e = eolnByLine.get(l.id) ?? 0;
      console.log(`[PIT] ${input.galaxusOrderId} line ${l.lineNumber}: ordered ${l.quantity}, cancelled by Galaxus ${c}, cancelled by us ${e}, shipped ${l.quantity - c - e}`);
    }

    if (args.only.has("ORDR")) {
      const arrivalByGtin = Object.fromEntries(gtins.map((g) => [g, { start: addDays(now, 5), end: addDays(now, 7) }]));
      const ordr = buildOrderResponse(order, order.lines, { supplierId: GALAXUS_SUPPLIER_ID, status: "ACCEPTED", ordrMode: "WITH_ARRIVAL_DATES", arrivalByGtin });
      documents.push({ ...ordr, order: label });
    }

    // The dispatch note id must never repeat (Galaxus DELR spec) but an INVO sent in a later run the same day
    // must still reference it: one id per order and day.
    const parcel = testParcelNumber(input.galaxusOrderId);
    const shipment = {
      id: `pit-ship-${input.galaxusOrderId}`,
      orderId: order.id,
      shipmentId: parcel,
      trackingNumber: parcel,
      packageId: parcel,
      carrierFinal: "swisspost",
      dispatchNotificationId: `PIT-DELR-${input.galaxusOrderId}-${now.toISOString().slice(0, 10).replace(/-/g, "")}`,
      shippedAt: now,
      deliveryType: input.deliveryType ?? null,
    } as unknown as Shipment & { packageId: string; dispatchNotificationId: string; carrierFinal: string; trackingNumber: string };
    order.shipments = [shipment];

    if (!shipLines.length) {
      if (args.only.has("DELR") || args.only.has("INVO")) console.log(`[PIT] ${input.galaxusOrderId}: nothing left to ship, no DELR/INVO`);
      continue;
    }
    if (args.only.has("DELR")) {
      const items = shipLines.map((l) => ({
        supplierPid: l.supplierPid ?? l.providerKey ?? "",
        gtin14: (l.gtin ?? "").padStart(14, "0"),
        buyerPid: l.buyerPid ?? null,
        quantity: l.quantity,
        orderReferenceId: input.galaxusOrderId,
      }));
      const delr = buildDispatchNotification(order, [order], shipment, items, { supplierId: GALAXUS_SUPPLIER_ID });
      documents.push({ ...delr, order: label });
    }
    if (args.only.has("INVO")) {
      const invo = buildInvoice(order, shipLines, { supplierId: GALAXUS_SUPPLIER_ID, invoiceNoPartner: `PIT-${input.galaxusOrderId}` });
      documents.push({ ...invo, order: label });
    }
  }

  if (!documents.length) {
    console.log("[PIT] nothing to send");
    return;
  }
  await fs.mkdir(args.out, { recursive: true });
  for (const d of documents) await fs.writeFile(path.join(args.out, d.filename), d.content, "utf8");
  console.log(`[PIT] ${documents.length} documents written to ${args.out}`);
  for (const d of documents) console.log(`  ${d.docType.padEnd(4)} ${d.filename}  ${d.order}`);
  if (args.dryRun) {
    console.log("[PIT] dry run: nothing uploaded");
    return;
  }

  // Everything but the invoices first; Galaxus must register the DELR before it reads the INVO.
  const invoices = documents.filter((d) => d.docType === "INVO");
  const others = documents.filter((d) => d.docType !== "INVO");
  await withSftp(sftp, async (client) => {
    for (const d of others) {
      await uploadTempThenRename(client, GALAXUS_SFTP_OUT_DIR, d.filename, d.content);
      console.log(`[PIT] uploaded ${d.filename} → ${GALAXUS_SFTP_OUT_DIR}`);
    }
  });
  if (!invoices.length) return;

  const delrNames = others.filter((d) => d.docType === "DELR").map((d) => d.filename);
  if (delrNames.length) {
    const deadline = Date.now() + args.waitMin * 60_000;
    let pending = delrNames;
    while (pending.length && Date.now() < deadline) {
      await sleep(30_000);
      const names = new Set(await withSftp(sftp, async (client) => (await listRemoteFiles(client, GALAXUS_SFTP_OUT_DIR)).map((f) => f.name)));
      pending = pending.filter((n) => names.has(n));
      console.log(`[PIT] ${new Date().toISOString()} DELR still in outbox: ${pending.length}/${delrNames.length}`);
    }
    if (pending.length) {
      console.log(`[PIT] Galaxus has not picked up ${pending.length} DELR after ${args.waitMin} min; invoices NOT uploaded.`);
      console.log(`[PIT] send them later with: --only INVO${args.order ? ` --order ${args.order}` : ""}${args.eoln ? ` --eoln ${args.eoln}` : ""}`);
      process.exitCode = 2;
      return;
    }
    if (args.invoDelayMin > 0) {
      console.log(`[PIT] DELR picked up; waiting ${args.invoDelayMin} min before the invoices`);
      await sleep(args.invoDelayMin * 60_000);
    }
  }
  await withSftp(sftp, async (client) => {
    for (const d of invoices) {
      await uploadTempThenRename(client, GALAXUS_SFTP_OUT_DIR, d.filename, d.content);
      console.log(`[PIT] uploaded ${d.filename} → ${GALAXUS_SFTP_OUT_DIR}`);
    }
  });
}

main().catch((err) => {
  console.error("[PIT] failed:", err?.message ?? err);
  process.exitCode = 1;
});

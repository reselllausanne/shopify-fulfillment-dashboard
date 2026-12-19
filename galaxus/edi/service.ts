import { orderHasInvoiceBlock } from "@/galaxus/warehouse/supersedeWrongItemShipment";
import { galaxusLineVatRate } from "./vatRate";
import { holdCustomForOrder, holdForOrder } from "./invoiceHoldApply";
import { heldText } from "./invoiceHoldRules";
import { prisma } from "@/app/lib/prisma";
import { createHash, randomUUID } from "crypto";
import { ingestGalaxusOrders } from "@/galaxus/orders/ingest";
import { XMLParser } from "fast-xml-parser";
import {
  buildCancelResponse,
  buildInvoice,
  buildOrderResponse,
  buildOutOfStockNotice,
  buildCustomInvoice,
  cancelItemsFromLines,
  type CustomInvoiceLineInput,
} from "./documents";
import type { EdiCancelConfirmationItem, EdiCancelItem } from "./opentrans/cancel";
import { parseCancelRequestFromXml } from "./cancelRequest";
import { EdiDocType } from "./filenames";
import { assertSftpConfig, GALAXUS_SFTP_HOST, GALAXUS_SFTP_IN_DIR, GALAXUS_SFTP_OUT_DIR, GALAXUS_SFTP_PASSWORD, GALAXUS_SFTP_PORT, GALAXUS_SFTP_USER, GALAXUS_SUPPLIER_ID } from "./config";
import { downloadRemoteFile, listRemoteFiles, uploadTempThenRename, withSftp } from "./sftpClient";
import { upsertEdiFile } from "./ediFiles";
import {
  assertCustomInvoiceAllowed,
  assertOutgoingInvoiceAllowed,
  getInvoicedQuantitiesByOrderLineId,
  prepareOutgoingInvoiceLines,
} from "./invoiceCoverage";
import { getSupplierGateForOrder, placeSupplierOrderForGalaxusOrder } from "../supplier/orders";
import { uploadDelrForOrder } from "@/galaxus/warehouse/delr";

type IncomingResult = {
  file: string;
  status: "processed" | "skipped" | "error";
  message?: string;
  orderId?: string;
  galaxusOrderId?: string;
  deliveryType?: string;
};

/** Filter ORDP by Galaxus UDX.DG.DELIVERY_TYPE. CANP always processed. */
export type EdiIncomingDeliveryMode = "all" | "direct" | "warehouse";

export type PollIncomingEdiOptions = {
  /** default "all" — process every ORDP. "direct" / "warehouse" leave the other type on SFTP. */
  deliveryMode?: EdiIncomingDeliveryMode;
  /** Whole SFTP session timeout (default 45s). Raise for warehouse batches. */
  timeoutMs?: number;
};

function normalizeDeliveryType(value: unknown): string {
  return String(value ?? "")
    .trim()
    .toLowerCase();
}

function shouldProcessOrdByDeliveryMode(
  deliveryType: string | undefined,
  mode: EdiIncomingDeliveryMode
): boolean {
  if (mode === "all") return true;
  const dt = normalizeDeliveryType(deliveryType);
  const isDirect = dt === "direct_delivery";
  if (mode === "direct") return isDirect;
  // warehouse: everything that is not explicit direct (incl. missing / warehouse_delivery)
  return !isDirect;
}

type OutgoingResult = {
  docType: EdiDocType;
  filename: string;
  status: "uploaded" | "skipped" | "error";
  message?: string;
  shipmentId?: string;
};

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  removeNSPrefix: true,
});

function clampXml(xml: string, max = 200_000): string {
  if (xml.length <= max) return xml;
  return xml.slice(0, max);
}

function toSafeNumber(value: unknown, fallback = 0) {
  const num = typeof value === "number" ? value : Number(value);
  return Number.isFinite(num) ? num : fallback;
}

function buildInvoicePayloadItems(lines: any[], fallbackOrderRef: string) {
  return lines.map((line: any, index: number) => {
    const quantity = toSafeNumber(line?.quantity, 0);
    const unitNetPrice = toSafeNumber(line?.unitNetPrice, 0);
    const explicitLineNet = line?.lineNetAmount != null ? toSafeNumber(line.lineNetAmount, NaN) : NaN;
    const lineNetAmount = Number.isFinite(explicitLineNet)
      ? explicitLineNet
      : Number((unitNetPrice * quantity).toFixed(2));
    const orderLineId =
      line?.id != null
        ? String(line.id)
        : line?.orderLineId != null
          ? String(line.orderLineId)
          : null;
    return {
      lineNumber: toSafeNumber(line?.lineNumber, index + 1),
      description: String(line?.productName ?? line?.description ?? "Item"),
      quantity,
      unitNetPrice,
      lineNetAmount,
      vatRate: toSafeNumber(line?.vatRate, 0),
      supplierPid: line?.supplierPid ?? null,
      buyerPid: line?.buyerPid ?? null,
      gtin: line?.gtin ?? null,
      orderReferenceId: String(line?.orderReferenceId ?? fallbackOrderRef),
      orderLineId,
    };
  });
}

export async function pollIncomingEdi(
  options: PollIncomingEdiOptions = {}
): Promise<IncomingResult[]> {
  assertSftpConfig();
  const results: IncomingResult[] = [];
  const deliveryMode: EdiIncomingDeliveryMode = options.deliveryMode ?? "all";

  await withSftp(
    {
      host: GALAXUS_SFTP_HOST,
      port: GALAXUS_SFTP_PORT,
      username: GALAXUS_SFTP_USER,
      password: GALAXUS_SFTP_PASSWORD,
    },
    async (client) => {
      const files = await listRemoteFiles(client, GALAXUS_SFTP_IN_DIR);
      for (const file of files) {
        const existing = await (prisma as any).galaxusEdiFile.findUnique({
          where: { filename: file.name },
          select: { id: true, status: true },
        });
        if (existing?.status === "processed" || existing?.status === "skipped") {
          // Clear inbox leftovers so Direct Delivery auto-poll does not stall on stale files.
          await client.delete(file.path).catch(() => undefined);
          results.push({ file: file.name, status: "skipped", message: `already ${existing.status}` });
          continue;
        }

        let payloadJson: any = { filename: file.name };
        try {
          const xml = await downloadRemoteFile(client, file.path);
          payloadJson = { filename: file.name, rawXml: clampXml(xml), size: xml.length };
          const docType = detectDocType(file.name);
          if (!docType) {
            await upsertEdiFile({
              filename: file.name,
              direction: "IN",
              docType: "ORDP",
              status: "error",
              message: "Unknown doc type",
              payloadJson,
            });
            results.push({ file: file.name, status: "error", message: "Unknown doc type" });
            continue;
          }

          const orderIdFromName = extractOrderId(file.name);
          let ingestResult: { orderId: string; galaxusOrderId?: string } | null = null;
          let parsedDeliveryType: string | undefined;
          if (docType === "ORDP") {
            const orderInput = parseOrderFromXml(xml, orderIdFromName);
            parsedDeliveryType = normalizeDeliveryType(orderInput.deliveryType) || undefined;
            if (!shouldProcessOrdByDeliveryMode(parsedDeliveryType, deliveryMode)) {
              results.push({
                file: file.name,
                status: "skipped",
                message: `delivery_mode_filter:${deliveryMode}`,
                deliveryType: parsedDeliveryType,
                galaxusOrderId: orderInput.galaxusOrderId,
              });
              // Leave remote file for the other schedule (direct vs warehouse).
              continue;
            }
            const missingGtins = orderInput.lines.filter(
              (line) => !line.gtin || String(line.gtin).trim().length === 0
            );
            if (missingGtins.length > 0) {
              const missingLines = missingGtins
                .map((line) => line.lineNumber ?? "?")
                .slice(0, 20)
                .join(", ");
              payloadJson = {
                ...payloadJson,
                missingGtins: missingGtins.length,
                missingLineNumbers: missingLines,
              };
              orderInput.lines = orderInput.lines.filter(
                (line) => line.gtin && String(line.gtin).trim().length > 0
              );
            }
            if (orderInput.lines.length === 0) {
              throw new Error("ORDP has no lines with GTIN.");
            }
            const [ingestRow] = await ingestGalaxusOrders([orderInput]);
            if (ingestRow) {
              ingestResult = ingestRow;
              // Never block ORDR on supplier placement — DD must confirm first.
              await placeSupplierOrderForGalaxusOrder(ingestRow.orderId).catch((err: any) => {
                console.error("[EDI][IN] placeSupplier failed", {
                  orderId: ingestRow.orderId,
                  galaxusOrderId: ingestRow.galaxusOrderId,
                  error: err?.message ?? err,
                });
              });
            }
          } else if (docType === "CANP") {
            await recordCancelRequest(orderIdFromName, xml);
          } else {
            await upsertEdiFile({
              filename: file.name,
              direction: "IN",
              docType,
              status: "skipped",
              message: "Unsupported inbound doc",
              payloadJson: { filename: file.name },
            });
          }

          await upsertEdiFile({
            filename: file.name,
            direction: "IN",
            docType,
            status: "processed",
            orderRef: orderIdFromName,
            payloadJson,
          });

          await client.delete(file.path);
          results.push({
            file: file.name,
            status: "processed",
            orderId: ingestResult?.orderId ?? undefined,
            galaxusOrderId: ingestResult?.galaxusOrderId ?? undefined,
            deliveryType: parsedDeliveryType,
          });
        } catch (error: any) {
          await upsertEdiFile({
            filename: file.name,
            direction: "IN",
            docType: "ORDP",
            status: "error",
            message: error?.message,
            payloadJson,
          });
          results.push({ file: file.name, status: "error", message: error?.message });
        }
      }
    },
    { timeoutMs: options.timeoutMs }
  );

  return results;
}

export type OutgoingCancelOptions = {
  /** CANR: the answer per requested item (required for a CANR). */
  cancelDecisions?: EdiCancelConfirmationItem[];
  /** EOLN: the items we cannot deliver (default: every line of the order, whole). */
  eolnItems?: EdiCancelItem[];
  /** ORDR date update: list only the positions that have a date (see buildOrderResponse). */
  ordrAllowPartialDates?: boolean;
};

export async function sendOutgoingEdi(options: {
  orderId: string;
  types: EdiDocType[];
  ordrMode?: "WITH_ARRIVAL_DATES" | "WITHOUT_POSITIONS";
  force?: boolean;
  lineIds?: string[];
  lineQuantities?: Record<string, number>;
  deliveryCharge?: number | null;
} & OutgoingCancelOptions): Promise<OutgoingResult[]> {
  assertSftpConfig();
  const force = Boolean(options.force);
  const order =
    (await prisma.galaxusOrder.findUnique({
      where: { id: options.orderId },
      include: { lines: true, shipments: true },
    })) ??
    (await prisma.galaxusOrder.findUnique({
      where: { galaxusOrderId: options.orderId },
      include: { lines: true, shipments: true },
    }));

  if (!order) {
    throw new Error(`Order not found: ${options.orderId}`);
  }

  const shipment = order.shipments[0] ?? null;
  const lineIds =
    Array.isArray(options.lineIds) && options.lineIds.length > 0
      ? options.lineIds.map((id) => String(id))
      : null;
  const invoicedSoFar = await getInvoicedQuantitiesByOrderLineId(order.id, order.lines);
  const invoiceLines = prepareOutgoingInvoiceLines(
    order.lines,
    lineIds,
    options.lineQuantities,
    invoicedSoFar
  );
  const results: OutgoingResult[] = [];
  const runId = randomUUID();
  const destination = `sftp://${GALAXUS_SFTP_HOST}:${GALAXUS_SFTP_PORT}${GALAXUS_SFTP_OUT_DIR}`;

  const createManifest = async (payload: {
    exportType: string;
    filename: string;
    checksum?: string | null;
    uploadStatus: string;
    responseJson?: unknown;
  }) => {
    try {
      await (prisma as any).galaxusExportManifest.create({
        data: {
          runId,
          exportType: payload.exportType,
          supplierKeys: [],
          productCount: 0,
          checksum: payload.checksum ?? null,
          storagePointer: payload.filename ? `${GALAXUS_SFTP_OUT_DIR.replace(/\/$/, "")}/${payload.filename}` : null,
          destination,
          uploadStatus: payload.uploadStatus,
          responseJson: payload.responseJson ?? undefined,
        },
      });
    } catch {
      // ignore audit failures
    }
  };

  const gate = await getSupplierGateForOrder(order.id);
  const lockAll = !gate.ok && (gate.reason ?? "").toLowerCase().includes("unsupported supplier");
  await withSftp(
    {
      host: GALAXUS_SFTP_HOST,
      port: GALAXUS_SFTP_PORT,
      username: GALAXUS_SFTP_USER,
      password: GALAXUS_SFTP_PASSWORD,
    },
    async (client) => {
      for (const type of options.types) {
        try {
          const gatedTypes: EdiDocType[] = ["DELR", "INVO"];
          if (
            !force &&
            type !== "ORDR" &&
            (lockAll || (gatedTypes.includes(type) && (!gate.ok || !gate.allowedTypes.has(type))))
          ) {
            results.push({
              docType: type,
              filename: "",
              status: "skipped",
              message: gate.reason ?? "Supplier order not ready",
            });
            continue;
          }
          if (type === "DELR") {
            if (!order.ordrSentAt && !force) {
              results.push({
                docType: "DELR",
                filename: "",
                status: "skipped",
                message: "ORDR not sent yet",
              });
              continue;
            }
            const delrResults = await uploadDelrForOrder(order.id, { force });
            results.push(
              ...delrResults.map((res) => ({
                docType: "DELR" as const,
                filename: res.filename ?? "",
                status: res.status,
                message: res.message,
                shipmentId: res.shipmentId,
              }))
            );
            for (const delr of delrResults) {
              if (!delr.filename) continue;
              await createManifest({
                exportType: "edi-out",
                filename: delr.filename,
                checksum: null,
                uploadStatus: delr.status,
                responseJson: { shipmentId: delr.shipmentId, status: delr.status, message: delr.message },
              });
            }
            continue;
          }

          if (type === "INVO" && (await orderHasInvoiceBlock(order.id))) {
            results.push({
              docType: type,
              filename: "",
              status: "skipped",
              message: "INVO blocked for this order (INVOICE_BLOCKED): original invoice already sent, reship must not re-invoice.",
            });
            continue;
          }
          if (type === "INVO" && invoiceLines.length === 0) {
            results.push({
              docType: type,
              filename: "",
              status: "error",
              message: "No invoice lines selected",
            });
            continue;
          }
          if (type === "INVO" && !force) {
            const hasDelr = await (prisma as any).galaxusEdiFile.findFirst({
              where: {
                direction: "OUT",
                docType: "DELR",
                orderId: order.id,
                status: "uploaded",
              },
              select: { id: true },
            });
            const hasShipmentDelr = shipment
              ? await (prisma as any).galaxusEdiFile.findFirst({
                  where: {
                    direction: "OUT",
                    docType: "DELR",
                    shipmentId: shipment.id,
                    status: "uploaded",
                  },
                  select: { id: true },
                })
              : null;
            if (!hasDelr && !hasShipmentDelr) {
              results.push({
                docType: type,
                filename: "",
                status: "skipped",
                message: "INVO blocked: no DELR has been uploaded for this order yet. Ship first.",
              });
              continue;
            }
          }
          if (type === "INVO") {
            try {
              assertOutgoingInvoiceAllowed(order.lines, invoiceLines, invoicedSoFar);
            } catch (coverageErr: any) {
              results.push({
                docType: type,
                filename: "",
                status: "error",
                message: coverageErr?.message ?? "Invoice coverage check failed",
              });
              continue;
            }
          }

          // Applies with force too: the invoice screen always forces.
          let billedLines = invoiceLines;
          let heldNote: string | undefined;
          if (type === "INVO") {
            const hold = await holdForOrder(order, invoiceLines);
            billedLines = hold.lines;
            heldNote = hold.held.length ? heldText(hold.held) : undefined;
            if (billedLines.length === 0) {
              results.push({ docType: type, filename: "", status: "skipped", message: heldNote });
              continue;
            }
          }

          const alreadySent = await (prisma as any).galaxusEdiFile.findFirst({
            where: {
              direction: "OUT",
              docType: type,
              orderId: order.id,
            },
          });
          if (alreadySent?.filename) {
            const dir = GALAXUS_SFTP_OUT_DIR.replace(/\/$/, "");
            const path = `${dir}/${alreadySent.filename}`;
            await client.delete(path).catch(() => undefined);
          }

          const edi = await buildOutgoingXml(
            type,
            order,
            type === "INVO" ? billedLines : order.lines,
            {
              deliveryCharge: options.deliveryCharge,
              ordrMode: options.ordrMode,
              cancelDecisions: options.cancelDecisions,
              eolnItems: options.eolnItems,
              ordrAllowPartialDates: options.ordrAllowPartialDates,
            }
          );
          await uploadTempThenRename(client, GALAXUS_SFTP_OUT_DIR, edi.filename, edi.content);
          const checksum = createHash("sha256").update(edi.content).digest("hex");
          const payloadJson =
            type === "INVO"
              ? {
                  rawXml: clampXml(edi.content),
                  items: buildInvoicePayloadItems(billedLines, order.galaxusOrderId),
                  deliveryCharge: options.deliveryCharge ?? null,
                }
              : type === "CANR"
                ? {
                    items: options.cancelDecisions ?? [],
                    anyAccepted: (options.cancelDecisions ?? []).some((d) => d.accepted),
                  }
                : type === "EOLN"
                  ? { items: options.eolnItems ?? cancelItemsFromLines(order.lines) }
                  : type === "ORDR"
                    ? { ordrMode: edi.ordrMode ?? options.ordrMode ?? "WITHOUT_POSITIONS", arrival: edi.arrivalSent ?? {} }
                    : undefined;
          await upsertEdiFile({
            filename: edi.filename,
            direction: "OUT",
            docType: type,
            orderId: order.id,
            orderRef: order.galaxusOrderId,
            status: "uploaded",
            payloadJson,
          });
          await createManifest({
            exportType: "edi-out",
            filename: edi.filename,
            checksum,
            uploadStatus: "uploaded",
            responseJson: { orderId: order.id, docType: type },
          });
          results.push({ docType: type, filename: edi.filename, status: "uploaded", message: heldNote });
          if (type === "ORDR") {
            const ordrMode = edi.ordrMode ?? options.ordrMode ?? "WITHOUT_POSITIONS";
            await prisma.galaxusOrder.update({
              where: { id: order.id },
              data: {
                ordrSentAt: new Date(),
                ordrMode,
                ordrStatus: "SENT",
                ordrLastAttemptAt: new Date(),
                ordrLastError: null,
              } as unknown as Record<string, unknown>,
            });
          }
        } catch (error: any) {
          results.push({ docType: type, filename: "", status: "error", message: error?.message });
        }
      }
    }
  );

  return results;
}

export async function buildOutgoingEdiXml(options: {
  orderId: string;
  type: Exclude<EdiDocType, "DELR" | "ORDP" | "CANP">;
  force?: boolean;
  lineIds?: string[];
  lineQuantities?: Record<string, number>;
  deliveryCharge?: number | null;
}): Promise<{ filename: string; content: string }> {
  const order =
    (await prisma.galaxusOrder.findUnique({
      where: { id: options.orderId },
      include: { lines: true, shipments: true },
    })) ??
    (await prisma.galaxusOrder.findUnique({
      where: { galaxusOrderId: options.orderId },
      include: { lines: true, shipments: true },
    }));
  if (!order) {
    throw new Error(`Order not found: ${options.orderId}`);
  }
  const force = Boolean(options.force);
  const gate = await getSupplierGateForOrder(order.id);
  const gatedTypes: EdiDocType[] = ["ORDR", "INVO"];
  if (!force && gatedTypes.includes(options.type) && (!gate.ok || !gate.allowedTypes.has(options.type))) {
    throw new Error(gate.reason ?? "Supplier order not ready");
  }
  const lineIds =
    Array.isArray(options.lineIds) && options.lineIds.length > 0
      ? options.lineIds.map((id) => String(id))
      : null;
  const invoicedSoFar = await getInvoicedQuantitiesByOrderLineId(order.id, order.lines);
  const invoiceLines = prepareOutgoingInvoiceLines(
    order.lines,
    lineIds,
    options.lineQuantities,
    invoicedSoFar
  );
  if (options.type === "INVO" && (await orderHasInvoiceBlock(order.id))) {
    throw new Error("INVO blocked for this order (INVOICE_BLOCKED): original invoice already sent.");
  }
  if (options.type === "INVO" && invoiceLines.length === 0) {
    throw new Error("No invoice lines selected");
  }
  if (options.type === "INVO") {
    assertOutgoingInvoiceAllowed(order.lines, invoiceLines, invoicedSoFar);
  }
  let billedLines = invoiceLines;
  if (options.type === "INVO") {
    const hold = await holdForOrder(order, invoiceLines);
    billedLines = hold.lines;
    if (billedLines.length === 0) throw new Error(heldText(hold.held));
  }
  const edi = await buildOutgoingXml(
    options.type,
    order,
    options.type === "INVO" ? billedLines : order.lines,
    { deliveryCharge: options.deliveryCharge }
  );
  return { filename: edi.filename, content: edi.content };
}

async function loadOrderForCustomInvoice(
  baseOrderId: string,
  options?: { allowDirectDelivery?: boolean }
) {
  const order =
    (await prisma.galaxusOrder.findUnique({
      where: { id: baseOrderId },
      include: { shipments: true, lines: true },
    })) ??
    (await prisma.galaxusOrder.findUnique({
      where: { galaxusOrderId: baseOrderId },
      include: { shipments: true, lines: true },
    }));
  if (!order) {
    throw new Error(`Order not found: ${baseOrderId}`);
  }
  const deliveryType = String((order as any)?.deliveryType ?? "").toLowerCase();
  if (deliveryType === "direct_delivery" && !options?.allowDirectDelivery) {
    throw new Error("Custom invoices are only allowed for warehouse delivery orders.");
  }
  return order;
}

/** Build XML only (no SFTP). Use to preview / download before send. */
export async function buildCustomInvoicePreview(options: {
  baseOrderId: string;
  lines: CustomInvoiceLineInput[];
  deliveryCharge?: number | null;
  /** Skip order-line match / remaining-qty checks (wrong-delivery / purchasing invoices). */
  force?: boolean;
}): Promise<{ filename: string; content: string }> {
  const order = await loadOrderForCustomInvoice(options.baseOrderId, {
    allowDirectDelivery: Boolean(options.force),
  });
  if (!Array.isArray(options.lines) || options.lines.length === 0) {
    throw new Error("At least one invoice line is required.");
  }
  if (!options.force) {
    if (await orderHasInvoiceBlock(order.id)) {
      throw new Error("INVO blocked for this order (INVOICE_BLOCKED). Use force for a wrong-delivery invoice.");
    }
    const invoicedSoFar = await getInvoicedQuantitiesByOrderLineId(order.id, order.lines);
    assertCustomInvoiceAllowed(order.lines, options.lines, invoicedSoFar);
  }
  const hold = await holdCustomForOrder(order, options.lines);
  if (hold.lines.length === 0) throw new Error(heldText(hold.held));
  const edi = buildCustomInvoice(order, hold.lines, {
    supplierId: GALAXUS_SUPPLIER_ID,
    deliveryCharge: options.deliveryCharge,
  });
  return { filename: edi.filename, content: edi.content };
}

export async function sendCustomInvoice(options: {
  baseOrderId: string;
  lines: CustomInvoiceLineInput[];
  deliveryCharge?: number | null;
  force?: boolean;
}): Promise<{ filename: string; status: "uploaded" | "error"; message?: string }> {
  assertSftpConfig();
  const order = await loadOrderForCustomInvoice(options.baseOrderId, {
    allowDirectDelivery: Boolean(options.force),
  });
  if (!Array.isArray(options.lines) || options.lines.length === 0) {
    throw new Error("At least one invoice line is required.");
  }
  // force=true: wrong-delivery / purchasing invoices for SKUs not on the order line
  // (also allows direct_delivery POs — warehouse-only gate otherwise).
  if (!options.force) {
    if (await orderHasInvoiceBlock(order.id)) {
      throw new Error("INVO blocked for this order (INVOICE_BLOCKED). Use force for a wrong-delivery invoice.");
    }
    const invoicedSoFar = await getInvoicedQuantitiesByOrderLineId(order.id, order.lines);
    assertCustomInvoiceAllowed(order.lines, options.lines, invoicedSoFar);
  }

  const hold = await holdCustomForOrder(order, options.lines);
  const lines = hold.lines;
  const heldNote = hold.held.length ? heldText(hold.held) : undefined;
  if (lines.length === 0) throw new Error(heldNote);

  const edi = buildCustomInvoice(order, lines, {
    supplierId: GALAXUS_SUPPLIER_ID,
    deliveryCharge: options.deliveryCharge,
  });

  await withSftp(
    {
      host: GALAXUS_SFTP_HOST,
      port: GALAXUS_SFTP_PORT,
      username: GALAXUS_SFTP_USER,
      password: GALAXUS_SFTP_PASSWORD,
    },
    async (client) => {
      await uploadTempThenRename(client, GALAXUS_SFTP_OUT_DIR, edi.filename, edi.content);
    }
  );
  const checksum = createHash("sha256").update(edi.content).digest("hex");
  const payloadJson = {
    rawXml: clampXml(edi.content),
    items: buildInvoicePayloadItems(lines, order.galaxusOrderId),
    deliveryCharge: options.deliveryCharge ?? null,
    orderRefs: Array.from(
      new Set(
        lines
          .map((line) => String(line?.orderReferenceId ?? "").trim())
          .filter((value) => value.length > 0)
      )
    ),
  };
  await upsertEdiFile({
    filename: edi.filename,
    direction: "OUT",
    docType: "INVO",
    orderId: order.id,
    orderRef: order.galaxusOrderId,
    status: "uploaded",
    payloadJson,
  });
  return { filename: edi.filename, status: "uploaded", message: heldNote };
}

export async function sendPendingOutgoingEdi(limit = 5): Promise<OutgoingResult[]> {
  const orders = await prisma.galaxusOrder.findMany({
    include: {
      lines: true,
      shipments: true,
      statusEvents: true,
    },
    orderBy: { createdAt: "desc" },
    take: limit,
  });

  const results: OutgoingResult[] = [];
  for (const order of orders) {
    const hasCancel = order.statusEvents.some((event) => event.type === "CANCEL_REQUEST");
    const hasOutOfStock = order.statusEvents.some((event) => event.type === "OUT_OF_STOCK");
    const types: EdiDocType[] = ["ORDR"];
    if (order.shipments.length > 0) {
      types.push("DELR");
    }
    const hasUploadedDelr = await (prisma as any).galaxusEdiFile.findFirst({
      where: { direction: "OUT", docType: "DELR", orderId: order.id, status: "uploaded" },
      select: { id: true },
    });
    if (hasUploadedDelr && !(await orderHasInvoiceBlock(order.id))) {
      types.push("INVO");
    }
    // CANR and EOLN carry a per-item decision: galaxus/edi/cancelRequests.ts and autoEoln.ts send them.
    void hasCancel;
    void hasOutOfStock;

    const rawOrdrMode =
      "ordrMode" in order ? (order as { ordrMode?: string | null }).ordrMode : null;
    const ordrMode =
      rawOrdrMode === "WITH_ARRIVAL_DATES" || rawOrdrMode === "WITHOUT_POSITIONS"
        ? (rawOrdrMode as "WITH_ARRIVAL_DATES" | "WITHOUT_POSITIONS")
        : undefined;
    const res = await sendOutgoingEdi({ orderId: order.id, types, ordrMode });
    results.push(...res);
  }

  return results;
}

async function buildOutgoingXml(
  docType: EdiDocType,
  order: any,
  lines: any[],
  options: { deliveryCharge?: number | null; ordrMode?: "WITH_ARRIVAL_DATES" | "WITHOUT_POSITIONS" } & OutgoingCancelOptions = {}
) {
  if (docType === "ORDR") {
    const ordrMode = options.ordrMode === "WITH_ARRIVAL_DATES" ? "WITH_ARRIVAL_DATES" : "WITHOUT_POSITIONS";
    const arrivalByGtin =
      ordrMode === "WITH_ARRIVAL_DATES" ? await buildArrivalByGtinForOrder(order) : {};
    return buildOrderResponse(order, ordrMode === "WITHOUT_POSITIONS" ? [] : lines, {
      supplierId: GALAXUS_SUPPLIER_ID,
      status: "ACCEPTED",
      arrivalByGtin,
      ordrMode,
      allowPartialDates: Boolean(options.ordrAllowPartialDates),
    });
  }
  if (docType === "CANR") {
    if (!options.cancelDecisions?.length) {
      throw new Error("CANR needs the decision per requested item (galaxus/edi/cancelRequests.ts).");
    }
    return buildCancelResponse(order, options.cancelDecisions, { supplierId: GALAXUS_SUPPLIER_ID });
  }
  if (docType === "EOLN") {
    const items = (options.eolnItems ?? cancelItemsFromLines(lines)).filter((item) => item.quantity > 0);
    return buildOutOfStockNotice(order, items, { supplierId: GALAXUS_SUPPLIER_ID });
  }
  if (docType === "INVO") {
    return buildInvoice(order, lines, {
      supplierId: GALAXUS_SUPPLIER_ID,
      deliveryCharge: options.deliveryCharge,
    });
  }
  throw new Error(`Unsupported doc type: ${docType}`);
}

function addDays(value: Date, days: number): Date {
  const next = new Date(value);
  next.setDate(next.getDate() + days);
  return next;
}

function isStxLine(line: any): boolean {
  const supplierPid = String(line?.supplierPid ?? line?.providerKey ?? "").trim().toUpperCase();
  if (supplierPid.startsWith("STX_")) return true;
  if (supplierPid.startsWith("STX:")) return true;
  const variantId = String(line?.supplierVariantId ?? "").trim().toLowerCase();
  return variantId.startsWith("stx_");
}

/** Days between the supplier's promised delivery to us and our promise to Galaxus (receive, control, ship). */
export const ARRIVAL_BUFFER_DAYS = 3;

/**
 * Arrival dates per GTIN for an ORDR: the StockX purchase units first, then the StockX links of the order's
 * lines (a live match with an estimated delivery), then the shipments' manual dates. Exported for the
 * date-update pass (ordrUpdates.ts), which compares them with the last ORDR sent.
 */
export async function buildArrivalByGtinForOrder(order: any) {
  const arrivalByGtin: Record<string, { start: Date; end: Date }> = {};
  const stxGtins = new Set<string>();
  for (const line of order.lines ?? []) {
    const gtin = String(line?.gtin ?? "").trim();
    if (!gtin) continue;
    if (isStxLine(line)) stxGtins.add(gtin);
  }

  const byGtin = new Map<string, { min: Date; max: Date }>();
  const widen = (gtin: string, etaMin: Date, etaMax: Date) => {
    if (!byGtin.has(gtin)) {
      byGtin.set(gtin, { min: etaMin, max: etaMax });
      return;
    }
    const current = byGtin.get(gtin)!;
    if (etaMin.getTime() < current.min.getTime()) current.min = etaMin;
    if (etaMax.getTime() > current.max.getTime()) current.max = etaMax;
  };

  if (stxGtins.size > 0) {
    const rows = await (prisma as any).stxPurchaseUnit.findMany({
      where: {
        galaxusOrderId: order.galaxusOrderId,
        gtin: { in: Array.from(stxGtins) },
        etaMin: { not: null },
        etaMax: { not: null },
        cancelledAt: null,
      },
      select: { gtin: true, etaMin: true, etaMax: true, awb: true },
    });
    for (const row of rows) {
      const gtin = String(row?.gtin ?? "").trim();
      if (!gtin || !row?.etaMin || !row?.etaMax) continue;
      widen(gtin, new Date(row.etaMin), new Date(row.etaMax));
    }
  }

  // The StockX links of the lines: what the buyer and the hourly StockX sync know about each pair.
  if (order.id) {
    const matches = await (prisma as any).galaxusStockxMatch.findMany({
      where: {
        galaxusOrderId: order.id,
        OR: [{ stockxLatestEstimatedDelivery: { not: null } }, { stockxEstimatedDelivery: { not: null } }],
      },
      select: { galaxusGtin: true, galaxusOrderLineId: true, stockxStatus: true, stockxEstimatedDelivery: true, stockxLatestEstimatedDelivery: true },
    });
    const gtinByLineId = new Map<string, string>((order.lines ?? []).map((l: any) => [String(l.id), String(l.gtin ?? "").trim()]));
    for (const m of matches) {
      const st = String(m?.stockxStatus ?? "").toUpperCase();
      if (st.includes("CANCEL") || st.includes("REFUND")) continue;
      const gtin = String(m?.galaxusGtin ?? "").trim() || gtinByLineId.get(String(m.galaxusOrderLineId)) || "";
      if (!gtin || byGtin.has(gtin)) continue;
      const eta = m.stockxLatestEstimatedDelivery ?? m.stockxEstimatedDelivery;
      if (!eta) continue;
      widen(gtin, new Date(eta), new Date(eta));
    }
  }

  for (const [gtin, range] of byGtin.entries()) {
    arrivalByGtin[gtin] = {
      start: addDays(range.min, ARRIVAL_BUFFER_DAYS),
      end: addDays(range.max, ARRIVAL_BUFFER_DAYS),
    };
  }

  const manualShipments = (order.shipments ?? []).filter(
    (shipment: any) => shipment.manualEtaMin || shipment.manualEtaMax
  );
  if (manualShipments.length > 0) {
    const shipmentIds = manualShipments.map((shipment: any) => shipment.id);
    const items = await (prisma as any).shipmentItem.findMany({
      where: { shipmentId: { in: shipmentIds } },
      select: { shipmentId: true, gtin14: true },
    });
    const etaByShipment = new Map<string, { start: Date; end: Date }>();
    for (const shipment of manualShipments) {
      const start = shipment.manualEtaMin ?? shipment.manualEtaMax ?? null;
      const end = shipment.manualEtaMax ?? shipment.manualEtaMin ?? null;
      if (!start || !end) continue;
      etaByShipment.set(String(shipment.id), {
        start: addDays(new Date(start), 3),
        end: addDays(new Date(end), 3),
      });
    }
    for (const item of items) {
      const gtin = String(item?.gtin14 ?? "").trim();
      if (!gtin || arrivalByGtin[gtin]) continue;
      const eta = etaByShipment.get(String(item.shipmentId));
      if (!eta) continue;
      arrivalByGtin[gtin] = eta;
    }
  }

  return arrivalByGtin;
}

function detectDocType(filename: string): EdiDocType | null {
  if (filename.startsWith("GORDP_")) return "ORDP";
  if (filename.startsWith("GCANP_")) return "CANP";
  return null;
}

function extractOrderId(filename: string): string {
  const parts = filename.split("_");
  return parts[2]?.replace(/\.xml$/i, "") ?? filename;
}

export function parseOrderFromXml(xml: string, fallbackOrderId: string) {
  const data = parser.parse(xml) as any;
  const root = data.ORDER ?? data;
  const orderId = findValueByPath(root, ["ORDER_HEADER", "ORDER_INFO", "ORDER_ID"]) ?? fallbackOrderId;
  const customerOrderReference = findValueByPath(root, [
    "ORDER_HEADER",
    "ORDER_INFO",
    "CUSTOMER_ORDER_REFERENCE",
    "ORDER_ID",
  ]);
  const orderNumber =
    findValueByPath(root, ["ORDER_HEADER", "ORDER_INFO", "ORDER_NUMBER"]) ??
    customerOrderReference ??
    null;
  const supplierOrderId = findValueByPath(root, ["ORDER_HEADER", "ORDER_INFO", "SUPPLIER_ORDER_ID"]) ?? null;
  const orderDateValue =
    findValueByPath(root, ["ORDER_HEADER", "ORDER_INFO", "ORDER_DATE"]) ?? new Date().toISOString();
  const generationDateValue =
    findValueByPath(root, ["ORDER_HEADER", "CONTROL_INFO", "GENERATION_DATE"]) ?? null;
  const orderDate = new Date(orderDateValue);
  const generationDate = generationDateValue ? new Date(generationDateValue) : null;
  const language = findValueByPath(root, ["ORDER_HEADER", "ORDER_INFO", "LANGUAGE"]) ?? null;
  const currency = findValueByPath(root, ["ORDER_HEADER", "ORDER_INFO", "CURRENCY"]) ?? "CHF";

  const buyer = findParty(root, "buyer");
  const delivery = findParty(root, "delivery");
  const supplier = findParty(root, "supplier");
  const marketplace = findParty(root, "marketplace");
  const buyerIdRef = findValueByPath(root, ["ORDER_HEADER", "ORDER_INFO", "ORDER_PARTIES_REFERENCE", "BUYER_IDREF"]);
  const supplierIdRef = findValueByPath(root, ["ORDER_HEADER", "ORDER_INFO", "ORDER_PARTIES_REFERENCE", "SUPPLIER_IDREF"]);
  const customerType = findUdxValue(root, "UDX.DG.CUSTOMER_TYPE");
  const deliveryType = findUdxValue(root, "UDX.DG.DELIVERY_TYPE");
  const isDirectDelivery = String(deliveryType ?? "").toLowerCase() === "direct_delivery";
  const isCollectiveOrder = parseBoolean(findUdxValue(root, "UDX.DG.IS_COLLECTIVE_ORDER"));
  const physicalDeliveryNoteRequired = parseBoolean(findUdxValue(root, "UDX.DG.PHYSICAL_DELIVERY_NOTE_REQUIRED"));
  const saturdayDeliveryAllowed = parseBoolean(findUdxValue(root, "UDX.DG.SATURDAY_DELIVERY_ALLOWED"));
  const endCustomerOrderReference = findUdxValue(root, "UDX.DG.END_CUSTOMER_ORDER_REFERENCE");
  const recipientName = selectRecipientName(delivery, isDirectDelivery);
  const recipientAddress2 = selectRecipientAddress2(delivery, recipientName, isDirectDelivery);
  const deliveryContactReference =
    compactNonEmpty([delivery?.contactFirstName, delivery?.contactName]).join(" ") || undefined;

  const lines = extractLines(root);
  if (lines.length === 0) {
    throw new Error("No order lines found in ORDP.");
  }

  return {
    galaxusOrderId: orderId,
    orderNumber: orderNumber ?? undefined,
    supplierOrderId: supplierOrderId ?? undefined,
    orderDate: orderDate.toISOString(),
    generationDate: generationDate ? generationDate.toISOString() : undefined,
    language: language ?? undefined,
    deliveryDate: findValue(data, "DELIVERY_DATE") ?? undefined,
    currencyCode: currency,
    customerName: buyer?.name ?? "Digitec Galaxus AG",
    customerAddress1: buyer?.street ?? "Pfingstweidstrasse 60b",
    customerAddress2: buyer?.street2 ?? (buyer as any)?.department ?? undefined,
    customerPostalCode: buyer?.postalCode ?? "8005",
    customerCity: buyer?.city ?? "Zürich",
    customerCountry: buyer?.country ?? "Schweiz",
    customerCountryCode: buyer?.countryCode ?? undefined,
    customerEmail: buyer?.email ?? undefined,
    customerVatId: buyer?.vatId ?? undefined,
    recipientName,
    recipientAddress1: delivery?.street ?? undefined,
    recipientAddress2,
    recipientPostalCode: delivery?.postalCode ?? undefined,
    recipientCity: delivery?.city ?? undefined,
    recipientCountry: delivery?.country ?? undefined,
    recipientCountryCode: delivery?.countryCode ?? undefined,
    recipientEmail: delivery?.email ?? undefined,
    recipientPhone: delivery?.phone ?? undefined,
    referencePerson: findValue(data, "REFERENCE_PERSON") ?? deliveryContactReference,
    yourReference:
      findValue(data, "YOUR_REFERENCE") ??
      endCustomerOrderReference ??
      undefined,
    afterSalesHandling: Boolean(findValue(data, "AFTER_SALES_HANDLING") ?? false),
    customerType: customerType ?? undefined,
    deliveryType: deliveryType ?? undefined,
    isCollectiveOrder: isCollectiveOrder ?? undefined,
    physicalDeliveryNoteRequired: physicalDeliveryNoteRequired ?? undefined,
    saturdayDeliveryAllowed: saturdayDeliveryAllowed ?? undefined,
    endCustomerOrderReference: endCustomerOrderReference ?? undefined,
    buyerIdRef: buyerIdRef ?? undefined,
    supplierIdRef: supplierIdRef ?? undefined,
    buyerPartyId: buyer?.partyIds?.buyer_specific ?? undefined,
    buyerPartyGln: buyer?.partyIds?.gln ?? undefined,
    supplierPartyId: supplier?.partyIds?.supplier_specific ?? undefined,
    deliveryPartyId: delivery?.partyIds?.delivery_specific ?? undefined,
    // GLN is on the ORDP (Wohlen 7640151820015, Bülach 7640151820107) but not a DB column.
    // Labels identify the warehouse from the delivery street/city stored below.
    deliveryPartyGln: delivery?.partyIds?.gln ?? undefined,
    marketplacePartyId: marketplace?.partyIds?.marketplace_specific ?? undefined,
    lines,
  };
}

function compactNonEmpty(values: Array<unknown>): string[] {
  const out: string[] = [];
  for (const value of values) {
    const text = String(value ?? "").trim();
    if (!text) continue;
    if (!out.includes(text)) out.push(text);
  }
  return out;
}

function selectRecipientName(delivery: any, isDirectDelivery: boolean): string | undefined {
  void isDirectDelivery;
  const fallback = String(delivery?.companyName ?? delivery?.name ?? "").trim();
  return fallback || undefined;
}

function selectRecipientAddress2(
  delivery: any,
  recipientName: string | undefined,
  isDirectDelivery: boolean
): string | undefined {
  void recipientName;
  void isDirectDelivery;
  const values = compactNonEmpty([delivery?.name2, delivery?.department, delivery?.street2]);
  const combined = values.join(", ").trim();
  return combined || undefined;
}

/**
 * A CANP is kept as a CANCEL_REQUEST status event with the parsed items; the answer (CANR) is decided and sent by
 * galaxus/edi/cancelRequests.ts, which looks for requests without a CANCEL_RESPONSE event.
 */
async function recordCancelRequest(orderRef: string, xml: string) {
  const request = parseCancelRequestFromXml(xml, orderRef);
  const ref = request.orderId || orderRef;
  const order =
    (await prisma.galaxusOrder.findFirst({ where: { galaxusOrderId: ref } })) ??
    (await prisma.galaxusOrder.findFirst({ where: { orderNumber: ref } }));
  if (!order) throw new Error(`CANP for unknown order ${ref}`);
  await prisma.orderStatusEvent.create({
    data: {
      orderId: order.id,
      source: "galaxus",
      type: "CANCEL_REQUEST",
      payloadJson: { orderRef: ref, request: JSON.parse(JSON.stringify(request)), raw: clampXml(xml, 50_000) },
    },
  });
}

function extractLines(data: any) {
  const itemListNode = getNestedNode(data, ["ORDER_ITEM_LIST"]);
  const listNodes = Array.isArray(itemListNode)
    ? itemListNode
    : itemListNode
    ? [itemListNode]
    : [];
  const items: any[] = [];
  for (const listNode of listNodes) {
    const listItems = listNode?.ORDER_ITEM;
    if (Array.isArray(listItems)) {
      items.push(...listItems);
    } else if (listItems) {
      items.push(listItems);
    }
  }

  return items.map((item: any, index: number) => {
    const supplierPid = getNestedValue(item, ["PRODUCT_ID", "SUPPLIER_PID"]);
    const buyerPid = getNestedValue(item, ["PRODUCT_ID", "BUYER_PID"]);
    const internationalPid = getNestedValue(item, ["PRODUCT_ID", "INTERNATIONAL_PID"]);
    const unitPrice = getNestedValue(item, ["PRODUCT_PRICE_FIX", "PRICE_AMOUNT"]) ?? getNestedValue(item, ["PRICE_AMOUNT"]);
    const taxAmount = getNestedValue(item, ["PRODUCT_PRICE_FIX", "TAX_DETAILS_FIX", "TAX_AMOUNT"]) ?? getNestedValue(item, ["TAX_AMOUNT"]);
    const priceLineAmount = getNestedValue(item, ["PRICE_LINE_AMOUNT"]);
    const orderUnit = getNestedValue(item, ["ORDER_UNIT"]);
    const deliveryStartRaw = getNestedValue(item, ["DELIVERY_DATE", "DELIVERY_START_DATE"]);
    const deliveryEndRaw = getNestedValue(item, ["DELIVERY_DATE", "DELIVERY_END_DATE"]);
    const deliveryStart = deliveryStartRaw && deliveryStartRaw.trim() ? deliveryStartRaw : undefined;
    const deliveryEnd = deliveryEndRaw && deliveryEndRaw.trim() ? deliveryEndRaw : undefined;

    const qtyRaw = getNestedValue(item, ["QUANTITY"]);
    const qtyConfirmed = qtyRaw ? Number(qtyRaw) : undefined;

    return {
      lineNumber: Number(getNestedValue(item, ["LINE_ITEM_ID"]) ?? index + 1),
      supplierPid: supplierPid ?? undefined,
      buyerPid: buyerPid ?? undefined,
      orderUnit: orderUnit ?? undefined,
      supplierSku: supplierPid ?? buyerPid ?? undefined,
      supplierVariantId: undefined,
      productName:
        getNestedValue(item, ["PRODUCT_ID", "DESCRIPTION_SHORT"]) ??
        getNestedValue(item, ["DESCRIPTION_SHORT"]) ??
        "Item",
      description:
        getNestedValue(item, ["PRODUCT_ID", "DESCRIPTION_LONG"]) ??
        getNestedValue(item, ["DESCRIPTION_LONG"]) ??
        undefined,
      size:
        getNestedValue(item, ["PRODUCT_ID", "SIZE"]) ??
        getNestedValue(item, ["SIZE"]) ??
        undefined,
      gtin: internationalPid ?? undefined,
      providerKey: supplierPid ?? undefined,
      quantity: Number(getNestedValue(item, ["QUANTITY"]) ?? 1),
      vatRate: galaxusLineVatRate(getNestedValue(item, ["TAX_RATE"]), taxAmount, unitPrice),
      taxAmountPerUnit: taxAmount ?? undefined,
      unitNetPrice: unitPrice ?? "0",
      lineNetAmount: priceLineAmount ?? getNestedValue(item, ["LINE_TOTAL_AMOUNT"]) ?? "0",
      priceLineAmount: priceLineAmount ?? undefined,
      qtyConfirmed: Number.isNaN(qtyConfirmed) ? undefined : qtyConfirmed,
      arrivalDateStart: deliveryStart,
      arrivalDateEnd: deliveryEnd,
      currencyCode: getNestedValue(item, ["CURRENCY"]) ?? "CHF",
    };
  });
}

function findParty(data: any, role: string) {
  const target = role.toLowerCase().trim();
  const extractText = (value: any): string | null => {
    if (value === null || value === undefined) return null;
    if (typeof value === "string" || typeof value === "number") return String(value);
    if (typeof value === "object") {
      if (value["#text"]) return String(value["#text"]);
      if (value.text) return String(value.text);
    }
    return null;
  };
  const normalizeRole = (value: any): string => (extractText(value) ?? "").toLowerCase().trim();
  const normalizePostalCode = (value: any): string | null => {
    const raw = extractText(value);
    if (!raw) return null;
    return raw.replace(/^CH[\s-]*/i, "").trim();
  };
  const normalizeKey = (value: string): string =>
    value
      .toLowerCase()
      .trim()
      .replace(/\s+/g, "_")
      .replace(/-+/g, "_")
      .replace(/__+/g, "_");
  const deliveryRoleAliases = new Set<string>([
    "delivery",
    "delivery_party",
    "deliveryparty",
    "ship_to",
    "shipto",
    "ship_to_party",
    "consignee",
    "goods_recipient",
    "recipient",
    "deliver_to",
  ]);
  const roleMatches = (roleValueRaw: string, partyIds: Record<string, string>) => {
    const roleValue = normalizeKey(roleValueRaw);
    if (!roleValue) {
      // Some partner payloads omit PARTY_ROLE but still include typed PARTY_IDs.
      if (target === "delivery") {
        return Object.keys(partyIds ?? {}).some((key) => normalizeKey(key).includes("delivery"));
      }
      return false;
    }
    if (roleValue === target) return true;
    if (target === "delivery") {
      if (roleValue.includes("delivery")) return true;
      if (deliveryRoleAliases.has(roleValue)) return true;
      return false;
    }
    return roleValue.includes(target);
  };

  // OpenTrans orders typically store parties at ORDER_HEADER/ORDER_INFO/PARTIES.
  const partyGroups = [
    findAllByPath(data, ["ORDER_HEADER", "ORDER_INFO", "PARTIES", "PARTY"]),
    findAllByPath(data, ["PARTIES", "PARTY"]),
  ];

  for (const parties of partyGroups) {
    for (const party of parties) {
      const roleAttr = normalizeRole(party?.["@_PARTY_ROLE"] ?? null);
      const roleNode = normalizeRole(party?.PARTY_ROLE ?? null);
      const roleValue = roleAttr || roleNode;
      const ids = extractPartyIds(party.PARTY_ID);
      const matches = roleMatches(roleValue, ids);
      if (!matches) continue;

      const address = party.ADDRESS ?? {};
      const contact = address.CONTACT_DETAILS ?? {};
      const contactFirstName = extractText(contact.FIRST_NAME) ?? null;
      const contactName = extractText(contact.CONTACT_NAME) ?? null;
      const name = extractText(address.NAME) ?? [contactFirstName, contactName].filter(Boolean).join(" ") ?? null;
      const name2 = extractText(address.NAME2) ?? null;
      const department = extractText((address as any).DEPARTMENT) ?? null;
      return {
        name,
        name2,
        companyName: extractText(address.NAME) ?? null,
        contactFirstName,
        contactName,
        street: extractText(address.STREET) ?? null,
        street2: extractText(address.STREET2) ?? null,
        department,
        postalCode: normalizePostalCode(address.ZIP),
        city: extractText(address.CITY) ?? null,
        country: extractText(address.COUNTRY) ?? null,
        countryCode: extractText(address.COUNTRY_CODED) ?? extractText((address as any).COUNTRY_CODE) ?? null,
        vatId: extractText(address.VAT_ID) ?? null,
        email: extractText(address.EMAIL) ?? null,
        phone: extractText(address.PHONE) ?? null,
        partyIds: ids,
      };
    }
  }

  return null;
}

function partyIdText(value: unknown): string | null {
  if (typeof value === "string") {
    const text = value.trim();
    return text || null;
  }
  // fast-xml-parser parses a numeric GLN (7640151820015) as a number. It is < 2^53.
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  return null;
}

function extractPartyIds(raw: any) {
  const entries = Array.isArray(raw) ? raw : raw ? [raw] : [];
  const result: Record<string, string> = {};
  for (const entry of entries) {
    const type = entry?.["@_type"] ?? entry?.type;
    const value = partyIdText(entry?.["#text"] ?? entry?.text ?? entry);
    if (type && value) {
      result[String(type)] = value;
    }
  }
  return result;
}

function collectNodesByPath(node: any, path: string[], index: number): any[] {
  if (!node) return [];
  if (index >= path.length) return [node];
  if (Array.isArray(node)) {
    return node.flatMap((entry) => collectNodesByPath(entry, path, index));
  }
  if (typeof node !== "object") return [];
  return collectNodesByPath(node[path[index]], path, index + 1);
}

function findAllByPath(data: any, path: string[]): any[] {
  return collectNodesByPath(data, path, 0).flat();
}

function getNestedValue(data: any, path: string[]): string | null {
  const node = getNestedNode(data, path);
  if (node === undefined || node === null) return null;
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (node?.["#text"]) return String(node["#text"]);
  return null;
}

function getNestedNode(data: any, path: string[]) {
  let current = data;
  for (const key of path) {
    if (!current || typeof current !== "object") return null;
    const next = current[key];
    if (Array.isArray(next)) {
      current = next[0];
    } else {
      current = next;
    }
  }
  return current ?? null;
}

function findValueByPath(data: any, path: string[]): string | null {
  return getNestedValue(data, path);
}

function findUdxValue(data: any, key: string): string | null {
  const node = getNestedNode(data, ["ORDER_HEADER", "ORDER_INFO", "HEADER_UDX"]);
  if (!node || typeof node !== "object") return null;
  const value = node[key] ?? node[key.toUpperCase()] ?? null;
  if (value === null || value === undefined) return null;
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (typeof value === "object" && value?.["#text"] != null) {
    return String(value["#text"]);
  }
  return null;
}

function parseBoolean(value: string | null): boolean | null {
  if (value === null || value === undefined) return null;
  const normalized = value.toString().trim().toLowerCase();
  if (normalized === "true") return true;
  if (normalized === "false") return false;
  return null;
}

function findValue(data: any, key: string): string | null {
  if (!data || typeof data !== "object") return null;
  if (data[key]) {
    const value = data[key];
    if (typeof value === "string" || typeof value === "number") return String(value);
  }
  for (const value of Object.values(data)) {
    if (typeof value === "object") {
      const found = findValue(value, key);
      if (found !== null) return found;
    }
  }
  return null;
}


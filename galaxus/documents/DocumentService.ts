import type { GalaxusOrder, GalaxusOrderLine } from "@prisma/client";
import { DocumentType } from "@prisma/client";
import { prisma } from "@/app/lib/prisma";
import {
  getInvoicedQuantitiesByOrderLineId,
  prepareOutgoingInvoiceLines,
} from "@/galaxus/edi/invoiceCoverage";
import {
  GALAXUS_BUYER_ADDRESS1,
  GALAXUS_BUYER_ADDRESS2,
  GALAXUS_BUYER_CITY,
  GALAXUS_BUYER_COUNTRY,
  GALAXUS_BUYER_NAME,
  GALAXUS_BUYER_POSTAL_CODE,
  GALAXUS_BUYER_VAT_ID,
  GALAXUS_SUPPLIER_ADDRESS_LINES,
  GALAXUS_SUPPLIER_EMAIL,
  GALAXUS_SUPPLIER_NAME,
  GALAXUS_SUPPLIER_PHONE,
  GALAXUS_SUPPLIER_VAT_ID,
  GALAXUS_SUPPLIER_WEBSITE,
} from "../config";
import { createSsccBarcodeDataUrl, normalizeSscc } from "../barcodes/barcode";
import { getStorageAdapter } from "../storage/storage";
import { renderDeliveryNoteHtml } from "./templates/deliveryNote";
import { renderDirectDeliveryNoteHtml } from "./templates/directDeliveryNote";
import { renderInvoiceHtml } from "./templates/invoice";
import { renderLabelHtml } from "./templates/label";
import { renderPdfFromHtml } from "./renderers/playwrightRenderer";
import type { Address, Company, DeliveryNoteData, DeliveryNoteOrderGroup, InvoiceData, LabelData, OrderLine, VatSummaryLine } from "./types";
import { buildProviderKey } from "../supplier/providerKey";
import { ssccRecipientFromGalaxusOrder } from "@/galaxus/warehouse/deliverySites";
import crypto from "crypto";
import { holdForOrder } from "@/galaxus/edi/invoiceHoldApply";
import { heldText } from "@/galaxus/edi/invoiceHoldRules";

type GenerateOptions = {
  orderId: string;
  types?: DocumentType[];
};

export class DocumentService {
  async generateForOrder(options: GenerateOptions) {
    const order = await prisma.galaxusOrder.findUnique({
      where: { id: options.orderId },
      include: {
        lines: true,
        shipments: true,
        documents: true,
      },
    });

    if (!order) {
      throw new Error(`Galaxus order not found: ${options.orderId}`);
    }

    const types = options.types ?? [
      DocumentType.INVOICE,
      DocumentType.DELIVERY_NOTE,
      DocumentType.LABEL,
    ];

    const storage = getStorageAdapter();
    const results = [];

    const needsShipment = types.includes(DocumentType.DELIVERY_NOTE) || types.includes(DocumentType.LABEL);
    const shipment = needsShipment ? await resolveShipment(order) : null;

    for (const type of types) {
      let html = "";
      let pdfFormat: "A4" | "A6" = "A4";
      let showPageNumbers = false;
      let useDeliveryNotePageGeometry = false;

      if (type === DocumentType.INVOICE) {
        const data = buildInvoiceData(order, order.lines);
        html = renderInvoiceHtml(data);
      } else if (type === DocumentType.DELIVERY_NOTE) {
        const data = buildDeliveryNoteData(order, order.lines, shipment);
        const isDirect = String(order.deliveryType ?? "").toLowerCase() === "direct_delivery";
        if (isDirect) {
          html = renderDirectDeliveryNoteHtml(data);
          useDeliveryNotePageGeometry = true;
        } else {
          html = renderDeliveryNoteHtml(data);
          showPageNumbers = true;
        }
      } else if (type === DocumentType.LABEL) {
        const data = await buildLabelData(order, shipment);
        html = renderLabelHtml(data);
        pdfFormat = "A6";
      }

      const pdfBuffer = await renderPdfFromHtml({
        html,
        format: pdfFormat,
        showPageNumbers,
        width: useDeliveryNotePageGeometry ? "8.268333in" : undefined,
        height: useDeliveryNotePageGeometry ? "11.693333in" : undefined,
        marginTop: useDeliveryNotePageGeometry ? "0" : undefined,
        marginRight: useDeliveryNotePageGeometry ? "0" : undefined,
        marginBottom: useDeliveryNotePageGeometry ? "0" : undefined,
        marginLeft: useDeliveryNotePageGeometry ? "0" : undefined,
        preferCssPageSize: useDeliveryNotePageGeometry,
      });
      const checksum = crypto.createHash("sha256").update(pdfBuffer).digest("hex");

      const existing = findLatestDocument(order.documents, type, type === DocumentType.LABEL ? shipment?.id ?? null : null);
      if (existing && existing.checksum && existing.checksum === checksum) {
        console.info("[galaxus][docs] reuse", {
          orderId: order.galaxusOrderId,
          type,
          shipmentId: existing.shipmentId ?? null,
        });
        results.push(existing);
        continue;
      }

      const version = getNextVersion(order.documents, type);
      const key = `galaxus/${order.galaxusOrderId}/${type.toLowerCase()}/v${version}.pdf`;
      const stored = await storage.uploadPdf(key, pdfBuffer);

      const document = await prisma.document.create({
        data: {
          orderId: order.id,
          shipmentId: type === DocumentType.LABEL ? shipment?.id ?? null : null,
          type,
          version,
          storageUrl: stored.storageUrl,
          checksum,
        },
      });

      results.push(document);
    }

    return results;
  }

  async generateForShipment(options: { shipmentId: string; types?: DocumentType[]; forceDeliveryNoteFormat?: "direct" | "warehouse" }) {
    const prismaAny = prisma as any;
    const shipment = await prisma.shipment.findUnique({
      where: { id: options.shipmentId },
      include: {
        order: { include: { lines: true, documents: true } },
        items: true,
        documents: true,
      },
    });

    if (!shipment || !shipment.order) {
      throw new Error(`Shipment not found: ${options.shipmentId}`);
    }
    const order = shipment.order;

    const types = options.types ?? [DocumentType.DELIVERY_NOTE, DocumentType.LABEL];
    const storage = getStorageAdapter();
    const results = [];
    const allDocuments = [...order.documents, ...shipment.documents];
    const shipmentState = await ensureShipmentDocFields({ ...shipment, order });

    // For composite shipments, items may come from multiple source orders.
    // Load all unique source orders so each item is matched against its own order's lines.
    const sourceOrderIds = Array.from(
      new Set(
        (shipment.items as Array<{ orderId?: string | null }>)
          .map((i) => i.orderId)
          .filter((id): id is string => !!id && id !== order.id)
      )
    );
    const extraOrders: Array<GalaxusOrder & { lines: GalaxusOrderLine[] }> =
      sourceOrderIds.length > 0
        ? await prismaAny.galaxusOrder.findMany({
            where: { id: { in: sourceOrderIds } },
            include: { lines: true },
          })
        : [];
    const orderById = new Map<string, GalaxusOrder & { lines: GalaxusOrderLine[] }>([
      [order.id, order as GalaxusOrder & { lines: GalaxusOrderLine[] }],
      ...extraOrders.map((o): [string, GalaxusOrder & { lines: GalaxusOrderLine[] }] => [o.id, o]),
    ]);

    const isComposite = sourceOrderIds.length > 0;
    const deliveryLines = isComposite
      ? []
      : buildShipmentOrderLines(order.lines, shipment.items);

    for (const type of types) {
      let html = "";
      let pdfFormat: "A4" | "A6" = "A4";
      let showPageNumbers = false;
      let useDeliveryNotePageGeometry = false;

      if (type === DocumentType.DELIVERY_NOTE) {
        let data: DeliveryNoteData;
        if (isComposite) {
          data = buildCompositeDeliveryNoteDataFromItems(
            order as GalaxusOrder,
            shipment.items as Array<{ orderId?: string | null; supplierPid: string; gtin14: string; buyerPid?: string | null; quantity: number }>,
            orderById,
            shipmentState
          );
        } else {
          data = buildDeliveryNoteDataFromLines(order, deliveryLines, shipmentState);
        }
        const isDirect =
          options.forceDeliveryNoteFormat === "direct"
            ? true
            : options.forceDeliveryNoteFormat === "warehouse"
              ? false
              : String(order.deliveryType ?? "").toLowerCase() === "direct_delivery";
        if (isDirect) {
          html = renderDirectDeliveryNoteHtml(data);
          useDeliveryNotePageGeometry = true;
        } else {
          html = renderDeliveryNoteHtml(data);
          showPageNumbers = true;
        }
      } else if (type === DocumentType.LABEL) {
        const data = await buildLabelData(order, shipmentState);
        html = renderLabelHtml(data);
        pdfFormat = "A6";
      } else {
        continue;
      }

      const pdfBuffer = await renderPdfFromHtml({
        html,
        format: pdfFormat,
        showPageNumbers,
        width: useDeliveryNotePageGeometry ? "8.268333in" : undefined,
        height: useDeliveryNotePageGeometry ? "11.693333in" : undefined,
        marginTop: useDeliveryNotePageGeometry ? "0" : undefined,
        marginRight: useDeliveryNotePageGeometry ? "0" : undefined,
        marginBottom: useDeliveryNotePageGeometry ? "0" : undefined,
        marginLeft: useDeliveryNotePageGeometry ? "0" : undefined,
        preferCssPageSize: useDeliveryNotePageGeometry,
      });
      const checksum = crypto.createHash("sha256").update(pdfBuffer).digest("hex");
      const existing = findLatestDocument(allDocuments, type, shipment.id);
      if (existing && existing.checksum && existing.checksum === checksum) {
        console.info("[galaxus][docs] reuse", {
          orderId: order.galaxusOrderId,
          type,
          shipmentId: shipment.id,
        });
        results.push(existing);
        continue;
      }

      const version = getNextVersion(allDocuments, type);
      const key = `galaxus/${order.galaxusOrderId}/${type.toLowerCase()}/v${version}.pdf`;
      const stored = await storage.uploadPdf(key, pdfBuffer);

      const document = await prisma.document.create({
        data: {
          orderId: order.id,
          shipmentId: shipment.id,
          type,
          version,
          storageUrl: stored.storageUrl,
          checksum,
        },
      });

      results.push(document);
    }

    return results;
  }

  /** PDF preview for EDI invoice: same line selection (+ optional delivery charge) as INVO XML. */
  async generateInvoicePdfForSelectedLines(options: {
    orderId: string;
    lineIds?: string[] | null;
    lineQuantities?: Record<string, number> | null;
    deliveryCharge?: number | null;
  }): Promise<Buffer> {
    const order =
      (await prisma.galaxusOrder.findUnique({
        where: { id: options.orderId },
        include: { lines: true },
      })) ??
      (await prisma.galaxusOrder.findUnique({
        where: { galaxusOrderId: options.orderId },
        include: { lines: true },
      }));
    if (!order) {
      throw new Error(`Order not found: ${options.orderId}`);
    }
    const invoicedSoFar = await getInvoicedQuantitiesByOrderLineId(order.id, order.lines);
    const dbLines = prepareOutgoingInvoiceLines(
      order.lines,
      options.lineIds && options.lineIds.length > 0 ? options.lineIds.map(String) : null,
      options.lineQuantities ?? undefined,
      invoicedSoFar
    );
    if (dbLines.length === 0) {
      throw new Error("No order lines selected for invoice PDF");
    }
    // The PDF bills the same units as the INVO file.
    const hold = await holdForOrder(order, dbLines);
    if (hold.lines.length === 0) throw new Error(heldText(hold.held));
    let orderLines = buildOrderLines(hold.lines);
    const charge =
      typeof options.deliveryCharge === "number" && Number.isFinite(options.deliveryCharge)
        ? Math.max(0, options.deliveryCharge)
        : 0;
    if (charge > 0) {
      const rate = orderLines[0]?.vatRate ?? 8.1;
      const maxNo = Math.max(...orderLines.map((l) => l.lineNumber));
      orderLines = [
        ...orderLines,
        {
          lineNumber: maxNo + 1,
          articleNumber: "",
          description: "Handling / delivery (surcharge)",
          size: null,
          gtin: null,
          providerKey: null,
          sku: null,
          quantity: 1,
          vatRate: rate,
          unitNetPrice: charge,
          lineNetAmount: charge,
        },
      ];
    }
    const data = buildInvoiceDataFromOrderLines(order, orderLines);
    const html = renderInvoiceHtml(data);
    return renderPdfFromHtml({ html, format: "A4", showPageNumbers: false });
  }

  /** PDF for manually entered lines (warehouse collective invoice UI). */
  async generateInvoicePdfFromCustomLines(options: {
    baseOrderId: string;
    lines: Array<{
      description: string;
      quantity: number;
      unitNetPrice: number;
      vatRate: number;
      lineNetAmount?: number | null;
      supplierPid?: string | null;
      buyerPid?: string | null;
      gtin?: string | null;
    }>;
    deliveryCharge?: number | null;
  }): Promise<Buffer> {
    const order =
      (await prisma.galaxusOrder.findUnique({
        where: { id: options.baseOrderId },
        include: { lines: true },
      })) ??
      (await prisma.galaxusOrder.findUnique({
        where: { galaxusOrderId: options.baseOrderId },
        include: { lines: true },
      }));
    if (!order) {
      throw new Error(`Order not found: ${options.baseOrderId}`);
    }
    if (String(order.deliveryType ?? "").toLowerCase() === "direct_delivery") {
      throw new Error("Custom invoice PDF is only for warehouse delivery orders.");
    }
    if (!options.lines.length) {
      throw new Error("At least one line is required");
    }
    const orderLines: OrderLine[] = options.lines.map((line, index) => {
      const qty = Number(line.quantity) || 0;
      const unit = Number(line.unitNetPrice) || 0;
      const explicit = line.lineNetAmount != null ? Number(line.lineNetAmount) : NaN;
      const net = Number.isFinite(explicit) ? explicit : qty * unit;
      return {
        lineNumber: index + 1,
        articleNumber: line.supplierPid ?? line.buyerPid ?? line.gtin ?? "",
        description: line.description || "Item",
        size: null,
        gtin: line.gtin ?? null,
        providerKey: line.supplierPid ?? null,
        sku: line.supplierPid ?? null,
        quantity: qty,
        vatRate: Number(line.vatRate) || 0,
        unitNetPrice: unit,
        lineNetAmount: net,
      };
    });
    let finalLines = orderLines;
    const charge =
      typeof options.deliveryCharge === "number" && Number.isFinite(options.deliveryCharge)
        ? Math.max(0, options.deliveryCharge)
        : 0;
    if (charge > 0 && finalLines.length > 0) {
      const rate = finalLines[0]?.vatRate ?? 8.1;
      const maxNo = Math.max(...finalLines.map((l) => l.lineNumber));
      finalLines = [
        ...finalLines,
        {
          lineNumber: maxNo + 1,
          articleNumber: "",
          description: "Handling / delivery (surcharge)",
          size: null,
          gtin: null,
          providerKey: null,
          sku: null,
          quantity: 1,
          vatRate: rate,
          unitNetPrice: charge,
          lineNetAmount: charge,
        },
      ];
    }
    const data = buildInvoiceDataFromOrderLines(order, finalLines);
    const html = renderInvoiceHtml(data);
    return renderPdfFromHtml({ html, format: "A4", showPageNumbers: false });
  }
}

function buildSupplier(): Company {
  return {
    name: GALAXUS_SUPPLIER_NAME,
    addressLines: GALAXUS_SUPPLIER_ADDRESS_LINES,
    phone: GALAXUS_SUPPLIER_PHONE || null,
    email: GALAXUS_SUPPLIER_EMAIL || null,
    website: GALAXUS_SUPPLIER_WEBSITE || null,
    vatId: GALAXUS_SUPPLIER_VAT_ID || null,
  };
}

function buildBuyer() {
  return {
    name: GALAXUS_BUYER_NAME,
    line1: GALAXUS_BUYER_ADDRESS1,
    line2: GALAXUS_BUYER_ADDRESS2,
    postalCode: GALAXUS_BUYER_POSTAL_CODE,
    city: GALAXUS_BUYER_CITY,
    country: GALAXUS_BUYER_COUNTRY,
  };
}

function buildSupplierAddress() {
  return {
    name: "",
    line1: "",
    line2: null,
    postalCode: "",
    city: "",
    country: "",
  };
}

function parsePostalLine(line?: string) {
  if (!line) return { postalCode: "", city: "" };
  const parts = line.split(" ");
  const postalCode = parts.shift() ?? "";
  return { postalCode, city: parts.join(" ") };
}

function buildRecipient(order: GalaxusOrder) {
  const hasRecipient =
    Boolean(order.recipientName) ||
    Boolean(order.recipientAddress1) ||
    Boolean(order.recipientPostalCode) ||
    Boolean(order.recipientCity) ||
    Boolean(order.recipientCountry);
  if (hasRecipient) {
    return {
      name: order.recipientName ?? GALAXUS_BUYER_NAME,
      line1: order.recipientAddress1 ?? GALAXUS_BUYER_ADDRESS1,
      line2: order.recipientAddress2 ?? GALAXUS_BUYER_ADDRESS2,
      postalCode: order.recipientPostalCode ?? GALAXUS_BUYER_POSTAL_CODE,
      city: order.recipientCity ?? GALAXUS_BUYER_CITY,
      country: order.recipientCountry ?? GALAXUS_BUYER_COUNTRY,
    };
  }
  if (order.deliveryType === "warehouse_delivery") {
    return {
      name: order.customerName ?? GALAXUS_BUYER_NAME,
      line1: order.customerAddress1 ?? GALAXUS_BUYER_ADDRESS1,
      line2: order.customerAddress2 ?? GALAXUS_BUYER_ADDRESS2,
      postalCode: order.customerPostalCode ?? GALAXUS_BUYER_POSTAL_CODE,
      city: order.customerCity ?? GALAXUS_BUYER_CITY,
      country: order.customerCountry ?? GALAXUS_BUYER_COUNTRY,
    };
  }
  return {
    name: GALAXUS_BUYER_NAME,
    line1: GALAXUS_BUYER_ADDRESS1,
    line2: GALAXUS_BUYER_ADDRESS2,
    postalCode: GALAXUS_BUYER_POSTAL_CODE,
    city: GALAXUS_BUYER_CITY,
    country: GALAXUS_BUYER_COUNTRY,
  };
}

function buildOrderLines(lines: GalaxusOrderLine[]): OrderLine[] {
  return lines.map((line) => {
    const unitNetPrice = Number(line.unitNetPrice);
    const lineNetAmount = Number(line.lineNetAmount);
    const rawVatRate = Number(line.vatRate);
    const rawTaxPerUnit =
      "taxAmountPerUnit" in line && line.taxAmountPerUnit != null
        ? Number(line.taxAmountPerUnit)
        : null;
    const derivedVatRate =
      rawTaxPerUnit != null &&
      Number.isFinite(rawTaxPerUnit) &&
      unitNetPrice > 0 &&
      (!Number.isFinite(rawVatRate) || rawVatRate === 0)
        ? (rawTaxPerUnit / unitNetPrice) * 100
        : rawVatRate;

    return {
      lineNumber: line.lineNumber,
      articleNumber: line.buyerPid ?? "",
      description:
        line.productName.trim().toLowerCase() === "item" && line.description?.trim()
          ? line.description.trim()
          : line.productName,
      size: line.size,
      gtin: line.gtin,
      providerKey: line.providerKey ?? buildProviderKey(line.gtin, line.supplierVariantId),
      sku:
        line.providerKey ??
        line.supplierSku ??
        line.supplierVariantId ??
        buildProviderKey(line.gtin, line.supplierVariantId) ??
        null,
      quantity: line.quantity,
      vatRate: derivedVatRate,
      unitNetPrice,
      lineNetAmount,
      taxAmountPerUnit:
        rawTaxPerUnit != null && Number.isFinite(rawTaxPerUnit) ? rawTaxPerUnit : null,
    };
  });
}

function buildInvoiceData(order: GalaxusOrder, lines: GalaxusOrderLine[]): InvoiceData {
  const orderLines = buildOrderLines(lines);
  const { vatSummary, totals } = calculateTotals(orderLines);

  return {
    invoiceNumber: buildInvoiceNumber(order),
    orderNumber: order.orderNumber ?? order.galaxusOrderId ?? null,
    orderDate: order.orderDate,
    invoiceDate: new Date(),
    deliveryDate: order.deliveryDate,
    currency: order.currencyCode,
    buyer: buildBuyer(),
    supplier: buildSupplier(),
    lines: orderLines,
    vatSummary,
    totals,
  };
}

function buildDeliveryNoteData(
  order: GalaxusOrder,
  lines: GalaxusOrderLine[],
  shipment: {
    shipmentId: string;
    dispatchNotificationId: string;
    dispatchNotificationCreatedAt: Date;
    incoterms: string | null;
    createdAt: Date;
  } | null
): DeliveryNoteData {
  const deliveryLines = buildOrderLines(lines);
  return {
    shipmentId: shipment?.shipmentId ?? "",
    createdAt: shipment?.dispatchNotificationCreatedAt ?? new Date(),
    deliveryNoteNumber: shipment?.dispatchNotificationId ?? buildDeliveryNoteNumber(order),
    incoterms: shipment?.incoterms ?? null,
    buyer: buildRecipient(order),
    supplier: buildSupplier(),
    orderReference: order.orderNumber ?? order.galaxusOrderId,
    referencePerson: order.referencePerson ?? null,
    yourReference: order.endCustomerOrderReference ?? null,
    endCustomerOrderReference: order.endCustomerOrderReference ?? null,
    buyerPhone: order.recipientPhone ?? null,
    buyerCountryCode: order.recipientCountryCode ?? null,
    buyerPostalBox: null,
    buyerVatId: GALAXUS_BUYER_VAT_ID,
    deliveryOption: "Shipping",
    afterSalesHandling: order.afterSalesHandling ?? false,
    legalNotice: null,
    groups: [
      {
        orderNumber: order.orderNumber ?? order.galaxusOrderId,
        deliveryDate: order.deliveryDate,
        lines: deliveryLines,
      },
    ],
  };
}

function buildDeliveryNoteDataFromLines(
  order: GalaxusOrder,
  deliveryLines: OrderLine[],
  shipment: {
    shipmentId: string;
    dispatchNotificationId: string;
    dispatchNotificationCreatedAt: Date;
    incoterms: string | null;
    createdAt: Date;
  } | null
): DeliveryNoteData {
  return {
    shipmentId: shipment?.shipmentId ?? "",
    createdAt: shipment?.dispatchNotificationCreatedAt ?? new Date(),
    deliveryNoteNumber: shipment?.dispatchNotificationId ?? buildDeliveryNoteNumber(order),
    incoterms: shipment?.incoterms ?? null,
    buyer: buildRecipient(order),
    supplier: buildSupplier(),
    orderReference: order.orderNumber ?? order.galaxusOrderId,
    referencePerson: order.referencePerson ?? null,
    yourReference: order.endCustomerOrderReference ?? null,
    endCustomerOrderReference: order.endCustomerOrderReference ?? null,
    buyerPhone: order.recipientPhone ?? null,
    buyerCountryCode: order.recipientCountryCode ?? null,
    buyerPostalBox: null,
    buyerVatId: GALAXUS_BUYER_VAT_ID,
    deliveryOption: "Shipping",
    afterSalesHandling: order.afterSalesHandling ?? false,
    legalNotice: null,
    groups: [
      {
        orderNumber: order.orderNumber ?? order.galaxusOrderId,
        deliveryDate: order.deliveryDate,
        lines: deliveryLines,
      },
    ],
  };
}

function buildCompositeDeliveryNoteDataFromItems(
  anchor: GalaxusOrder,
  items: Array<{ orderId?: string | null; supplierPid: string; gtin14: string; buyerPid?: string | null; quantity: number }>,
  orderById: Map<string, GalaxusOrder & { lines: GalaxusOrderLine[] }>,
  shipmentState: { shipmentId: string; dispatchNotificationId: string; dispatchNotificationCreatedAt: Date; incoterms: string | null }
): DeliveryNoteData {
  const itemsByOrder = new Map<string, typeof items>();
  for (const item of items) {
    const ordId = item.orderId ?? anchor.id;
    const cur = itemsByOrder.get(ordId) ?? [];
    cur.push(item);
    itemsByOrder.set(ordId, cur);
  }

  const groups: DeliveryNoteOrderGroup[] = [];
  for (const [ordId, orderItems] of itemsByOrder) {
    const sourceOrder = orderById.get(ordId) ?? (orderById.get(anchor.id)!);
    const lines = buildShipmentOrderLines(sourceOrder.lines, orderItems);
    groups.push({
      orderNumber: sourceOrder.orderNumber ?? sourceOrder.galaxusOrderId,
      deliveryDate: sourceOrder.deliveryDate,
      lines,
    });
  }
  const uniqueOrderNumbers = Array.from(
    new Set(groups.map((group) => String(group.orderNumber ?? "").trim()).filter(Boolean))
  );
  const orderReference =
    uniqueOrderNumbers.length === 1
      ? uniqueOrderNumbers[0]
      : anchor.orderNumber ?? anchor.galaxusOrderId;

  return {
    shipmentId: shipmentState.shipmentId,
    createdAt: shipmentState.dispatchNotificationCreatedAt,
    deliveryNoteNumber: shipmentState.dispatchNotificationId,
    incoterms: shipmentState.incoterms,
    buyer: buildRecipient(anchor),
    supplier: buildSupplier(),
    orderReference,
    referencePerson: anchor.referencePerson ?? null,
    yourReference: anchor.endCustomerOrderReference ?? null,
    endCustomerOrderReference: anchor.endCustomerOrderReference ?? null,
    buyerPhone: anchor.recipientPhone ?? null,
    buyerCountryCode: anchor.recipientCountryCode ?? null,
    buyerPostalBox: null,
    buyerVatId: GALAXUS_BUYER_VAT_ID,
    deliveryOption: "Shipping",
    afterSalesHandling: anchor.afterSalesHandling ?? false,
    legalNotice: null,
    groups,
  };
}

async function buildLabelData(
  order: GalaxusOrder,
  shipment: { shipmentId: string; packageId: string | null } | null
): Promise<LabelData> {
  const sscc = normalizeSscc(shipment?.packageId ?? buildSscc(order));
  const barcodeDataUrl = await createSsccBarcodeDataUrl(sscc);

  return {
    shipmentId: shipment?.shipmentId ?? "",
    orderNumbers: [order.orderNumber ?? order.galaxusOrderId],
    sender: buildSupplierAddress(),
    recipient: ssccRecipientFromGalaxusOrder(order),
    sscc,
    barcodeDataUrl,
  };
}

function buildShipmentOrderLines(
  orderLines: GalaxusOrderLine[],
  items: Array<{ supplierPid: string; gtin14: string; buyerPid?: string | null; quantity: number }>
): OrderLine[] {
  const lines: OrderLine[] = [];
  for (const item of items) {
    const line =
      orderLines.find(
        (candidate) =>
          (item.supplierPid && candidate.supplierPid === item.supplierPid) ||
          (item.buyerPid && candidate.buyerPid === item.buyerPid)
      ) ?? orderLines.find((candidate) => candidate.gtin === item.gtin14);
    if (!line) {
      throw new Error(`Missing order line for shipment item ${item.gtin14}`);
    }
    const unitNetPrice = Number(line.unitNetPrice);
    const rawVat = Number(line.vatRate);
    const taxPerUnit =
      "taxAmountPerUnit" in line && line.taxAmountPerUnit != null
        ? Number(line.taxAmountPerUnit)
        : null;
    const vatRate =
      taxPerUnit != null &&
      Number.isFinite(taxPerUnit) &&
      unitNetPrice > 0 &&
      (!Number.isFinite(rawVat) || rawVat === 0)
        ? (taxPerUnit / unitNetPrice) * 100
        : rawVat;
    const qty = item.quantity;
    const lineNet = unitNetPrice * qty;
    lines.push({
      lineNumber: line.lineNumber,
      articleNumber: line.buyerPid ?? item.buyerPid ?? "",
      description:
        line.productName.trim().toLowerCase() === "item" && line.description?.trim()
          ? line.description.trim()
          : line.productName,
      size: line.size,
      gtin: line.gtin,
      providerKey: line.providerKey ?? buildProviderKey(line.gtin, line.supplierVariantId),
      sku: line.supplierSku ?? line.supplierVariantId ?? null,
      quantity: qty,
      vatRate,
      unitNetPrice,
      lineNetAmount: lineNet,
      taxAmountPerUnit:
        taxPerUnit != null && Number.isFinite(taxPerUnit) ? taxPerUnit : null,
    });
  }
  return lines;
}

function calculateTotals(lines: OrderLine[]): { vatSummary: VatSummaryLine[]; totals: InvoiceData["totals"] } {
  const vatMap = new Map<number, VatSummaryLine>();
  let net = 0;
  let vat = 0;

  for (const line of lines) {
    const lineNet = line.lineNetAmount;
    const explicitVat =
      line.taxAmountPerUnit != null && Number.isFinite(line.taxAmountPerUnit)
        ? line.taxAmountPerUnit * line.quantity
        : null;
    const lineVat = explicitVat != null ? explicitVat : (lineNet * line.vatRate) / 100;
    const lineGross = lineNet + lineVat;
    net += lineNet;
    vat += lineVat;

    const existing = vatMap.get(line.vatRate);
    if (existing) {
      existing.netAmount += lineNet;
      existing.vatAmount += lineVat;
      existing.grossAmount += lineGross;
    } else {
      vatMap.set(line.vatRate, {
        vatRate: line.vatRate,
        netAmount: lineNet,
        vatAmount: lineVat,
        grossAmount: lineGross,
      });
    }
  }

  return {
    vatSummary: Array.from(vatMap.values()).sort((a, b) => a.vatRate - b.vatRate),
    totals: {
      net,
      vat,
      gross: net + vat,
    },
  };
}

function getNextVersion(documents: { type: DocumentType; version: number }[], type: DocumentType) {
  const versions = documents.filter((doc) => doc.type === type).map((doc) => doc.version);
  return versions.length === 0 ? 1 : Math.max(...versions) + 1;
}

function findLatestDocument(
  documents: Array<{
    id: string;
    type: DocumentType;
    version: number;
    shipmentId: string | null;
    checksum: string | null;
    storageUrl: string;
  }>,
  type: DocumentType,
  shipmentId: string | null
) {
  const matches = documents.filter((doc) => doc.type === type && doc.shipmentId === shipmentId);
  if (matches.length === 0) return null;
  return matches.reduce((latest, doc) => (doc.version > latest.version ? doc : latest), matches[0]);
}

export function buildInvoiceNumber(order: GalaxusOrder): string {
  const stampSource = order.createdAt ?? order.orderDate;
  const stamp = formatInvoiceTimestamp(stampSource);
  const suffix = order.id.replace(/-/g, "").slice(0, 6).toUpperCase();
  return `GX-INV-${stamp}-${suffix}`;
}

function buildInvoiceDataFromOrderLines(order: GalaxusOrder, lines: OrderLine[]): InvoiceData {
  const { vatSummary, totals } = calculateTotals(lines);
  return {
    invoiceNumber: buildInvoiceNumber(order),
    orderNumber: order.orderNumber ?? order.galaxusOrderId ?? null,
    orderDate: order.orderDate,
    invoiceDate: new Date(),
    deliveryDate: order.deliveryDate,
    currency: order.currencyCode,
    buyer: buildBuyer(),
    supplier: buildSupplier(),
    lines,
    vatSummary,
    totals,
  };
}

function buildDeliveryNoteNumber(order: GalaxusOrder): string {
  const stampSource = order.createdAt ?? order.orderDate;
  const stamp = formatInvoiceTimestamp(stampSource);
  const suffix = order.id.replace(/-/g, "").slice(0, 6).toUpperCase();
  return `DN-${stamp}-${suffix}`;
}

function buildSscc(order: GalaxusOrder): string {
  const numericSeed = order.id.replace(/\D/g, "");
  const base = `${Date.now()}${numericSeed}`;
  return base.slice(0, 18).padEnd(18, "0");
}

function formatInvoiceTimestamp(date: Date): string {
  const iso = date.toISOString().replace(/[-:]/g, "").split(".")[0];
  const [datePart, timePart] = iso.split("T");
  return `${datePart}-${timePart}`;
}

async function resolveShipment(
  order: GalaxusOrder & {
    shipments?: {
      id: string;
      shipmentId: string;
      createdAt: Date;
    }[];
  }
): Promise<{
  id: string;
  shipmentId: string;
  dispatchNotificationId: string;
  dispatchNotificationCreatedAt: Date;
  incoterms: string | null;
  packageId: string | null;
  createdAt: Date;
}> {
  const prismaAny = prisma as any;
  if (order.shipments && order.shipments.length > 0) {
    const existing = order.shipments[0];
    const full = (await prismaAny.shipment.findUnique({
      where: { id: existing.id },
    })) as any;
    const dispatchNotificationId = full?.dispatchNotificationId ?? buildDeliveryNoteNumber(order);
    const dispatchNotificationCreatedAt = full?.dispatchNotificationCreatedAt ?? existing.createdAt;

    if (!full?.dispatchNotificationId || !full?.dispatchNotificationCreatedAt || !full?.packageId) {
      await prismaAny.shipment.update({
        where: { id: existing.id },
        data: {
          dispatchNotificationId,
          dispatchNotificationCreatedAt,
          packageId: full?.packageId ?? buildSscc(order),
        },
      });
    }

    return {
      id: existing.id,
      shipmentId: existing.shipmentId,
      dispatchNotificationId,
      dispatchNotificationCreatedAt,
      incoterms: full?.incoterms ?? null,
      packageId: full?.packageId ?? buildSscc(order),
      createdAt: existing.createdAt,
    };
  }

  const shipment = (await prismaAny.shipment.create({
    data: {
      orderId: order.id,
      shipmentId: `SHIP-${order.galaxusOrderId}-${Date.now()}`,
      dispatchNotificationId: buildDeliveryNoteNumber(order),
      dispatchNotificationCreatedAt: new Date(),
      packageId: buildSscc(order),
    },
  })) as any;

  return {
    id: shipment.id,
    shipmentId: shipment.shipmentId,
    dispatchNotificationId: shipment.dispatchNotificationId ?? buildDeliveryNoteNumber(order),
    dispatchNotificationCreatedAt: shipment.dispatchNotificationCreatedAt ?? shipment.createdAt,
    incoterms: shipment.incoterms ?? null,
    packageId: shipment.packageId ?? null,
    createdAt: shipment.createdAt,
  };
}

async function ensureShipmentDocFields(shipment: {
  id: string;
  shipmentId: string;
  dispatchNotificationId?: string | null;
  dispatchNotificationCreatedAt?: Date | null;
  incoterms?: string | null;
  packageId?: string | null;
  createdAt: Date;
  order: GalaxusOrder;
}) {
  const dispatchNotificationId = shipment.dispatchNotificationId ?? null;
  const dispatchNotificationCreatedAt = shipment.dispatchNotificationCreatedAt ?? null;
  const packageId = shipment.packageId ?? null;

  if (!dispatchNotificationId || !dispatchNotificationCreatedAt || !packageId) {
    throw new Error("Shipment is missing SSCC or delivery note fields");
  }

  return {
    id: shipment.id,
    shipmentId: shipment.shipmentId,
    dispatchNotificationId,
    dispatchNotificationCreatedAt,
    incoterms: shipment.incoterms ?? null,
    packageId,
    createdAt: shipment.createdAt,
  };
}

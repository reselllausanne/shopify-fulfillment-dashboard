import { equivalentGtins } from "@/lib/barcodeAlias";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/app/lib/prisma";
import { awbLookupCandidates } from "@/app/lib/stockxInboundHomeRoutes";
import {
  computeShipmentCoverageForOrders,
  loadDelrShipmentIdsForOrders,
  loadShipmentItemsForOrders,
  type WarehouseOrderForCoverage,
} from "@/galaxus/warehouse/shipmentLineCoverage";
import {
  awbAlreadyInPackingSession,
  filterGalaxusLinesForAwbPin,
  type AwbGalaxusPin,
} from "@/app/api/scan-awb/packing-session/awbGalaxusPin";
import {
  describeGalaxusWarehouseShipTo,
  type GalaxusShipToView,
} from "@/galaxus/warehouse/deliverySites";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * No pair cap. Scans split into one open box per Galaxus warehouse
 * (`shipTo.boxKey`); the client groups by it. Never mix warehouses in one shipment.
 */

type SessionEntry = {
  galaxusOrderId: string;
  galaxusOrderLineId: string;
  unitIndex: number;
  supplierPid: string;
  gtin?: string | null;
  scanCode?: string | null;
};

type RejectResponse = {
  ok: false;
  rejected: { reason: string; scanCode: string };
};

type MatchResponse = {
  ok: true;
  matched: {
    galaxusOrderId: string;
    galaxusOrderDbId: string;
    galaxusOrderNumber: string | null;
    orderDate: string;
    orderCreatedAt: string;
    lineId: string;
    lineNumber: number;
    unitIndex: number;
    supplierPid: string;
    gtin: string | null;
    productName: string | null;
    sizeEU: string | null;
    physicalDeliveryNoteRequired: boolean;
    shipTo: GalaxusShipToView;
    remainingBefore: number;
    resolvedVia: "awb_stx_purchase_unit" | "gtin" | "supplier_pid" | "buyer_pid" | "supplier_sku";
    notes?: string[];
  };
};

type ResponseBody = MatchResponse | RejectResponse;

function normalizeGtinCandidates(candidates: string[]): string[] {
  const set = new Set<string>();
  for (const c of candidates) {
    const digits = c.replace(/\D/g, "");
    if (digits.length >= 8 && digits.length <= 14) {
      set.add(digits);
      // Also normalize leading zeros (some feeds store 13 without leading 0).
      set.add(digits.replace(/^0+/, ""));
    }
  }
  return Array.from(set).filter((v) => v.length >= 8);
}

function reject(reason: string, scanCode: string): NextResponse<RejectResponse> {
  return NextResponse.json(
    { ok: false, rejected: { reason, scanCode } },
    { status: 200 }
  );
}

export async function POST(req: NextRequest): Promise<NextResponse<ResponseBody>> {
  try {
    const body = await req.json().catch(() => ({}));
    const scanCodeRaw = String(body?.scanCode ?? "").trim();
    if (!scanCodeRaw) {
      return reject("Missing scan code", "");
    }
    // Shelf-pair label: the warehouse already chose the line (the reservation). Oldest-first must not override it.
    const linePin = String(body?.galaxusOrderLineId ?? "").trim();
    const unitPin = body?.galaxusUnitIndex;
    if (linePin && (!Number.isInteger(unitPin) || unitPin < 0)) {
      return reject("Invalid pinned warehouse unit", scanCodeRaw);
    }

    const rawSession = Array.isArray(body?.session) ? body.session : [];
    const session: SessionEntry[] = rawSession
      .map((row: any) => ({
        galaxusOrderId: String(row?.galaxusOrderId ?? "").trim(),
        galaxusOrderLineId: String(row?.galaxusOrderLineId ?? "").trim(),
        unitIndex: Number(row?.unitIndex ?? 0) || 0,
        supplierPid: String(row?.supplierPid ?? "").trim(),
        gtin: row?.gtin ? String(row.gtin).trim() : null,
      }))
      .filter((row: SessionEntry) => row.galaxusOrderLineId);

    const notes: string[] = [];
    const awbCandidatesBase = awbLookupCandidates(scanCodeRaw);
    // Include raw scan and common StockX order-number shapes (e.g. "03-XXXXX") so
    // `contains` matches against StxPurchaseUnit.stockxOrderNumber work verbatim.
    const stockxOrderShape = scanCodeRaw
      .toUpperCase()
      .replace(/[^A-Z0-9-]/g, "");
    const awbCandidates = Array.from(
      new Set(
        [scanCodeRaw.toUpperCase(), stockxOrderShape, ...awbCandidatesBase].filter(
          (v) => v && v.length >= 4
        )
      )
    );
    const gtinCandidates = normalizeGtinCandidates([scanCodeRaw, ...awbCandidatesBase]);

    // -------- Path 1: AWB → StockX buy (pin Galaxus order; never FIFO another order same GTIN) --------
    let sourceGtins: string[] = [];
    let sourceSupplierPids: string[] = [];
    let resolvedVia: MatchResponse["matched"]["resolvedVia"] = "gtin";
    let awbPin: AwbGalaxusPin | null = null;

    if (awbCandidates.length > 0) {
      const sessionScanCodes = session
        .map((s) => String(s.scanCode ?? "").trim())
        .filter(Boolean);
      if (
        awbAlreadyInPackingSession({
          awbCandidates,
          sessionScanCodes,
          normalize: awbLookupCandidates,
        })
      ) {
        return reject("This AWB is already in the packing box", scanCodeRaw);
      }

      const stockxMatch = await prisma.galaxusStockxMatch.findFirst({
        where: {
          OR: [
            { stockxAwb: { in: awbCandidates } },
            ...awbCandidates.map((c) => ({
              stockxOrderNumber: { equals: c, mode: "insensitive" as const },
            })),
          ],
        },
        select: {
          galaxusOrderLineId: true,
          unitIndex: true,
          stockxOrderNumber: true,
          order: { select: { galaxusOrderId: true } },
        },
        orderBy: { createdAt: "desc" },
      });
      if (stockxMatch?.order?.galaxusOrderId) {
        awbPin = {
          galaxusOrderRef: stockxMatch.order.galaxusOrderId,
          galaxusOrderLineId: stockxMatch.galaxusOrderLineId,
          unitIndex: stockxMatch.unitIndex,
          stockxOrderNumber: stockxMatch.stockxOrderNumber,
        };
        notes.push(
          `AWB pinned to GalaxusStockxMatch line ${stockxMatch.galaxusOrderLineId} unit ${stockxMatch.unitIndex}`
        );
      }

      const stxUnit =
        (await prisma.stxPurchaseUnit.findFirst({
          where: { awb: { in: awbCandidates }, cancelledAt: null },
          select: {
            gtin: true,
            supplierVariantId: true,
            galaxusOrderId: true,
            stockxOrderNumber: true,
          },
        })) ??
        (await prisma.stxPurchaseUnit.findFirst({
          where: {
            OR: [
              ...awbCandidates.map((c) => ({
                manualTrackingRaw: { contains: c, mode: "insensitive" as const },
              })),
              ...awbCandidates.map((c) => ({
                stockxOrderNumber: { equals: c, mode: "insensitive" as const },
              })),
            ],
            cancelledAt: null,
          },
          select: {
            gtin: true,
            supplierVariantId: true,
            galaxusOrderId: true,
            stockxOrderNumber: true,
          },
        }));

      if (stxUnit?.gtin) {
        sourceGtins.push(stxUnit.gtin);
        resolvedVia = "awb_stx_purchase_unit";
        if (!awbPin?.galaxusOrderRef) {
          awbPin = {
            galaxusOrderRef: stxUnit.galaxusOrderId,
            stockxOrderNumber: stxUnit.stockxOrderNumber,
          };
        }
        notes.push(
          `AWB matched StxPurchaseUnit for gtin ${stxUnit.gtin} (order ref ${stxUnit.galaxusOrderId})`
        );
      }
    }

    // -------- Path 2: fallback — scan is a product barcode / SKU --------
    if (sourceGtins.length === 0 && sourceSupplierPids.length === 0) {
      const supplierPidCandidates = new Set<string>();
      supplierPidCandidates.add(scanCodeRaw);
      supplierPidCandidates.add(scanCodeRaw.toUpperCase());
      // Common `STX_<gtin>` and `NER_<gtin>` shapes may be scanned raw.
      for (const g of gtinCandidates) {
        supplierPidCandidates.add(`STX_${g}`);
        supplierPidCandidates.add(`NER_${g}`);
        supplierPidCandidates.add(`GLD_${g}`);
      }
      sourceSupplierPids = Array.from(supplierPidCandidates).filter((v) => v.length > 0);
      sourceGtins = gtinCandidates;

      // Style / StockX SKU (e.g. DX0755-500) lives on SupplierVariant.supplierSku,
      // not on GalaxusOrderLine.supplierPid (which is STX_<gtin>). Resolve → GTINs.
      const skuNeedle = scanCodeRaw.trim();
      if (skuNeedle.length >= 4 && !/^\d{8,14}$/.test(skuNeedle.replace(/\D/g, "") || "")) {
        const variants = await prisma.supplierVariant.findMany({
          where: {
            // Exact spellings hit @@index([supplierSku]); mode "insensitive" compiled to ILIKE
            // and scanned the whole SupplierVariant table (~4M rows) on every unmatched scan.
            supplierSku: {
              in: Array.from(new Set([skuNeedle, skuNeedle.toUpperCase(), skuNeedle.toLowerCase()])),
            },
            gtin: { not: null },
          },
          select: { gtin: true, providerKey: true, supplierSku: true },
          take: 250,
        });
        if (variants.length > 0) {
          const fromSkuGtins = normalizeGtinCandidates(
            variants.map((v) => String(v.gtin ?? "")).filter(Boolean)
          );
          const fromSkuPids = variants
            .map((v) => String(v.providerKey ?? "").trim())
            .filter(Boolean);
          sourceGtins = Array.from(new Set([...sourceGtins, ...fromSkuGtins]));
          sourceSupplierPids = Array.from(new Set([...sourceSupplierPids, ...fromSkuPids]));
          resolvedVia = "supplier_sku";
          notes.push(
            `SKU ${variants[0].supplierSku} → ${fromSkuGtins.length} GTIN(s) via SupplierVariant`
          );
        }
      }
    }

    if (sourceGtins.length === 0 && sourceSupplierPids.length === 0) {
      return reject("Scan is not a recognizable barcode / AWB", scanCodeRaw);
    }

    // A barcode we have learned for the same pair counts too (lib/barcodeAlias.ts).
    if (sourceGtins.length > 0) sourceGtins = await equivalentGtins(prisma, sourceGtins);

    // -------- Find candidate pending warehouse lines --------
    const orFilter: any[] = [];
    if (sourceGtins.length > 0) orFilter.push({ gtin: { in: sourceGtins } });
    if (sourceSupplierPids.length > 0) {
      orFilter.push({ supplierPid: { in: sourceSupplierPids } });
      orFilter.push({ buyerPid: { in: sourceSupplierPids } });
      orFilter.push({ supplierSku: { in: sourceSupplierPids } });
    }

    const candidateLines = await prisma.galaxusOrderLine.findMany({
      where: {
        OR: orFilter,
        closedAt: null,
        order: {
          cancelledAt: null,
          archivedAt: null,
          deliveryType: { not: "direct_delivery" },
        },
      },
      select: {
        id: true,
        lineNumber: true,
        quantity: true,
        buyerPid: true,
        supplierPid: true,
        gtin: true,
        productName: true,
        size: true,
        warehouseMarkedShippedAt: true,
        order: {
          select: {
            id: true,
            galaxusOrderId: true,
            orderNumber: true,
            orderDate: true,
            createdAt: true,
            deliveryType: true,
            physicalDeliveryNoteRequired: true,
            recipientName: true,
            recipientAddress1: true,
            recipientAddress2: true,
            recipientPostalCode: true,
            recipientCity: true,
            recipientCountry: true,
          },
        },
      },
    });

    if (candidateLines.length === 0) {
      return reject(
        "No pending warehouse pair matches this scan",
        scanCodeRaw
      );
    }

    // Exclude any direct-delivery survivors (belt & suspenders — filter above already excludes).
    let filtered = candidateLines.filter(
      (l) => String(l.order.deliveryType ?? "").toLowerCase() !== "direct_delivery"
    );
    if (filtered.length === 0) {
      return reject("Only direct-delivery orders match — not a warehouse pair", scanCodeRaw);
    }

    if (awbPin) {
      filtered = filterGalaxusLinesForAwbPin(filtered, awbPin);
      if (filtered.length === 0) {
        return reject(
          "AWB belongs to another Galaxus order — not a pending warehouse line on that order",
          scanCodeRaw
        );
      }
    }

    if (linePin) {
      filtered = filtered.filter((l) => l.id === linePin);
      if (filtered.length === 0) {
        return reject("Pinned warehouse line does not match this scan", scanCodeRaw);
      }
    }

    // Build coverage per candidate line.
    const orderIds = Array.from(new Set(filtered.map((l) => l.order.id)));
    const orderRefs = Array.from(
      new Set(filtered.map((l) => l.order.galaxusOrderId).filter(Boolean))
    );
    const [delrShipmentIds, existingItems] = await Promise.all([
      loadDelrShipmentIdsForOrders(orderIds, orderRefs),
      loadShipmentItemsForOrders(orderIds),
    ]);

    // Group candidate lines by order for coverage computation.
    const linesByOrder = new Map<string, typeof filtered>();
    for (const l of filtered) {
      const arr = linesByOrder.get(l.order.id) ?? [];
      arr.push(l);
      linesByOrder.set(l.order.id, arr);
    }
    const coverageInput: WarehouseOrderForCoverage[] = Array.from(linesByOrder.entries()).map(
      ([orderId, lines]) => ({
        id: orderId,
        galaxusOrderId: lines[0].order.galaxusOrderId,
        lines: lines.map((l) => ({
          id: l.id,
          quantity: l.quantity ?? 0,
          buyerPid: l.buyerPid ?? null,
          supplierPid: l.supplierPid ?? null,
          gtin: l.gtin ?? null,
          warehouseMarkedShippedAt: l.warehouseMarkedShippedAt ?? null,
        })),
      })
    );
    const coverage = computeShipmentCoverageForOrders(
      coverageInput,
      existingItems,
      delrShipmentIds
    );

    // Count in-session assignments per line.
    const sessionCountByLine = new Map<string, number>();
    for (const s of session) {
      sessionCountByLine.set(
        s.galaxusOrderLineId,
        (sessionCountByLine.get(s.galaxusOrderLineId) ?? 0) + 1
      );
    }

    // Sort FIFO by orderDate asc, createdAt asc, lineNumber asc.
    const sorted = [...filtered].sort((a, b) => {
      const dateA = a.order.orderDate.getTime();
      const dateB = b.order.orderDate.getTime();
      if (dateA !== dateB) return dateA - dateB;
      const createdA = a.order.createdAt.getTime();
      const createdB = b.order.createdAt.getTime();
      if (createdA !== createdB) return createdA - createdB;
      return (a.lineNumber ?? 0) - (b.lineNumber ?? 0);
    });

    for (const line of sorted) {
      const cov = coverage[line.id];
      if (!cov) continue;
      const inSession = sessionCountByLine.get(line.id) ?? 0;
      const availableAfterSession = cov.remaining - inSession;
      if (availableAfterSession <= 0) continue;

      // Skip indexes already taken in session: an earlier AWB-pinned scan may hold e.g. unit 1,
      // so shipped+reserved+inSession would collide with it and the client dedup drops the unit.
      const takenInSession = new Set(
        session.filter((s) => s.galaxusOrderLineId === line.id).map((s) => s.unitIndex)
      );
      let unitIndex = cov.shipped + cov.reserved;
      while (takenInSession.has(unitIndex)) unitIndex += 1;
      if (unitIndex >= cov.ordered) {
        unitIndex = cov.ordered - 1;
        while (unitIndex >= cov.shipped && takenInSession.has(unitIndex)) unitIndex -= 1;
        if (unitIndex < cov.shipped) continue;
      }
      if (
        awbPin?.galaxusOrderLineId &&
        line.id === awbPin.galaxusOrderLineId &&
        awbPin.unitIndex != null
      ) {
        const pinned = awbPin.unitIndex;
        const pinnedTakenInSession = session.some(
          (s) => s.galaxusOrderLineId === line.id && s.unitIndex === pinned
        );
        if (pinnedTakenInSession) continue;
        if (pinned < cov.shipped || pinned >= cov.ordered) continue;
        unitIndex = pinned;
      }
      if (linePin) {
        if (unitPin < cov.shipped + cov.reserved || unitPin >= cov.ordered || takenInSession.has(unitPin)) continue;
        if (awbPin?.unitIndex != null && unitIndex !== unitPin) continue;
        unitIndex = unitPin;
      }
      const gtin = line.gtin ?? null;
      const supplierPid = line.supplierPid ?? line.buyerPid ?? "";

      if (resolvedVia === "gtin" && sourceGtins.length === 0) {
        // Scan was a supplier PID / buyer PID.
        if (
          sourceSupplierPids.some(
            (v) =>
              v === (line.supplierPid ?? "") ||
              v === (line.buyerPid ?? "") ||
              v.toUpperCase() === String(line.supplierPid ?? "").toUpperCase() ||
              v.toUpperCase() === String(line.buyerPid ?? "").toUpperCase()
          )
        ) {
          resolvedVia =
            line.supplierPid && sourceSupplierPids.includes(line.supplierPid)
              ? "supplier_pid"
              : "buyer_pid";
        }
      }
      // Keep resolvedVia === "supplier_sku" when catalog SKU expanded to GTINs.

      return NextResponse.json(
        {
          ok: true,
          matched: {
            galaxusOrderId: line.order.galaxusOrderId,
            galaxusOrderDbId: line.order.id,
            galaxusOrderNumber: line.order.orderNumber ?? null,
            orderDate: line.order.orderDate.toISOString(),
            orderCreatedAt: line.order.createdAt.toISOString(),
            lineId: line.id,
            lineNumber: line.lineNumber,
            unitIndex,
            supplierPid,
            gtin,
            productName: line.productName ?? null,
            sizeEU: line.size ?? null,
            physicalDeliveryNoteRequired: Boolean(line.order.physicalDeliveryNoteRequired),
            shipTo: describeGalaxusWarehouseShipTo(line.order),
            remainingBefore: cov.remaining,
            resolvedVia,
            ...(notes.length > 0 ? { notes } : {}),
          },
        },
        { status: 200 }
      );
    }

    if (resolvedVia === "awb_stx_purchase_unit" && awbPin) {
      return reject(
        "This StockX AWB is already packed or has no remaining unit on its Galaxus order",
        scanCodeRaw
      );
    }

    return reject(
      "All matching warehouse pairs already packed / assigned in this session",
      scanCodeRaw
    );
  } catch (err: any) {
    console.error("[SCAN-AWB][packing-session] error:", err);
    return NextResponse.json(
      {
        ok: false,
        rejected: {
          reason: err?.message || "Internal error",
          scanCode: "",
        },
      },
      { status: 500 }
    );
  }
}

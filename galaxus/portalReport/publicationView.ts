/**
 * Read-only queries behind /galaxus/publication. SELECT only; nothing writes to channels.
 */
import type { PrismaClient } from "@prisma/client";
import { isValidGtin } from "@/galaxus/exports/feedValidation";
import { gs1RestrictedReason, type Gs1RestrictedReason } from "./gs1Restricted";
import type { StoredReportSummary } from "./importReport";

/** Spellings of the same GTIN (UPC-A / EAN-13 / GTIN-14 zero padding). */
export function gtinSearchVariants(input: string): string[] {
  const digits = input.replace(/\D/g, "");
  if (!digits) return [];
  const core = digits.replace(/^0+/, "");
  if (!core) return [digits];
  const out = new Set<string>([digits, core]);
  for (const len of [8, 12, 13, 14]) if (core.length <= len) out.add(core.padStart(len, "0"));
  return [...out];
}

export type LocalGateExplanation = {
  gtin: string | null;
  /** what feedValidation.isValidGtin checks (length + mod-10): the ONLY local GTIN gate */
  structurallyValid: boolean | null;
  /** non-product GS1 prefix: valid for us, rejected by Galaxus ("GTIN not globally valid") */
  gs1Restricted: Gs1RestrictedReason | null;
  verdict: string;
  /** other local gates (category, stock/MOQ, blocklists, STX gate) are not callable as pure functions yet */
  todo: string;
};

export function explainLocalGate(gtin: string | null | undefined): LocalGateExplanation {
  const g = String(gtin ?? "").replace(/\D/g, "") || null;
  const structurallyValid = g ? isValidGtin(g) : null;
  const restricted = g ? gs1RestrictedReason(g) : null;
  let verdict = "GTIN absent";
  if (g) {
    if (!structurallyValid) verdict = "porte locale: bloqué (longueur/clé de contrôle invalides)";
    else if (restricted) verdict = `porte locale: PASSE, mais préfixe GS1 non-produit (${restricted}) => Galaxus refuse (GTIN not globally valid)`;
    else verdict = "porte locale GTIN: passe";
  }
  return { gtin: g, structurallyValid, gs1Restricted: restricted, verdict, todo: "autres portes (catégorie, stock, blocklists): à brancher" };
}

export type PublicationOverview = {
  report: {
    id: string;
    fileName: string;
    reportDate: string | null;
    fetchedAt: string;
    rowCount: number;
    rowsStored: boolean;
    ageDays: number | null;
  } | null;
  summary: StoredReportSummary | null;
  history: Array<{ fileName: string; reportDate: string | null; rowCount: number; keys: number; rowsStored: boolean; newKeys: number | null; resolvedKeys: number | null }>;
  snapshot: { stockRows: number; offerRows: number; rebuiltAt: string | null } | null;
  /** counters computed with index joins on the latest report's rows (needs rowsStored) */
  sentVsReported: {
    reportedKeys: number;
    inOfferSnapshot: number;
    inStockSnapshot: number;
    sentWithStock: number;
    notInSnapshots: number;
  } | null;
};

export async function loadPublicationOverview(prisma: PrismaClient): Promise<PublicationOverview> {
  const latest = await prisma.galaxusPortalReport.findFirst({ orderBy: { reportDate: "desc" } });
  const historyRows = await prisma.galaxusPortalReport.findMany({
    orderBy: { reportDate: "desc" },
    take: 30,
    select: { fileName: true, reportDate: true, rowCount: true, rowsStored: true, summaryJson: true },
  });
  const meta = await prisma.galaxusFeedSnapshotMeta.findFirst().catch(() => null);
  const history = historyRows.map((h) => {
    const s = h.summaryJson as unknown as StoredReportSummary | null;
    return {
      fileName: h.fileName,
      reportDate: h.reportDate?.toISOString() ?? null,
      rowCount: h.rowCount,
      keys: s?.distinctProviderKeys ?? 0,
      rowsStored: h.rowsStored,
      newKeys: s?.delta?.newCount ?? null,
      resolvedKeys: s?.delta?.resolvedCount ?? null,
    };
  });
  let sentVsReported: PublicationOverview["sentVsReported"] = null;
  if (latest?.rowsStored) {
    const rows = await prisma.$queryRaw<
      Array<{ reported: bigint; in_offer: bigint; in_stock: bigint; sent_stock: bigint }>
    >`
      SELECT
        count(*) AS reported,
        count(o."providerKey") AS in_offer,
        count(s."providerKey") AS in_stock,
        count(*) FILTER (WHERE o."providerKey" IS NOT NULL AND COALESCE((s."rowJson"->>'QuantityOnStock')::numeric, 0) > 0) AS sent_stock
      FROM (SELECT DISTINCT "providerKey" FROM "GalaxusPortalError" WHERE "reportId" = ${latest.id}) e
      LEFT JOIN "GalaxusFeedOfferSnapshot" o ON o."providerKey" = e."providerKey"
      LEFT JOIN "GalaxusFeedStockSnapshot" s ON s."providerKey" = e."providerKey"`;
    const r = rows[0];
    if (r) {
      const reported = Number(r.reported);
      const inOffer = Number(r.in_offer);
      sentVsReported = {
        reportedKeys: reported,
        inOfferSnapshot: inOffer,
        inStockSnapshot: Number(r.in_stock),
        sentWithStock: Number(r.sent_stock),
        notInSnapshots: reported - inOffer,
      };
    }
  }
  return {
    report: latest
      ? {
          id: latest.id,
          fileName: latest.fileName,
          reportDate: latest.reportDate?.toISOString() ?? null,
          fetchedAt: latest.fetchedAt.toISOString(),
          rowCount: latest.rowCount,
          rowsStored: latest.rowsStored,
          ageDays: latest.reportDate ? Math.floor((Date.now() - latest.reportDate.getTime()) / 86_400_000) : null,
        }
      : null,
    summary: (latest?.summaryJson as unknown as StoredReportSummary) ?? null,
    history,
    snapshot: meta
      ? { stockRows: meta.stockRowCount, offerRows: meta.offerRowCount, rebuiltAt: meta.rebuiltAt?.toISOString() ?? null }
      : null,
    sentVsReported,
  };
}

export type PublicationSearchHit = {
  providerKey: string;
  gtin: string | null;
  productName: string | null;
  errors: Array<{ errorTitle: string; errorCode: string; actionType: string | null; feedField: string | null; errorValue: string | null; failureDate: string | null }>;
  sent: { inOffer: boolean; price: number | null; stock: number | null } | null;
  localGate: LocalGateExplanation;
};

export async function searchPublication(prisma: PrismaClient, q: string, limit = 25): Promise<{ hits: PublicationSearchHit[]; reportFileName: string | null; note: string | null }> {
  const latest = await prisma.galaxusPortalReport.findFirst({ orderBy: { reportDate: "desc" } });
  if (!latest) return { hits: [], reportFileName: null, note: "aucun rapport importé" };
  if (!latest.rowsStored) return { hits: [], reportFileName: latest.fileName, note: "lignes du dernier rapport non stockées (réimporter avec --rows=all)" };
  const term = q.trim();
  if (!term) return { hits: [], reportFileName: latest.fileName, note: null };
  const variants = gtinSearchVariants(term);
  const keyUpper = term.toUpperCase();
  const errs = await prisma.galaxusPortalError.findMany({
    where: {
      reportId: latest.id,
      OR: [
        { providerKey: keyUpper },
        ...(variants.length ? [{ gtin: { in: variants } }, { providerKey: { in: variants.flatMap((v) => ["NER", "STX", "WEL", "REI", "GLD", "TRM"].map((s) => `${s}_${v}`)) } }] : []),
      ],
    },
    orderBy: [{ providerKey: "asc" }],
    take: 500,
  });
  const byKey = new Map<string, typeof errs>();
  for (const e of errs) byKey.set(e.providerKey, [...(byKey.get(e.providerKey) ?? []), e]);
  const keys = [...byKey.keys()].slice(0, limit);
  const sent = keys.length
    ? await prisma.$queryRaw<Array<{ k: string; price: string | null; qty: string | null; has_offer: boolean }>>`
        SELECT k.k AS k,
               COALESCE(o."rowJson"->>'PurchasePriceExclVat_CHF', o."rowJson"->>'SalesPriceExclVat_CHF') AS price,
               s."rowJson"->>'QuantityOnStock' AS qty,
               (o."providerKey" IS NOT NULL) AS has_offer
        FROM unnest(${keys}::text[]) AS k(k)
        LEFT JOIN "GalaxusFeedOfferSnapshot" o ON o."providerKey" = k.k
        LEFT JOIN "GalaxusFeedStockSnapshot" s ON s."providerKey" = k.k`
    : [];
  const sentByKey = new Map(sent.map((r) => [r.k, r]));
  const hits = keys.map((k) => {
    const rows = byKey.get(k)!;
    const s = sentByKey.get(k);
    return {
      providerKey: k,
      gtin: rows[0].gtin,
      productName: rows[0].productName,
      errors: rows.map((r) => ({
        errorTitle: r.errorTitle,
        errorCode: r.errorCode,
        actionType: r.actionType,
        feedField: r.feedField,
        errorValue: r.errorValue,
        failureDate: r.failureDate?.toISOString() ?? null,
      })),
      sent: s ? { inOffer: s.has_offer, price: s.price === null ? null : Number(s.price), stock: s.qty === null ? null : Number(s.qty) } : null,
      localGate: explainLocalGate(rows[0].gtin ?? k.split("_")[1]),
    } satisfies PublicationSearchHit;
  });
  return {
    hits,
    reportFileName: latest.fileName,
    note: hits.length ? null : "absent du dernier rapport (ne prouve PAS que le produit est en ligne: le rapport ne liste que les erreurs)",
  };
}

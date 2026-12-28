import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { withTx, type WarehouseConn, type WarehouseDb, type WarehouseTx } from "./db";
import { gtinLookupVariants } from "./codes";
import { WarehouseError, conflict, invalid, notFound } from "./errors";
import { assertWritesEnabled, runOperation, type OperationResult } from "./operations";
import type { ActorContext } from "./types";

/**
 * Deposit agreements, administered prices and partner requests.
 *
 * Lot 1 publishes nothing: a price here is an internal, per-unit record that the partner can
 * read. Public price, fees, seller net and margin are stored separately, with the source and
 * basis of any proposal. A price is attached to ONE unit of ONE variant — it never follows a
 * variant correction, an owner change, or a wrong size received by mistake.
 */

const round2 = (v: number) => Math.round((v + Number.EPSILON) * 100) / 100;

function money(value: unknown, label: string, opts: { nullable?: boolean } = {}): number | null {
  if (value === null || value === undefined || value === "") {
    if (opts.nullable) return null;
    throw invalid(`${label} requis.`);
  }
  const n = typeof value === "number" ? value : Number(String(value).replace(",", "."));
  if (!Number.isFinite(n) || n < 0 || n > 1_000_000) throw invalid(`${label} invalide.`);
  return round2(n);
}

/** Agreements and prices are staff gestures (one staff level since 2026-12-10); a partner session never reaches here. */
export function requireAdmin(ctx: ActorContext, what: string): void {
  if (ctx.role !== "admin" && ctx.role !== "logistics" && ctx.role !== "system") {
    throw new WarehouseError("FORBIDDEN", `${what} : réservé au personnel.`, 403);
  }
}

// ───────────────────────────── Agreements ─────────────────────────────

export type AgreementRow = {
  id: string;
  partnerId: string;
  version: number;
  status: "DRAFT" | "ACTIVE" | "ENDED";
  saleAllowed: boolean;
  channels: string[];
  pricingMode: "MANUAL" | "STOCKX_BUYNOW_FACTOR";
  pricingFactor: string | null;
  pricingBasisIs: "PUBLIC_PRICE" | "SELLER_NET" | "UNCONFIRMED";
  /** Fraction of the public price (0.1000 = 10 %). NULL = the owner default of 10 % applies (DEFAULT_COMMISSION_RATE). */
  commissionRate: string | null;
  fixedFee: string | null;
  currency: string;
  validFrom: string | null;
  validTo: string | null;
  notes: string | null;
  createdAt: string;
  /** Payout terms (lib/partnerPayouts reads them): integers in rappen or days, frequency as a word. */
  commissionMinRappen: number;
  handlingFeeRappen: number;
  returnWindowDays: number;
  minPayoutRappen: number;
  payoutFrequency: PayoutFrequency;
  refundFeesOnReturn: boolean;
  priceBasis: PriceBasis;
  commissionVatRateBp: number;
};

export type PayoutFrequency = "WEEKLY" | "BIWEEKLY" | "MONTHLY";
export type PriceBasis = "INC_VAT" | "EX_VAT";
const PAYOUT_FREQUENCIES: PayoutFrequency[] = ["WEEKLY", "BIWEEKLY", "MONTHLY"];

/**
 * Owner decisions of 2026-12-10 for an agreement that does not say otherwise (the same numbers as
 * lib/partnerPayouts/config.ts, which applies them when it settles a sale): 10 % commission, paid every two weeks,
 * 14 days for returns, CHF 50 minimum.
 */
export const DEFAULT_COMMISSION_RATE = 0.1;
export const AGREEMENT_DEFAULTS = {
  commissionMinRappen: 0,
  handlingFeeRappen: 0,
  returnWindowDays: 14,
  minPayoutRappen: 5000,
  payoutFrequency: "BIWEEKLY" as PayoutFrequency,
  refundFeesOnReturn: false,
  priceBasis: "INC_VAT" as PriceBasis,
  commissionVatRateBp: 0,
};

const AGREEMENT_SELECT = Prisma.sql`
  SELECT "id", "partnerId", "version", "status", "saleAllowed", "channels", "pricingMode", "pricingFactor"::text AS "pricingFactor",
         "pricingBasisIs", "commissionRate"::text AS "commissionRate", "fixedFee"::text AS "fixedFee", "currency",
         "validFrom", "validTo", "notes", "createdAt",
         "commissionMinRappen", "handlingFeeRappen", "returnWindowDays", "minPayoutRappen", "payoutFrequency",
         "refundFeesOnReturn", "priceBasis", "commissionVatRateBp"
  FROM "WarehouseDepositAgreement"`;
const iso = (d: Date | null | undefined) => (d ? new Date(d).toISOString() : null);
const toAgreement = (a: any): AgreementRow => ({
  ...a,
  validFrom: iso(a.validFrom),
  validTo: iso(a.validTo),
  createdAt: iso(a.createdAt),
  commissionMinRappen: Number(a.commissionMinRappen ?? AGREEMENT_DEFAULTS.commissionMinRappen),
  handlingFeeRappen: Number(a.handlingFeeRappen ?? AGREEMENT_DEFAULTS.handlingFeeRappen),
  returnWindowDays: Number(a.returnWindowDays ?? AGREEMENT_DEFAULTS.returnWindowDays),
  minPayoutRappen: Number(a.minPayoutRappen ?? AGREEMENT_DEFAULTS.minPayoutRappen),
  payoutFrequency: (PAYOUT_FREQUENCIES.find((f) => f === a.payoutFrequency) ?? AGREEMENT_DEFAULTS.payoutFrequency) as PayoutFrequency,
  refundFeesOnReturn: a.refundFeesOnReturn === true,
  priceBasis: a.priceBasis === "EX_VAT" ? "EX_VAT" : "INC_VAT",
  commissionVatRateBp: Number(a.commissionVatRateBp ?? AGREEMENT_DEFAULTS.commissionVatRateBp),
});

export async function listAgreements(conn: WarehouseConn, partnerId: string): Promise<AgreementRow[]> {
  const rows = await conn.$queryRaw<any[]>(Prisma.sql`${AGREEMENT_SELECT} WHERE "partnerId" = ${partnerId} ORDER BY "version" DESC`);
  return rows.map(toAgreement);
}

export async function getActiveAgreement(conn: WarehouseConn, partnerId: string): Promise<AgreementRow | null> {
  const rows = await conn.$queryRaw<any[]>(Prisma.sql`${AGREEMENT_SELECT} WHERE "partnerId" = ${partnerId} AND "status" = 'ACTIVE' LIMIT 1`);
  return rows[0] ? toAgreement(rows[0]) : null;
}

export type AgreementInput = {
  partnerId: string;
  saleAllowed: boolean;
  channels?: string[];
  pricingMode?: "MANUAL" | "STOCKX_BUYNOW_FACTOR";
  pricingFactor?: number | string | null;
  pricingBasisIs?: "PUBLIC_PRICE" | "SELLER_NET" | "UNCONFIRMED";
  /** 0.15 = 15 % of the public price. Null = the owner default (10 %) applies. */
  commissionRate?: number | string | null;
  fixedFee?: number | string | null;
  currency?: string;
  notes?: string | null;
  /** Payout terms. A field left undefined keeps the value of the previous active version (or the default for a first version). */
  commissionMinRappen?: number | string | null;
  handlingFeeRappen?: number | string | null;
  returnWindowDays?: number | string | null;
  minPayoutRappen?: number | string | null;
  payoutFrequency?: string | null;
  refundFeesOnReturn?: boolean | null;
  priceBasis?: string | null;
  commissionVatRateBp?: number | string | null;
};

/** A whole number from the form (digits, or "12.50" CHF → 1250 rappen when `rappen`), bounded. */
function wholeNumber(value: number | string | null | undefined, what: string, max: number, opts: { rappen?: boolean } = {}): number | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === "") return undefined;
  const n = Number(String(value).replace(",", "."));
  if (!Number.isFinite(n) || n < 0) throw invalid(`${what} : nombre positif attendu.`);
  const whole = opts.rappen ? Math.round(n * 100) : Math.round(n);
  if (whole > max) throw invalid(`${what} : valeur trop grande.`);
  return whole;
}

/**
 * Agreements are versioned and never edited in place: saving creates version n+1 and ends the
 * previous active one, so the terms attached to past units and sales stay readable (B43).
 */
export async function saveAgreement(db: WarehouseDb, input: AgreementInput, ctx: ActorContext): Promise<AgreementRow> {
  assertWritesEnabled();
  requireAdmin(ctx, "Accord de dépôt");
  const factor = input.pricingFactor === null || input.pricingFactor === undefined || input.pricingFactor === "" ? null : Number(String(input.pricingFactor).replace(",", "."));
  if (factor !== null && (!Number.isFinite(factor) || factor <= 0 || factor > 2)) throw invalid("Coefficient attendu entre 0 et 2 (ex. 0,70).");
  const commission = input.commissionRate === null || input.commissionRate === undefined || input.commissionRate === "" ? null : Number(String(input.commissionRate).replace(",", "."));
  if (commission !== null && (!Number.isFinite(commission) || commission < 0 || commission >= 1)) throw invalid("Commission attendue entre 0 et 1 (ex. 0,15 pour 15 %).");
  const fixedFee = money(input.fixedFee, "Frais fixes", { nullable: true });
  const mode = input.pricingMode ?? "MANUAL";
  if (!["MANUAL", "STOCKX_BUYNOW_FACTOR"].includes(mode)) throw invalid("Mode de prix invalide.");
  if (mode === "STOCKX_BUYNOW_FACTOR" && factor === null) throw invalid("Coefficient requis pour le mode Buy Now × coefficient.");
  const basisIs = input.pricingBasisIs ?? "UNCONFIRMED";
  if (!["PUBLIC_PRICE", "SELLER_NET", "UNCONFIRMED"].includes(basisIs)) throw invalid("Interprétation de la base invalide.");
  const channels = [...new Set((input.channels ?? []).map((c) => String(c).trim().toUpperCase()).filter(Boolean))].slice(0, 20);
  const currency = String(input.currency ?? "CHF").trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) throw invalid("Devise : code ISO à 3 lettres.");
  // Payout terms: validated here, filled from the previous active version (then the defaults) inside the transaction.
  const sent = {
    commissionMinRappen: wholeNumber(input.commissionMinRappen, "Commission minimum", 100_000_00),
    handlingFeeRappen: wholeNumber(input.handlingFeeRappen, "Frais de manutention", 100_000_00),
    returnWindowDays: wholeNumber(input.returnWindowDays, "Fenêtre de retour", 365),
    minPayoutRappen: wholeNumber(input.minPayoutRappen, "Minimum de versement", 1_000_000_00),
    payoutFrequency: input.payoutFrequency === undefined || input.payoutFrequency === null || input.payoutFrequency === "" ? undefined : String(input.payoutFrequency).trim().toUpperCase(),
    refundFeesOnReturn: input.refundFeesOnReturn === undefined || input.refundFeesOnReturn === null ? undefined : Boolean(input.refundFeesOnReturn),
    priceBasis: input.priceBasis === undefined || input.priceBasis === null || input.priceBasis === "" ? undefined : String(input.priceBasis).trim().toUpperCase(),
    commissionVatRateBp: wholeNumber(input.commissionVatRateBp, "TVA sur commission", 10_000),
  };
  if (sent.payoutFrequency !== undefined && !PAYOUT_FREQUENCIES.includes(sent.payoutFrequency as PayoutFrequency)) throw invalid("Fréquence de versement invalide (hebdomadaire, toutes les deux semaines, mensuelle).");
  if (sent.priceBasis !== undefined && !["INC_VAT", "EX_VAT"].includes(sent.priceBasis)) throw invalid("Base de prix invalide (TTC ou HT).");

  const id = await withTx(db, async (tx) => {
    const partner = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`SELECT "id" FROM "Partner" WHERE "id" = ${input.partnerId} FOR SHARE`);
    if (!partner[0]) throw notFound("Partenaire");
    const max = await tx.$queryRaw<{ v: number }[]>(Prisma.sql`
      SELECT coalesce(max("version"), 0)::int AS v FROM "WarehouseDepositAgreement" WHERE "partnerId" = ${input.partnerId}`);
    // The payout terms the form did not send are carried forward: a new version never silently resets them to the defaults.
    const prev = await tx.$queryRaw<any[]>(Prisma.sql`
      SELECT "commissionMinRappen", "handlingFeeRappen", "returnWindowDays", "minPayoutRappen", "payoutFrequency", "refundFeesOnReturn", "priceBasis", "commissionVatRateBp"
      FROM "WarehouseDepositAgreement" WHERE "partnerId" = ${input.partnerId} AND "status" = 'ACTIVE' ORDER BY "version" DESC LIMIT 1`);
    const base = prev[0] ?? AGREEMENT_DEFAULTS;
    const terms = {
      commissionMinRappen: sent.commissionMinRappen ?? Number(base.commissionMinRappen ?? AGREEMENT_DEFAULTS.commissionMinRappen),
      handlingFeeRappen: sent.handlingFeeRappen ?? Number(base.handlingFeeRappen ?? AGREEMENT_DEFAULTS.handlingFeeRappen),
      returnWindowDays: sent.returnWindowDays ?? Number(base.returnWindowDays ?? AGREEMENT_DEFAULTS.returnWindowDays),
      minPayoutRappen: sent.minPayoutRappen ?? Number(base.minPayoutRappen ?? AGREEMENT_DEFAULTS.minPayoutRappen),
      payoutFrequency: sent.payoutFrequency ?? String(base.payoutFrequency ?? AGREEMENT_DEFAULTS.payoutFrequency),
      refundFeesOnReturn: sent.refundFeesOnReturn ?? Boolean(base.refundFeesOnReturn ?? AGREEMENT_DEFAULTS.refundFeesOnReturn),
      priceBasis: sent.priceBasis ?? String(base.priceBasis ?? AGREEMENT_DEFAULTS.priceBasis),
      commissionVatRateBp: sent.commissionVatRateBp ?? Number(base.commissionVatRateBp ?? AGREEMENT_DEFAULTS.commissionVatRateBp),
    };
    await tx.$executeRaw(Prisma.sql`
      UPDATE "WarehouseDepositAgreement" SET "status" = 'ENDED', "validTo" = now(), "updatedAt" = now()
      WHERE "partnerId" = ${input.partnerId} AND "status" = 'ACTIVE'`);
    const newId = randomUUID();
    await tx.$executeRaw(Prisma.sql`
      INSERT INTO "WarehouseDepositAgreement"
        ("id", "partnerId", "version", "status", "saleAllowed", "channels", "pricingMode", "pricingFactor", "pricingBasisIs",
         "commissionRate", "fixedFee", "currency", "validFrom", "notes",
         "commissionMinRappen", "handlingFeeRappen", "returnWindowDays", "minPayoutRappen", "payoutFrequency",
         "refundFeesOnReturn", "priceBasis", "commissionVatRateBp")
      VALUES
        (${newId}, ${input.partnerId}, ${max[0].v + 1}, 'ACTIVE', ${Boolean(input.saleAllowed)}, ${channels}::text[], ${mode},
         ${factor}::numeric, ${basisIs}, ${commission}::numeric, ${fixedFee}::numeric, ${currency}, now(), ${input.notes?.trim().slice(0, 2000) || null},
         ${terms.commissionMinRappen}::int, ${terms.handlingFeeRappen}::int, ${terms.returnWindowDays}::int, ${terms.minPayoutRappen}::int, ${terms.payoutFrequency},
         ${terms.refundFeesOnReturn}, ${terms.priceBasis}, ${terms.commissionVatRateBp}::int)`);
    return newId;
  });
  const rows = await db.$queryRaw<any[]>(Prisma.sql`${AGREEMENT_SELECT} WHERE "id" = ${id}`);
  return toAgreement(rows[0]);
}

// ───────────────────────────── Price computation ─────────────────────────────

export type PriceBreakdown = {
  publicPrice: number | null;
  fees: number | null;
  sellerNet: number | null;
  /** Resell Lausanne margin on a deposit = the fees kept. */
  margin: number | null;
};

/** The commission the agreement applies: its own rate, or the owner default of 10 % when it states none. */
export function effectiveCommissionRate(terms: { commissionRate: number | null } | null): number | null {
  if (!terms) return null;
  return terms.commissionRate ?? DEFAULT_COMMISSION_RATE;
}

/**
 * Public price → fees, seller net, margin under an agreement. No agreement at all gives nulls, never invented
 * amounts; an agreement without a commission applies the 10 % default, as the settlement does (lib/partnerPayouts).
 */
export function computeBreakdown(
  publicPrice: number | null,
  terms: { commissionRate: number | null; fixedFee: number | null } | null,
  explicitSellerNet?: number | null
): PriceBreakdown {
  if (publicPrice === null) {
    return { publicPrice: null, fees: null, sellerNet: explicitSellerNet ?? null, margin: null };
  }
  if (explicitSellerNet !== null && explicitSellerNet !== undefined) {
    const fees = round2(publicPrice - explicitSellerNet);
    return { publicPrice, fees, sellerNet: explicitSellerNet, margin: fees };
  }
  if (!terms) {
    return { publicPrice, fees: null, sellerNet: null, margin: null };
  }
  const fees = round2(publicPrice * (effectiveCommissionRate(terms) ?? 0) + (terms.fixedFee ?? 0));
  return { publicPrice, fees, sellerNet: round2(Math.max(0, publicPrice - fees)), margin: fees };
}

/**
 * StockX Buy Now × factor (pilot: 0.70 → CHF 200 gives CHF 140). The result is read as a PUBLIC
 * price unless the agreement says the intention is a seller net.
 */
export function computeStockxProposal(input: {
  basisAmount: number;
  factor: number;
  basisIs: "PUBLIC_PRICE" | "SELLER_NET" | "UNCONFIRMED";
  terms: { commissionRate: number | null; fixedFee: number | null } | null;
}): PriceBreakdown & { interpretedAs: "PUBLIC_PRICE" | "SELLER_NET" } {
  const derived = round2(input.basisAmount * input.factor);
  if (input.basisIs === "SELLER_NET") {
    return { publicPrice: null, fees: null, sellerNet: derived, margin: null, interpretedAs: "SELLER_NET" };
  }
  return { ...computeBreakdown(derived, input.terms), interpretedAs: "PUBLIC_PRICE" };
}

type PricedUnit = { id: string; itemId: string; ownerKind: string; ownerPartnerId: string | null; presence: string };

/**
 * Our own stock (ownerKind OWN) is priced like a depositor's: same modes, same automatic rules, same market reference.
 * It stands in the partner functions under this reserved id (no Partner row, no agreement, no commission).
 */
export const OWN_PRICING_SCOPE = "__OWN__";

/** The pairs a pricing scope covers: the pairs of one depositor, or all of our own. `a` is the table alias, "" for none. */
export function scopedUnits(scope: string, a = "u"): Prisma.Sql {
  const col = (c: string) => Prisma.raw(a ? `${a}."${c}"` : `"${c}"`);
  return scope === OWN_PRICING_SCOPE
    ? Prisma.sql`${col("ownerKind")} = 'OWN'`
    : Prisma.sql`${col("ownerPartnerId")} = ${scope} AND ${col("ownerKind")} = 'PARTNER'`;
}

async function agreementTermsTx(tx: WarehouseConn, partnerId: string | null) {
  if (!partnerId || partnerId === OWN_PRICING_SCOPE) return null;
  const rows = await tx.$queryRaw<{ id: string; commissionRate: string | null; fixedFee: string | null; currency: string; pricingBasisIs: any; pricingFactor: string | null }[]>(
    Prisma.sql`SELECT "id", "commissionRate"::text AS "commissionRate", "fixedFee"::text AS "fixedFee", "currency", "pricingBasisIs", "pricingFactor"::text AS "pricingFactor"
               FROM "WarehouseDepositAgreement" WHERE "partnerId" = ${partnerId} AND "status" = 'ACTIVE' LIMIT 1`
  );
  const a = rows[0];
  if (!a) return null;
  return {
    id: a.id,
    currency: a.currency,
    pricingBasisIs: a.pricingBasisIs as "PUBLIC_PRICE" | "SELLER_NET" | "UNCONFIRMED",
    pricingFactor: a.pricingFactor === null ? null : Number(a.pricingFactor),
    commissionRate: a.commissionRate === null ? null : Number(a.commissionRate),
    fixedFee: a.fixedFee === null ? null : Number(a.fixedFee),
  };
}

/**
 * Terms used when a depositor sets his own prices. He needs no signed or accepted agreement for that (Théo,
 * 2026-12-28): without an ACTIVE one, the defaults apply (10 % commission, no fixed fee). Our own stock has no terms.
 */
async function depositorTermsTx(tx: WarehouseConn, partnerId: string) {
  const terms = await agreementTermsTx(tx, partnerId);
  if (terms || partnerId === OWN_PRICING_SCOPE) return terms;
  return { id: null, currency: "CHF", pricingBasisIs: "PUBLIC_PRICE" as const, pricingFactor: null, commissionRate: null, fixedFee: null };
}

/** Version 1, ACTIVE, only for a depositor who never had an agreement (same terms as lib/partnerAccounts/defaultAgreement.ts). */
async function openDefaultAgreementTx(tx: WarehouseTx, partnerId: string): Promise<void> {
  await tx.$executeRaw(Prisma.sql`
    INSERT INTO "WarehouseDepositAgreement" ("id", "partnerId", "version", "status", "saleAllowed", "pricingMode", "pricingBasisIs", "currency", "validFrom", "notes")
    SELECT ${randomUUID()}, p."id", 1, 'ACTIVE', true, 'MANUAL', 'PUBLIC_PRICE', 'CHF', now(), 'Accord créé automatiquement au premier prix saisi, avec les conditions par défaut : à vérifier et ajuster.'
    FROM "Partner" p
    WHERE p."id" = ${partnerId} AND NOT EXISTS (SELECT 1 FROM "WarehouseDepositAgreement" a WHERE a."partnerId" = p."id")
    ON CONFLICT ("partnerId", "version") DO NOTHING`);
}

async function insertPriceTx(
  tx: WarehouseTx,
  p: {
    unit: PricedUnit;
    agreementId: string | null;
    currency: string;
    breakdown: PriceBreakdown;
    source: "MANUAL" | "STOCKX_BUYNOW_FACTOR" | "PARTNER" | "PARTNER_MARKET";
    status: "PROPOSED" | "VALIDATED";
    basisAmount?: number | null;
    basisCurrency?: string | null;
    basisRef?: string | null;
    basisIncludesFees?: boolean | null;
    basisObservedAt?: Date | null;
    factor?: number | null;
    note?: string | null;
  },
  ctx: ActorContext
): Promise<string> {
  // A new proposal replaces older pending proposals; a validated price replaces the previous validated one.
  await tx.$executeRaw(Prisma.sql`
    UPDATE "WarehouseUnitPrice" SET "status" = 'SUPERSEDED', "updatedAt" = now()
    WHERE "unitId" = ${p.unit.id} AND "status" IN (${p.status === "VALIDATED" ? Prisma.sql`'PROPOSED', 'VALIDATED'` : Prisma.sql`'PROPOSED'`})`);
  const id = randomUUID();
  await tx.$executeRaw(Prisma.sql`
    INSERT INTO "WarehouseUnitPrice"
      ("id", "unitId", "itemId", "agreementId", "currency", "publicPrice", "sellerNet", "fees", "margin", "source", "basisAmount",
       "basisCurrency", "basisRef", "basisIncludesFees", "basisObservedAt", "factor", "status", "note", "setByRole", "setByOperatorId", "validatedAt")
    VALUES
      (${id}, ${p.unit.id}, ${p.unit.itemId}, ${p.agreementId}, ${p.currency}, ${p.breakdown.publicPrice}::numeric, ${p.breakdown.sellerNet}::numeric,
       ${p.breakdown.fees}::numeric, ${p.breakdown.margin}::numeric, ${p.source}, ${p.basisAmount ?? null}::numeric, ${p.basisCurrency ?? null},
       ${p.basisRef ?? null}, ${p.basisIncludesFees ?? null}, ${p.basisObservedAt ?? null}, ${p.factor ?? null}::numeric, ${p.status},
       ${p.note?.trim().slice(0, 500) || null}, ${ctx.role}, ${ctx.operatorId ?? null}, ${p.status === "VALIDATED" ? new Date() : null})`);
  return id;
}

async function lockPricedUnitTx(tx: WarehouseTx, unitId: string): Promise<PricedUnit> {
  const rows = await tx.$queryRaw<PricedUnit[]>(Prisma.sql`
    SELECT "id", "itemId", "ownerKind", "ownerPartnerId", "presence" FROM "WarehouseUnit" WHERE "id" = ${unitId} FOR UPDATE`);
  if (!rows[0]) throw notFound("Paire");
  if (rows[0].presence === "OUT") throw conflict("UNIT_STATE_CONFLICT", "Paire sortie du stock : plus de prix à fixer.");
  return rows[0];
}

/** Admin sets the price of one pair by hand (validated immediately). The price can be absent: it never blocks a putaway. */
export async function setUnitPrice(
  db: WarehouseDb,
  input: { opKey: string; unitId: string; publicPrice: number | string; sellerNet?: number | string | null; currency?: string; note?: string | null },
  ctx: ActorContext
): Promise<OperationResult<{ priceId: string; unitId: string } & PriceBreakdown>> {
  requireAdmin(ctx, "Fixer un prix");
  const publicPrice = money(input.publicPrice, "Prix public") as number;
  const explicitNet = money(input.sellerNet, "Net vendeur", { nullable: true });
  if (explicitNet !== null && explicitNet > publicPrice) throw invalid("Le net vendeur ne peut pas dépasser le prix public.");
  return runOperation(db, { opKey: input.opKey, kind: "PRICE_SET", request: input, ctx }, async (tx) => {
    const unit = await lockPricedUnitTx(tx, input.unitId);
    const terms = await agreementTermsTx(tx, unit.ownerPartnerId);
    const breakdown = computeBreakdown(publicPrice, terms, explicitNet);
    const priceId = await insertPriceTx(
      tx,
      { unit, agreementId: terms?.id ?? null, currency: (input.currency ?? terms?.currency ?? "CHF").toUpperCase(), breakdown, source: "MANUAL", status: "VALIDATED", note: input.note },
      ctx
    );
    return { priceId, unitId: unit.id, ...breakdown };
  });
}

export type StockxProposalInput = {
  opKey: string;
  partnerId: string;
  /** The exact variant the Buy Now was read for. Only units of THIS variant get a proposal. */
  itemId: string;
  basisAmount: number | string;
  basisCurrency: string;
  /** Where the amount was read (URL, screenshot ref, listing id). */
  basisRef: string;
  basisIncludesFees: boolean | null;
  basisObservedAt: string | Date;
  factor?: number | string | null;
  note?: string | null;
};

/**
 * Batch proposal for a partner's pairs of one exact variant: Buy Now × factor. Proposals wait
 * for an explicit validation; incomplete basis data (no reference, other currency, unknown fee
 * inclusion) is flagged and cannot be validated as is.
 */
export async function proposeStockxPrices(
  db: WarehouseDb,
  input: StockxProposalInput,
  ctx: ActorContext
): Promise<OperationResult<{ proposed: number; unitIds: string[]; breakdown: PriceBreakdown & { interpretedAs: string }; reliable: boolean; warnings: string[] }>> {
  requireAdmin(ctx, "Proposer des prix");
  const basisAmount = money(input.basisAmount, "Montant Buy Now") as number;
  const observedAt = new Date(input.basisObservedAt);
  if (Number.isNaN(observedAt.getTime())) throw invalid("Date du relevé invalide.");
  const basisCurrency = String(input.basisCurrency ?? "").trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(basisCurrency)) throw invalid("Devise du relevé : code ISO à 3 lettres.");
  return runOperation(db, { opKey: input.opKey, kind: "PRICE_PROPOSE_STOCKX", request: input, ctx }, async (tx) => {
    const terms = await agreementTermsTx(tx, input.partnerId);
    const factor = input.factor === null || input.factor === undefined || input.factor === "" ? terms?.pricingFactor ?? 0.7 : Number(String(input.factor).replace(",", "."));
    if (!Number.isFinite(factor) || factor <= 0 || factor > 2) throw invalid("Coefficient attendu entre 0 et 2.");
    const currency = terms?.currency ?? "CHF";
    const warnings: string[] = [];
    if (!terms) warnings.push("Aucun accord de dépôt actif : frais et net vendeur non calculés.");
    if (terms?.pricingBasisIs === "UNCONFIRMED") warnings.push("Interprétation à confirmer : le résultat est lu comme prix public (et non net vendeur).");
    if (!String(input.basisRef ?? "").trim()) warnings.push("Référence du relevé manquante.");
    if (basisCurrency !== currency) warnings.push(`Relevé en ${basisCurrency}, accord en ${currency} : pas de conversion automatique.`);
    if (input.basisIncludesFees === null || input.basisIncludesFees === undefined) warnings.push("Frais inclus ou non dans le relevé : à préciser.");
    const reliable = Boolean(String(input.basisRef ?? "").trim()) && basisCurrency === currency && input.basisIncludesFees !== null && input.basisIncludesFees !== undefined;
    const breakdown = computeStockxProposal({ basisAmount, factor, basisIs: terms?.pricingBasisIs ?? "UNCONFIRMED", terms });

    const units = await tx.$queryRaw<PricedUnit[]>(Prisma.sql`
      SELECT "id", "itemId", "ownerKind", "ownerPartnerId", "presence" FROM "WarehouseUnit"
      WHERE "ownerPartnerId" = ${input.partnerId} AND "ownerKind" = 'PARTNER' AND "itemId" = ${input.itemId} AND "presence" <> 'OUT'
      ORDER BY "id" LIMIT 2000 FOR UPDATE`);
    for (const unit of units) {
      await insertPriceTx(
        tx,
        {
          unit,
          agreementId: terms?.id ?? null,
          currency,
          breakdown,
          source: "STOCKX_BUYNOW_FACTOR",
          status: "PROPOSED",
          basisAmount,
          basisCurrency,
          basisRef: String(input.basisRef ?? "").trim().slice(0, 500) || null,
          basisIncludesFees: input.basisIncludesFees ?? null,
          basisObservedAt: observedAt,
          factor,
          note: [input.note?.trim(), reliable ? null : "Données de base incomplètes : à compléter avant validation."].filter(Boolean).join(" · ") || null,
        },
        ctx
      );
    }
    return { proposed: units.length, unitIds: units.map((u) => u.id), breakdown, reliable, warnings };
  });
}

/** Validate or reject a pending proposal. An unreliable basis cannot be validated: fix it or set the price by hand. */
export async function decidePrice(
  db: WarehouseDb,
  input: { priceId: string; decision: "VALIDATE" | "REJECT"; note?: string | null },
  ctx: ActorContext
): Promise<{ priceId: string; status: string }> {
  assertWritesEnabled();
  requireAdmin(ctx, "Valider un prix");
  return withTx(db, async (tx) => {
    const rows = await tx.$queryRaw<any[]>(Prisma.sql`
      SELECT p."id", p."unitId", p."itemId", p."status", p."source", p."publicPrice", p."basisRef", p."basisCurrency", p."currency",
             p."basisIncludesFees", u."itemId" AS "unitItemId"
      FROM "WarehouseUnitPrice" p JOIN "WarehouseUnit" u ON u."id" = p."unitId" WHERE p."id" = ${input.priceId} FOR UPDATE OF p, u`);
    const p = rows[0];
    if (!p) throw notFound("Prix");
    const target = input.decision === "VALIDATE" ? "VALIDATED" : "REJECTED";
    if (p.status === target) return { priceId: p.id, status: p.status };
    if (p.status !== "PROPOSED") throw conflict("CONFLICT", `Proposition déjà ${p.status}.`);
    if (input.decision === "VALIDATE") {
      if (p.unitItemId !== p.itemId) throw conflict("CONFLICT", "La variante de la paire a changé depuis la proposition : refaire la proposition.");
      if (p.publicPrice === null) throw conflict("CONFLICT", "Proposition lue comme net vendeur : fixer le prix public avant validation.");
      if (p.source === "STOCKX_BUYNOW_FACTOR" && (!p.basisRef || p.basisCurrency !== p.currency || p.basisIncludesFees === null)) {
        throw conflict("CONFLICT", "Données de base incomplètes (référence, devise ou frais inclus) : la ligne reste en validation.");
      }
      await tx.$executeRaw(Prisma.sql`
        UPDATE "WarehouseUnitPrice" SET "status" = 'SUPERSEDED', "updatedAt" = now() WHERE "unitId" = ${p.unitId} AND "status" = 'VALIDATED'`);
    }
    await tx.$executeRaw(Prisma.sql`
      UPDATE "WarehouseUnitPrice" SET "status" = ${target}, "validatedAt" = ${input.decision === "VALIDATE" ? new Date() : null},
        "note" = coalesce(${input.note?.trim().slice(0, 500) || null}, "note"), "setByOperatorId" = coalesce(${ctx.operatorId ?? null}, "setByOperatorId"),
        "updatedAt" = now()
      WHERE "id" = ${p.id}`);
    return { priceId: p.id, status: target };
  });
}

export type PartnerPriceRow = {
  unitId: string;
  labelCode: string;
  itemId: string;
  itemName: string;
  itemBrand: string | null;
  itemSizeLabel: string | null;
  itemStyleCode: string | null;
  presence: string;
  qcState: string;
  saleState: string;
  currency: string | null;
  publicPrice: string | null;
  sellerNet: string | null;
  fees: string | null;
  priceSource: string | null;
  proposalId: string | null;
  proposalPublicPrice: string | null;
  proposalSellerNet: string | null;
  proposalBasisAmount: string | null;
  proposalNote: string | null;
};

/** Tarifs screen: a partner's pairs with the validated price and the pending proposal, paginated. */
export async function listPartnerPrices(
  conn: WarehouseConn,
  input: { partnerId: string; itemId?: string; only?: "UNPRICED" | "PROPOSED" | "PRICED"; limit?: number; cursor?: string | null }
): Promise<{ items: PartnerPriceRow[]; nextCursor: string | null }> {
  const limit = Math.min(200, Math.max(1, input.limit ?? 50));
  const where: Prisma.Sql[] = [Prisma.sql`u."ownerPartnerId" = ${input.partnerId}`, Prisma.sql`u."ownerKind" = 'PARTNER'`, Prisma.sql`u."presence" <> 'OUT'`];
  if (input.itemId) where.push(Prisma.sql`u."itemId" = ${input.itemId}`);
  if (input.only === "UNPRICED") where.push(Prisma.sql`v."id" IS NULL`);
  if (input.only === "PRICED") where.push(Prisma.sql`v."id" IS NOT NULL`);
  if (input.only === "PROPOSED") where.push(Prisma.sql`pp."id" IS NOT NULL`);
  if (input.cursor) {
    // The id is the last segment: a model name may itself contain "|".
    const cut = input.cursor.lastIndexOf("|");
    const name = cut < 0 ? "" : input.cursor.slice(0, cut);
    const id = cut < 0 ? "" : input.cursor.slice(cut + 1);
    if (id) where.push(Prisma.sql`(i."name", u."id") > (${name}, ${id})`);
  }
  const rows = await conn.$queryRaw<PartnerPriceRow[]>(Prisma.sql`
    SELECT u."id" AS "unitId", u."labelCode", u."itemId", i."name" AS "itemName", i."brand" AS "itemBrand", i."sizeLabel" AS "itemSizeLabel",
           i."styleCode" AS "itemStyleCode", u."presence", u."qcState", u."saleState",
           v."currency", v."publicPrice"::text AS "publicPrice", v."sellerNet"::text AS "sellerNet", v."fees"::text AS "fees", v."source" AS "priceSource",
           pp."id" AS "proposalId", pp."publicPrice"::text AS "proposalPublicPrice", pp."sellerNet"::text AS "proposalSellerNet",
           pp."basisAmount"::text AS "proposalBasisAmount", pp."note" AS "proposalNote"
    FROM "WarehouseUnit" u
    JOIN "WarehouseItem" i ON i."id" = u."itemId"
    LEFT JOIN "WarehouseUnitPrice" v ON v."unitId" = u."id" AND v."status" = 'VALIDATED'
    LEFT JOIN LATERAL (
      SELECT * FROM "WarehouseUnitPrice" x WHERE x."unitId" = u."id" AND x."status" = 'PROPOSED' ORDER BY x."createdAt" DESC LIMIT 1) pp ON true
    WHERE ${Prisma.join(where, " AND ")}
    ORDER BY i."name", u."id" LIMIT ${limit + 1}`);
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return { items: page, nextCursor: rows.length > limit && last ? `${last.itemName}|${last.unitId}` : null };
}

// ───────────────────────────── Prices set by the depositor ─────────────────────────────

/**
 * The depositor chooses his public prices; the fees and his net follow from his agreement, at once.
 * Prices are set per variant (model + size): every pair of the variant he owns gets the same price.
 */
export type PartnerPricingMode =
  | "FIXED" // value = public price
  | "NET" // value = what he wants to receive; the public price is derived from the agreement
  | "PERCENT" // value = % change of the current public price (-5 = 5 % cheaper)
  | "MARKET" // value = % against the lowest market price (0 = same, -3 = 3 % under)
  | "UNDERCUT_CHF" // automatic: lowest market price minus value CHF, never more than 30 % under that price
  | "UNDERCUT_PCT"; // automatic: lowest market price minus value %, never more than 30 % under that price

/** Auto never goes further than this far under the current lowest market price. */
export const AUTO_FLOOR_UNDER_PCT = 30;

/** Swiss 5-centime rounding of "market minus 30 %". */
export function autoFloorFromMarket(market: number): number {
  return Math.round(market * (1 - AUTO_FLOOR_UNDER_PCT / 100) * 20) / 20;
}

export type MarketRef = {
  itemId: string;
  lowest: number;
  currency: string;
  offers: number;
  providerKey: string | null;
  observedAt: string | null;
  /** How the offer was tied to the item: one of its barcodes (or the sister code KickDB knows), or the style code + size. */
  matchedBy: "GTIN" | "STYLE_SIZE";
};

export type MarketOffer = {
  gtin: string | null;
  price: string;
  providerKey: string | null;
  lastSyncAt: Date | null;
  /** Needed for the style + size fallback; readers that only match barcodes may leave them out. */
  supplierSku?: string | null;
  sizeRaw?: string | null;
  sizeNormalized?: string | null;
  supplierVariantId?: string | null;
};
export type MarketOffersReader = (gtins: string[], styleCodes: string[]) => Promise<MarketOffer[]>;
let marketOffersReader: MarketOffersReader | null = null;
/** Where the supplier offers are read when they are not in this database (injected by the API route). */
export function setMarketOffersReader(fn: MarketOffersReader | null): void {
  marketOffersReader = fn;
}

/** "EU 39", "39", "eu 39,0", "36-37" → "39" / "36-37": the size without system, spaces or trailing ".0". */
export function bareMarketSize(v: string | null | undefined): string {
  return String(v ?? "")
    .toLowerCase()
    .replace(/^\s*(eu|eur)\b\.?/, "")
    .replace(/\s+/g, "")
    .replace(",", ".")
    .replace(/\.0$/, "");
}
const normStyle = (v: string | null | undefined) => String(v ?? "").trim().toUpperCase().replace(/[^A-Z0-9]+/g, "");

/** "NER_4054…" → "NER": the feed an offer comes from (the prefix of its provider key), upper case; "" for none. */
export function offerFeedPrefix(providerKey: string | null | undefined): string {
  const m = /^([A-Za-z0-9]+)_/.exec(String(providerKey ?? "").trim());
  return m ? m[1].toUpperCase() : "";
}

/** Who offers it: the prefix of the provider key, else of the variant id (« stx_… », « ner:… ») for a row without key. */
export function offerSeller(offer: { providerKey: string | null; supplierVariantId?: string | null }): string {
  return offerFeedPrefix(offer.providerKey) || (/^([a-z0-9]+)[_:]/i.exec(String(offer.supplierVariantId ?? "").trim())?.[1] ?? "").toUpperCase();
}

/**
 * The feeds a customer can really buy from, for a depositor: StockX and the partners. Left out: the wholesalers
 * (GLD_, WEL_… are purchase prices, frozen since 07.12: « autre vendeur 49.50 » on the ASICS White Old Rose, 28.12) and
 * our own WHS_ rows, which carry the price of the depositor's own pair: an automatic price followed itself down.
 */
async function customerSellers(conn: WarehouseConn): Promise<Set<string>> {
  const rows = await conn.$queryRaw<{ key: string | null }[]>(Prisma.sql`SELECT "key" FROM "Partner"`).catch(() => []);
  const sellers = new Set(["STX", ...rows.map((r) => String(r.key ?? "").trim().toUpperCase()).filter(Boolean)]);
  sellers.delete("WHS");
  return sellers;
}

/**
 * The spellings a style code may be stored under (as typed, upper, lower): matched with = on the indexed column.
 * upper("supplierSku") = … cannot use the index and scanned the whole table (12 s per screen, 2026-12-18).
 */
export function styleSpellings(codes: string[]): string[] {
  const out = [...new Set(codes.flatMap((c) => [c, c.toUpperCase(), c.toLowerCase()]).filter(Boolean))];
  return out.length ? out : ["-"];
}

/** The feed prefix of a depositor (his partner key, upper case), or null when unknown. */
async function ownFeedPrefix(conn: WarehouseConn, partnerId: string): Promise<string | null> {
  const rows = await conn.$queryRaw<{ key: string | null }[]>(Prisma.sql`SELECT "key" FROM "Partner" WHERE "id" = ${partnerId}`).catch(() => []);
  const key = String(rows[0]?.key ?? "").trim().toUpperCase();
  return key || null;
}

/** The StockX offers at StockX's own price: a size priced from GOAT gets StockX's back, or leaves when nobody sells it there. */
export async function atStockxPrice(conn: WarehouseConn, offers: MarketOffer[]): Promise<MarketOffer[]> {
  const variants = [...new Set(offers.map((o) => String(o.supplierVariantId ?? "")).filter((id) => id.startsWith("stx_")))].map((id) => id.slice(4));
  if (!variants.length) return offers;
  const table = await conn.$queryRaw<{ ok: boolean }[]>(Prisma.sql`SELECT to_regclass('public."GoatProductLink"') IS NOT NULL AS ok`);
  if (!table[0]?.ok) return offers;
  const rows = await conn.$queryRaw<{ variantId: string; price: string | null }[]>(Prisma.sql`
    SELECT kv."kickdbVariantId" AS "variantId", l."inUse" -> kv."kickdbVariantId" ->> 'price' AS "price"
    FROM "KickDBVariant" kv JOIN "KickDBProduct" p ON p."id" = kv."productId" JOIN "GoatProductLink" l ON l."kickdbProductId" = p."kickdbProductId"
    WHERE kv."kickdbVariantId" IN (${Prisma.join(variants)}) AND jsonb_exists(l."inUse", kv."kickdbVariantId")`);
  const own = new Map(rows.map((r) => [`stx_${r.variantId}`, r.price]));
  return offers.flatMap((o) => (o.supplierVariantId && own.has(o.supplierVariantId) ? (Number(own.get(o.supplierVariantId)) > 0 ? [{ ...o, price: own.get(o.supplierVariantId)! }] : []) : [o]));
}

/**
 * Lowest price at which the same shoe is on offer in our supplier tables, in stock. For a depositor: what a customer
 * can buy elsewhere, StockX and the other partners (customerSellers).
 * Read-only. An item is matched by any of its barcodes, by the sister code KickDB knows for the same variant (adidas
 * prints the EAN on the box while StockX lists the UPC), and failing that by style code + size.
 */
export async function marketForItems(
  conn: WarehouseConn,
  itemIds: string[],
  opts: { /** The depositor whose prices are being set: his own supplier feed (NER_… offers) is not « the market ». */ partnerId?: string | null } = {}
): Promise<Record<string, MarketRef>> {
  const ids = [...new Set(itemIds.filter(Boolean))].slice(0, 300);
  if (ids.length === 0) return {};
  // A depositor's own dropshipping feed lists the very pairs he left with us: undercutting it would undercut himself
  // (owner, 2026-12-18 — « Plus bas : 107, votre flux dropshipping » on NER's Stan Smith). His offers are left out.
  const ownFeed = opts.partnerId && opts.partnerId !== OWN_PRICING_SCOPE ? await ownFeedPrefix(conn, opts.partnerId) : null;
  // Our own stock is priced against StockX only (owner 2026-12-22, « 30 % sous StockX »): the other supplier rows are
  // purchase prices (wel_/tus_…), not a market a customer sees.
  const stockxOnly = opts.partnerId === OWN_PRICING_SCOPE;
  const sellers = opts.partnerId && !stockxOnly ? await customerSellers(conn) : null;
  const [aliases, items] = await Promise.all([
    conn.$queryRaw<{ itemId: string; value: string }[]>(Prisma.sql`
      SELECT "itemId", "value" FROM "WarehouseItemAlias" WHERE "namespace" = 'GTIN' AND "itemId" IN (${Prisma.join(ids)})`),
    conn.$queryRaw<{ id: string; styleCode: string | null; sizeEu: string | null; sizeLabel: string | null }[]>(Prisma.sql`
      SELECT "id", "styleCode", "sizeEu", "sizeLabel" FROM "WarehouseItem" WHERE "id" IN (${Prisma.join(ids)})`),
  ]);
  const byGtin = new Map<string, string>();
  for (const a of aliases) for (const g of gtinLookupVariants(a.value)) if (!byGtin.has(g)) byGtin.set(g, a.itemId);
  // Sister codes of the same KickDB variant (UPC ↔ EAN): the feed often lists the other one.
  if (byGtin.size > 0) {
    const known = [...byGtin.keys()];
    const sisters = await conn
      .$queryRaw<{ gtin: string | null; ean: string | null }[]>(Prisma.sql`
        SELECT "gtin", "ean" FROM "KickDBVariant" WHERE "gtin" IN (${Prisma.join(known)}) OR "ean" IN (${Prisma.join(known)}) LIMIT 2000`)
      .catch(() => []);
    for (const s of sisters) {
      const itemId = (s.gtin && byGtin.get(s.gtin)) || (s.ean && byGtin.get(s.ean)) || null;
      if (!itemId) continue;
      for (const code of [s.gtin, s.ean]) for (const g of gtinLookupVariants(code ?? "")) if (!byGtin.has(g)) byGtin.set(g, itemId);
    }
  }
  const byStyle = new Map<string, { itemId: string; size: string }[]>();
  for (const it of items) {
    const style = normStyle(it.styleCode);
    const size = bareMarketSize(it.sizeEu ?? it.sizeLabel);
    if (!style || !size) continue;
    const list = byStyle.get(style) ?? [];
    list.push({ itemId: it.id, size });
    byStyle.set(style, list);
  }
  if (byGtin.size === 0 && byStyle.size === 0) return {};
  const gtins = [...byGtin.keys()];
  const styleCodes = [...new Set(items.map((i) => String(i.styleCode ?? "").trim()).filter(Boolean))];
  let offers: MarketOffer[];
  try {
    offers = marketOffersReader
      ? await marketOffersReader(gtins, styleCodes)
      : await conn.$queryRaw<MarketOffer[]>(Prisma.sql`
          SELECT "gtin", "price"::text AS "price", "providerKey", "lastSyncAt", "supplierSku", "sizeRaw", "sizeNormalized", "supplierVariantId" FROM "SupplierVariant"
          WHERE "gtin" IN (${Prisma.join(gtins.length ? gtins : ["-"])}) AND "stock" > 0 AND "price" > 0
          UNION
          SELECT "gtin", "price"::text AS "price", "providerKey", "lastSyncAt", "supplierSku", "sizeRaw", "sizeNormalized", "supplierVariantId" FROM "SupplierVariant"
          WHERE "supplierSku" IN (${Prisma.join(styleSpellings(styleCodes))}) AND "stock" > 0 AND "price" > 0`);
  } catch {
    // A reference, not a gesture: when the offers cannot be read, "no market price" is shown, nothing fails.
    return {};
  }
  // A StockX size may be on sale at a GOAT price (pckt/goatLane.ts). Our own pairs follow StockX, never GOAT.
  if (stockxOnly) {
    try {
      offers = await atStockxPrice(conn, offers);
    } catch {
      return {};
    }
  }
  const out: Record<string, MarketRef> = {};
  const take = (itemId: string, o: MarketOffer, matchedBy: MarketRef["matchedBy"]) => {
    const price = Number(o.price);
    if (!(price > 0)) return;
    if (ownFeed && offerFeedPrefix(o.providerKey) === ownFeed) return;
    if (stockxOnly && offerFeedPrefix(o.providerKey) !== "STX") return;
    if (sellers && !sellers.has(offerSeller(o))) return;
    const cur = out[itemId];
    if (!cur) out[itemId] = { itemId, lowest: price, currency: "CHF", offers: 1, providerKey: o.providerKey, observedAt: iso(o.lastSyncAt), matchedBy };
    else {
      cur.offers += 1;
      if (price < cur.lowest) Object.assign(cur, { lowest: price, providerKey: o.providerKey, observedAt: iso(o.lastSyncAt), matchedBy });
    }
  };
  for (const o of offers) {
    const itemId = o.gtin ? byGtin.get(o.gtin) : undefined;
    if (itemId) take(itemId, o, "GTIN");
  }
  // Style code + size for the items no barcode reached (older items with one code only, feeds without barcodes).
  for (const o of offers) {
    const candidates = byStyle.get(normStyle(o.supplierSku));
    if (!candidates) continue;
    const size = bareMarketSize(o.sizeNormalized ?? o.sizeRaw);
    if (!size) continue;
    for (const c of candidates) {
      if (c.size !== size) continue;
      if (out[c.itemId]?.matchedBy === "GTIN") continue;
      take(c.itemId, o, "STYLE_SIZE");
    }
  }
  return out;
}

export type PartnerPricingInput = { partnerId: string; itemIds: string[]; mode: PartnerPricingMode; value: number | string; /** Minimum price, required for the automatic modes. */ floor?: number | string | null };

export type PartnerPricingLine = {
  itemId: string;
  units: number;
  currentPublicPrice: string | null;
  market: number | null;
  newPublicPrice: string | null;
  newSellerNet: string | null;
  newFees: string | null;
  /** Why this variant is left unchanged. */
  skipped: string | null;
};

type Terms = Awaited<ReturnType<typeof depositorTermsTx>>;

/** Pure: the new public price for one variant, or why there is none. */
export function priceForMode(
  mode: PartnerPricingMode,
  value: number,
  ctx: { current: number | null; market: number | null; terms: { commissionRate: number | null; fixedFee: number | null } | null; floor?: number | null }
): { price: number | null; skipped: string | null } {
  const whole = (v: number) => Math.max(1, Math.round(v));
  let price: number | null = null;
  if (mode === "FIXED") price = round2(value);
  else if (mode === "NET") {
    // An agreement without a stated commission applies the 10 % default (same rule as the settlement).
    const rate = effectiveCommissionRate(ctx.terms);
    if (!ctx.terms || rate === null) return { price: null, skipped: "Pas de commission sur notre propre stock" };
    if (rate >= 1) return { price: null, skipped: "Commission de 100 % ou plus" };
    price = round2((value + (ctx.terms.fixedFee ?? 0)) / (1 - rate));
  } else if (mode === "PERCENT") {
    if (ctx.current === null) return { price: null, skipped: "Pas de prix actuel" };
    price = whole(ctx.current * (1 + value / 100));
  } else if (mode === "MARKET") {
    if (ctx.market === null) return { price: null, skipped: "Aucun prix du marché trouvé" };
    price = whole(ctx.market * (1 + value / 100));
  }
  else if (mode === "UNDERCUT_CHF" || mode === "UNDERCUT_PCT") {
    if (ctx.market === null) return { price: null, skipped: "Aucun prix du marché trouvé" };
    // To the nearest 5 centimes. The floor is 30 % under the current lowest price, not a number typed per model.
    const raw = mode === "UNDERCUT_CHF" ? ctx.market - value : ctx.market * (1 - value / 100);
    price = Math.max(autoFloorFromMarket(ctx.market), Math.round(raw * 20) / 20);
  }
  if (price === null || !Number.isFinite(price) || price <= 0 || price > 1_000_000) return { price: null, skipped: "Prix invalide" };
  return { price, skipped: null };
}

async function planPartnerPricing(conn: WarehouseConn, input: PartnerPricingInput, terms: Terms) {
  if (!["FIXED", "NET", "PERCENT", "MARKET", "UNDERCUT_CHF", "UNDERCUT_PCT"].includes(input.mode)) throw invalid("Méthode de prix inconnue.");
  const value = Number(String(input.value ?? "").replace(",", "."));
  if (!Number.isFinite(value)) throw invalid("Valeur invalide.");
  const auto = input.mode === "UNDERCUT_CHF" || input.mode === "UNDERCUT_PCT";
  if ((input.mode === "FIXED" || input.mode === "NET" || auto) && value <= 0) throw invalid("Le montant doit être supérieur à zéro.");
  if ((input.mode === "PERCENT" || input.mode === "MARKET") && (value < -90 || value > 500)) throw invalid("Pourcentage hors limites.");
  if (input.mode === "UNDERCUT_PCT" && value >= 100) throw invalid("Pourcentage hors limites.");
  const ids = [...new Set((input.itemIds ?? []).filter(Boolean))].slice(0, 300);
  if (ids.length === 0) throw invalid("Aucun modèle sélectionné.");
  const groups = await conn.$queryRaw<{ itemId: string; units: number; current: string | null }[]>(Prisma.sql`
    SELECT u."itemId", count(*)::int AS "units", max(v."publicPrice")::text AS "current"
    FROM "WarehouseUnit" u
    LEFT JOIN "WarehouseUnitPrice" v ON v."unitId" = u."id" AND v."status" = 'VALIDATED'
    WHERE ${scopedUnits(input.partnerId)} AND u."presence" <> 'OUT' AND u."itemId" IN (${Prisma.join(ids)})
    GROUP BY u."itemId"`);
  // Only the market modes need the market (a « Je reçois » price must not wait for it).
  const needsMarket = input.mode === "MARKET" || isAuto(input.mode);
  const market = needsMarket ? await marketForItems(conn, groups.map((g) => g.itemId), { partnerId: input.partnerId }) : {};
  const lines: PartnerPricingLine[] = groups.map((g) => {
    const m = market[g.itemId]?.lowest ?? null;
    const { price, skipped } = priceForMode(input.mode, value, { current: g.current === null ? null : Number(g.current), market: m, terms });
    const b = price === null ? null : computeBreakdown(price, terms);
    return {
      itemId: g.itemId,
      units: g.units,
      currentPublicPrice: g.current,
      market: m,
      newPublicPrice: price === null ? null : price.toFixed(2),
      newSellerNet: b?.sellerNet === null || b === null ? null : b.sellerNet!.toFixed(2),
      newFees: b?.fees === null || b === null ? null : b.fees!.toFixed(2),
      skipped,
    };
  });
  return { lines, value };
}

/** What the new prices would be, without writing anything. */
export async function previewPartnerPricing(conn: WarehouseConn, input: PartnerPricingInput): Promise<{ lines: PartnerPricingLine[] }> {
  return { lines: (await planPartnerPricing(conn, input, await depositorTermsTx(conn, input.partnerId))).lines };
}

const isAuto = (mode: string) => mode === "UNDERCUT_CHF" || mode === "UNDERCUT_PCT";

async function writePricesTx(tx: WarehouseTx, input: PartnerPricingInput, terms: Terms, plan: { lines: PartnerPricingLine[]; value: number }, ctx: ActorContext) {
  const currency = terms?.currency ?? "CHF";
  const fromMarket = input.mode === "MARKET" || isAuto(input.mode);
  const priced = plan.lines.filter((l) => l.newPublicPrice !== null);
  if (priced.length === 0) return { updated: 0, units: 0 };
  // One round trip each, whatever the number of models (mass edit): lock the pairs, retire their prices, insert the new ones.
  const pairs = await tx.$queryRaw<PricedUnit[]>(Prisma.sql`
    SELECT "id", "itemId", "ownerKind", "ownerPartnerId", "presence" FROM "WarehouseUnit"
    WHERE ${scopedUnits(input.partnerId, "")} AND "itemId" IN (${Prisma.join(priced.map((l) => l.itemId))}) AND "presence" <> 'OUT'
    ORDER BY "id" FOR UPDATE`);
  const note = `${input.partnerId === OWN_PRICING_SCOPE ? "Fixé par nous" : "Fixé par le déposant"} (${input.mode}${input.mode === "FIXED" ? "" : ` ${plan.value}`})`.slice(0, 500);
  const byItem = new Map(priced.map((l) => [l.itemId, l]));
  const now = new Date();
  const values = pairs.map((unit) => {
    const line = byItem.get(unit.itemId)!;
    const b = computeBreakdown(Number(line.newPublicPrice), terms);
    const basis = fromMarket ? line.market : null;
    return Prisma.sql`(${randomUUID()}, ${unit.id}, ${unit.itemId}, ${terms?.id ?? null}, ${currency}, ${b.publicPrice}::numeric, ${b.sellerNet}::numeric,
      ${b.fees}::numeric, ${b.margin}::numeric, ${fromMarket ? "PARTNER_MARKET" : input.partnerId === OWN_PRICING_SCOPE ? "MANUAL" : "PARTNER"}, ${basis}::numeric, ${fromMarket ? "CHF" : null},
      ${null}, ${null}, ${null}::timestamp, ${null}::numeric, 'VALIDATED', ${note}, ${ctx.role}, ${ctx.operatorId ?? null}, ${now})`;
  });
  if (pairs.length) {
    await tx.$executeRaw(Prisma.sql`
      UPDATE "WarehouseUnitPrice" SET "status" = 'SUPERSEDED', "updatedAt" = now()
      WHERE "unitId" IN (${Prisma.join(pairs.map((u) => u.id))}) AND "status" IN ('PROPOSED', 'VALIDATED')`);
    for (let i = 0; i < values.length; i += 500) {
      await tx.$executeRaw(Prisma.sql`
        INSERT INTO "WarehouseUnitPrice"
          ("id", "unitId", "itemId", "agreementId", "currency", "publicPrice", "sellerNet", "fees", "margin", "source", "basisAmount",
           "basisCurrency", "basisRef", "basisIncludesFees", "basisObservedAt", "factor", "status", "note", "setByRole", "setByOperatorId", "validatedAt")
        VALUES ${Prisma.join(values.slice(i, i + 500))}`);
    }
  }
  return { updated: priced.length, units: pairs.length };
}

/**
 * Apply: every pair of the chosen variants owned by the partner gets the new validated price.
 * An automatic mode also keeps a rule (kept in line with the market later, see refreshAutoPrices); any
 * hand-set or one-shot price cancels the rule of those variants: the last word is the depositor's.
 */
export async function applyPartnerPricing(
  db: WarehouseDb,
  input: PartnerPricingInput & { opKey: string },
  ctx: ActorContext
): Promise<OperationResult<{ updated: number; units: number; lines: PartnerPricingLine[] }>> {
  return runOperation(db, { opKey: input.opKey, kind: "PRICE_PARTNER_SET", request: input, ctx }, async (tx) => {
    // A depositor left without any agreement gets the default one here: otherwise his priced pairs would never go on sale.
    if (input.partnerId !== OWN_PRICING_SCOPE) await openDefaultAgreementTx(tx, input.partnerId);
    const terms = await depositorTermsTx(tx, input.partnerId);
    const plan = await planPartnerPricing(tx, input, terms);
    const ownedIds = plan.lines.map((l) => l.itemId);
    if (ownedIds.length) {
      if (isAuto(input.mode)) {
        for (const line of plan.lines) {
          if (line.newPublicPrice === null || line.market === null) continue;
          const floor = autoFloorFromMarket(line.market);
          await tx.$executeRaw(Prisma.sql`
            INSERT INTO "WarehousePricingRule" ("id", "partnerId", "itemId", "mode", "amount", "floor", "lastAppliedAt")
            VALUES (${randomUUID()}, ${input.partnerId}, ${line.itemId}, ${input.mode}, ${plan.value}, ${floor}, now())
            ON CONFLICT ("partnerId", "itemId") DO UPDATE SET "mode" = EXCLUDED."mode", "amount" = EXCLUDED."amount", "floor" = EXCLUDED."floor",
              "lastAppliedAt" = now(), "updatedAt" = now()`);
        }
      } else {
        await tx.$executeRaw(Prisma.sql`DELETE FROM "WarehousePricingRule" WHERE "partnerId" = ${input.partnerId} AND "itemId" IN (${Prisma.join(ownedIds)})`);
      }
    }
    const written = await writePricesTx(tx, input, terms, plan, ctx);
    return { ...written, lines: plan.lines };
  });
}

export type PricingRuleRow = { itemId: string; mode: "UNDERCUT_CHF" | "UNDERCUT_PCT"; amount: string; floor: string };

/** The automatic rules of a depositor, for the variants shown. */
export async function listPricingRules(conn: WarehouseConn, partnerId: string, itemIds: string[]): Promise<Record<string, PricingRuleRow>> {
  const ids = [...new Set(itemIds.filter(Boolean))].slice(0, 300);
  if (ids.length === 0) return {};
  const rows = await conn.$queryRaw<PricingRuleRow[]>(Prisma.sql`
    SELECT "itemId", "mode", "amount"::text AS "amount", "floor"::text AS "floor" FROM "WarehousePricingRule"
    WHERE "partnerId" = ${partnerId} AND "itemId" IN (${Prisma.join(ids)})`);
  return Object.fromEntries(rows.map((r) => [r.itemId, r]));
}

const lastRefresh = new Map<string, number>();

type PricingRule = { itemId: string; mode: PartnerPricingMode; amount: string; floor: string };

/** Pure. Rules with the same method and value are computed together, 300 models at most (the limit of one computation). */
export function groupRules<T extends { mode: string; amount: string }>(rules: T[], size = 300): T[][] {
  const groups = new Map<string, T[]>();
  for (const r of rules) {
    const key = `${r.mode}|${r.amount}`;
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }
  return [...groups.values()].flatMap((g) => Array.from({ length: Math.ceil(g.length / size) }, (_, i) => g.slice(i * size, (i + 1) * size)));
}

/**
 * The rules whose price really moves. Read by group: one transaction per rule took 60 s for our 112 rules (28.12), and
 * the price page waited for it. A group that cannot be read keeps all its rules: each one is then tried alone.
 */
async function rulesToRewrite(db: WarehouseDb, partnerId: string, rules: PricingRule[]): Promise<PricingRule[]> {
  if (rules.length === 0) return [];
  const terms = await depositorTermsTx(db, partnerId);
  const out: PricingRule[] = [];
  for (const group of groupRules(rules)) {
    const plan = await planPartnerPricing(db, { partnerId, itemIds: group.map((r) => r.itemId), mode: group[0]!.mode, value: group[0]!.amount }, terms).catch(() => null);
    const moving = plan && new Set(plan.lines.filter(movesPrice).map((l) => l.itemId));
    out.push(...group.filter((r) => !moving || moving.has(r.itemId)));
  }
  return out;
}

const movesPrice = (l: PartnerPricingLine) =>
  l.newPublicPrice !== null && (l.currentPublicPrice === null || Number(l.currentPublicPrice) !== Number(l.newPublicPrice));

/**
 * Keeps the automatic prices of a depositor in line with the market: each rule is recomputed from the current
 * lowest price, and a price is only rewritten when it actually changes (no history noise). Called when the
 * depositor opens his prices; throttled per partner. `force` skips the throttle (tests, a scheduled job).
 */
export async function refreshAutoPrices(db: WarehouseDb, partnerId: string, opts: { force?: boolean } = {}): Promise<{ changed: number }> {
  const now = Date.now();
  if (!opts.force && now - (lastRefresh.get(partnerId) ?? 0) < 120_000) return { changed: 0 };
  lastRefresh.set(partnerId, now);
  const rules = await db.$queryRaw<PricingRule[]>(Prisma.sql`
    SELECT "itemId", "mode", "amount"::text AS "amount", "floor"::text AS "floor" FROM "WarehousePricingRule" WHERE "partnerId" = ${partnerId}`);
  let changed = 0;
  for (const rule of await rulesToRewrite(db, partnerId, rules)) {
    const input: PartnerPricingInput = { partnerId, itemIds: [rule.itemId], mode: rule.mode, value: rule.amount, floor: rule.floor };
    await withTx(db, async (tx) => {
      const terms = await depositorTermsTx(tx, partnerId);
      const plan = await planPartnerPricing(tx, input, terms);
      const line = plan.lines[0];
      if (!line || !movesPrice(line)) return;
      await writePricesTx(tx, input, terms, plan, { role: "system", operatorId: null, stationId: null });
      await tx.$executeRaw(Prisma.sql`UPDATE "WarehousePricingRule" SET "lastAppliedAt" = now() WHERE "partnerId" = ${partnerId} AND "itemId" = ${rule.itemId}`);
      changed += 1;
    }).catch(() => undefined);
  }
  return { changed };
}

// ───────────────────────────── Partner requests ─────────────────────────────

/** PRICE_CHANGE: a new public price; DISCREPANCY: a difference noticed; WITHDRAWAL: he wants pairs back (which, when); OTHER. */
export type PartnerRequestType = "PRICE_CHANGE" | "DISCREPANCY" | "WITHDRAWAL" | "OTHER";
export const PARTNER_REQUEST_TYPES: PartnerRequestType[] = ["PRICE_CHANGE", "DISCREPANCY", "WITHDRAWAL", "OTHER"];

export type PartnerRequestRow = {
  id: string;
  partnerId: string;
  partnerName: string;
  unitId: string | null;
  unitShortRef: string | null;
  itemName: string | null;
  itemSizeLabel: string | null;
  type: PartnerRequestType;
  message: string;
  requestedPublicPrice: string | null;
  currency: string;
  status: "OPEN" | "ANSWERED" | "CLOSED";
  response: string | null;
  answeredAt: string | null;
  createdAt: string;
};

/**
 * A partner asks for a price change or reports a discrepancy. The unit must be theirs — a
 * foreign or unknown unit id gives the same NOT_FOUND (no existence leak). Nothing is applied
 * automatically: the team answers and acts through the normal audited gestures.
 */
export async function createPartnerRequest(
  db: WarehouseDb,
  input: { partnerId: string; unitId?: string | null; type: PartnerRequestType; message: string; requestedPublicPrice?: number | string | null }
): Promise<{ id: string }> {
  assertWritesEnabled();
  if (!PARTNER_REQUEST_TYPES.includes(input.type)) throw invalid("Type de demande invalide.");
  const message = String(input.message ?? "").trim();
  if (message.length < 3 || message.length > 2000) throw invalid("Message attendu : 3 à 2000 caractères.");
  const requested = money(input.requestedPublicPrice, "Prix demandé", { nullable: true });
  if (input.type === "PRICE_CHANGE" && requested === null) throw invalid("Indiquer le prix public souhaité.");
  if (input.unitId) {
    const owned = await db.$queryRaw<{ id: string }[]>(Prisma.sql`
      SELECT "id" FROM "WarehouseUnit" WHERE "id" = ${input.unitId} AND "ownerPartnerId" = ${input.partnerId} AND "ownerKind" = 'PARTNER'`);
    if (!owned[0]) throw notFound("Paire");
  }
  const open = await db.$queryRaw<{ n: number }[]>(Prisma.sql`
    SELECT count(*)::int AS n FROM "WarehousePartnerRequest" WHERE "partnerId" = ${input.partnerId} AND "status" = 'OPEN'`);
  if (open[0].n >= 200) throw conflict("CONFLICT", "Trop de demandes ouvertes : attendre une réponse avant d'en créer d'autres.");
  const id = randomUUID();
  await db.$executeRaw(Prisma.sql`
    INSERT INTO "WarehousePartnerRequest" ("id", "partnerId", "unitId", "type", "message", "requestedPublicPrice")
    VALUES (${id}, ${input.partnerId}, ${input.unitId ?? null}, ${input.type}, ${message}, ${requested}::numeric)`);
  return { id };
}

export async function listPartnerRequests(
  conn: WarehouseConn,
  input: { partnerId?: string; status?: "OPEN" | "ANSWERED" | "CLOSED"; limit?: number }
): Promise<PartnerRequestRow[]> {
  const where: Prisma.Sql[] = [Prisma.sql`TRUE`];
  if (input.partnerId) where.push(Prisma.sql`r."partnerId" = ${input.partnerId}`);
  if (input.status) where.push(Prisma.sql`r."status" = ${input.status}`);
  const rows = await conn.$queryRaw<any[]>(Prisma.sql`
    SELECT r."id", r."partnerId", p."name" AS "partnerName", r."unitId", i."name" AS "itemName", i."sizeLabel" AS "itemSizeLabel",
           r."type", r."message", r."requestedPublicPrice"::text AS "requestedPublicPrice", r."currency", r."status", r."response",
           r."answeredAt", r."createdAt"
    FROM "WarehousePartnerRequest" r
    JOIN "Partner" p ON p."id" = r."partnerId"
    LEFT JOIN "WarehouseUnit" u ON u."id" = r."unitId"
    LEFT JOIN "WarehouseItem" i ON i."id" = u."itemId"
    WHERE ${Prisma.join(where, " AND ")}
    ORDER BY r."createdAt" DESC LIMIT ${Math.min(200, Math.max(1, input.limit ?? 100))}`);
  return rows.map((r) => ({
    ...r,
    unitShortRef: r.unitId ? `${r.unitId.slice(0, 4)}-${r.unitId.slice(4, 8)}`.toUpperCase() : null,
    answeredAt: iso(r.answeredAt),
    createdAt: iso(r.createdAt),
  }));
}

export async function answerPartnerRequest(
  db: WarehouseDb,
  input: { id: string; response: string; status?: "ANSWERED" | "CLOSED" },
  _ctx: ActorContext
): Promise<{ id: string; status: string }> {
  assertWritesEnabled();
  const response = String(input.response ?? "").trim();
  if (response.length < 2 || response.length > 2000) throw invalid("Réponse attendue : 2 à 2000 caractères.");
  const status = input.status ?? "ANSWERED";
  if (!["ANSWERED", "CLOSED"].includes(status)) throw invalid("Statut invalide.");
  const rows = await db.$queryRaw<{ id: string; status: string }[]>(Prisma.sql`
    UPDATE "WarehousePartnerRequest" SET "status" = ${status}, "response" = ${response}, "answeredAt" = now(), "updatedAt" = now()
    WHERE "id" = ${input.id} RETURNING "id", "status"`);
  if (!rows[0]) throw notFound("Demande");
  return rows[0];
}

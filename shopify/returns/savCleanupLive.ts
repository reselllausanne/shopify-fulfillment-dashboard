import { prisma } from "@/app/lib/prisma";
import { shopifyGraphQL } from "@/lib/shopifyAdmin";
import { isSavActionsEnabled } from "@/lib/sav/actions";
import { getTicketDetail, gorgiasReadCache, searchTicketsByEmail } from "@/lib/sav/gorgias";
import { readSwissPostParcel } from "@/lib/lostParcel/carrier";
import {
  createSavCleanupActions,
  suggestDecision,
  SavCleanupError,
  type CheckFacts,
  type SavCleanupRowFull,
  type ShopifyRefundFact,
  type ShopifyReturnWrite,
  type Suggestion,
} from "./savCleanup";

/**
 * The live side of « À remettre à plat »: the « Vérifier » read (Shopify, La Poste, Gorgias, our journal and the
 * warehouse), kept a few minutes per return so a second look costs nothing, and the SAV actions wired to the
 * database and Shopify. Reads only, except the actions.
 */

const CHECK_TTL_MS = 10 * 60_000;

export const SAV_RETURN_CHECK_QUERY = /* GraphQL */ `
query SavReturnCheck($id: ID!) {
  return(id: $id) {
    id
    name
    status
    closedAt
    createdAt
    reverseFulfillmentOrders(first: 3) {
      edges { node { id status reverseDeliveries(first: 3) { edges { node { id deliverable { ... on ReverseDeliveryShippingDeliverable { tracking { number url } } } } } } } }
    }
    order {
      id
      name
      email
      cancelledAt
      displayFinancialStatus
      customer { id }
      refunds(first: 20) {
        id
        createdAt
        note
        totalRefundedSet { shopMoney { amount currencyCode } }
        transactions(first: 10) { edges { node { kind status gateway amountSet { shopMoney { amount currencyCode } } } } }
      }
    }
  }
}`;

export const SAV_STORE_CREDIT_QUERY = /* GraphQL */ `
query SavReturnStoreCredit($id: ID!) {
  customer(id: $id) {
    storeCreditAccounts(first: 2) {
      nodes { transactions(first: 20, reverse: true) { nodes { amount { amount currencyCode } createdAt event } } }
    }
  }
}`;

const RETURN_STATUS_QUERY = /* GraphQL */ `
query SavReturnLiveStatus($id: ID!) { return(id: $id) { id status } }`;

export const SAV_RETURN_WRITES: Record<ShopifyReturnWrite["mutation"], string> = {
  returnClose: /* GraphQL */ `mutation SavReturnClose($id: ID!) { returnClose(id: $id) { return { id status } userErrors { field message } } }`,
  returnCancel: /* GraphQL */ `mutation SavReturnCancel($id: ID!) { returnCancel(id: $id) { return { id status } userErrors { field message } } }`,
  returnReopen: /* GraphQL */ `mutation SavReturnReopen($id: ID!) { returnReopen(id: $id) { return { id status } userErrors { field message } } }`,
};

const num = (v: unknown) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const obj = (v: unknown): Record<string, any> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, any>) : {});

const GATEWAY_WORD: Array<[RegExp, string]> = [
  [/store.?credit/i, "en avoir"],
  [/twint/i, "TWINT"],
  [/gift/i, "carte cadeau"],
  [/manual|cash/i, "manuel"],
];
export function refundMethodWord(gateways: string[]): string {
  if (!gateways.length) return "en avoir ou sans paiement";
  const words = gateways.map((g) => GATEWAY_WORD.find(([re]) => re.test(g))?.[1] ?? "paiement d'origine (carte)");
  return [...new Set(words)].join(" + ");
}

/** Shopify's answer to the check query, read into facts. Pure. */
export function mapShopifyCheck(node: any, returnCreatedAt: Date | string): NonNullable<CheckFacts["shopify"]> & { tracking: string | null; customerId: string | null } {
  if (!node?.id) {
    return { found: false, status: null, closedAt: null, orderCancelledAt: null, financialStatus: null, refundsSinceReturn: [], storeCreditsSinceReturn: [], tracking: null, customerId: null };
  }
  const since = new Date(node.createdAt ?? returnCreatedAt).getTime() - 60_000;
  const refunds: ShopifyRefundFact[] = (node.order?.refunds ?? [])
    .filter((r: any) => r?.createdAt && new Date(r.createdAt).getTime() >= since)
    .map((r: any) => {
      const txs = (r.transactions?.edges ?? []).map((e: any) => e?.node).filter((t: any) => t && t.status === "SUCCESS");
      return {
        at: r.createdAt,
        amount: num(r.totalRefundedSet?.shopMoney?.amount),
        currency: r.totalRefundedSet?.shopMoney?.currencyCode ?? "CHF",
        method: refundMethodWord(txs.map((t: any) => String(t.gateway ?? ""))),
        note: r.note ?? null,
      };
    })
    .sort((a: ShopifyRefundFact, b: ShopifyRefundFact) => b.at.localeCompare(a.at));
  let tracking: string | null = null;
  for (const rfo of node.reverseFulfillmentOrders?.edges ?? []) {
    for (const rd of rfo?.node?.reverseDeliveries?.edges ?? []) tracking ??= rd?.node?.deliverable?.tracking?.number ?? null;
  }
  return {
    found: true,
    status: String(node.status ?? "").toUpperCase() || null,
    closedAt: node.closedAt ?? null,
    orderCancelledAt: node.order?.cancelledAt ?? null,
    financialStatus: node.order?.displayFinancialStatus ?? null,
    refundsSinceReturn: refunds,
    storeCreditsSinceReturn: [],
    tracking,
    customerId: node.order?.customer?.id ?? null,
  };
}

export type ReturnCheck = {
  at: string;
  facts: CheckFacts;
  suggestion: Suggestion;
  shopifyError: string | null;
  parcelError: string | null;
  tracking: string | null;
  audit: Array<{ at: string | null; text: string }>;
  warehouse: Array<{ at: string; text: string; status: string }>;
  gorgias: { error: string | null; tickets: Array<{ id: number; subject: string | null; status: string | null; updatedAt: string | null; url: string; messages: Array<{ at: string | null; who: string; text: string }> }> };
};

const holder = globalThis as typeof globalThis & { __savReturnCheckCache?: Map<string, { at: number; value: ReturnCheck }> };
const cache = (holder.__savReturnCheckCache ??= new Map());

const AUDIT_WORD: Record<string, string> = {
  shopify_return_auto_open: "Retour ouvert",
  shopify_reverse_delivery_label_created: "Étiquette créée",
  shopify_return_opened_without_label: "Ouvert sans étiquette",
  shopify_return_open_incomplete: "Ouverture incomplète",
  shopify_return_sync: "Lu depuis Shopify",
  shopify_status_sync: "Statut Shopify relu",
  ops_return_inspected: "Paire contrôlée",
  ops_return_restocked_after_quarantine: "Remise en stock",
  ops_return_refunded: "Remboursé",
  ops_return_refund_failed: "Remboursement échoué",
  ops_return_refused: "Refusé",
  sav_cleanup: "Action SAV",
};

export function auditLines(auditLogJson: unknown): ReturnCheck["audit"] {
  const list = Array.isArray(auditLogJson) ? auditLogJson : [];
  return list.map((e: any) => {
    const step = String(e?.step ?? "");
    const bits = [
      AUDIT_WORD[step] ?? step,
      e?.action ? `« ${e.action} »` : null,
      e?.toLocalStatus ? `→ ${e.toLocalStatus}` : null,
      e?.amount ? `${e.amount} ${e.currencyCode ?? ""}`.trim() : null,
      e?.reason ? `(${e.reason})` : null,
      e?.by ? `par ${e.by}` : null,
      e?.ok === false && e?.error ? `erreur : ${e.error}` : null,
    ].filter(Boolean);
    return { at: e?.at ?? null, text: bits.join(" ") };
  });
}

async function warehouseSightings(orderName: string, since: Date) {
  const tasks = await prisma.savTask.findMany({
    where: { kind: "RETURN_DECISION", orderName: { in: [orderName, orderName.replace(/^#/, "")] } },
    orderBy: { createdAt: "desc" },
    take: 10,
  });
  return tasks.map((t) => {
    const d = obj(t.details);
    return {
      at: t.createdAt.toISOString(),
      status: t.status,
      seenByWarehouse: d.seenBy === "WAREHOUSE" && t.createdAt.getTime() >= since.getTime() - 86_400_000,
      text: `${t.title}${d.stockWord ? ` · ${d.stockWord}` : ""}${t.decision ? ` · décision : ${t.decision}` : ""}`,
    };
  });
}

async function gorgiasFor(email: string | null): Promise<ReturnCheck["gorgias"]> {
  if (!email) return { error: "Pas d'e-mail client sur le dossier.", tickets: [] };
  const found = await searchTicketsByEmail(email, { cache: gorgiasReadCache });
  if (!found.ok) return { error: found.error, tickets: [] };
  const tickets: ReturnCheck["gorgias"]["tickets"] = [];
  for (const t of found.data.slice(0, 3)) {
    const d = await getTicketDetail(t.id, { cache: gorgiasReadCache });
    const msgs = d.ok ? d.data.messages.slice(-3) : [];
    tickets.push({
      id: t.id,
      subject: t.subject,
      status: t.status,
      updatedAt: t.updatedAt,
      url: t.url,
      messages: msgs.map((m) => ({ at: m.createdAt, who: m.kind === "CUSTOMER" ? "Client" : m.kind === "NOTE" ? "Note" : m.senderName ?? "SAV", text: m.text.slice(0, 400) })),
    });
  }
  return { error: null, tickets };
}

/** The « Vérifier » read of one return, cached CHECK_TTL_MS unless `fresh`. */
export async function getReturnCheck(id: string, opts: { fresh?: boolean } = {}): Promise<ReturnCheck> {
  const hit = cache.get(id);
  if (!opts.fresh && hit && Date.now() - hit.at < CHECK_TTL_MS) return hit.value;
  const row = await prisma.marketplaceReturn.findUnique({ where: { id } });
  if (!row) throw new SavCleanupError("Retour introuvable", 404);
  const raw = obj(row.rawJson);
  const now = new Date();

  let shopify: ReturnType<typeof mapShopifyCheck> | null = null;
  let shopifyError: string | null = null;
  if (row.platform === "shopify") {
    try {
      const res = await shopifyGraphQL<{ return: any }>(SAV_RETURN_CHECK_QUERY, { id: row.externalReturnId });
      if (res.errors?.length) throw new Error(JSON.stringify(res.errors).slice(0, 200));
      shopify = mapShopifyCheck(res.data?.return, row.createdAt);
      const customerId = shopify.customerId ?? raw.order?.customerId ?? null;
      if (customerId && shopify.found) {
        const sc = await shopifyGraphQL<{ customer: any }>(SAV_STORE_CREDIT_QUERY, { id: customerId }).catch(() => null);
        const since = row.createdAt.getTime() - 60_000;
        for (const acc of sc?.data?.customer?.storeCreditAccounts?.nodes ?? []) {
          for (const t of acc?.transactions?.nodes ?? []) {
            const amount = num(t?.amount?.amount);
            if (amount > 0 && t?.createdAt && new Date(t.createdAt).getTime() >= since) {
              shopify.storeCreditsSinceReturn.push({ at: t.createdAt, amount, currency: t.amount?.currencyCode ?? "CHF" });
            }
          }
        }
      }
    } catch (error) {
      shopifyError = error instanceof Error ? error.message : String(error);
    }
  }

  const tracking = row.returnLabelNumber ?? raw.reverseDelivery?.trackingNumber ?? shopify?.tracking ?? null;
  let parcel: CheckFacts["parcel"] = null;
  let parcelError: string | null = null;
  if (tracking) {
    const read = await readSwissPostParcel([tracking]).catch((e) => ({ ok: false as const, message: e instanceof Error ? e.message : String(e) }));
    if (read.ok) parcel = { status: read.status, text: read.statusText, lastScanAt: read.lastScanAt ? read.lastScanAt.toISOString() : null };
    else parcelError = read.message;
  }

  const sightings = await warehouseSightings(row.externalOrderId, row.createdAt);
  const seen = sightings.find((s) => s.seenByWarehouse);
  const receivedHere = row.receivedAt
    ? { at: row.receivedAt.toISOString(), how: "réception enregistrée sur le dossier" }
    : seen
      ? { at: seen.at, how: "scan retour à l'entrepôt" }
      : null;

  const facts: CheckFacts = {
    localStatus: row.localStatus,
    platform: row.platform,
    createdAt: row.createdAt.toISOString(),
    ageDays: Math.floor((now.getTime() - row.createdAt.getTime()) / 86_400_000),
    hasLabel: Boolean(tracking),
    receivedHere,
    inspected: Boolean(raw.opsInspection),
    refundedByApp: Boolean(raw.opsRefund || raw.storeCredit),
    shopify: shopify ? { ...shopify } : null,
    parcel,
  };
  if (facts.shopify) {
    delete (facts.shopify as any).tracking;
    delete (facts.shopify as any).customerId;
  }

  const value: ReturnCheck = {
    at: now.toISOString(),
    facts,
    suggestion: suggestDecision(facts),
    shopifyError,
    parcelError,
    tracking,
    audit: auditLines(row.auditLogJson),
    warehouse: sightings.map(({ at, status, text }) => ({ at, status, text })),
    gorgias: await gorgiasFor(raw.order?.email ?? null).catch((e) => ({ error: e instanceof Error ? e.message : String(e), tickets: [] })),
  };
  cache.set(id, { at: Date.now(), value });
  return value;
}

async function shopifyWrite(mutation: ShopifyReturnWrite["mutation"], externalReturnId: string) {
  const res = await shopifyGraphQL<Record<string, { return?: { status?: string | null } | null; userErrors?: Array<{ message?: string | null }> }>>(
    SAV_RETURN_WRITES[mutation],
    { id: externalReturnId },
  );
  const payload = res.data?.[mutation];
  const err = [...(res.errors ?? []), ...(payload?.userErrors ?? [])].map((e: any) => String(e?.message ?? "")).filter(Boolean).join("; ");
  if (err) throw new SavCleanupError(`Shopify a refusé (${mutation}) : ${err}. Rien n'a été changé chez nous.`, 502);
  return { status: payload?.return?.status ? String(payload.return.status).toUpperCase() : null };
}

export const savCleanupActions = createSavCleanupActions({
  findRow: async (id) => (await prisma.marketplaceReturn.findUnique({ where: { id } })) as SavCleanupRowFull | null,
  updateIfStatus: async (id, from, data) => {
    const res = await prisma.marketplaceReturn.updateMany({ where: { id, localStatus: from }, data: data as any });
    cache.delete(id);
    return res.count;
  },
  liveStatus: async (externalReturnId) => {
    const res = await shopifyGraphQL<{ return: { status?: string | null } | null }>(RETURN_STATUS_QUERY, { id: externalReturnId });
    if (res.errors?.length) throw new SavCleanupError("Shopify ne répond pas : réessayer dans une minute.", 502);
    return res.data?.return?.status ? String(res.data.return.status).toUpperCase() : null;
  },
  evidenceHere: async (row) => {
    const check = await getReturnCheck(row.id);
    if (check.facts.receivedHere) return { how: check.facts.receivedHere.how, at: check.facts.receivedHere.at };
    if (String(check.facts.parcel?.status ?? "").toUpperCase() === "DELIVERED") {
      return { how: "La Poste dit le colis livré chez nous", at: check.facts.parcel?.lastScanAt ?? null };
    }
    return null;
  },
  shopifyWrite,
  shopifyEnabled: () => isSavActionsEnabled(),
});

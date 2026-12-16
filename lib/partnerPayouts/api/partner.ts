import { NextRequest, NextResponse } from "next/server";
import { getPartnerSession } from "@/app/lib/partnerAuth";
import { WarehouseError } from "@/lib/warehouse/errors";
import { getWarehouseDb, type WarehouseDb } from "@/lib/warehouse/db";
import { isPartnerAllowedForWarehouse, isWarehouseModuleEnabled } from "@/lib/warehouse/config";
import { compileRoutes, fail, fileResponse, int, matchRoute, moduleDisabledResponse, ok, str, type Method } from "@/lib/warehouse/api/http";
import { isPartnerPayoutsEnabled } from "../config";
import { defaultNotifier, type ProfileNotifier } from "../notify";
import { getPartnerBalance, getPartnerProfileView, listPartnerSales, listPartnerStatements } from "../partnerView";
import { getProfile, saveProfile } from "../profileDb";
import { debtorFromEnv } from "../config";
import { zurichDayEnd, zurichDayStart } from "../schedule";
import { loadAccountStatement, loadPayoutStatement } from "../statementsDb";
import { accountStatementCsv, payoutStatementCsv, renderAccountStatementHtml, renderPartnerInvoiceHtml, renderPayoutStatementHtml, type InvoiceParties } from "../statements";

/**
 * Partner API of the payouts (`/api/partners/payouts/...`, entry: app/api/partners/payouts/[...path]/route.ts).
 *
 * Isolation rule (same as the warehouse partner API): the partner id comes from the signed session cookie ONLY.
 * No route reads a partner id, an owner filter or a scope from the query or the body; every read below passes
 * `c.partnerId` and the queries bind it. A payout of someone else is answered "not found".
 */

export type PartnerPayoutCall = {
  db: WarehouseDb;
  /** From the session, never from the request. */
  partnerId: string;
  now: Date;
  params: Record<string, string>;
  query: URLSearchParams;
  body: Record<string, any>;
  notifier: ProfileNotifier;
};

type PartnerPayoutRoute = { method: Method; path: string; handler: (c: PartnerPayoutCall) => Promise<unknown> };

function range(q: URLSearchParams, now: Date): { from: Date; to: Date } {
  const to = zurichDayEnd(str(q.get("to"))) ?? new Date(now.getTime() + 1000);
  const from = zurichDayStart(str(q.get("from"))) ?? new Date(to.getTime() - 90 * 86_400_000);
  return { from, to };
}

export const partnerPayoutRouteTable: PartnerPayoutRoute[] = [
  { method: "GET", path: "balance", handler: (c) => getPartnerBalance(c.db, c.partnerId, c.now) },
  { method: "GET", path: "statements", handler: (c) => listPartnerStatements(c.db, c.partnerId, { limit: int(c.query.get("limit")), offset: int(c.query.get("offset")) }) },
  {
    method: "GET",
    path: "statements/:id/html",
    handler: async (c) => fileResponse(renderPayoutStatementHtml(await loadPayoutStatement(c.db, c.params.id, { partnerId: c.partnerId, visibleToPartner: true })), "text/html; charset=utf-8"),
  },
  {
    method: "GET",
    path: "statements/:id/csv",
    handler: async (c) => {
      const s = await loadPayoutStatement(c.db, c.params.id, { partnerId: c.partnerId, visibleToPartner: true });
      return fileResponse(payoutStatementCsv(s), "text/csv; charset=utf-8", `releve-${s.header.statementNumber}.csv`);
    },
  },
  {
    // The depositor's invoice to us for one payout (his profile as issuer, our company as recipient).
    method: "GET",
    path: "statements/:id/invoice",
    handler: async (c) => {
      const s = await loadPayoutStatement(c.db, c.params.id, { partnerId: c.partnerId, visibleToPartner: true });
      const profile = await getProfile(c.db, c.partnerId);
      return fileResponse(renderPartnerInvoiceHtml(s, invoiceParties(s.header.partnerName, profile), c.now), "text/html; charset=utf-8");
    },
  },
  { method: "GET", path: "sales", handler: (c) => listPartnerSales(c.db, c.partnerId, c.now, { limit: int(c.query.get("limit")), offset: int(c.query.get("offset")) }) },
  {
    method: "GET",
    path: "account/html",
    handler: async (c) => fileResponse(renderAccountStatementHtml(await loadAccountStatement(c.db, c.partnerId, range(c.query, c.now))), "text/html; charset=utf-8"),
  },
  {
    method: "GET",
    path: "account/csv",
    handler: async (c) => fileResponse(accountStatementCsv(await loadAccountStatement(c.db, c.partnerId, range(c.query, c.now))), "text/csv; charset=utf-8", "releve-de-compte.csv"),
  },
  { method: "GET", path: "profile", handler: (c) => getPartnerProfileView(c.db, c.partnerId, c.now) },
  {
    method: "POST",
    path: "profile",
    handler: (c) =>
      saveProfile(
        c.db,
        c.partnerId,
        {
          accountHolder: String(c.body.accountHolder ?? ""),
          iban: str(c.body.iban) ?? null,
          bic: str(c.body.bic) ?? null,
          addressLine1: String(c.body.addressLine1 ?? ""),
          addressLine2: str(c.body.addressLine2) ?? null,
          postalCode: String(c.body.postalCode ?? ""),
          city: String(c.body.city ?? ""),
          country: String(c.body.country ?? ""),
          vatNumber: str(c.body.vatNumber) ?? null,
        },
        { now: c.now, notifier: c.notifier }
      ),
  },
];

/** Our company on the depositor's invoice: the payout debtor of the env, else the Bussigny address. */
function invoiceParties(partnerName: string, profile: Awaited<ReturnType<typeof getProfile>>): InvoiceParties {
  const d = debtorFromEnv();
  return {
    issuer: {
      name: partnerName,
      addressLines: profile ? [profile.addressLine1 ?? "", profile.addressLine2 ?? "", [profile.postalCode, profile.city].filter(Boolean).join(" "), profile.country !== "CH" ? profile.country : ""] : [],
      iban: profile?.iban ?? null,
      bic: profile?.bic ?? null,
      accountHolder: profile?.accountHolder ?? null,
      vatNumber: profile?.vatNumber ?? null,
    },
    recipient: {
      name: d.name ?? "Resell Lausanne",
      addressLines: [d.street ?? "Chemin de Bas-de-Plan 6", [d.postCode ?? "1030", d.city ?? "Bussigny"].join(" ")],
    },
  };
}

const compiled = compileRoutes(partnerPayoutRouteTable);

/** Is the payouts area open to this depositor? (flag on, warehouse module on, partner allowed for the stock area.) */
export function payoutsOpenFor(partnerKey: string): boolean {
  return isPartnerPayoutsEnabled() && isWarehouseModuleEnabled() && isPartnerAllowedForWarehouse(partnerKey);
}

export async function handlePartnerPayoutRequest(req: NextRequest, segments: string[], deps: { notifier?: ProfileNotifier } = {}): Promise<NextResponse> {
  const label = `partner payouts ${req.method} /${segments.join("/")}`;
  try {
    const session = await getPartnerSession(req);
    // The menu asks this once: "is the area there for me?" Answered without an error while it is off.
    if (req.method === "GET" && segments.join("/") === "status") {
      if (!session) throw new WarehouseError("UNAUTHORIZED", "Connexion requise.", 401);
      return ok({ enabled: payoutsOpenFor(session.partnerKey) });
    }
    if (!isPartnerPayoutsEnabled()) return moduleDisabledResponse();
    if (!session) throw new WarehouseError("UNAUTHORIZED", "Connexion requise.", 401);
    if (!payoutsOpenFor(session.partnerKey)) return moduleDisabledResponse();
    const matched = matchRoute(compiled, req.method, segments);
    if (!matched) throw new WarehouseError("NOT_FOUND", "Route inconnue.", 404);
    const db = await getWarehouseDb();
    // The session must still point at an active partner (a deactivated partner loses access).
    const partner = await db.$queryRaw<{ id: string }[]>`SELECT "id" FROM "Partner" WHERE "id" = ${session.partnerId} AND "active" = true`;
    if (!partner[0]) throw new WarehouseError("UNAUTHORIZED", "Connexion requise.", 401);
    let body: Record<string, any> = {};
    if (req.method !== "GET") {
      try {
        const parsed = JSON.parse((await req.text()) || "{}");
        body = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
      } catch {
        throw new WarehouseError("INVALID_INPUT", "Corps de requête JSON invalide.", 400);
      }
    }
    const result = await matched.route.handler({
      db,
      partnerId: partner[0].id,
      now: new Date(),
      params: matched.params,
      query: req.nextUrl.searchParams,
      body,
      notifier: deps.notifier ?? defaultNotifier,
    });
    if (result instanceof NextResponse) return result;
    return ok(result);
  } catch (err) {
    return fail(err, label);
  }
}

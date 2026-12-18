import { NextRequest, NextResponse } from "next/server";
import { getStaffRoleFromRequest } from "@/app/lib/staffAuth";
import { WarehouseError, invalid } from "@/lib/warehouse/errors";
import { getWarehouseDb, type WarehouseDb } from "@/lib/warehouse/db";
import { compileRoutes, fail, fileResponse, matchRoute, moduleDisabledResponse, ok, reqStr, str, int, bool, type Method } from "@/lib/warehouse/api/http";
import { debtorFromEnv, isPartnerPayoutsEnabled } from "../config";
import { staffProfileDetail, rejectPendingChange, verifyProfile } from "../profileDb";
import { addAdjustment } from "../ledger";
import { decimalToRappen } from "../money";
import { approvePayouts, buildDraftPayouts, cancelPayout, exportPayouts, listPayouts, markFailed, markPaid } from "../payouts";
import { partnerBalances } from "../balances";
import { notifyPayoutPaid } from "../saleNotify";
import { currentAgreement, settleAllocation, unsettledSales } from "../settlement";
import { loadAccountStatement, loadPayoutStatement } from "../statementsDb";
import { accountStatementCsv, payoutStatementCsv, renderAccountStatementHtml, renderPayoutStatementHtml } from "../statements";
import { listAdjustablePartners, listAdjustments, listLedger, listPartnerBalances, runPreview, treasuryTotals } from "../treasury";
import { zurichDayEnd, zurichDayStart } from "../schedule";
import type { PayoutStatus } from "../types";

/**
 * Staff API of the payouts (`/api/partner-payouts/...`, entry: app/api/partner-payouts/[...path]/route.ts).
 * Money: every route needs an ADMIN session (the proxy already asks for a staff cookie; the role is checked again here).
 * Answers 404 MODULE_DISABLED while PARTNER_PAYOUTS is off.
 */

export type StaffPayoutCall = {
  db: WarehouseDb;
  actor: string;
  now: Date;
  params: Record<string, string>;
  query: URLSearchParams;
  body: Record<string, any>;
};

type StaffPayoutRoute = { method: Method; path: string; handler: (c: StaffPayoutCall) => Promise<unknown> };

const STATUSES: PayoutStatus[] = ["DRAFT", "APPROVED", "SENT", "PAID", "FAILED", "CANCELLED"];

const ids = (v: unknown): string[] => (Array.isArray(v) ? v.map((x) => String(x)).filter(Boolean) : []);

function range(q: URLSearchParams, now: Date): { from: Date; to: Date } {
  const to = zurichDayEnd(str(q.get("to"))) ?? new Date(now.getTime() + 1000);
  const from = zurichDayStart(str(q.get("from"))) ?? new Date(to.getTime() - 90 * 86_400_000);
  return { from, to };
}

const routes: StaffPayoutRoute[] = [
  {
    method: "GET",
    path: "summary",
    handler: async (c) => ({
      totals: await treasuryTotals(c.db, c.now),
      agreementDefaults: { commissionPercent: 10, frequency: "BIWEEKLY", returnWindowDays: 14, minPayoutRappen: 5000 },
      exportConfigured: Boolean(debtorFromEnv().name && debtorFromEnv().iban),
    }),
  },
  {
    method: "GET",
    path: "partners",
    handler: (c) =>
      listPartnerBalances(c.db, c.now, {
        sort: str(c.query.get("sort")),
        dir: c.query.get("dir") === "asc" ? "asc" : "desc",
        limit: int(c.query.get("limit")),
        offset: int(c.query.get("offset")),
        search: str(c.query.get("search")),
      }),
  },
  {
    method: "GET",
    path: "partners/:id",
    handler: async (c) => ({
      balance: (await partnerBalances(c.db, c.now, { partnerId: c.params.id }))[0] ?? null,
      profile: await staffProfileDetail(c.db, c.params.id, c.now),
      agreement: await currentAgreement(c.db, c.params.id),
    }),
  },
  { method: "GET", path: "partners/:id/ledger", handler: (c) => listLedger(c.db, c.params.id, { limit: int(c.query.get("limit")), offset: int(c.query.get("offset")) }) },
  { method: "POST", path: "partners/:id/profile/verify", handler: (c) => verifyProfile(c.db, c.params.id, { actor: c.actor, now: c.now }) },
  { method: "POST", path: "partners/:id/profile/reject", handler: (c) => rejectPendingChange(c.db, c.params.id, { actor: c.actor, now: c.now }) },
  { method: "GET", path: "preview", handler: (c) => runPreview(c.db, c.now, { ignoreFrequency: bool(c.query.get("ignoreFrequency")) }) },
  {
    method: "POST",
    path: "payouts/build",
    handler: (c) => buildDraftPayouts(c.db, { cutoff: c.now, now: c.now, actor: c.actor, partnerIds: c.body.partnerIds ? ids(c.body.partnerIds) : undefined, ignoreFrequency: bool(c.body.ignoreFrequency) }),
  },
  {
    method: "GET",
    path: "payouts",
    handler: (c) => {
      const status = str(c.query.get("status")) as PayoutStatus | undefined;
      return listPayouts(c.db, { status: status && STATUSES.includes(status) ? status : null, partnerId: str(c.query.get("partnerId")) ?? null, limit: int(c.query.get("limit")), offset: int(c.query.get("offset")) });
    },
  },
  { method: "POST", path: "payouts/approve", handler: async (c) => ({ results: await approvePayouts(c.db, ids(c.body.ids), { actor: c.actor, now: c.now }) }) },
  {
    method: "POST",
    path: "payouts/export",
    handler: (c) => exportPayouts(c.db, ids(c.body.ids), { actor: c.actor, now: c.now, executionDate: str(c.body.executionDate) }),
  },
  {
    method: "POST",
    path: "payouts/:id/paid",
    handler: async (c) => {
      const paid = await markPaid(c.db, c.params.id, { actor: c.actor, now: c.now, bankReference: reqStr(c.body.bankReference, "Référence bancaire") });
      // The depositor's users hear of it once, on the real move to PAID; a mail that fails never undoes the state.
      if (paid.moved) await notifyPayoutPaid(c.db, paid);
      return { id: paid.id, status: paid.status };
    },
  },
  { method: "POST", path: "payouts/:id/failed", handler: (c) => markFailed(c.db, c.params.id, { actor: c.actor, now: c.now, reason: reqStr(c.body.reason, "Motif") }) },
  { method: "POST", path: "payouts/:id/cancel", handler: (c) => cancelPayout(c.db, c.params.id, { actor: c.actor, now: c.now, reason: reqStr(c.body.reason, "Motif") }) },
  {
    method: "GET",
    path: "payouts/:id/statement.html",
    handler: async (c) => fileResponse(renderPayoutStatementHtml(await loadPayoutStatement(c.db, c.params.id)), "text/html; charset=utf-8"),
  },
  {
    method: "GET",
    path: "payouts/:id/statement.csv",
    handler: async (c) => {
      const s = await loadPayoutStatement(c.db, c.params.id);
      return fileResponse(payoutStatementCsv(s), "text/csv; charset=utf-8", `releve-${s.header.statementNumber}.csv`);
    },
  },
  {
    method: "GET",
    path: "partners/:id/account.html",
    handler: async (c) => fileResponse(renderAccountStatementHtml(await loadAccountStatement(c.db, c.params.id, range(c.query, c.now))), "text/html; charset=utf-8"),
  },
  {
    method: "GET",
    path: "partners/:id/account.csv",
    handler: async (c) => fileResponse(accountStatementCsv(await loadAccountStatement(c.db, c.params.id, range(c.query, c.now))), "text/csv; charset=utf-8", "releve-de-compte.csv"),
  },
  {
    method: "GET",
    path: "adjustments",
    handler: async (c) => ({
      ...(await listAdjustments(c.db, { limit: int(c.query.get("limit")), offset: int(c.query.get("offset")) })),
      partners: await listAdjustablePartners(c.db),
    }),
  },
  {
    method: "POST",
    path: "adjustments",
    handler: async (c) => {
      const amount = decimalToRappen(str(c.body.amountChf));
      if (amount === null) throw invalid("Montant invalide (ex. -12.50 ou 40).");
      return addAdjustment(c.db, { partnerId: reqStr(c.body.partnerId, "Partenaire"), amountRappen: amount, note: String(c.body.note ?? ""), actor: c.actor, opKey: reqStr(c.body.opKey, "Clé d'action"), now: c.now });
    },
  },
  { method: "GET", path: "unsettled", handler: async (c) => ({ items: await unsettledSales(c.db) }) },
  {
    method: "POST",
    path: "unsettled/:allocationId/settle",
    handler: async (c) => {
      const raw = str(c.body.salePriceChf);
      const price = raw ? decimalToRappen(raw) : null;
      if (raw && (price === null || price <= 0)) throw invalid("Prix invalide.");
      const note = String(c.body.note ?? "").trim();
      if (price !== null && note.length < 5) throw invalid("Motif requis (5 caractères au moins) pour un prix saisi à la main.");
      return settleAllocation(c.db, c.params.allocationId, { now: c.now, actor: c.actor, override: price === null ? undefined : { salePriceRappen: price, note } });
    },
  },
];

export const staffPayoutRoutes = compileRoutes(routes);

/** Entry point of `app/api/partner-payouts/[...path]/route.ts`. */
export async function handleStaffPayoutRequest(req: NextRequest, segments: string[]): Promise<NextResponse> {
  const label = `payouts ${req.method} /${segments.join("/")}`;
  try {
    // The menu asks this once: "is the treasury there for me?" Answered without an error while it is off.
    if (req.method === "GET" && segments.join("/") === "status") {
      const who = isPartnerPayoutsEnabled() ? await getStaffRoleFromRequest(req) : null;
      return ok({ enabled: who === "admin" });
    }
    if (!isPartnerPayoutsEnabled()) return moduleDisabledResponse();
    const matched = matchRoute(staffPayoutRoutes, req.method, segments);
    if (!matched) throw new WarehouseError("NOT_FOUND", "Route inconnue.", 404);
    const role = await getStaffRoleFromRequest(req);
    if (!role) throw new WarehouseError("UNAUTHORIZED", "Connexion requise.", 401);
    // Bank details and amounts: administration only.
    if (role !== "admin") throw new WarehouseError("FORBIDDEN", "Réservé à l'administration.", 403);
    let body: Record<string, any> = {};
    if (req.method !== "GET") {
      try {
        const parsed = JSON.parse((await req.text()) || "{}");
        body = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
      } catch {
        throw new WarehouseError("INVALID_INPUT", "Corps de requête JSON invalide.", 400);
      }
    }
    const db = await getWarehouseDb();
    const result = await matched.route.handler({ db, actor: `staff:${role}`, now: new Date(), params: matched.params, query: req.nextUrl.searchParams, body });
    if (result instanceof NextResponse) return result;
    return ok(result);
  } catch (err) {
    return fail(err, label);
  }
}

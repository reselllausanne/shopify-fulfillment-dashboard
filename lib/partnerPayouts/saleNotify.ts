import { Prisma } from "@prisma/client";
import type { MailerLike } from "@/lib/partnerAccounts/mail";
import { notifyPartnerUsers } from "@/lib/partnerAccounts/notify";
import { getAccountsDb, type AccountsDb } from "@/lib/partnerAccounts/types";
import type { PayoutConn } from "./db";
import { saleFactsFromAllocation, type AllocationRow } from "./facts";
import { formatChf } from "./money";

/**
 * Emails to the depositor's users after the ledger moved: a sale settled (one mail per partner per pass, one line
 * per pair) and a payout marked paid. Called OUTSIDE the settlement transactions (lib/warehouse never sends mail,
 * and a mail that cannot leave never undoes a ledger entry): every failure is logged and swallowed.
 */

export type SettledSale = { partnerId: string; allocationId: string };

type Deps = { accountsDb?: AccountsDb; mailer?: MailerLike };

const ALLOCATION_SQL = Prisma.sql`
  SELECT a."id", a."unitId", a."channel", a."orderRef", a."status", a."terms", a."shippedAt", a."updatedAt",
         u."ownerKind", u."ownerPartnerId", u."labelCode", i."name" AS "itemName", i."brand" AS "itemBrand", i."sizeLabel"
  FROM "WarehouseSaleAllocation" a JOIN "WarehouseUnit" u ON u."id" = a."unitId" JOIN "WarehouseItem" i ON i."id" = u."itemId"`;

const CHANNEL_NAMES: Record<string, string> = { GALAXUS: "Galaxus", SHOPIFY: "boutique en ligne", SHOP: "boutique en ligne", DECATHLON: "Decathlon" };

/** « Nike Dunk Low, pointure 42 — CHF 149.90 (Galaxus, commande G-1) ». Pure, so the wording is tested. */
export function saleLine(row: AllocationRow): string {
  const facts = saleFactsFromAllocation(row);
  const name = facts?.productName ?? row.itemName ?? "Paire";
  const size = row.sizeLabel ? `, pointure ${row.sizeLabel}` : "";
  const price = facts && facts.salePriceRappen !== null ? ` — ${facts.currency} ${formatChf(facts.salePriceRappen)}` : "";
  const channel = CHANNEL_NAMES[String(row.channel ?? "").toUpperCase()] ?? row.channel;
  const order = row.orderRef ? `, commande ${row.orderRef}` : "";
  return `${name}${size}${price} (${channel}${order})`;
}

/** The payout line of the email: « CHF 1’250.00, relevé n° 2026-000012 ». */
export function payoutLine(amountRappen: number, statementNumber: string): string {
  return `CHF ${formatChf(amountRappen)}, relevé n° ${statementNumber}`;
}

async function partnerName(conn: PayoutConn, partnerId: string): Promise<string> {
  const rows = await conn.$queryRaw<{ name: string }[]>(Prisma.sql`SELECT "name" FROM "Partner" WHERE "id" = ${partnerId}`);
  return String(rows[0]?.name ?? "votre dépôt");
}

/** One SALE email per partner with every pair settled in this pass. Never throws. */
export async function notifySettledSales(conn: PayoutConn, settled: SettledSale[], deps: Deps = {}): Promise<{ partners: number; sent: number }> {
  const out = { partners: 0, sent: 0 };
  if (settled.length === 0) return out;
  try {
    const byPartner = new Map<string, string[]>();
    for (const s of settled) byPartner.set(s.partnerId, [...(byPartner.get(s.partnerId) ?? []), s.allocationId]);
    const accounts = deps.accountsDb ?? (await getAccountsDb());
    for (const [partnerId, allocationIds] of byPartner) {
      try {
        const rows = await conn.$queryRaw<AllocationRow[]>(Prisma.sql`${ALLOCATION_SQL} WHERE a."id" IN (${Prisma.join(allocationIds)}) ORDER BY a."shippedAt"`);
        if (rows.length === 0) continue;
        const res = await notifyPartnerUsers(accounts, { partnerId, partnerName: await partnerName(conn, partnerId), kind: "SALE", lines: rows.map(saleLine) }, deps.mailer);
        out.partners += 1;
        out.sent += res.sent;
      } catch (err) {
        console.warn("[partner-payouts] sale email not sent", partnerId, err instanceof Error ? err.message : String(err));
      }
    }
  } catch (err) {
    console.warn("[partner-payouts] sale emails skipped", err instanceof Error ? err.message : String(err));
  }
  return out;
}

/** The PAYOUT email, after a real move to PAID. Never throws. */
export async function notifyPayoutPaid(conn: PayoutConn, payout: { partnerId: string; statementNumber: string; amountRappen: number }, deps: Deps = {}): Promise<{ sent: number }> {
  try {
    const accounts = deps.accountsDb ?? (await getAccountsDb());
    const res = await notifyPartnerUsers(
      accounts,
      { partnerId: payout.partnerId, partnerName: await partnerName(conn, payout.partnerId), kind: "PAYOUT", lines: [payoutLine(payout.amountRappen, payout.statementNumber)] },
      deps.mailer
    );
    return { sent: res.sent };
  } catch (err) {
    console.warn("[partner-payouts] payout email not sent", payout.statementNumber, err instanceof Error ? err.message : String(err));
    return { sent: 0 };
  }
}

"use client";

import Link from "next/link";
import type { PartnerRequestReport } from "@/app/api/admin/partner-requests/route";
import type { PartnerRequestRow } from "@/lib/warehouse/pricing";

export const PARTNER_TAB = "PARTNER_REQUESTS";
const TYPE: Record<PartnerRequestRow["type"], string> = { PRICE_CHANGE: "Prix à revoir", DISCREPANCY: "Problème sur une paire", WITHDRAWAL: "Retrait de paires", OTHER: "Message" };
const when = (iso: string | null) =>
  iso ? new Date(iso).toLocaleString("fr-CH", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", timeZone: "Europe/Zurich" }) : "";

/** One tab « Partenaires » among the problems: open requests of the depositors (a wrong pair, a wrong size, a price). */
export function partnerRequestTabs(report: PartnerRequestReport | null) {
  return [{ id: PARTNER_TAB, label: "Partenaires", count: report?.requests.length ?? 0, tone: "amber" as const }];
}

export function PartnerRequestList({ report, error }: { report: PartnerRequestReport | null; error: unknown }) {
  if (error) return <p className="px-4 py-3 text-sm text-red-700 dark:text-red-300">Demandes partenaires illisibles : {error instanceof Error ? error.message : String(error)}</p>;
  if (!report) return <p className="px-4 py-3 text-sm text-slate-500">Lecture…</p>;
  if (report.requests.length === 0) return <p className="px-4 py-3 text-sm text-slate-500">Aucune demande de partenaire en attente.</p>;
  return (
    <ul className="divide-y divide-slate-100 dark:divide-slate-800">
      {report.requests.map((r) => (
        <li key={r.id} className="flex flex-wrap items-baseline gap-x-3 px-4 py-2">
          <span className="font-medium text-slate-900 dark:text-slate-100">{r.partnerName}</span>
          <span className="text-xs uppercase tracking-wide text-amber-700 dark:text-amber-300">{TYPE[r.type]}</span>
          <span className="min-w-0 flex-1 text-sm text-slate-700 dark:text-slate-300">
            {r.itemName ? `${r.itemName}${r.itemSizeLabel ? ` · ${r.itemSizeLabel}` : ""}${r.unitShortRef ? ` · ${r.unitShortRef}` : ""} — ` : ""}
            {r.message}
            {r.requestedPublicPrice ? ` (prix demandé ${r.requestedPublicPrice} ${r.currency})` : ""}
          </span>
          <span className="text-xs text-slate-400">{when(r.createdAt)}</span>
          <Link href={`/warehouse/partners/${r.partnerId}?tab=requests`} className="text-xs font-medium underline">
            Répondre
          </Link>
        </li>
      ))}
    </ul>
  );
}

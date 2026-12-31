"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { galaxusSplit, type StockOverview } from "@/lib/admin/stockShape";
import { cardCls } from "@/app/sav/_components/ui";
import { usePoll } from "./usePoll";

/**
 * The warehouse as the owner runs it, like a depositor would: pairs on the shelf, how many Galaxus really sells,
 * what sold lately, and the lines of our stock still without a price. Each number opens the screen that acts on it.
 */

const EVERY_MS = 5 * 60_000;
const NUM = new Intl.NumberFormat("fr-CH", { maximumFractionDigits: 0 });

const REASON_WORD: Record<string, string> = {
  WAITING: "en attente d'envoi",
  NOT_SELLABLE: "pas vendables",
  BLOCKED: "bloquées",
  MISSING_DATA: "fiche incomplète",
  REMOVED: "retirées à la main",
};

function Tile({ label, value, hint, href, tone = "slate" }: { label: string; value: string; hint?: string | null; href?: string; tone?: "slate" | "amber" | "red" }) {
  const color = tone === "red" ? "text-red-600 dark:text-red-400" : tone === "amber" ? "text-amber-700 dark:text-amber-400" : "text-slate-900 dark:text-slate-100";
  const body = (
    <>
      <p className="text-xs font-medium uppercase tracking-wide text-slate-500 dark:text-slate-400">{label}</p>
      <p className={`text-xl font-semibold ${color}`}>{value}</p>
      {hint ? <p className="text-xs text-slate-500 dark:text-slate-400">{hint}</p> : null}
    </>
  );
  return href ? (
    <Link href={href} className={`${cardCls} block space-y-0.5 transition hover:border-slate-400 dark:hover:border-slate-500`}>
      {body}
    </Link>
  ) : (
    <div className={`${cardCls} space-y-0.5`}>{body}</div>
  );
}

export function StockTiles() {
  const { data, error } = usePoll<StockOverview & { ok: true }>("/api/admin/stock-overview", EVERY_MS);
  // Lines of our own stock without a price of ours: the same list as « Prix du stock », count only.
  const [unpriced, setUnpriced] = useState<number | null>(null);
  useEffect(() => {
    let cancelled = false;
    fetch("/api/warehouse/own-prices?only=UNPRICED&limit=1", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((b) => {
        if (!cancelled) setUnpriced(typeof b?.data?.total === "number" ? b.data.total : null);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  if (error) return <p className="text-sm text-red-600 dark:text-red-400">Stock indisponible : {String(error)}</p>;
  if (!data) return <p className="text-sm text-slate-500 dark:text-slate-400">Stock…</p>;

  const g = data.galaxus ? galaxusSplit(data.galaxus.states) : null;
  const notLiveState = data.galaxus?.states.filter((s) => s.state !== "LIVE").sort((a, b) => b.pairs - a.pairs)[0] ?? null;
  const present = data.present.own + data.present.partner;

  return (
    <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
      <Tile label="Paires en rayon" value={NUM.format(present)} hint={`${NUM.format(data.present.own)} à nous · ${NUM.format(data.present.partner)} en dépôt`} href="/warehouse/stock" />
      <Tile
        label="En vente sur Galaxus"
        value={g ? NUM.format(g.live) : "—"}
        hint={
          !g
            ? "pas encore vérifié (le contrôle des fiches n'est pas passé)"
            : g.notLive > 0
              ? `${NUM.format(g.notLive)} pas en vente${notLiveState ? ` · surtout ${REASON_WORD[notLiveState.state] ?? notLiveState.state.toLowerCase()}` : ""}${data.galaxus?.topReason ? ` (${data.galaxus.topReason})` : ""}`
              : "toutes les paires vendables sont en ligne"
        }
        tone={g && g.notLive > 0 ? "amber" : "slate"}
        href="/admin/canaux"
      />
      <Tile label="Vendues 7 j / 30 j" value={`${NUM.format(data.sold.own7 + data.sold.partner7)} / ${NUM.format(data.sold.own30 + data.sold.partner30)}`} hint={`à nous ${data.sold.own30} sur 30 j · ${NUM.format(data.sold.ownRevenue30Chf)} CHF encaissés`} href="/admin/prix-stock?vue=ventes" />
      <Tile label="Nos lignes sans prix" value={unpriced == null ? "—" : NUM.format(unpriced)} hint={unpriced == null ? "illisible pour l'instant" : unpriced > 0 ? "elles partent au prix catalogue" : "tout a un prix"} tone={unpriced ? "amber" : "slate"} href="/admin/prix-stock?only=UNPRICED" />
    </div>
  );
}

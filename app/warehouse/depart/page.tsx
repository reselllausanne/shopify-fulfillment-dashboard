"use client";

import { useEffect, useState } from "react";
import type { DepartureBoard, DepartureParcel, DepartureScanResult } from "@/lib/departure";
import { whGet, whPost } from "../_lib/api";
import { useLoad } from "../_lib/hooks";
import { FeedbackBanner, ScanInput, useScanFlow } from "../_components/scan";
import { Card, Chip, EmptyState, ErrorNote, PageHeader } from "../_components/ui";

/**
 * The door. Every parcel is scanned when it goes into the Post bag: that scan is the proof it left. The page
 * shows the time left before the daily deadline, what left today, and the labelled parcels still in the building.
 */

const TZ = "Europe/Zurich";
const hhmm = (iso: string) => new Date(iso).toLocaleTimeString("fr-CH", { hour: "2-digit", minute: "2-digit", timeZone: TZ });
const ddmm = (iso: string) => new Date(iso).toLocaleDateString("fr-CH", { day: "2-digit", month: "2-digit", timeZone: TZ });

const CHANNEL_WORD: Record<string, string> = { SHOPIFY: "Boutique", GALAXUS_DIRECT: "Galaxus client", GALAXUS_WAREHOUSE: "Galaxus entrepôt", DECATHLON: "Decathlon" };
const channelWord = (c: string) => CHANNEL_WORD[c] ?? c;

function timeLeftWords(minutes: number): { text: string; tone: "ok" | "warn" | "late" } {
  if (minutes < 0) return { text: "Heure de dépôt dépassée", tone: "late" };
  if (minutes >= 60) return { text: `Encore ${Math.floor(minutes / 60)} h ${String(minutes % 60).padStart(2, "0")}`, tone: minutes <= 90 ? "warn" : "ok" };
  return { text: `Encore ${minutes} min`, tone: "warn" };
}

function ParcelRow({ p, right }: { p: DepartureParcel; right?: React.ReactNode }) {
  return (
    <li className="flex items-center justify-between gap-3 border-b border-slate-100 py-2 last:border-0 dark:border-slate-800">
      <div className="min-w-0">
        <div className="truncate font-medium text-slate-900 dark:text-slate-100">
          {p.orderName} <span className="font-normal text-slate-500">· {channelWord(p.channel)}</span>
        </div>
        <div className="truncate font-mono text-xs text-slate-500">{p.trackingNumber}</div>
      </div>
      <div className="shrink-0 text-right text-sm text-slate-600 dark:text-slate-300">{right}</div>
    </li>
  );
}

export default function DeparturePage() {
  const board = useLoad<DepartureBoard>(() => whGet<DepartureBoard>("shipping/depart"), [], { intervalMs: 30_000 });
  const [last, setLast] = useState<DepartureScanResult | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setTick((n) => n + 1), 30_000);
    return () => clearInterval(t);
  }, []);

  const flow = useScanFlow(async (code) => {
    const res = await whPost<DepartureScanResult>("shipping/depart", { code });
    setLast(res);
    const who = res.parcel.handedOverBy ? ` par ${res.parcel.handedOverBy}` : "";
    if (res.already) {
      flow.notify("warn", `Déjà scanné au départ ${res.parcel.handedOverAt ? `à ${hhmm(res.parcel.handedOverAt)}` : ""}${who}.`, `${res.parcel.orderName} · ${channelWord(res.parcel.channel)}`);
    } else if (res.warnings.length) {
      flow.notify("warn", `${res.parcel.orderName} remis à la Poste, mais attention.`, res.warnings.join(" "));
    } else {
      flow.notify("ok", `${res.parcel.orderName} remis à la Poste.`, `${channelWord(res.parcel.channel)} · ${res.units.length ? `${res.units.length} paire${res.units.length > 1 ? "s" : ""}` : "suivi Poste"}`);
    }
    void board.reload();
  });

  // The minutes left move with the clock between two reloads.
  const minutesLeft = board.data ? board.data.minutesLeft - Math.floor((Date.now() - new Date(board.data.at).getTime()) / 60_000) : null;
  void tick;
  const left = minutesLeft === null ? null : timeLeftWords(minutesLeft);
  const toHandOver = board.data?.toHandOver ?? [];
  const handed = board.data?.handedOverToday ?? [];

  return (
    <div className="mx-auto max-w-5xl">
      <PageHeader title="Départ" subtitle="Scanne chaque colis au moment de le mettre dans le sac de la Poste. C'est ce scan qui prouve qu'il est parti." />

      <div
        className={`mb-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border px-4 py-3 ${
          left?.tone === "late" ? "border-red-300 bg-red-50 dark:border-red-900 dark:bg-red-950/40" : left?.tone === "warn" ? "border-amber-300 bg-amber-50 dark:border-amber-900 dark:bg-amber-950/40" : "border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900"
        }`}
      >
        <div>
          <div className="text-xs font-semibold uppercase tracking-wide text-slate-500">Dépôt à la Poste avant {board.data?.deadline ?? "16:00"}</div>
          <div className="text-lg font-semibold text-slate-900 dark:text-slate-100">{left ? left.text : "…"}</div>
        </div>
        <div className="flex gap-6 text-right">
          <div>
            <div className="text-2xl font-black tabular-nums text-slate-900 dark:text-slate-100">{board.data ? toHandOver.length : "–"}</div>
            <div className="text-xs text-slate-500">encore à remettre</div>
          </div>
          <div>
            <div className="text-2xl font-black tabular-nums text-emerald-700 dark:text-emerald-400">{board.data ? handed.length : "–"}</div>
            <div className="text-xs text-slate-500">remis aujourd'hui</div>
          </div>
        </div>
      </div>

      <ScanInput prompt="Scanne l'étiquette Poste du colis" hint="L'étiquette collée sur le colis, pas celle du fournisseur." busy={flow.busy} queued={flow.waiting} onScan={flow.submitQueued} />
      <FeedbackBanner feedback={flow.feedback}>
        {last ? (
          <div className="mt-1 text-sm">
            {last.units.map((u) => (
              <div key={u.unitId} className="flex items-center gap-2">
                <span className="truncate">
                  {u.productName ?? "Paire"}
                  {u.sizeLabel ? ` · ${u.sizeLabel}` : ""}
                </span>
                <Chip tone={u.state === "CANCELLED" || u.state === "RETURNED" ? "red" : "slate"}>{u.stateLabel}</Chip>
              </div>
            ))}
          </div>
        ) : null}
      </FeedbackBanner>

      {board.error ? <ErrorNote error={board.error} onRetry={() => void board.reload()} className="mt-4" /> : null}

      <div className="mt-6 grid gap-4 md:grid-cols-2">
        <Card title="Étiquette faite, pas encore remis" subtitle="Colis étiquetés ces trois derniers jours et jamais scannés ici.">
          {toHandOver.length === 0 ? (
            <EmptyState title="Tout est parti">{board.data ? "Aucun colis étiqueté n'attend." : "Chargement…"}</EmptyState>
          ) : (
            <ul>
              {toHandOver.map((p) => (
                <ParcelRow key={p.key} p={p} right={<span className="text-slate-500">étiquette {ddmm(p.shippedAt)} {hhmm(p.shippedAt)}</span>} />
              ))}
            </ul>
          )}
        </Card>
        <Card title="Remis à la Poste aujourd'hui">
          {handed.length === 0 ? (
            <EmptyState title="Rien encore aujourd'hui" />
          ) : (
            <ul>
              {handed.map((p) => (
                <ParcelRow
                  key={p.key}
                  p={p}
                  right={
                    <span>
                      {p.handedOverAt ? hhmm(p.handedOverAt) : ""}
                      {p.handedOverBy ? <span className="block text-xs text-slate-500">{p.handedOverBy}</span> : null}
                    </span>
                  }
                />
              ))}
            </ul>
          )}
        </Card>
      </div>
    </div>
  );
}

"use client";

import { useEffect, useRef, useState } from "react";
import type { ScanResult } from "@/app/lib/scanEngine/types";
import type { ShippingRow } from "@/lib/warehouse/shipping";
import PrintStationWizard from "@/app/scan/PrintStationWizard";
import { shortRefOf } from "../_lib/format";
import { Btn, Card, Chip, Modal, Notice, Thumb, cx } from "../_components/ui";
import { isPicked, locationLabel } from "../prelevement/pick";
import { siblingAdvice, type Sibling } from "./desk";
import { orderRef, orderState, type Explanation } from "./explain";
import { LABEL_ROLLS, dismissPending, labelPrinterName, loadA4Printer, loadLabelRoll, printDoc, printPending, saveA4Printer, saveLabelRoll, usePendingDocs, type PendingDoc } from "./print";
import { QZ_TRAY_DOWNLOAD_URL, STATION_TEST_LABEL_PDF_BASE64 } from "@/lib/printStation";
import { checkQz, guessPrinters, setLabelPrinter, type QzCheck } from "@/app/lib/printStationClient";
import { isBoxPiece, isShelfPair, type PackEntry, type Parcel } from "./pack";
import type { Reprint } from "./ship";
import type { ScanFeedback } from "../_components/scan";

/** Pieces of the packing desk screen. No buyer words here (no late alerts, no purchase actions, no customer mails). */

const day = (iso: string) => new Date(iso).toLocaleDateString("fr-CH", { day: "2-digit", month: "2-digit", timeZone: "Europe/Zurich" });

/** The SKU when it says more than the style code and the barcode (a Galaxus SKU is only « STX_ » + the barcode; an internal id says nothing). */
const extraSku = (r: { sku: string | null; gtin: string | null; styleCode?: string | null }): string | null => {
  const sku = String(r.sku ?? "").trim();
  const flat = (v: string | null | undefined) => String(v ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (!sku || /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(sku)) return null;
  if (r.gtin && flat(r.gtin).length >= 8 && flat(sku).endsWith(flat(r.gtin).replace(/^0+/, ""))) return null;
  if (r.styleCode && flat(sku).startsWith(flat(r.styleCode))) return null;
  return sku;
};

export function Article({ r, size = 56 }: { r: Pick<ShippingRow, "imageUrl" | "productName" | "sizeLabel" | "gtin" | "sku"> & { styleCode?: string | null }; size?: number }) {
  return (
    <div className="flex min-w-0 items-center gap-3">
      <Thumb src={r.imageUrl} size={size} alt={r.productName} />
      <div className="min-w-0">
        <div className="truncate text-sm font-medium text-slate-900 dark:text-slate-100">{r.productName}</div>
        <div className="text-xs text-slate-500 dark:text-slate-400">{[r.sizeLabel, r.styleCode, extraSku(r), r.gtin].filter(Boolean).join(" · ")}</div>
      </div>
    </div>
  );
}

/** Where the pair of one unit is, in words for the table. */
export function Where({ r }: { r: ShippingRow }) {
  if (isPicked(r) && r.pair) {
    return (
      <div className="flex flex-wrap items-center gap-2">
        <Chip tone="green">Prélevée</Chip>
        <span className="font-mono text-xs text-slate-500 dark:text-slate-400">{shortRefOf(r.pair.unitId)}</span>
      </div>
    );
  }
  if (r.step === "ARRIVED") {
    return (
      <div className="flex flex-wrap items-center gap-2">
        <Chip tone="blue">Arrivée</Chip>
        {r.tracking ? <span className="font-mono text-xs text-slate-500 dark:text-slate-400">{r.tracking}</span> : null}
      </div>
    );
  }
  if (r.step === "ON_THE_WAY") {
    return (
      <div className="flex flex-wrap items-center gap-2">
        <Chip>En route</Chip>
        <span className="text-xs text-slate-500 dark:text-slate-400">
          {r.tracking ? <span className="font-mono">{r.tracking}</span> : r.supplierRef}
          {r.eta ? ` · ${day(r.eta)}` : ""}
        </span>
      </div>
    );
  }
  if (r.step === "PICK" && r.pair) {
    return (
      <div className="flex flex-wrap items-center gap-2">
        <Chip tone="amber">En rayon</Chip>
        <span className="font-mono text-sm font-semibold text-slate-900 dark:text-slate-100">{locationLabel(r.pair)}</span>
      </div>
    );
  }
  if (r.step === "TO_BUY" || r.step === "SUPPLIER_CANCELLED") return <span className="text-xs text-slate-500 dark:text-slate-400">Pas encore là</span>;
  return <span className="text-xs text-slate-500 dark:text-slate-400">{r.note ?? "Autre source"}</span>;
}

const SIBLING_TONE: Record<Sibling["state"], "green" | "amber" | "blue" | "slate"> = {
  PICKED: "green",
  SHELF: "amber",
  ARRIVED: "blue",
  SAME_PARCEL: "blue",
  ON_THE_WAY: "slate",
  IN_PARCEL: "slate",
  TO_BUY: "slate",
  CANCELLED: "slate",
  OTHER: "slate",
};

/** The other pairs of the order, under its parcel. */
export function Siblings({ siblings }: { siblings: Sibling[] }) {
  const advice = siblingAdvice(siblings);
  if (!advice) return null;
  return (
    <div className="border-t border-slate-100 px-4 py-2 dark:border-slate-800">
      <div className={cx("mb-1 text-xs font-semibold", advice.tone === "warn" ? "text-amber-800 dark:text-amber-300" : "text-slate-600 dark:text-slate-300")}>{advice.text}</div>
      <ul className="space-y-1">
        {siblings.map((s) => (
          <li key={s.row.key} className="flex items-center justify-between gap-2">
            <Article r={s.row} size={36} />
            {s.state === "ON_THE_WAY" ? (
              // The expected delivery is what the table needs: it comes first, whole; the parcel number goes under it
              // (one line with both was cut after the number, so the date never showed).
              <div className="flex shrink-0 flex-col items-end gap-0.5" title={s.words}>
                <Chip tone={SIBLING_TONE[s.state]}>En route{s.row.eta ? ` · livraison prévue ${day(s.row.eta)}` : ""}</Chip>
                {s.row.tracking ? <span className="font-mono text-[11px] text-slate-500 dark:text-slate-400">{s.row.tracking}</span> : null}
              </div>
            ) : (
              <Chip tone={SIBLING_TONE[s.state]} title={s.words}>
                <span className="max-w-[16rem] truncate">{s.words}</span>
              </Chip>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

export function ParcelCard({
  parcel,
  busy,
  simulated,
  siblings,
  orders,
  onClose,
  onRemove,
  onEmpty,
}: {
  parcel: Parcel;
  busy: boolean;
  simulated?: string | null;
  siblings: Sibling[];
  /** Orders in a carton (BOX). */
  orders?: number;
  onClose: () => void;
  onRemove: (e: PackEntry) => void;
  /** Empty a carton of this station (every pair taken out, nothing shipped). */
  onEmpty?: () => void;
}) {
  const first = parcel.entries[0]?.row;
  const route = parcel.kind === "ORDER" && first ? carrierOf(first) : null;
  const note = parcel.entries.some((e) => e.box?.deliveryNote);
  const partial = parcel.kind === "ORDER" && !parcel.complete;
  const count = (n: number) => `${n} ${n > 1 ? "paires" : "paire"}`;
  return (
    <Card
      flush
      title={parcel.label}
      subtitle={
        parcel.kind === "BOX"
          ? `${parcel.channelLabel} · ${count(parcel.entries.length)}${orders ? ` · ${orders} commande${orders > 1 ? "s" : ""}` : ""}`
          : `${parcel.channelLabel} · ${parcel.entries.length} sur ${parcel.expected}${route ? ` · ${route}` : ""}${first?.customerName ? ` · ${first.customerName}` : ""}`
      }
      actions={
        parcel.foreign ? (
          <Chip tone="amber" title="Ce colis est ouvert sur un autre poste : seul ce poste le ferme.">
            Poste {parcel.foreign.label}
          </Chip>
        ) : (
          <span className="flex gap-2">
            {parcel.kind === "BOX" && onEmpty ? (
              <Btn size="sm" disabled={busy} onClick={onEmpty}>
                Vider
              </Btn>
            ) : null}
            <Btn variant={partial ? "warn" : "primary"} disabled={busy} onClick={onClose}>
              {parcel.kind === "BOX" ? `Fermer le carton (${count(parcel.entries.length)})` : partial ? `Envoi partiel : ${count(parcel.entries.length)}` : "Fermer le colis"}
            </Btn>
          </span>
        )
      }
    >
      {simulated ? (
        <div className="border-b border-amber-200 bg-amber-50 px-4 py-2 text-sm font-semibold text-amber-800 dark:border-amber-900 dark:bg-amber-950/50 dark:text-amber-300" title={simulated}>
          À blanc — rien n&apos;est parti
        </div>
      ) : null}
      <ul>
        {parcel.entries.map((e) => (
          <li key={e.key} className="flex items-center justify-between gap-3 border-b border-slate-100 px-4 py-2 last:border-0 dark:border-slate-800">
            <Article r={e.row} size={44} />
            <div className="flex shrink-0 items-center gap-2">
              {parcel.kind === "BOX" ? <span className="text-xs tabular-nums text-slate-500 dark:text-slate-400">{e.row.orderRef}</span> : null}
              {/* Identical pairs look the same here: the big code of our label says which one to take out. */}
              {e.unitId ? <span className="font-mono text-sm font-semibold text-slate-700 dark:text-slate-200">{shortRefOf(e.unitId)}</span> : null}
              {e.scanCode && e.via !== "LABEL" ? <span className="hidden font-mono text-[11px] text-slate-400 sm:inline">{e.scanCode}</span> : null}
              <button type="button" disabled={busy} onClick={() => onRemove(e)} className="min-h-[36px] rounded-md px-2 text-xs text-slate-400 hover:text-red-700 disabled:opacity-50 dark:text-slate-500 dark:hover:text-red-400">
                Retirer
              </button>
            </div>
          </li>
        ))}
      </ul>
      {parcel.kind === "ORDER" ? <Siblings siblings={siblings} /> : null}
      {note ? <div className="border-t border-slate-100 px-4 py-2 text-xs font-semibold text-red-700 dark:border-slate-800 dark:text-red-400">Bon de livraison à mettre dans le carton.</div> : null}
    </Card>
  );
}

/** An empty carton of a Galaxus warehouse, always shown (as on /scan). */
export function EmptyBox({ label }: { label: string }) {
  return (
    <Card title={`Carton ${label}`} subtitle="Galaxus entrepôt · 0 paire">
      <p className="text-xs text-slate-500 dark:text-slate-400">Vide. Une paire d&apos;une commande Galaxus entrepôt scannée ici entre dans son carton.</p>
    </Card>
  );
}

export type ShippedItem = { key: string; at: number; label: string; message: string; tone: "ok" | "warn" | "error"; tracking: string | null; shadow: boolean; reprint: Reprint | null };

/** Which carrier the label will come from (Shopify abroad: Eurosender; everything else: La Poste). */
export function carrierOf(r: Pick<ShippingRow, "channel" | "countryCode">): string {
  const c = String(r.countryCode ?? "CH").toUpperCase();
  if (r.channel === "SHOPIFY" && c !== "CH" && c !== "LI") return `${c} · Eurosender`;
  return c === "CH" ? "La Poste" : `${c} · La Poste`;
}

/** The parcels closed at this desk (kept in this browser), with a reprint button. */
/** The parcels already said OK whose label is on its way to the printer. */
export function SendingList({ rows }: { rows: ShippingRow[] }) {
  if (!rows.length) return null;
  return (
    <div role="status" className="flex flex-wrap items-center gap-2 text-sm text-slate-600 dark:text-slate-300">
      <span className="font-semibold">{rows.length > 1 ? `${rows.length} étiquettes en cours :` : "Étiquette en cours :"}</span>
      {rows.map((r) => (
        <Chip key={r.key}>{r.orderRef}</Chip>
      ))}
    </div>
  );
}

/** Refusals the next scan pushed off the banner before they could be read. */
export function MissedList({ items, onSeen }: { items: ScanFeedback[]; onSeen: () => void }) {
  if (!items.length) return null;
  return (
    <Notice tone="red" className="flex items-start justify-between gap-3">
      <ul className="space-y-1">
        {items.map((m) => (
          <li key={`${m.at}-${m.message}`}>
            <span className="font-semibold">{m.message}</span> {m.detail}
          </li>
        ))}
      </ul>
      <Btn size="sm" onClick={onSeen}>
        Vu
      </Btn>
    </Notice>
  );
}

export function ShippedList({ items, busy, onReprint }: { items: ShippedItem[]; busy: boolean; onReprint: (i: ShippedItem) => void }) {
  if (!items.length) return null;
  return (
    <Card flush title="Derniers colis de ce poste" className="mb-4">
      <ul>
        {items.map((i) => (
          <li key={i.key} className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 px-4 py-2 text-sm last:border-0 dark:border-slate-800">
            <div className="min-w-0">
              <span className="font-semibold text-slate-900 dark:text-slate-100">{i.label}</span>
              {i.shadow ? (
                <Chip tone="amber" className="ml-2">
                  À blanc — rien n&apos;est parti
                </Chip>
              ) : null}
              <div className="text-xs text-slate-500 dark:text-slate-400">
                <span className="tabular-nums">{new Date(i.at).toLocaleTimeString("fr-CH", { hour: "2-digit", minute: "2-digit" })} · </span>
                {i.tracking ? <span className="font-mono">{i.tracking} · </span> : null}
                {i.message}
              </div>
            </div>
            {i.reprint ? (
              <Btn size="sm" disabled={busy} onClick={() => onReprint(i)}>
                Réimprimer
              </Btn>
            ) : null}
          </li>
        ))}
      </ul>
    </Card>
  );
}

// ───────────────────────────── À imprimer ─────────────────────────────

/** Documents that could not print by themselves: they stay here, with the reason, until printed or dismissed. */
export function PendingDocs({ onDone }: { onDone: (title: string, words: string, ok: boolean) => void }) {
  const docs = usePendingDocs();
  const [busy, setBusy] = useState<string | null>(null);
  if (!docs.length) return null;
  const run = async (d: PendingDoc) => {
    setBusy(d.id);
    try {
      const r = await printPending(d);
      onDone(d.title, r.printed ? "imprimé." : r.note ?? "non imprimé.", r.printed);
    } finally {
      setBusy(null);
    }
  };
  return (
    <Card flush title={`À imprimer (${docs.length})`} subtitle="Pas sorti tout seul : à imprimer et mettre dans le colis." className="mb-4 border-2 border-red-400 dark:border-red-700">
      <ul>
        {docs.map((d) => (
          <li key={d.id} className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 px-4 py-2 text-sm last:border-0 dark:border-slate-800">
            <div className="min-w-0">
              <span className="font-semibold text-slate-900 dark:text-slate-100">{d.title}</span> <span className="text-xs text-slate-500">{d.ref}</span>
              <div className="text-xs text-red-700 dark:text-red-400">{d.reason}</div>
            </div>
            <span className="flex gap-2">
              <Btn size="sm" variant="primary" disabled={busy !== null} onClick={() => void run(d)}>
                Imprimer
              </Btn>
              <Btn size="sm" disabled={busy !== null} onClick={() => dismissPending(d.id)}>
                Fait
              </Btn>
            </span>
          </li>
        ))}
      </ul>
    </Card>
  );
}

// ───────────────────────────── Imprimantes ─────────────────────────────

/** This computer's printers, set up in one place: QZ Tray found on its own, the label and A4 printers picked on their own. */
export function PrintSetup({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [qz, setQz] = useState<QzCheck | null>(null);
  const [a4, setA4] = useState("");
  const [label, setLabel] = useState("");
  const [auto, setAuto] = useState<string | null>(null);
  const [wizard, setWizard] = useState(false);
  const [test, setTest] = useState<string | null>(null);
  const [roll, setRoll] = useState("");
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!open || wizard) return;
    const r = loadLabelRoll();
    setRoll(`${r.widthMm}x${r.heightMm}`);
    setA4(loadA4Printer());
    setLabel(labelPrinterName() ?? "");
    setQz(null);
    setTest(null);
    let live = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    // Not found: looked for again every 4 s, so installing or opening QZ Tray is enough (no need to reopen anything).
    const look = async () => {
      const c = await Promise.race([checkQz(), new Promise<QzCheck>((res) => setTimeout(() => res({ state: "not_running", error: null }), 15000))]);
      if (!live) return;
      setQz(c);
      if (c.state !== "ok") {
        timer = setTimeout(() => void look(), 4000);
        return;
      }
      // First time on this computer: the printers are chosen without asking.
      const guess = guessPrinters(c.printers, c.defaultPrinter);
      const picked: string[] = [];
      if (!labelPrinterName() && guess.label) {
        setLabelPrinter(guess.label);
        setLabel(guess.label);
        picked.push(`étiquettes → ${guess.label}`);
      }
      if (!loadA4Printer() && guess.a4) {
        saveA4Printer(guess.a4);
        setA4(guess.a4);
        picked.push(`A4 → ${guess.a4}`);
      }
      setAuto(picked.length ? `Choisi tout seul : ${picked.join(", ")}. À changer ci-dessous si faux, puis « Test ».` : null);
    };
    void look();
    return () => {
      live = false;
      if (timer) clearTimeout(timer);
    };
  }, [open, wizard]);

  const testPrint = async (kind: "LABEL" | "A4") => {
    setTest("Envoi du test…");
    const r = await printDoc({ kind, base64: STATION_TEST_LABEL_PDF_BASE64, mimeType: "application/pdf", title: kind === "LABEL" ? "Test étiquette" : "Test A4", ref: "test", park: false });
    setTest(r.printed ? `${kind === "LABEL" ? "Étiquette" : "A4"} : test envoyé, vérifier que la feuille est sortie.` : r.note ?? "Pas imprimé.");
  };

  const printers = qz?.state === "ok" ? qz.printers : [];
  const options = (current: string) => [...new Set([...printers, ...(current ? [current] : [])])];
  const isMac = typeof navigator !== "undefined" && /mac/i.test(navigator.platform || navigator.userAgent);
  const origin = typeof window !== "undefined" ? window.location.origin : "";
  const trustCmd = isMac
    ? `curl -fsSL ${origin}/api/qz/override.crt -o /tmp/override.crt && sudo cp /tmp/override.crt "/Applications/QZ Tray.app/Contents/Resources/override.crt" && osascript -e 'quit app "QZ Tray"'; sleep 3; open -a "QZ Tray"`
    : `Invoke-WebRequest ${origin}/api/qz/override.crt -OutFile "$env:ProgramFiles\\QZ Tray\\override.crt"`;
  const selectCls = "min-h-[40px] min-w-0 flex-1 rounded-md border border-slate-300 bg-white px-2 dark:border-slate-700 dark:bg-slate-900";
  const ready = qz?.state === "ok";

  return (
    <>
      <Modal open={open && !wizard} title="Imprimantes de cet ordinateur" onClose={onClose} footer={<div className="flex justify-end"><Btn variant="primary" onClick={onClose}>Terminé</Btn></div>}>
        <div className="space-y-5 text-sm">
          <section>
            <div className="font-semibold">1. QZ Tray (le programme qui imprime sans clic)</div>
            {qz === null ? (
              <p className="mt-1 text-slate-600 dark:text-slate-300">Recherche de QZ Tray sur cet ordinateur…</p>
            ) : qz.state === "ok" ? (
              <p className="mt-1 font-semibold text-emerald-700 dark:text-emerald-400">✓ QZ Tray est ouvert : {qz.printers.length} imprimante{qz.printers.length > 1 ? "s" : ""} trouvée{qz.printers.length > 1 ? "s" : ""}.</p>
            ) : qz.state === "script_blocked" ? (
              <p className="mt-1 text-red-700">Le site de QZ ne se charge pas : pas d&apos;internet, ou un bloqueur de publicité. Le couper pour ce site. Ce panneau réessaie tout seul.</p>
            ) : (
              <div className="mt-1 space-y-1">
                <p className="font-semibold text-red-700">QZ Tray n&apos;est pas ouvert sur cet ordinateur.</p>
                <ol className="list-decimal space-y-1 pl-5 text-slate-700 dark:text-slate-200">
                  <li>
                    Pas encore installé ?{" "}
                    <a className="font-semibold underline" href={QZ_TRAY_DOWNLOAD_URL} target="_blank" rel="noreferrer">
                      Télécharger QZ Tray
                    </a>{" "}
                    et l&apos;installer.
                  </li>
                  <li>L&apos;ouvrir (icône QZ en haut de l&apos;écran sur Mac, en bas à droite sur Windows).</li>
                  <li>Si une fenêtre demande « Allow » : cocher « Remember this decision », puis « Allow ».</li>
                </ol>
                <p className="text-slate-500">Ce panneau se met à jour tout seul dès que QZ Tray répond.{qz.error ? ` (${qz.error})` : ""}</p>
              </div>
            )}
            <details className="mt-2 text-slate-600 dark:text-slate-300">
              <summary className="cursor-pointer">QZ demande « Allow » à chaque impression ? (à faire une fois par ordinateur)</summary>
              <p className="mt-1">{isMac ? "Ouvrir Terminal, coller cette ligne, taper le mot de passe du Mac :" : "Ouvrir PowerShell en administrateur, coller cette ligne, puis quitter et rouvrir QZ Tray :"}</p>
              <div className="mt-1 flex items-start gap-2">
                <code className="block flex-1 break-all rounded bg-slate-100 p-2 text-xs dark:bg-slate-800">{trustCmd}</code>
                <Btn
                  size="sm"
                  onClick={() => {
                    void navigator.clipboard?.writeText(trustCmd).then(() => setCopied(true));
                  }}
                >
                  {copied ? "Copié" : "Copier"}
                </Btn>
              </div>
            </details>
          </section>

          <section className={ready ? "" : "opacity-50"}>
            <div className="font-semibold">2. Étiquettes (colis, transporteur)</div>
            <div className="mt-2 flex gap-2">
              <select
                className={selectCls}
                value={label}
                disabled={!ready}
                onChange={(e) => {
                  setLabel(e.target.value);
                  setLabelPrinter(e.target.value || null);
                  setAuto(null);
                }}
              >
                <option value="">— aucune (fenêtre d&apos;impression) —</option>
                {options(label).map((p) => (
                  <option key={p} value={p}>
                    {p}
                  </option>
                ))}
              </select>
              <Btn size="sm" disabled={!ready || !label} onClick={() => void testPrint("LABEL")}>Test</Btn>
            </div>
            <label className="mt-2 flex items-center gap-2">
              <span className="shrink-0 text-slate-600 dark:text-slate-300">Taille du rouleau</span>
              <select
                className={selectCls}
                value={roll}
                onChange={(e) => {
                  setRoll(e.target.value);
                  const [w, h] = e.target.value.split("x").map(Number);
                  saveLabelRoll({ widthMm: w, heightMm: h });
                }}
              >
                {LABEL_ROLLS.map((r) => (
                  <option key={r.name} value={`${r.widthMm}x${r.heightMm}`}>
                    {r.name}
                  </option>
                ))}
              </select>
            </label>
          </section>

          <section className={ready ? "" : "opacity-50"}>
            <div className="font-semibold">3. A4 (bons de livraison, factures)</div>
            <div className="mt-2 flex gap-2">
              <select
                className={selectCls}
                value={a4}
                disabled={!ready}
                onChange={(e) => {
                  setA4(e.target.value);
                  saveA4Printer(e.target.value);
                  setAuto(null);
                }}
              >
                <option value="">— aucune (fenêtre d&apos;impression) —</option>
                {options(a4).map((p) => (
                  <option key={p} value={p}>
                    {p}
                  </option>
                ))}
              </select>
              <Btn size="sm" disabled={!ready || !a4} onClick={() => void testPrint("A4")}>Test</Btn>
            </div>
          </section>

          {auto ? <p className="rounded-md bg-emerald-50 p-2 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300">{auto}</p> : null}
          {test ? <p className="font-semibold">{test}</p> : null}
          <button type="button" className="text-xs text-slate-500 underline" onClick={() => setWizard(true)}>
            Réglages avancés de l&apos;imprimante d&apos;étiquettes
          </button>
        </div>
      </Modal>
      <PrintStationWizard open={open && wizard} onClose={() => setWizard(false)} onSaved={() => setWizard(false)} />
    </>
  );
}

// ───────────────────────────── Pourquoi ─────────────────────────────

/** Why the last scan made nothing leave, and every order the barcode names (open, shipped, cancelled). */
export function ExplainCard({ explanation, scan, onClose }: { explanation: Explanation; scan: ScanResult | null; onClose: () => void }) {
  const orders = scan?.gtin?.orders ?? [];
  return (
    <Card title={explanation.title} className="mb-4 border-2 border-amber-400" actions={<Btn size="sm" onClick={onClose}>OK</Btn>}>
      {explanation.lines.length ? (
        <ul className="list-disc space-y-1 pl-5 text-sm text-slate-700 dark:text-slate-200">
          {explanation.lines.map((l) => (
            <li key={l}>{l}</li>
          ))}
        </ul>
      ) : null}
      {orders.length > 1 || (orders.length && !explanation.lines.length) ? (
        <table className="mt-3 w-full text-xs">
          <tbody>
            {orders.slice(0, 12).map((o) => {
              const st = orderState(o);
              return (
                <tr key={`${o.channel}-${o.lineId}`} className="border-t border-slate-100 dark:border-slate-800">
                  <td className="py-1 pr-2 font-medium">{orderRef(o)}</td>
                  <td className="py-1 pr-2 tabular-nums text-slate-500">{day(o.orderDate)}</td>
                  <td className="py-1 pr-2 text-slate-500">{[o.recipient?.name, o.recipient?.city].filter(Boolean).join(", ")}</td>
                  <td className={cx("py-1 text-right font-semibold", st.tone === "ok" ? "text-emerald-700" : st.tone === "warn" ? "text-amber-700" : "text-slate-400")}>{st.text}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      ) : null}
    </Card>
  );
}

/** The pairs of one order at the table: the ones already in the parcel and the other open ones, with where each is. */
export type OrderPairsRequest = {
  orderLabel: string;
  parcelKey: string;
  inParcel: PackEntry[];
  siblings: Sibling[];
};

/** A pair of the order the person may tick: in the building and not a shelf pair (those leave on their own label). */
export const tickable = (s: Sibling): boolean => s.state === "ARRIVED" || s.state === "SAME_PARCEL";

/**
 * An order with several open pairs: one checkbox per pair, each says where it is (here, on its way with its date, not
 * bought). The ticked pairs leave in ONE parcel with one label; « Attendre » keeps the parcel open for the others.
 */
export function OrderPairsDialog({
  request,
  onDone,
  onScan,
  said,
  busy,
  express,
  onExpress,
}: {
  request: OrderPairsRequest | null;
  onDone: (keys: string[] | null) => void;
  /** Swiss Post A-Post for this parcel (Shopify, Switzerland): null when the order cannot take it. */
  express?: boolean | null;
  onExpress?: (on: boolean) => void;
  /** A code scanned while the window is open. Never refused: codes scanned in a row are treated one after the other. */
  onScan?: (code: string) => void;
  /** The pair of the last scan joined the parcel (green), or the reason it did not. */
  said: { ok: boolean; text: string } | null;
  /** A scan is being looked up. */
  busy: boolean;
}) {
  const [on, setOn] = useState<Set<string>>(new Set());
  const [code, setCode] = useState("");
  const input = useRef<HTMLInputElement | null>(null);
  const openFor = useRef<string | null>(null);
  // Opened for an order: every pair already here is ticked. Updated by a scan: the ticks stay, minus the pairs scanned in.
  useEffect(() => {
    if (!request) {
      openFor.current = null;
      setCode("");
      return;
    }
    if (openFor.current !== request.orderLabel) {
      openFor.current = request.orderLabel;
      setOn(new Set(request.siblings.filter(tickable).map((s) => s.row.key)));
    } else setOn((prev) => new Set([...prev].filter((k) => request.siblings.some((s) => s.row.key === k))));
  }, [request]);
  // The scanner types wherever the focus is: a key typed while a checkbox or a button has it goes to the scan field.
  useEffect(() => {
    if (!request || !onScan) return;
    // A code being typed on the page when the window opens is finished there (it comes here by itself).
    let tries = 0;
    let t = 0;
    const take = () => {
      const at = document.activeElement as HTMLInputElement | null;
      if (at !== input.current && at?.tagName === "INPUT" && at.type === "text" && at.value && tries++ < 10) t = window.setTimeout(take, 50);
      else input.current?.focus({ preventScroll: true });
    };
    t = window.setTimeout(take, 50);
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey || e.key.length !== 1) return;
      const el = e.target as HTMLElement | null;
      if (el === input.current || (el?.tagName === "INPUT" && (el as HTMLInputElement).type === "text")) return;
      input.current?.focus({ preventScroll: true });
    };
    document.addEventListener("keydown", onKey, true);
    return () => {
      window.clearTimeout(t);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [request, onScan]);
  if (!request) return null;
  const count = request.inParcel.length + on.size;
  const submit = () => {
    const c = code.trim();
    setCode("");
    if (c) onScan?.(c);
  };
  return (
    <Modal
      open
      wide
      title={`Commande ${request.orderLabel} : quelles paires dans ce colis ?`}
      onClose={() => onDone(null)}
      footer={
        <div className="flex flex-wrap items-center justify-end gap-2">
          {express != null && onExpress ? (
            <label className="mr-auto inline-flex cursor-pointer items-center gap-2 text-sm font-medium text-amber-800 dark:text-amber-300" title="Étiquette La Poste en A-Post (PostPac Priority)">
              <input type="checkbox" className="h-5 w-5 accent-amber-500" checked={express} onChange={(e) => onExpress(e.target.checked)} />
              Express A-Post
            </label>
          ) : null}
          <Btn onClick={() => onDone(null)}>Attendre les autres paires</Btn>
          <Btn variant="primary" disabled={busy} onClick={() => onDone([...on].filter((k) => request.siblings.some((s) => s.row.key === k)))}>
            {count > 1 ? `Expédier ${count} paires ensemble` : "Expédier cette paire seule"}
          </Btn>
        </div>
      }
    >
      {onScan ? (
        <form
          className="mb-3"
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          <input
            ref={input}
            type="text"
            value={code}
            onChange={(e) => setCode(e.target.value)}
            autoComplete="off"
            placeholder="Scanner les autres paires de la commande"
            aria-label="Scanner une autre paire de la commande"
            className="h-12 w-full rounded-lg border-2 border-slate-300 px-3 font-mono text-lg focus:border-[#02C73A] focus:outline-none dark:border-slate-600 dark:bg-slate-900"
          />
          {busy ? <p className="mt-1 text-sm font-medium text-slate-500 dark:text-slate-400">Recherche…</p> : said ? <p className={cx("mt-1 text-sm font-medium", said.ok ? "text-emerald-700 dark:text-emerald-400" : "text-red-700 dark:text-red-400")}>{said.text}</p> : null}
        </form>
      ) : null}
      <ul className="space-y-2">
        {request.inParcel.map((e) => (
          <li key={e.key} className="flex items-center gap-3 rounded-md border border-emerald-400 bg-emerald-50/60 px-3 py-2 text-sm dark:bg-emerald-950/40">
            <input type="checkbox" checked disabled />
            <Article r={e.row} size={40} />
            {e.unitId ? <span className="ml-auto font-mono text-sm font-semibold">{shortRefOf(e.unitId)}</span> : null}
            <span className={cx(!e.unitId && "ml-auto", "text-xs font-semibold uppercase text-emerald-800 dark:text-emerald-300")}>scannée</span>
          </li>
        ))}
        {request.siblings.map((s) => {
          const can = tickable(s);
          return (
            <li key={s.row.key} className={cx("rounded-md border px-3 py-2 text-sm", s.here ? "border-amber-300 bg-amber-50/60 dark:bg-amber-950/30" : "border-slate-200 dark:border-slate-700")}>
              <label className={cx("flex items-center gap-3", can ? "cursor-pointer" : "opacity-80")}>
                <input
                  type="checkbox"
                  disabled={!can}
                  checked={on.has(s.row.key)}
                  onChange={(ev) =>
                    setOn((prev) => {
                      const next = new Set(prev);
                      if (ev.target.checked) next.add(s.row.key);
                      else next.delete(s.row.key);
                      return next;
                    })
                  }
                />
                <Article r={s.row} size={40} />
                {/* Identical boxes look the same: the big code of our label says which one is still missing. */}
                {isShelfPair(s.row) && !isBoxPiece(s.row) ? <span className="ml-auto font-mono text-sm font-semibold">{shortRefOf(s.row.pair!.unitId)}</span> : null}
              </label>
              <div className={cx("ml-7 mt-1 text-xs", s.here ? "font-medium text-amber-900 dark:text-amber-200" : "text-slate-600 dark:text-slate-400")}>{s.words}</div>
            </li>
          );
        })}
      </ul>
    </Modal>
  );
}

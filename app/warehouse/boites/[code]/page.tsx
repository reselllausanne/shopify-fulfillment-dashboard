"use client";

import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useState, type ReactNode } from "react";
import type { CaseDetail, CaseHistoryEntry } from "@/lib/warehouse/cases";
import type { PrintOutcome } from "@/lib/warehouse/printing";
import type { LocationSummary } from "@/lib/warehouse/types";
import type { ScanResolution } from "@/lib/warehouse/units";
import { isWhError, newOpKey, whGet, SCAN_TIMEOUT_MS } from "../../_lib/api";
import { useWarehouse } from "../../_lib/context";
import { LOCATION_KIND_LABELS, MOVEMENT_LABELS, OUT_REASON_LABELS, fmtDateTime, itemTitle, plural } from "../../_lib/format";
import { PendingGestureCard, useGesture } from "../../_lib/gesture";
import type { PendingGesture } from "../../_lib/hooks";
import { useLoad, useStockChanged } from "../../_lib/hooks";
import { CASE_EVENT_LABELS, CasePrintNote, QtyStepper, caseCodeOf, caseHref, caseLabelUrl, isArticleBarcode } from "../../_components/cases";
import { FeedbackBanner, ScanInput, useScanFlow } from "../../_components/scan";
import { OwnerChip } from "../../_components/units";
import { Btn, Card, Chip, EmptyState, ErrorNote, Field, Loading, Notice, Segmented, Thumb, inputCls } from "../../_components/ui";

type Mode = "add" | "remove" | "count" | "move" | "print" | "retire";
type OutReason = "SOLD" | "WITHDRAWN" | "RETURNED_TO_SUPPLIER" | "DISPOSED" | "OTHER";
type Answer = { case: { id: string; code: string; inBox: number; locationShortCode: string | null }; replayed?: boolean };
type Confirm = { path: string; body: Record<string, unknown>; label: string; opKey: string; flag: string; message: string; mode: Mode | "putback" };

const MAX_PIECES = 200;
const MOVE_KINDS = ["LEVEL", "STORAGE", "RECEIVING", "CART"];

const actorName = (e: Pick<CaseHistoryEntry, "operatorName" | "actorRole">) =>
  e.operatorName ?? (e.actorRole === "system" ? "Système" : e.actorRole === "admin" ? "Gestionnaire" : e.actorRole === "logistics" ? "Logistique" : "—");

function HistoryLine({ e }: { e: CaseHistoryEntry }) {
  const label = e.source === "CASE" ? (CASE_EVENT_LABELS[e.type] ?? e.type) : (MOVEMENT_LABELS[e.type] ?? e.type);
  const outReason = typeof e.details?.outReason === "string" ? OUT_REASON_LABELS[e.details.outReason] : null;
  // A box gesture other than a move happens at the box's place: no arrow, just where.
  const moved = (e.source === "PIECES" || e.type === "MOVE") && e.fromShortCode !== e.toShortCode && (e.fromShortCode || e.toShortCode);
  const at = !moved && e.source === "CASE" ? (e.toShortCode ?? e.fromShortCode) : null;
  return (
    <li className="grid gap-x-4 gap-y-1 px-4 py-3 sm:grid-cols-[170px_1fr]">
      <div>
        <div className="text-sm font-medium tabular-nums text-slate-900 dark:text-slate-100">{fmtDateTime(e.at)}</div>
        <div className="text-xs text-slate-500 dark:text-slate-400">{actorName(e)}</div>
      </div>
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2">
          <Chip tone={e.source === "CASE" ? "green" : "slate"}>{label}</Chip>
          {e.delta ? (
            <span className={e.delta > 0 ? "font-semibold tabular-nums text-[#0A7A2C] dark:text-emerald-400" : "font-semibold tabular-nums text-red-700 dark:text-red-400"}>
              {e.delta > 0 ? `+${e.delta}` : `−${Math.abs(e.delta)}`}
            </span>
          ) : null}
          {e.source === "PIECES" ? <span className="text-sm text-slate-600 dark:text-slate-300">{plural(e.pieces, "pièce", "pièces")}</span> : null}
          {e.quantityAfter !== null && e.source === "CASE" ? <span className="text-sm text-slate-600 dark:text-slate-300">{plural(e.quantityAfter, "pièce", "pièces")} dans la boîte</span> : null}
          {moved ? (
            <span className="font-mono text-sm text-slate-800 dark:text-slate-100">
              {e.fromShortCode ?? "—"} → {e.toShortCode ?? "—"}
            </span>
          ) : null}
          {at ? <span className="text-sm text-slate-500 dark:text-slate-400">sur <span className="font-mono">{at}</span></span> : null}
          {outReason ? <Chip>{outReason}</Chip> : null}
        </div>
        {e.reason ? <div className="mt-1 text-sm text-slate-700 dark:text-slate-200">Motif : {e.reason}</div> : null}
        {e.note ? <div className="mt-1 text-sm text-slate-500 dark:text-slate-400">Note : {e.note}</div> : null}
      </div>
    </li>
  );
}

export default function CasePage() {
  const { code: rawCode } = useParams<{ code: string }>();
  const code = decodeURIComponent(rawCode ?? "").toUpperCase();
  const router = useRouter();
  const { readOnly } = useWarehouse();
  const detail = useLoad<CaseDetail>(() => whGet<CaseDetail>(`cases/${encodeURIComponent(code)}`), [code]);
  useStockChanged(() => void detail.reload());

  const [mode, setMode] = useState<Mode | null>(null);
  const [qty, setQty] = useState(1);
  const [scanned, setScanned] = useState(0);
  const [outReason, setOutReason] = useState<OutReason>("SOLD");
  const [reason, setReason] = useState("");
  const [note, setNote] = useState("");
  const [dest, setDest] = useState<LocationSummary | null>(null);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [lastPrint, setLastPrint] = useState<PrintOutcome | null>(null);

  const d = detail.data;

  const open = (next: Mode | null, initial?: number) => {
    setMode(next);
    setScanned(0);
    setQty(initial ?? (next === "count" ? (d?.inBox ?? 0) : 1));
    setReason(next === "print" ? "Étiquette illisible ou perdue" : "");
    setNote("");
    setDest(null);
    setConfirm(null);
  };

  // ----- outcomes (also used when a lost answer is recovered) -----

  const applyResult = (m: Mode | "putback", r: any, notify: (tone: "ok" | "warn", message: string, detail?: ReactNode) => void, body?: Record<string, unknown>) => {
    const box = (r as Answer).case;
    const where = box?.locationShortCode ? ` (${box.locationShortCode})` : "";
    switch (m) {
      case "add":
        notify("ok", `+${r.added} dans ${box.code} · ${plural(box.inBox, "pièce", "pièces")} dans la boîte`, `Même étiquette, rien à imprimer${where}.`);
        break;
      case "remove":
        notify("ok", `−${r.removed} de ${box.code} · il en reste ${box.inBox}`, `Sortie : ${OUT_REASON_LABELS[String(body?.outReason ?? "")] ?? "enregistrée"}.`);
        break;
      case "count":
        if (r.counted === r.before) notify("ok", `Compte confirmé : ${plural(box.inBox, "pièce", "pièces")} dans ${box.code}`);
        else if (r.counted > r.before)
          notify("ok", `Compte : ${r.before} → ${r.counted} dans ${box.code}`, `${r.found ? `${plural(r.found, "pièce introuvable revenue", "pièces introuvables revenues")} · ` : ""}${plural(r.created, "pièce ajoutée", "pièces ajoutées")}.`);
        else
          notify("warn", `Compte : ${r.before} → ${r.counted} dans ${box.code}`, `${plural(r.missing, "pièce déclarée introuvable", "pièces déclarées introuvables")} · écart de comptage ouvert (Écarts).`);
        break;
      case "move":
        notify(
          r.overCapacity ? "warn" : "ok",
          r.result === "ALREADY_THERE" ? `${box.code} est déjà sur ${box.locationShortCode ?? "cette place"}.` : `${box.code} déplacée sur ${box.locationShortCode ?? "sa nouvelle place"}`,
          [r.overCapacity ? "Capacité du niveau dépassée : elle s'ajuste toute seule." : null, r.taskId ? "Elle attend d'être rangée (Rangement)." : null].filter(Boolean).join(" ") || undefined
        );
        break;
      case "print":
        setLastPrint(r.print);
        notify(r.print?.status === "QUEUED" ? "ok" : "warn", r.print?.status === "QUEUED" ? `Étiquette de ${box.code} envoyée` : `Étiquette de ${box.code} à imprimer en PDF`, <CasePrintNote print={r.print} code={box.code} />);
        break;
      case "retire":
        notify("ok", `${box.code} retirée du service.`, "Sa place est libérée. Son code reste connu (boîte retirée).");
        break;
      case "putback":
        notify("ok", `Pièce remise dans ${code}.`);
        break;
    }
    open(null);
    void detail.reload();
  };

  const flow = useScanFlow((scan) => handleScan(scan));
  const gesture = useGesture<any>(`warehouse.pending.case.${code}`, flow, (result, pending: PendingGesture) => {
    applyResult((pending.extra?.mode as Mode | "putback") ?? "add", result, flow.notify, pending.body as Record<string, unknown>);
  });

  /** Send a gesture; a refusal that asks for an explicit confirmation is shown, then resent with the SAME key. */
  const send = async (m: Mode | "putback", path: string, body: Record<string, unknown>, label: string, opKey?: string) => {
    const key = opKey ?? newOpKey(`cs${m.slice(0, 2)}`);
    try {
      const r = await gesture.send(path, body, label, { prefix: `cs${m.slice(0, 2)}`, opKey: key, extra: { mode: m } });
      setConfirm(null);
      if (r) applyResult(m, r, flow.notify, body);
    } catch (err) {
      // Level full (confirm flag from the server), or a level of another product family (forced on purpose).
      const flag = !isWhError(err) ? null : typeof err.details?.confirm === "string" ? (err.details.confirm as string) : err.code === "FAMILY_MISMATCH" && m === "move" ? "force" : null;
      if (flag && isWhError(err)) {
        setConfirm({ path, body, label, opKey: key, flag, message: err.message, mode: m });
        flow.notify("warn", err.message, "Confirmez ou annulez.");
        return;
      }
      throw err;
    }
  };

  // The key of a refused gesture is reused for its confirmed resend: nothing was recorded under it.
  const sendConfirmed = () =>
    flow.run(async () => {
      if (!confirm) return;
      const c = confirm;
      await send(c.mode, c.path, { ...c.body, [c.flag]: true }, c.label, c.opKey);
    });

  // ----- the gestures -----

  const reasonOr = (fallback: string) => reason.trim() || fallback;

  const submit = () =>
    flow.run(async () => {
      if (!d || !mode || readOnly || gesture.pending) return;
      const base = `cases/${encodeURIComponent(d.code)}`;
      switch (mode) {
        case "add":
          if (qty < 1) return flow.notify("error", "Au moins une pièce à ajouter.");
          return send("add", `${base}/add`, { quantity: qty, note: note.trim() || undefined }, `+${qty} dans ${d.code}`);
        case "remove":
          if (qty < 1) return flow.notify("error", "Au moins une pièce à retirer.");
          if (qty > d.free) return flow.notify("error", `Seulement ${d.free} pièce${d.free > 1 ? "s" : ""} libre${d.free > 1 ? "s" : ""} dans la boîte.`);
          return send("remove", `${base}/remove`, { quantity: qty, outReason, reason: reasonOr(OUT_REASON_LABELS[outReason]), note: note.trim() || undefined }, `−${qty} de ${d.code}`);
        case "count":
          if (qty < d.reserved) return flow.notify("error", `${d.reserved} pièce${d.reserved > 1 ? "s sont réservées" : " est réservée"} pour des commandes : le compte ne descend pas sous ${d.reserved}.`);
          return send("count", `${base}/count`, { counted: qty, reason: reason.trim() || undefined, note: note.trim() || undefined }, `Comptage de ${d.code} : ${qty}`);
        case "move":
          if (!dest) return flow.notify("error", "Scannez d'abord la nouvelle place.");
          return send("move", `${base}/move`, { toLocationId: dest.id, reason: reason.trim() || undefined }, `${d.code} vers ${dest.shortCode}`);
        case "print":
          if (reason.trim().length < 3) return flow.notify("error", "Motif requis pour une réimpression.");
          return send("print", `${base}/print`, { reason: reason.trim() }, `Étiquette de ${d.code}`);
        case "retire":
          if (d.inBox > 0) return flow.notify("error", `Encore ${plural(d.inBox, "pièce", "pièces")} dedans : la vider d'abord.`);
          if (reason.trim().length < 3) return flow.notify("error", "Motif requis pour retirer la boîte.");
          return send("retire", `${base}/retire`, { reason: reason.trim() }, `Retrait de ${d.code}`);
      }
    });

  const putBack = (unitId: string, shortRef: string) =>
    flow.run(async () => {
      if (!d?.locationId || readOnly || gesture.pending) return;
      await send("putback", `units/${unitId}/relocate`, { toLocationId: d.locationId, pieceOnly: true, reason: `Remise dans la boîte ${d.code}` }, `Pièce ${shortRef} remise dans ${d.code}`);
    });

  // ----- scans: a piece of the article counts one, a place is the destination, another box opens -----

  const onPiece = () => {
    if (!d) return;
    if (d.status !== "ACTIVE") return flow.notify("error", `${d.code} est retirée du service.`);
    if (mode !== "add" && mode !== "remove" && mode !== "count") {
      open("add", 1);
      setScanned(1);
      flow.notify("ok", "Ajout : 1 pièce scannée", "Scannez les suivantes, puis validez (Entrée). Pour retirer ou compter, choisissez l'action d'abord.");
      return;
    }
    const n = scanned === 0 ? 1 : qty + 1;
    if (n > (mode === "count" ? 5000 : MAX_PIECES)) return flow.notify("error", "Trop de pièces pour un seul geste.");
    setScanned(scanned + 1);
    setQty(n);
    flow.notify("ok", `${n} pièce${n > 1 ? "s" : ""} ${mode === "count" ? "comptée" : mode === "remove" ? "à retirer" : "à ajouter"}${n > 1 && mode === "count" ? "s" : ""}`);
  };

  async function handleScan(scan: string) {
    if (!d) return;
    if (gesture.pending) return flow.notify("warn", "Une action attend d'être vérifiée : utilisez « Vérifier » avant de scanner.");
    if (confirm) return flow.notify("warn", "Confirmez ou annulez d'abord l'action affichée.");
    if (isArticleBarcode(scan, d.gtins)) return onPiece();
    const res = await whGet<ScanResolution>("scan", { code: scan }, { timeoutMs: SCAN_TIMEOUT_MS });
    const boxCode = caseCodeOf(res);
    if (boxCode) {
      if (boxCode === d.code) {
        const fresh = await whGet<CaseDetail>(`cases/${encodeURIComponent(d.code)}`);
        detail.setData(fresh);
        return flow.notify("info", `${fresh.code} : ${plural(fresh.inBox, "pièce", "pièces")} dans la boîte`);
      }
      if (mode && (scanned > 0 || dest)) return flow.notify("warn", "Action en cours sur cette boîte : validez-la ou annulez-la avant d'en ouvrir une autre.");
      router.push(caseHref(boxCode));
      return;
    }
    switch (res.kind) {
      case "EMPTY":
        return;
      case "GTIN": {
        const r = res.resolution;
        if ((r.status === "ITEM" && r.item.id === d.itemId) || (r.status === "AMBIGUOUS_ITEMS" && r.items.some((i) => i.id === d.itemId))) return onPiece();
        return flow.notify("error", "Pas le même article que la boîte : pièce non comptée.", `Code lu : ${r.gtin}. Une boîte ne contient qu'un seul article.`);
      }
      case "LOCATION": {
        const loc = res.location;
        if (d.status !== "ACTIVE") return flow.notify("error", `${d.code} est retirée du service.`);
        if (loc.id === d.locationId) return flow.notify("info", `${d.code} est sur ${loc.shortCode}.`);
        if (!MOVE_KINDS.includes(loc.kind)) return flow.notify("error", `${loc.code} : une boîte se pose sur un niveau, en zone de stockage, en réception ou sur un chariot.`);
        if (mode !== "move") open("move");
        setDest(loc);
        return flow.notify("warn", `Déplacer ${d.code} sur ${loc.shortCode} ?`, "Validez (Entrée) ou annulez.");
      }
      case "UNIT":
        return flow.notify(
          "warn",
          `Paire ${res.unit.shortRef} : ce n'est pas une pièce de cette boîte.`,
          <Link className="underline" href={`/warehouse/stock/${res.unit.id}`}>
            Ouvrir la paire
          </Link>
        );
      default:
        return flow.notify("error", "hint" in res ? res.hint : "Code non reconnu.", `Code lu : ${scan}`);
    }
  }

  // ----- render -----

  if (!d) {
    return detail.loading ? (
      <Loading />
    ) : (
      <div className="space-y-3">
        <Link href="/warehouse/boites" className="text-sm text-slate-500 hover:underline">
          ← Boîtes
        </Link>
        <ErrorNote error={detail.error} onRetry={() => void detail.reload()} />
      </div>
    );
  }

  const active = d.status === "ACTIVE";
  const placed = active && Boolean(d.locationId);
  const busy = flow.busy || Boolean(gesture.pending);
  const diff = mode === "count" ? qty - d.inBox : 0;
  const prompt = gesture.pending
    ? "Vérifiez l'action en attente"
    : mode === "move"
      ? dest
        ? `Déplacer sur ${dest.shortCode} : validez`
        : "Scannez la nouvelle place"
      : mode === "add" || mode === "remove" || mode === "count"
        ? "Scannez chaque pièce, ou tapez le nombre"
        : "Scannez une pièce pour l'ajouter, ou choisissez";

  const action = (m: Mode, label: string, opts: { show?: boolean; variant?: "primary" | "secondary" | "danger" } = {}) =>
    opts.show === false ? null : (
      <Btn key={m} size="lg" variant={mode === m ? "primary" : (opts.variant ?? "secondary")} disabled={readOnly || busy} onClick={() => open(mode === m ? null : m)}>
        {label}
      </Btn>
    );

  return (
    <div className="space-y-4">
      <Link href="/warehouse/boites" className="text-sm text-slate-500 hover:underline dark:text-slate-400">
        ← Boîtes
      </Link>

      <div className="rounded-lg border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
        <div className="flex flex-col gap-4 md:flex-row md:items-center">
          <Thumb src={d.itemImageUrl} size={120} alt={d.itemName} />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-mono text-lg font-bold text-[#0A7A2C] dark:text-emerald-400">{d.code}</span>
              {active ? d.inBox === 0 ? <Chip tone="amber">Vide</Chip> : null : <Chip>Retirée du service</Chip>}
              <OwnerChip ownerKind={d.ownerKind} ownerName={d.ownerName} />
            </div>
            <h1 className="mt-1 text-2xl font-semibold leading-tight text-slate-900 dark:text-slate-100">{itemTitle(d.itemBrand, d.itemName)}</h1>
            <div className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-slate-600 dark:text-slate-300">
              {d.itemSizeLabel ? <span className="text-lg font-semibold text-slate-900 dark:text-slate-100">Taille {d.itemSizeLabel}</span> : null}
              {d.itemStyleCode ? <span className="font-mono">{d.itemStyleCode}</span> : null}
              {d.gtins.length ? <span className="font-mono text-xs">GTIN {d.gtins.join(" · ")}</span> : null}
            </div>
          </div>
          <div className="flex shrink-0 gap-6 text-left md:text-right">
            <div>
              <div className="text-xs text-slate-500 dark:text-slate-400">Dans la boîte</div>
              <div className="text-6xl font-bold leading-none tabular-nums text-slate-900 dark:text-slate-100" data-testid="case-in-box">
                {d.inBox}
              </div>
              <div className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                {d.reserved ? `dont ${d.reserved} réservée${d.reserved > 1 ? "s" : ""}` : "aucune réservée"}
                {d.elsewhere ? ` · ${d.elsewhere} ailleurs` : ""}
              </div>
            </div>
            <div>
              <div className="text-xs text-slate-500 dark:text-slate-400">Place</div>
              <div className="font-mono text-4xl font-bold leading-none tracking-tight text-slate-900 dark:text-slate-100">{d.locationShortCode ?? "—"}</div>
              <div className="mt-1 font-mono text-xs text-slate-500 dark:text-slate-400">
                {d.locationCode ?? (active ? "Sans place" : "Retirée")}
                {d.locationKind ? ` · ${LOCATION_KIND_LABELS[d.locationKind] ?? d.locationKind}` : ""}
              </div>
            </div>
          </div>
        </div>
      </div>

      <ErrorNote error={detail.error} onRetry={() => void detail.reload()} />
      {d.putaway ? (
        <Notice tone="amber">
          La boîte attend d'être rangée
          {d.putaway.proposedShortCode ? (
            <>
              {" "}
              : place proposée <span className="font-mono font-semibold">{d.putaway.proposedShortCode}</span>
            </>
          ) : null}
          .{" "}
          <Link href="/warehouse/putaway" className="font-semibold underline">
            Ouvrir le rangement
          </Link>
        </Notice>
      ) : null}
      {active && !d.locationId ? <Notice tone="amber">Cette boîte n'a pas de place : scannez la place où elle est posée pour l'y enregistrer.</Notice> : null}

      {active ? (
        <div className="space-y-3 rounded-lg border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
          <ScanInput prompt={prompt} busy={flow.busy} disabled={readOnly} onScan={flow.submit} onEmptyEnter={() => (confirm ? void sendConfirmed() : mode ? void submit() : undefined)} onEscape={() => (!busy ? open(null) : undefined)} />
          <FeedbackBanner feedback={flow.feedback} />
          <PendingGestureCard gesture={gesture} />

          <div className="flex flex-wrap gap-2">
            {action("add", "Ajouter", { show: placed })}
            {action("remove", "Retirer", { show: placed && d.inBox > 0 })}
            {action("count", "Compter", { show: placed })}
            {action("move", d.locationId ? "Déplacer" : "Poser sur une place")}
            {action("print", "Réimprimer l'étiquette")}
            <a
              href={caseLabelUrl(d.code)}
              target="_blank"
              rel="noreferrer"
              className="inline-flex min-h-[52px] items-center rounded-lg border border-slate-300 bg-white px-5 text-base font-semibold text-slate-800 hover:bg-slate-50 dark:border-slate-600 dark:bg-slate-900 dark:text-slate-100 dark:hover:bg-slate-800"
            >
              PDF de l'étiquette
            </a>
            {action("retire", "Retirer du service", { show: d.inBox === 0, variant: "danger" })}
          </div>

          {confirm ? (
            <div className="rounded-lg border-2 border-amber-400 bg-[#FEF9E9] p-3 dark:bg-amber-950/50">
              <div className="text-base font-semibold text-slate-900 dark:text-amber-100">{confirm.message}</div>
              <div className="mt-2 flex flex-wrap gap-2">
                <Btn variant="warn" size="lg" busy={flow.busy} onClick={() => void sendConfirmed()}>
                  Confirmer quand même
                </Btn>
                <Btn size="lg" disabled={flow.busy} onClick={() => setConfirm(null)}>
                  Annuler
                </Btn>
              </div>
            </div>
          ) : null}

          {mode === "add" || mode === "remove" || mode === "count" ? (
            <div className="rounded-lg border-2 border-amber-400 p-4">
              <div className="text-lg font-semibold text-slate-900 dark:text-slate-100">
                {mode === "add" ? "Combien de pièces mettez-vous dans la boîte ?" : mode === "remove" ? "Combien de pièces sortez-vous de la boîte ?" : "Combien de pièces comptez-vous dans la boîte ?"}
              </div>
              <div className="mt-3 flex flex-wrap items-center gap-4">
                <QtyStepper value={qty} onChange={setQty} min={mode === "count" ? 0 : 1} max={mode === "count" ? 5000 : mode === "remove" ? Math.max(1, d.free) : MAX_PIECES} label="Nombre de pièces" testId="case-qty" />
                <div className="text-sm text-slate-600 dark:text-slate-300">
                  {scanned > 0 ? <div className="font-semibold">{plural(scanned, "pièce scannée", "pièces scannées")}</div> : <div>Ou scannez le code-barres de chaque pièce : chaque scan compte une pièce.</div>}
                  {mode === "remove" ? <div>{plural(d.free, "pièce libre", "pièces libres")}{d.reserved ? ` · ${d.reserved} réservée${d.reserved > 1 ? "s" : ""} pour des commandes (elles sortent par le prélèvement)` : ""}</div> : null}
                  {mode === "count" ? (
                    <div className={diff < 0 ? "font-semibold text-red-700 dark:text-red-400" : diff > 0 ? "font-semibold text-[#0A7A2C] dark:text-emerald-400" : ""}>
                      {diff === 0
                        ? `Comme enregistré (${d.inBox}) : le compte est confirmé.`
                        : diff > 0
                          ? `+${diff} : ${d.missing ? "les pièces introuvables de cette boîte reviennent d'abord, puis " : ""}nouvelles pièces créées.`
                          : `−${-diff} : ${plural(-diff, "pièce déclarée introuvable", "pièces déclarées introuvables")}, un écart de comptage s'ouvre.`}
                    </div>
                  ) : null}
                </div>
              </div>
              {mode === "remove" ? (
                <div className="mt-4 space-y-3">
                  <div>
                    <div className="mb-1 text-xs font-medium text-slate-600 dark:text-slate-300">Pourquoi elles sortent</div>
                    <Segmented<OutReason>
                      size="lg"
                      value={outReason}
                      onChange={setOutReason}
                      options={(["SOLD", ...(d.ownerKind === "PARTNER" ? ["WITHDRAWN"] : []), "RETURNED_TO_SUPPLIER", "DISPOSED", "OTHER"] as OutReason[]).map((v) => ({ value: v, label: OUT_REASON_LABELS[v] }))}
                    />
                  </div>
                  <Field label="Précision (facultatif)" hint={`Sans précision, le motif noté est « ${OUT_REASON_LABELS[outReason]} ».`}>
                    <input value={reason} onChange={(e) => setReason(e.target.value)} className={inputCls} placeholder="ex. vendue en boutique" maxLength={500} />
                  </Field>
                </div>
              ) : null}
              {mode === "count" && diff !== 0 ? (
                <Field label="Motif (facultatif)" className="mt-4">
                  <input value={reason} onChange={(e) => setReason(e.target.value)} className={inputCls} placeholder="ex. inventaire du mois" maxLength={500} />
                </Field>
              ) : null}
              {mode === "add" ? (
                <Field label="Note (facultatif)" className="mt-4">
                  <input value={note} onChange={(e) => setNote(e.target.value)} className={inputCls} placeholder="ex. réassort fournisseur" maxLength={500} />
                </Field>
              ) : null}
              <div className="mt-4 flex flex-wrap gap-2">
                <Btn
                  variant="primary"
                  size="xl"
                  busy={flow.busy}
                  disabled={readOnly || Boolean(gesture.pending) || Boolean(confirm) || (mode === "remove" && qty > d.free) || (mode === "count" && qty < d.reserved)}
                  onClick={() => void submit()}
                >
                  {mode === "add" ? `Ajouter ${plural(qty, "pièce", "pièces")}` : mode === "remove" ? `Retirer ${plural(qty, "pièce", "pièces")}` : `Valider le compte : ${qty}`}
                </Btn>
                <Btn size="xl" disabled={flow.busy} onClick={() => open(null)}>
                  Annuler
                </Btn>
              </div>
            </div>
          ) : null}

          {mode === "move" ? (
            <div className="rounded-lg border-2 border-amber-400 p-4">
              <div className="text-lg font-semibold text-slate-900 dark:text-slate-100">
                {dest ? (
                  <>
                    Nouvelle place : <span className="font-mono">{dest.shortCode}</span>{" "}
                    <span className="text-sm font-normal text-slate-500">
                      {dest.code} · {LOCATION_KIND_LABELS[dest.kind] ?? dest.kind}
                    </span>
                  </>
                ) : (
                  "Scannez l'étiquette de la nouvelle place (niveau, zone de stockage, réception ou chariot)."
                )}
              </div>
              <p className="mt-1 text-sm text-slate-600 dark:text-slate-300">Toutes les pièces de la boîte suivent. La boîte prend une place sur son nouveau niveau et libère l'ancienne.</p>
              <Field label="Motif (facultatif)" className="mt-3">
                <input value={reason} onChange={(e) => setReason(e.target.value)} className={inputCls} placeholder="ex. rapprochée de la zone de préparation" maxLength={500} />
              </Field>
              <div className="mt-4 flex flex-wrap gap-2">
                <Btn variant="primary" size="xl" busy={flow.busy} disabled={!dest || readOnly || Boolean(gesture.pending) || Boolean(confirm)} onClick={() => void submit()}>
                  {dest ? `Déplacer sur ${dest.shortCode}` : "Déplacer"}
                </Btn>
                <Btn size="xl" disabled={flow.busy} onClick={() => open(null)}>
                  Annuler
                </Btn>
              </div>
            </div>
          ) : null}

          {mode === "print" || mode === "retire" ? (
            <div className={mode === "retire" ? "rounded-lg border-2 border-red-300 p-4 dark:border-red-900" : "rounded-lg border-2 border-amber-400 p-4"}>
              <div className="text-lg font-semibold text-slate-900 dark:text-slate-100">
                {mode === "print" ? "Le même code est réimprimé : l'ancienne étiquette reste valable." : "La boîte est vide : elle quitte le service et libère sa place."}
              </div>
              <Field label="Motif" className="mt-3">
                <input value={reason} onChange={(e) => setReason(e.target.value)} className={inputCls} placeholder={mode === "print" ? "ex. étiquette abîmée" : "ex. article arrêté"} maxLength={500} />
              </Field>
              <div className="mt-4 flex flex-wrap gap-2">
                <Btn variant={mode === "retire" ? "danger" : "primary"} size="xl" busy={flow.busy} disabled={readOnly || Boolean(gesture.pending) || reason.trim().length < 3} onClick={() => void submit()}>
                  {mode === "print" ? "Réimprimer l'étiquette" : "Retirer la boîte du service"}
                </Btn>
                <Btn size="xl" disabled={flow.busy} onClick={() => open(null)}>
                  Annuler
                </Btn>
              </div>
            </div>
          ) : null}

          {lastPrint && !mode ? <CasePrintNote print={lastPrint} code={d.code} className="text-sm" /> : null}
        </div>
      ) : (
        <Notice>Boîte retirée du service{d.retiredAt ? ` le ${fmtDateTime(d.retiredAt)}` : ""}. Son code reste connu ; elle ne reçoit plus de pièces.</Notice>
      )}

      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="Pièces de la boîte ailleurs" subtitle="Sorties de la boîte sans être sorties du stock : chariot, table d'emballage, posées ailleurs.">
          {d.piecesElsewhere.length === 0 ? (
            <p className="text-sm text-slate-500 dark:text-slate-400">Toutes les pièces en stock sont dans la boîte.</p>
          ) : (
            <ul className="divide-y divide-slate-100 dark:divide-slate-800">
              {d.piecesElsewhere.map((p) => (
                <li key={p.unitId} className="flex flex-wrap items-center gap-3 py-2">
                  <Link href={`/warehouse/stock/${p.unitId}`} className="font-mono text-sm font-medium text-[#0A7A2C] underline dark:text-emerald-400">
                    {p.shortRef}
                  </Link>
                  <span className="font-mono text-sm text-slate-800 dark:text-slate-100">{p.locationShortCode ?? p.locationCode ?? "Sans place"}</span>
                  {p.locationKind ? <span className="text-xs text-slate-500">{LOCATION_KIND_LABELS[p.locationKind] ?? p.locationKind}</span> : null}
                  {p.allocated ? <Chip tone="amber">Réservée pour une commande</Chip> : null}
                  {placed && !p.allocated ? (
                    <Btn size="sm" className="ml-auto" disabled={readOnly || busy} onClick={() => void putBack(p.unitId, p.shortRef)}>
                      Remettre dans la boîte
                    </Btn>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </Card>
        <Card title="Bilan">
          <dl className="grid grid-cols-[minmax(110px,auto)_1fr] gap-x-4 gap-y-2 text-sm">
            <dt className="text-slate-500 dark:text-slate-400">Libres</dt>
            <dd className="tabular-nums">{d.free}</dd>
            <dt className="text-slate-500 dark:text-slate-400">Réservées</dt>
            <dd className="tabular-nums">{d.reserved}</dd>
            <dt className="text-slate-500 dark:text-slate-400">Introuvables</dt>
            <dd className="tabular-nums">{d.missing}</dd>
            <dt className="text-slate-500 dark:text-slate-400">Sorties du stock</dt>
            <dd className="tabular-nums">{d.out}</dd>
            <dt className="text-slate-500 dark:text-slate-400">Créée le</dt>
            <dd>{fmtDateTime(d.createdAt)}</dd>
          </dl>
          {d.inBox > 0 ? (
            <p className="mt-3 text-sm">
              <Link href={`/warehouse/stock?search=${encodeURIComponent(d.code)}&tab=present`} className="text-[#0A7A2C] underline dark:text-emerald-400">
                Voir les pièces dans le stock
              </Link>
            </p>
          ) : null}
        </Card>
      </div>

      <Card title="Historique de la boîte" subtitle="Ses gestes, et ce que les autres gestes ont fait de ses pièces (ventes, introuvables…)" flush>
        {d.history.length === 0 ? (
          <EmptyState title="Aucun geste" />
        ) : (
          <ol className="divide-y divide-slate-100 dark:divide-slate-800">
            {d.history.map((e, i) => (
              <HistoryLine key={`${e.at}-${e.type}-${i}`} e={e} />
            ))}
          </ol>
        )}
      </Card>
    </div>
  );
}

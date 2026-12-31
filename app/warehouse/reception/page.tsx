"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import type { DeskGrade, DeskReceiveResult, ReceivedToday } from "@/lib/warehouse/receptionDesk";
import { SHARED_BOX_CODE_WORDS, isSharedBoxCode } from "@/lib/sharedBoxCodes";
import { surplusWords, type SurplusLookup } from "@/lib/warehouse/surplus";
import type { BoxCondition } from "@/lib/warehouse/types";
import type { ScanResolution } from "@/lib/warehouse/units";
import { classifyScan } from "@/lib/warehouse/codes";
import { errorMessage, isWhError, newOpKey, whGesture, whGet, whPost, SCAN_TIMEOUT_MS } from "../_lib/api";
import { useWarehouse } from "../_lib/context";
import { fmtTime, itemTitle, ownerLabel, ownerTone } from "../_lib/format";
import { useLoad } from "../_lib/hooks";
import { runScanEngine, surplusVerdict } from "../_lib/surplus";
import { IdentifyPanel, NO_IDENT, identFromGtin, identLabel, materializeItem, type Ident } from "../_components/box";
import { PairRef } from "../_components/sales";
import { FeedbackBanner, ScanInput, cleanScan, useScanFlow } from "../_components/scan";
import { SurplusCard, type SurplusTrue } from "../_components/SurplusCard";
import { Btn, Card, Chip, EmptyState, ErrorNote, Field, Loading, Notice, PageHeader, Segmented, Thumb, inputCls } from "../_components/ui";
import { ItemHero, unitLabelUrl } from "../_components/units";
import { isGtinCode } from "../emballage/desk";
import { fileMatchesModel } from "../returns/match";

/**
 * The reception desk: one scan field for every pair that comes in without leaving for a sale.
 *   - our own pair label → already in stock, where it is;
 *   - a StockX parcel / order number → open order: « à emballer », no order left: the surplus card (to stock in one click);
 *   - a box barcode → an open order (→ Emballage), a return the customer announced (→ Retours), a pair whose orders are all
 *     served (straight into the stock, label printed, nothing to click), or a NEW pair: owner, grade, box, label, place.
 * The pairs received today are listed below with their label and their place.
 */

type Partner = { id: string; key: string; name: string; active: boolean; agreementId: string | null };
type CustomerReturn = { id: string; orderName: string; productTitle: string | null; lineItems: { title: string | null; variantTitle: string | null; gtin?: string | null; sku?: string | null }[]; localStatus: string; intake?: { expected: number; done: number; skipped: boolean } | null; platform?: string };
const AWAITED = new Set(["pending_receipt", "failed"]);

type Mode =
  | { kind: "idle" }
  | { kind: "surplus"; code: string; verdict: SurplusTrue; seq: number }
  | { kind: "order"; orderRef: string | null; words: string; code: string }
  | { kind: "return"; files: CustomerReturn[]; label: string; code: string }
  | { kind: "new"; gtin: string; ident: Ident; seq: number };

const GRADE_WORDS: Record<DeskGrade, string> = { A: "A · neuve, boîte bonne", B: "B · neuve, boîte abîmée ou absente", C: "C · portée ou abîmée" };

/** Customer return files the desk still waits for (announced, failed, or checked and not yet taken in). */
async function awaitedReturns(): Promise<CustomerReturn[]> {
  const res = await fetch("/api/ops/returns?scope=warehouse", { cache: "no-store" });
  const d = await res.json().catch(() => null);
  if (!d?.ok || !Array.isArray(d.rows)) return [];
  return (d.rows as CustomerReturn[]).filter((r) => AWAITED.has(r.localStatus) || (r.intake && !r.intake.skipped && r.intake.done < r.intake.expected));
}
async function returnsByCode(code: string): Promise<CustomerReturn[]> {
  try {
    const res = await fetch(`/api/ops/returns?scan=${encodeURIComponent(code)}`, { cache: "no-store" });
    const d = await res.json();
    return d?.ok && Array.isArray(d.rows) ? (d.rows as CustomerReturn[]).filter((r) => AWAITED.has(r.localStatus)) : [];
  } catch {
    return [];
  }
}
const returnProduct = (r: CustomerReturn) => r.lineItems[0]?.title ?? r.productTitle ?? "Article";

/** One pair into the stock: batch of the day, label on this station's printer, rack place reserved. */
async function enterPair(ident: Ident, input: { opKey: string; siteId: string; owner: string; grade: DeskGrade; box: BoxCondition; note: string | null }): Promise<DeskReceiveResult> {
  const item = await materializeItem(ident);
  return whGesture<DeskReceiveResult>("reception/receive", {
    opKey: input.opKey,
    siteId: input.siteId,
    itemId: item.id,
    ownerKind: input.owner === "OWN" ? "OWN" : "PARTNER",
    ownerPartnerId: input.owner === "OWN" ? null : input.owner,
    grade: input.grade,
    boxCondition: input.box,
    note: input.note,
  });
}

/**
 * The order that waits for this model and size, by every barcode known of it: the code read on the box may be another one
 * (unknown to the orders), and a pair found by its name was never asked to the order book at all. An order book that does
 * not answer is an error, never « nobody waits ».
 */
async function orderWaiting(ident: Ident): Promise<{ orderRef: string; gtin: string; pairs: number } | null> {
  if (ident.step !== "ready") return null;
  const gtins = [...new Set([ident.gtin, ident.item?.gtin, ident.candidate?.gtin].map((g) => String(g ?? "").trim()).filter(Boolean))];
  for (const gtin of gtins) {
    const { hits } = await whGet<SurplusLookup>("shipping/surplus", { code: gtin });
    const open = hits.filter((h) => h.open && !h.packed);
    // The oldest order first: the lookup gives the most recent one first.
    if (open.length) return { orderRef: open[open.length - 1].orderRef, gtin, pairs: open.length };
  }
  return null;
}
const packUrl = (code: string) => `/warehouse/emballage?code=${encodeURIComponent(code)}`;

/** The « new pair » form: owner, grade, box, note, one button. The variant is already identified (or being identified). */
function NewPairForm({ gtin, ident, onIdent, onDone, onCancel, run }: { gtin: string; ident: Ident; onIdent: (i: Ident) => void; onDone: (r: DeskReceiveResult, words: string) => void; onCancel: () => void; run: (fn: () => Promise<void>) => Promise<boolean> }) {
  const { siteId, readOnly } = useWarehouse();
  const partners = useLoad<Partner[]>(() => whGet<Partner[]>("partners"), []);
  const [owner, setOwner] = useState<string>("OWN");
  const [grade, setGrade] = useState<DeskGrade>("A");
  const [box, setBox] = useState<BoxCondition>("GOOD");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // One key per pair at the desk: a lost answer is retried with the same key, never two pairs.
  const [opKey] = useState(() => newOpKey("desk"));
  // Every active depositor, with or without a signed deposit agreement (NER, XNT, Malo… hold pairs without one; the
  // server takes a partner pair without agreement too). Our own pseudo-partner « resell_lausanne » is « Mes paires ».
  const waiting = useLoad(() => orderWaiting(ident), [ident], { enabled: ident.step === "ready" });
  const depositors = (partners.data ?? []).filter((p) => p.active && !/^resell[_ ]?lausanne$/i.test(p.name ?? ""));

  const save = async () => {
    if (ident.step !== "ready" || !siteId) return;
    setBusy(true);
    setError(null);
    // Under the scan lock: the next box read meanwhile waits its turn. Its card used to be wiped by this answer coming
    // back late, and « annuler » then pointed at the wrong pair.
    const started = await run(async () => {
      try {
        onDone(await enterPair(ident, { opKey, siteId, owner, grade, box, note: note.trim() || null }), identLabel(ident));
      } catch (err) {
        setError(errorMessage(err));
      }
    });
    if (!started) setError("Une autre boîte est en cours d'enregistrement : réessayez dans un instant.");
    setBusy(false);
  };

  const view = ident.step === "ready" ? ident.item ?? (ident.candidate ? { ...ident.candidate, status: "ACTIVE" } : null) : null;
  return (
    <div className="space-y-3">
      <IdentifyPanel ident={ident} onPick={onIdent} onCancel={onCancel} busy={busy} />
      {ident.step === "ready" && view ? (
        <div className="rounded-xl border-2 border-[#02C73A] bg-white p-4 dark:bg-slate-900">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div className="text-lg font-bold text-slate-900 dark:text-slate-100">{waiting.data ? "Une commande attend cette paire." : "Paire neuve : personne ne l'attend, elle entre en stock."}</div>
            <Btn size="sm" onClick={onCancel}>
              Annuler
            </Btn>
          </div>
          <ItemHero item={view} gtin={gtin || (ident.step === "ready" ? ident.gtin : null)} />
          {ident.warning ? <Notice tone="amber" className="mt-3">{ident.warning}</Notice> : null}
          {waiting.data ? (
            <div className="mt-3 flex flex-wrap items-center justify-between gap-3 rounded-lg border-2 border-blue-400 bg-blue-50 p-3 text-blue-950 dark:bg-blue-950 dark:text-blue-100">
              <span className="text-base font-bold">
                Commande {waiting.data.orderRef} : {waiting.data.pairs > 1 ? `${waiting.data.pairs} paires encore à servir` : "une paire encore à servir"}. À emballer, pas à ranger.
              </span>
              <Link href={packUrl(waiting.data.gtin)} className="inline-flex min-h-[44px] items-center rounded-lg bg-blue-600 px-4 text-sm font-semibold text-white hover:bg-blue-700">
                Emballer cette paire
              </Link>
            </div>
          ) : waiting.error ? (
            <Notice tone="amber" className="mt-3">Les commandes n&apos;ont pas pu être lues : vérifier sur Emballage qu&apos;aucune n&apos;attend cette paire.</Notice>
          ) : null}
          <div className="mt-4 grid gap-4 sm:grid-cols-2">
            <Field label="À qui est la paire ?">
              <select value={owner} onChange={(e) => setOwner(e.target.value)} className={inputCls}>
                <option value="OWN">Mes paires (Resell Lausanne)</option>
                {depositors.map((p) => (
                  <option key={p.id} value={p.id}>
                    Déposant : {p.name} ({p.key})
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Note (facultatif)">
              <input value={note} onChange={(e) => setNote(e.target.value)} className={inputCls} placeholder="ex. petite trace sur la semelle" />
            </Field>
            <div>
              <div className="mb-1 text-xs font-medium text-slate-600 dark:text-slate-300">État</div>
              <Segmented<DeskGrade> size="lg" value={grade} onChange={setGrade} options={(["A", "B", "C"] as DeskGrade[]).map((g) => ({ value: g, label: GRADE_WORDS[g] }))} />
            </div>
            <div>
              <div className="mb-1 text-xs font-medium text-slate-600 dark:text-slate-300">Boîte</div>
              <Segmented<BoxCondition>
                size="lg"
                value={box}
                onChange={setBox}
                options={[
                  { value: "GOOD", label: "Bonne" },
                  { value: "DAMAGED", label: "Abîmée" },
                  { value: "MISSING", label: "Sans boîte" },
                ]}
              />
            </div>
          </div>
          {grade !== "A" || box !== "GOOD" ? (
            <p className="mt-3 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800 dark:bg-amber-950/40 dark:text-amber-200">Pas neuve ou boîte pas parfaite : la paire est mise de côté (pas de rangement, pas de vente) jusqu&apos;à validation.</p>
          ) : null}
          <div className="mt-4 flex flex-wrap items-center gap-3">
            <Btn variant={waiting.data ? "secondary" : "primary"} size="xl" className="min-w-[260px]" busy={busy} disabled={readOnly || !siteId || waiting.loading} onClick={() => void save()}>
              {waiting.data ? "La mettre quand même en stock" : "Enregistrer la paire et imprimer l'étiquette"}
            </Btn>
            {partners.error ? <span className="text-sm text-amber-700">Liste des déposants indisponible : seules « Mes paires » sont proposées.</span> : null}
          </div>
          {error ? <Notice tone="red" className="mt-3">{error}</Notice> : null}
        </div>
      ) : null}
    </div>
  );
}

export default function ReceptionPage() {
  const wh = useWarehouse();
  const [mode, setModeState] = useState<Mode>({ kind: "idle" });
  // Read by the scans waiting in line: a card opened by the scan before must be answered first.
  const modeRef = useRef<Mode>(mode);
  const setMode = (next: Mode) => {
    modeRef.current = next;
    setModeState(next);
  };
  const seq = useRef(0);
  const today = useLoad<{ items: ReceivedToday[] }>(() => whGet("reception/today", { siteId: wh.siteId }), [wh.siteId], { enabled: Boolean(wh.siteId), intervalMs: 60_000 });
  const [lastDone, setLastDone] = useState<{ r: DeskReceiveResult; words: string; nth?: number } | null>(null);
  /** Boxes whose entry got no answer (connection lost): barcode → the key of that entry, kept for the next read. */
  const unanswered = useRef(new Map<string, string>());
  /** What became of the last label: sent to the printer is not yet paper. */
  const [labelFate, setLabelFate] = useState<"sent" | "printed" | "stuck" | "failed" | null>(null);
  /** Pairs entered here per variant since the page was opened: each scan of a box is one pair, and the screen counts them. */
  const entered = useRef(new Map<string, number>());

  const treat = async (code: string) => {
    const mode = modeRef.current;
    // The surplus card waits for the box barcode: this scan names the pair, nothing else happens.
    if (mode.kind === "surplus" && mode.verdict.needsBarcode && isGtinCode(code)) {
      const gtin = code.replace(/\D/g, "");
      setMode({ ...mode, verdict: { ...mode.verdict, needsBarcode: false, identity: { ...mode.verdict.identity, gtin } } });
      flow.notify("ok", "Code-barres pris : vérifier la paire, puis « Mettre en stock ».");
      return;
    }
    setLastDone(null);
    if (classifyScan(code).kind === "UNIT_LABEL") {
      const res = await whGet<ScanResolution>("scan", { code }, { timeoutMs: SCAN_TIMEOUT_MS });
      if (res.kind !== "UNIT") return flow.notify("warn", "Étiquette inconnue dans le stock.");
      const u = res.unit;
      setMode({ kind: "idle" });
      if (u.presence === "PRESENT") flow.notify("info", "Déjà en stock.", `${itemTitle(u.itemBrand, u.itemName)}${u.itemSizeLabel ? ` · ${u.itemSizeLabel}` : ""} · ${u.currentLocationCode ? `emplacement ${u.currentLocationCode}` : "sans emplacement"}`);
      else
        flow.notify(
          "warn",
          u.presence === "OUT" ? "Cette paire est sortie du stock." : "Cette paire n'est pas comptée présente.",
          <span>
            {itemTitle(u.itemBrand, u.itemName)}
            {u.itemSizeLabel ? ` · ${u.itemSizeLabel}` : ""}. Un retour client se fait sur{" "}
            <Link className="underline" href="/warehouse/returns">
              Retours
            </Link>
            , sinon ouvrir{" "}
            <Link className="underline" href={`/warehouse/stock/${u.id}`}>
              sa fiche
            </Link>
            .
          </span>
        );
      return;
    }
    if (isSharedBoxCode(code)) return flow.notify("warn", SHARED_BOX_CODE_WORDS.title, SHARED_BOX_CODE_WORDS.detail);
    if (isGtinCode(code)) {
      const gtin = code.replace(/\D/g, "");
      // The search failing (timeout, source down) is said, never shown as « unknown ».
      let lookupFailed = false;
      const [res, scan, awaited] = await Promise.all([
        whGet<ScanResolution>("scan", { code: gtin }, { timeoutMs: SCAN_TIMEOUT_MS }).catch(() => {
          lookupFailed = true;
          return null;
        }),
        runScanEngine(gtin),
        awaitedReturns(),
      ]);
      const verdict = await surplusVerdict(gtin, scan);
      if (!verdict.surplus && verdict.why === "OPEN_ORDER") {
        setMode({ kind: "order", orderRef: verdict.orderRef, words: `La commande ${verdict.orderRef ?? ""} attend cette paire : à emballer, pas à ranger.`, code: gtin });
        flow.notify("warn", `Commande ${verdict.orderRef ?? ""} ouverte pour ce code-barres.`, "Elle part : la donner à l'emballage.");
        return;
      }
      // A return the customer announced for this model and size: the returns desk handles it (control, refund).
      const g = res?.kind === "GTIN" ? res.resolution : null;
      const model = g?.status === "ITEM" ? g.item : g?.status === "CANDIDATES" ? g.candidates[0] : null;
      const label = model ? `${itemTitle(model.brand ?? null, model.name ?? null)}${model.sizeLabel ? ` · ${model.sizeLabel}` : ""}` : `code ${gtin}`;
      const files = model ? awaited.filter((r) => fileMatchesModel(r, { brand: model.brand ?? null, name: model.name ?? "", sizeLabel: model.sizeLabel ?? null, sizeEu: "sizeEu" in model ? model.sizeEu : null, gtin, styleCode: model.styleCode ?? null })) : [];
      if (files.length) {
        setMode({ kind: "return", files, label, code: gtin });
        flow.notify("info", `${label} : retour client annoncé (${files.map((f) => f.orderName).join(", ")}).`, "Le contrôler sur la page Retours.");
        return;
      }
      const ident: Ident = g ? identFromGtin(g) : { step: "unknown", gtin, checksumValid: true, liveLookup: lookupFailed ? "ERROR" : undefined };
      if (verdict.surplus && verdict.evidence !== "NONE") {
        // Its orders are all served or cancelled: ours, new, in stock at once. No question, no click: the label comes out.
        // Not when every pair ordered is still in an open carton: that box may be one of them, read again.
        // Nor when no source gave its size: that is asked on the form, never while the scanner keeps reading.
        const sized = ident.step === "ready" && Boolean(ident.item || ident.candidate?.sizeLabel || ident.candidate?.sizeEu || ident.candidate?.sizeUs);
        if (verdict.reason !== "ALL_PACKED" && ident.step === "ready" && sized && !ident.warning && wh.siteId && !wh.readOnly) {
          const waits = await orderWaiting(ident);
          if (waits) {
            setMode({ kind: "order", orderRef: waits.orderRef, words: `La commande ${waits.orderRef} attend cette paire : à emballer, pas à ranger.`, code: waits.gtin });
            flow.notify("warn", `Commande ${waits.orderRef} ouverte pour cette paire.`, "Elle part : la donner à l'emballage.");
            return;
          }
          // One key per box read. An answer lost on the way keeps it: the same box read again is the same entry (the
          // server gives back the pair it recorded), never a second pair.
          const opKey = unanswered.current.get(gtin) ?? newOpKey("desk");
          unanswered.current.set(gtin, opKey);
          try {
            const r = await enterPair(ident, { opKey, siteId: wh.siteId, owner: "OWN", grade: "A", box: "GOOD", note: verdict.orderRef ? `En trop : commande ${verdict.orderRef} déjà servie ou annulée` : "Achat sans commande" });
            unanswered.current.delete(gtin);
            setMode({ kind: "idle" });
            told(r, label);
          } catch (err) {
            if (!(isWhError(err) && err.fateUnknown)) {
              unanswered.current.delete(gtin);
              throw err;
            }
            flow.notify("error", "Connexion perdue : rescanner cette boîte.", label);
          }
          return;
        }
        setMode({ kind: "surplus", code: gtin, verdict, seq: ++seq.current });
        flow.notify("warn", surplusWords(verdict).title, surplusWords(verdict).detail);
        return;
      }
      // Nothing waits for it: a new pair.
      setMode({ kind: "new", gtin, ident, seq: ++seq.current });
      if (lookupFailed) flow.notify("error", `Code ${gtin} : la recherche n'a pas abouti.`, "Rescannez dans un instant, ou cherchez le modèle ci-dessous.");
      else flow.notify("info", ident.step === "ready" ? `${label} : paire neuve, dire à qui elle est et son état.` : `Code ${gtin} : cherché partout, introuvable. Identifier la paire.`);
      return;
    }
    // A parcel number or a StockX order number.
    const scan = await runScanEngine(code);
    const verdict = await surplusVerdict(code, scan);
    if (!verdict.surplus && verdict.why === "OPEN_ORDER") {
      setMode({ kind: "order", orderRef: verdict.orderRef, words: `Colis StockX pour la commande ${verdict.orderRef ?? ""} : à emballer, pas à ranger.`, code });
      flow.notify("warn", `Colis pour la commande ${verdict.orderRef ?? ""}.`, "Il part : le donner à l'emballage.");
      return;
    }
    if (verdict.surplus) {
      setMode({ kind: "surplus", code, verdict, seq: ++seq.current });
      flow.notify("warn", surplusWords(verdict).title, verdict.needsBarcode ? "Scanne le code-barres de la boîte." : surplusWords(verdict).detail);
      return;
    }
    const files = await returnsByCode(code);
    if (files.length) {
      setMode({ kind: "return", files, label: `colis ${code}`, code });
      flow.notify("info", `Colis retour de la commande ${files[0].orderName} : ${returnProduct(files[0])}.`, "Le contrôler sur la page Retours.");
      return;
    }
    // Typed text (a model, a reference such as HV8291-100): not a parcel, a search. It starts right away, everywhere.
    if (/[a-z]/i.test(code) && code.trim().length >= 3 && classifyScan(code).kind === "UNKNOWN") {
      setMode({ kind: "new", gtin: "", ident: { step: "unknown", gtin: null, checksumValid: true, query: code.trim() }, seq: ++seq.current });
      flow.notify("info", `Recherche de « ${code.trim()} » : catalogue, nos achats et commandes, Google.`, "Ni colis ni commande à ce nom. Choisissez la variante, puis scannez le code-barres de la boîte si elle en a un.");
      return;
    }
    setMode({ kind: "idle" });
    flow.notify("warn", "Code inconnu : ni colis attendu, ni commande, ni paire.", "Scanner le code-barres de la boîte pour rentrer la paire, ou vérifier le numéro.");
  };
  const treatRef = useRef(treat);
  treatRef.current = treat;
  const flow = useScanFlow((code) => treatRef.current(code));

  /** A pair is in: the label is out and the place is said, in one line. */
  const told = (r: DeskReceiveResult, words: string) => {
    const nth = (entered.current.get(r.unit.itemId) ?? 0) + 1;
    entered.current.set(r.unit.itemId, nth);
    setLastDone({ r, words, nth });
    const where = `${words}${nth > 1 ? ` · ${nth}e paire` : ""} · ${doneWords(r)}`;
    if (r.print.status === "QUEUED") flow.notify("ok", "En stock, étiquette envoyée.", where);
    else flow.notify("warn", "Paire en stock, étiquette pas imprimée.", `${r.print.message} ${where}`);
    void today.reload();
  };

  // The label of the last pair is followed until the printer took it: « envoyée » alone hid a printer that was off,
  // and the pair went to the shelf without its label.
  const lastUnitId = lastDone?.r.unit.id ?? null;
  const lastJobId = lastDone?.r.print.status === "QUEUED" ? lastDone.r.print.jobId : null;
  const lastRef = lastDone?.r.unit.shortRef.toUpperCase() ?? "";
  useEffect(() => {
    if (!lastUnitId || !lastJobId) return setLabelFate(null);
    setLabelFate("sent");
    let over = false;
    const look = async (last: boolean) => {
      if (over) return;
      const jobs = await whGet<{ id: string; status: string }[]>("print-jobs", { objectId: lastUnitId, limit: 5 }, { silent: true }).catch(() => null);
      const status = jobs?.find((j) => j.id === lastJobId)?.status;
      if (over || !status) return;
      if (status === "SENT" || status === "CONFIRMED") {
        over = true;
        return setLabelFate("printed");
      }
      const failed = status === "FAILED" || status === "UNCERTAIN" || status === "CANCELLED";
      if (!failed && !last) return;
      over = true;
      setLabelFate(failed ? "failed" : "stuck");
      flow.notify("warn", `Étiquette de la paire ${lastRef} pas sortie.`, failed ? "L'imprimante a refusé : ouvrir le PDF." : "L'imprimante ne répond pas : ouvrir le PDF.");
    };
    const timers = [3000, 8000, 20000].map((ms, i, all) => window.setTimeout(() => void look(i === all.length - 1), ms));
    return () => {
      over = true;
      timers.forEach((t) => window.clearTimeout(t));
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lastUnitId, lastJobId]);

  /** The last pair was a second read of the same box, or not ours: out of the stock again. */
  const undo = async () => {
    const last = lastDone;
    if (!last) return;
    await flow.run(async () => {
      await whPost(`units/${last.r.unit.id}/void-scan`, { opKey: newOpKey("void"), reason: "Entrée annulée à la réception" });
      entered.current.set(last.r.unit.itemId, Math.max(0, (entered.current.get(last.r.unit.itemId) ?? 1) - 1));
      setLastDone(null);
      flow.notify("ok", `Paire ${last.r.unit.shortRef.toUpperCase()} retirée du stock.`, "Jeter son étiquette.");
      void today.reload();
    });
  };

  const lastScan = useRef<{ code: string; at: number } | null>(null);
  /** Every scan is taken, also while the pair before is being saved: it waits its turn. */
  const onScan = (raw: string) => {
    const code = cleanScan(raw);
    if (!code) return;
    const now = Date.now();
    if (lastScan.current?.code === code && now - lastScan.current.at < 500) return;
    lastScan.current = { code, at: now };
    const before = modeRef.current;
    flow.enqueue(async () => {
      // The scan before opened a question meanwhile: answered first, or its pair would be forgotten.
      if (modeRef.current !== before && modeRef.current.kind !== "idle") return flow.notify("warn", "Boîte suivante pas prise.", "Terminer d'abord celle-ci, puis rescanner l'autre.");
      await treatRef.current(code);
    });
  };

  // Opened from another screen with a barcode to identify (?code=).
  useEffect(() => {
    const code = new URLSearchParams(window.location.search).get("code");
    if (code) onScan(code);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const doneWords = (r: DeskReceiveResult) =>
    r.place ? `Ranger en ${r.place.shortCode || r.place.code}` : r.noRoom ? `Plus de place pour « ${r.noRoom.familyLabel} » : créer un rack (Emplacements).` : r.taskId ? "Posée en réception, à ranger." : "Mise de côté (quarantaine).";

  return (
    <>
      <PageHeader title="Réception" subtitle="Tout ce qui entre : colis StockX en trop, retours, paires neuves (les nôtres ou celles d'un déposant). Un seul scan, l'écran dit quoi faire." />
      <div className="mb-4 space-y-3">
        <ScanInput prompt="Scanner le colis, la paire ou le code-barres de la boîte" hint="Numéro de colis StockX / UPS / DHL, étiquette d'une paire, ou code-barres de la boîte." busy={flow.busy} queued={flow.waiting} disabled={wh.readOnly} onScan={onScan} />
        <FeedbackBanner feedback={flow.feedback} />

        {mode.kind === "surplus" ? <SurplusCard key={`${mode.code}-${mode.seq}`} code={mode.code} verdict={mode.verdict} onClose={() => setMode({ kind: "idle" })} onDone={() => void today.reload()} run={flow.run} /> : null}

        {mode.kind === "order" ? (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border-2 border-blue-400 bg-blue-50 p-4 text-blue-950 dark:bg-blue-950 dark:text-blue-100">
            <div className="text-lg font-bold">{mode.words}</div>
            <span className="flex gap-2">
              <Link href={packUrl(mode.code)} className="inline-flex min-h-[44px] items-center rounded-lg bg-blue-600 px-4 text-sm font-semibold text-white hover:bg-blue-700">
                Emballer cette paire
              </Link>
              <Btn onClick={() => setMode({ kind: "idle" })}>Fermer</Btn>
            </span>
          </div>
        ) : null}

        {mode.kind === "return" ? (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border-2 border-blue-400 bg-blue-50 p-4 text-blue-950 dark:bg-blue-950 dark:text-blue-100">
            <div>
              <div className="text-lg font-bold">Retour client : {mode.label}</div>
              <div className="text-sm">
                {mode.files.map((f) => `commande ${f.orderName} · ${returnProduct(f)}`).join(" — ")}. Le contrôle et le remboursement se font sur la page Retours.
              </div>
            </div>
            <span className="flex gap-2">
              <Link href={`/warehouse/returns?code=${encodeURIComponent(mode.code)}`} className="inline-flex min-h-[44px] items-center rounded-lg bg-blue-600 px-4 text-sm font-semibold text-white hover:bg-blue-700">
                Ouvrir Retours
              </Link>
              <Btn onClick={() => setMode({ kind: "idle" })}>Fermer</Btn>
            </span>
          </div>
        ) : null}

        {mode.kind === "new" ? (
          <NewPairForm
            key={`${mode.gtin}-${mode.seq}`}
            gtin={mode.gtin}
            ident={mode.ident}
            onIdent={(ident) => setMode({ ...mode, ident })}
            onCancel={() => setMode({ kind: "idle" })}
            run={flow.run}
            onDone={(r, words) => {
              setMode({ kind: "idle" });
              told(r, words);
            }}
          />
        ) : null}

        {lastDone ? (
          <div className="flex flex-wrap items-center gap-3 rounded-xl border-2 border-[#02C73A] bg-white p-4 dark:bg-slate-900">
            <Thumb src={lastDone.r.unit.itemImageUrl} size={56} />
            <div className="min-w-0 flex-1">
              <div className="font-semibold text-slate-900 dark:text-slate-100">
                {lastDone.words}
                {lastDone.nth && lastDone.nth > 1 ? ` · ${lastDone.nth}e paire` : ""}
              </div>
              <div className="text-sm text-slate-600 dark:text-slate-300">
                Paire <span className="font-mono font-semibold">{lastDone.r.unit.shortRef.toUpperCase()}</span> · lot {lastDone.r.batch.reference} · <b className={lastDone.r.place ? "text-green-700 dark:text-green-400" : ""}>{doneWords(lastDone.r)}</b>
              </div>
            </div>
            {lastDone.r.print.status === "QUEUED" && (labelFate === "sent" || labelFate === "printed") ? (
              <Chip tone={labelFate === "printed" ? "green" : "amber"}>{labelFate === "printed" ? "Étiquette imprimée" : "Étiquette envoyée"}</Chip>
            ) : (
              <a className="text-sm font-semibold underline" target="_blank" rel="noreferrer" href={unitLabelUrl(lastDone.r.unit.id)}>
                Ouvrir l&apos;étiquette (PDF)
              </a>
            )}
            <Btn size="sm" disabled={flow.busy || wh.readOnly} onClick={() => void undo()}>
              Scannée deux fois : annuler
            </Btn>
          </div>
        ) : null}
        {mode.kind === "idle" ? (
          <div className="flex flex-wrap items-center gap-3 text-sm text-slate-600 dark:text-slate-300">
            <span>Boîte sans code-barres lisible ?</span>
            <Btn size="sm" disabled={wh.readOnly} onClick={() => setMode({ kind: "new", gtin: "", ident: { step: "unknown", gtin: null, checksumValid: true }, seq: ++seq.current })}>
              Paire neuve sans code-barres
            </Btn>
          </div>
        ) : null}
      </div>

      <Card title={`Aujourd'hui${today.data ? ` (${today.data.items.length})` : ""}`} subtitle="Paires entrées par ce poste : colis en trop, retours, paires neuves. Étiquette et place prévue." flush>
        {today.loading && !today.data ? (
          <Loading />
        ) : today.error ? (
          <ErrorNote error={today.error} onRetry={() => void today.reload()} className="m-3" />
        ) : !today.data?.items.length ? (
          <EmptyState title="Rien de reçu aujourd'hui">Les paires rentrées ici apparaîtront avec leur étiquette et leur place.</EmptyState>
        ) : (
          <ul>
            {today.data.items.map((u) => (
              <li key={u.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-slate-100 px-4 py-3 last:border-0 dark:border-slate-800">
                <Thumb src={u.itemImageUrl} size={44} />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm font-medium text-slate-900 dark:text-slate-100">
                    {itemTitle(u.itemBrand, u.itemName)}
                    {u.itemSizeLabel ? ` · ${u.itemSizeLabel}` : ""}
                  </div>
                  <div className="text-xs text-slate-500">
                    {fmtTime(new Date(u.receivedAt))} · {ORIGIN_WORDS[u.originType] ?? u.originType}
                  </div>
                </div>
                <Chip tone={ownerTone(u.ownerKind)}>{ownerLabel(u.ownerKind, u.ownerName)}</Chip>
                {u.qcState === "QUARANTINE" ? <Chip tone="amber">Mise de côté</Chip> : null}
                <PairRef unitId={u.id} shortRef={u.shortRef} location={u.currentLocationCode} />
                {u.place ? <b className="text-sm text-green-700 dark:text-green-400">Ranger en {u.place.shortCode || u.place.code}</b> : null}
              </li>
            ))}
          </ul>
        )}
      </Card>
    </>
  );
}

const ORIGIN_WORDS: Record<string, string> = { RECOVERED: "colis en trop", CONSIGNMENT: "dépôt", OWN_STOCK: "paire neuve", CUSTOMER_RETURN: "retour client" };

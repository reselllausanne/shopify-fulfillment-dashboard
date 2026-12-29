"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import type { DeskGrade, DeskReceiveResult, ReceivedToday } from "@/lib/warehouse/receptionDesk";
import { SHARED_BOX_CODE_WORDS, isSharedBoxCode } from "@/lib/sharedBoxCodes";
import { surplusWords } from "@/lib/warehouse/surplus";
import type { BoxCondition } from "@/lib/warehouse/types";
import type { ScanResolution } from "@/lib/warehouse/units";
import { classifyScan } from "@/lib/warehouse/codes";
import { errorMessage, newOpKey, whGesture, whGet, SCAN_TIMEOUT_MS } from "../_lib/api";
import { useWarehouse } from "../_lib/context";
import { fmtTime, itemTitle, ownerLabel, ownerTone } from "../_lib/format";
import { useLoad } from "../_lib/hooks";
import { runScanEngine, surplusVerdict } from "../_lib/surplus";
import { IdentifyPanel, NO_IDENT, identFromGtin, identLabel, materializeItem, type Ident } from "../_components/box";
import { PairRef } from "../_components/sales";
import { FeedbackBanner, ScanInput, useScanFlow } from "../_components/scan";
import { SurplusCard, type SurplusTrue } from "../_components/SurplusCard";
import { Btn, Card, Chip, EmptyState, ErrorNote, Field, Loading, Notice, PageHeader, Segmented, Thumb, inputCls } from "../_components/ui";
import { ItemHero, unitLabelUrl } from "../_components/units";
import { isGtinCode } from "../emballage/desk";
import { fileMatchesModel } from "../returns/match";

/**
 * The reception desk: one scan field for every pair that comes in without leaving for a sale.
 *   - our own pair label → already in stock, where it is;
 *   - a StockX parcel / order number → open order: « à emballer », no order left: the surplus card (to stock in one click);
 *   - a box barcode → a return the customer announced (→ Retours), a surplus (card), or a NEW pair: owner, grade, box, label, place.
 * The pairs received today are listed below with their label and their place.
 */

type Partner = { id: string; key: string; name: string; active: boolean; agreementId: string | null };
type CustomerReturn = { id: string; orderName: string; productTitle: string | null; lineItems: { title: string | null; variantTitle: string | null }[]; localStatus: string; intake?: { expected: number; done: number; skipped: boolean } | null; platform?: string };
const AWAITED = new Set(["pending_receipt", "failed"]);

type Mode =
  | { kind: "idle" }
  | { kind: "surplus"; code: string; verdict: SurplusTrue; seq: number }
  | { kind: "order"; orderRef: string | null; words: string }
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

/** The « new pair » form: owner, grade, box, note, one button. The variant is already identified (or being identified). */
function NewPairForm({ gtin, ident, onIdent, onDone, onCancel }: { gtin: string; ident: Ident; onIdent: (i: Ident) => void; onDone: (r: DeskReceiveResult, words: string) => void; onCancel: () => void }) {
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
  const depositors = (partners.data ?? []).filter((p) => p.active && !/^resell[_ ]?lausanne$/i.test(p.name ?? ""));

  const save = async () => {
    if (ident.step !== "ready" || !siteId) return;
    setBusy(true);
    setError(null);
    try {
      const item = await materializeItem(ident);
      const r = await whGesture<DeskReceiveResult>("reception/receive", {
        opKey,
        siteId,
        itemId: item.id,
        ownerKind: owner === "OWN" ? "OWN" : "PARTNER",
        ownerPartnerId: owner === "OWN" ? null : owner,
        grade,
        boxCondition: box,
        note: note.trim() || null,
      });
      onDone(r, identLabel(ident));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const view = ident.step === "ready" ? ident.item ?? (ident.candidate ? { ...ident.candidate, status: "ACTIVE" } : null) : null;
  return (
    <div className="space-y-3">
      <IdentifyPanel ident={ident} onPick={onIdent} onCancel={onCancel} busy={busy} />
      {ident.step === "ready" && view ? (
        <div className="rounded-xl border-2 border-[#02C73A] bg-white p-4 dark:bg-slate-900">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div className="text-lg font-bold text-slate-900 dark:text-slate-100">Paire neuve : personne ne l&apos;attend, elle entre en stock.</div>
            <Btn size="sm" onClick={onCancel}>
              Annuler
            </Btn>
          </div>
          <ItemHero item={view} gtin={gtin || (ident.step === "ready" ? ident.gtin : null)} />
          {ident.warning ? <Notice tone="amber" className="mt-3">{ident.warning}</Notice> : null}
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
            <Btn variant="primary" size="xl" className="min-w-[260px]" busy={busy} disabled={readOnly || !siteId} onClick={() => void save()}>
              Enregistrer la paire et imprimer l&apos;étiquette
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
  const [mode, setMode] = useState<Mode>({ kind: "idle" });
  const seq = useRef(0);
  const today = useLoad<{ items: ReceivedToday[] }>(() => whGet("reception/today", { siteId: wh.siteId }), [wh.siteId], { enabled: Boolean(wh.siteId), intervalMs: 60_000 });
  const [lastDone, setLastDone] = useState<{ r: DeskReceiveResult; words: string } | null>(null);

  const flow = useScanFlow(async (code) => {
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
        setMode({ kind: "order", orderRef: verdict.orderRef, words: `La commande ${verdict.orderRef ?? ""} attend cette paire : à emballer, pas à ranger.` });
        flow.notify("warn", `Commande ${verdict.orderRef ?? ""} ouverte pour ce code-barres.`, "Elle part : la donner à l'emballage.");
        return;
      }
      // A return the customer announced for this model and size: the returns desk handles it (control, refund).
      const g = res?.kind === "GTIN" ? res.resolution : null;
      const model = g?.status === "ITEM" ? g.item : g?.status === "CANDIDATES" ? g.candidates[0] : null;
      const label = model ? `${itemTitle(model.brand ?? null, model.name ?? null)}${model.sizeLabel ? ` · ${model.sizeLabel}` : ""}` : `code ${gtin}`;
      const files = model ? awaited.filter((r) => fileMatchesModel(r, { brand: model.brand ?? null, name: model.name ?? "", sizeLabel: model.sizeLabel ?? null, sizeEu: "sizeEu" in model ? model.sizeEu : null })) : [];
      if (files.length) {
        setMode({ kind: "return", files, label, code: gtin });
        flow.notify("info", `${label} : retour client annoncé (${files.map((f) => f.orderName).join(", ")}).`, "Le contrôler sur la page Retours.");
        return;
      }
      if (verdict.surplus && verdict.evidence !== "NONE") {
        setMode({ kind: "surplus", code: gtin, verdict, seq: ++seq.current });
        flow.notify("warn", surplusWords(verdict).title, surplusWords(verdict).detail);
        return;
      }
      // Nothing waits for it: a new pair.
      const ident: Ident = g ? identFromGtin(g) : { step: "unknown", gtin, checksumValid: true, liveLookup: lookupFailed ? "ERROR" : undefined };
      setMode({ kind: "new", gtin, ident, seq: ++seq.current });
      if (lookupFailed) flow.notify("error", `Code ${gtin} : la recherche n'a pas abouti.`, "Rescannez dans un instant, ou cherchez le modèle ci-dessous.");
      else flow.notify("info", ident.step === "ready" ? `${label} : paire neuve, dire à qui elle est et son état.` : `Code ${gtin} : cherché partout, introuvable. Identifier la paire.`);
      return;
    }
    // A parcel number or a StockX order number.
    const scan = await runScanEngine(code);
    const verdict = await surplusVerdict(code, scan);
    if (!verdict.surplus && verdict.why === "OPEN_ORDER") {
      setMode({ kind: "order", orderRef: verdict.orderRef, words: `Colis StockX pour la commande ${verdict.orderRef ?? ""} : à emballer, pas à ranger.` });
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
  });

  // Opened from another screen with a barcode to identify (?code=).
  useEffect(() => {
    const code = new URLSearchParams(window.location.search).get("code");
    if (code) flow.submit(code);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const doneWords = (r: DeskReceiveResult) =>
    r.place ? `Ranger en ${r.place.shortCode || r.place.code}` : r.noRoom ? `Plus de place pour « ${r.noRoom.familyLabel} » : créer un rack (Emplacements).` : r.taskId ? "Posée en réception, à ranger." : "Mise de côté (quarantaine).";

  return (
    <>
      <PageHeader title="Réception" subtitle="Tout ce qui entre : colis StockX en trop, retours, paires neuves (les nôtres ou celles d'un déposant). Un seul scan, l'écran dit quoi faire." />
      <div className="mb-4 space-y-3">
        <ScanInput prompt="Scanner le colis, la paire ou le code-barres de la boîte" hint="Numéro de colis StockX / UPS / DHL, étiquette d'une paire, ou code-barres de la boîte." busy={flow.busy} disabled={wh.readOnly} onScan={flow.submit} />
        <FeedbackBanner feedback={flow.feedback} />

        {mode.kind === "surplus" ? <SurplusCard key={`${mode.code}-${mode.seq}`} code={mode.code} verdict={mode.verdict} onClose={() => setMode({ kind: "idle" })} onDone={() => void today.reload()} /> : null}

        {mode.kind === "order" ? (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border-2 border-blue-400 bg-blue-50 p-4 text-blue-950 dark:bg-blue-950 dark:text-blue-100">
            <div className="text-lg font-bold">{mode.words}</div>
            <span className="flex gap-2">
              <Link href="/warehouse/emballage" className="inline-flex min-h-[44px] items-center rounded-lg bg-blue-600 px-4 text-sm font-semibold text-white hover:bg-blue-700">
                Ouvrir Emballage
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
            onDone={(r, words) => {
              setMode({ kind: "idle" });
              setLastDone({ r, words });
              flow.notify("ok", `${words} : paire ${r.unit.shortRef.toUpperCase()} enregistrée.`, doneWords(r));
              void today.reload();
            }}
          />
        ) : null}

        {lastDone ? (
          <div className="flex flex-wrap items-center gap-3 rounded-xl border-2 border-[#02C73A] bg-white p-4 dark:bg-slate-900">
            <Thumb src={lastDone.r.unit.itemImageUrl} size={56} />
            <div className="min-w-0 flex-1">
              <div className="font-semibold text-slate-900 dark:text-slate-100">{lastDone.words}</div>
              <div className="text-sm text-slate-600 dark:text-slate-300">
                Paire <span className="font-mono font-semibold">{lastDone.r.unit.shortRef.toUpperCase()}</span> · lot {lastDone.r.batch.reference} · <b className={lastDone.r.place ? "text-green-700 dark:text-green-400" : ""}>{doneWords(lastDone.r)}</b>
              </div>
            </div>
            {lastDone.r.print.status === "QUEUED" ? (
              <Chip tone="green">Étiquette imprimée</Chip>
            ) : (
              <a className="text-sm font-semibold underline" target="_blank" rel="noreferrer" href={unitLabelUrl(lastDone.r.unit.id)}>
                Ouvrir l&apos;étiquette (PDF)
              </a>
            )}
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

"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import type { CreateCaseResult } from "@/lib/warehouse/cases";
import type { LocationSummary, UnitCondition } from "@/lib/warehouse/types";
import type { ScanResolution } from "@/lib/warehouse/units";
import { isWhError, newOpKey, whGet, SCAN_TIMEOUT_MS } from "../../_lib/api";
import { useWarehouse } from "../../_lib/context";
import { LOCATION_KIND_LABELS, plural } from "../../_lib/format";
import { PendingGestureCard, useGesture } from "../../_lib/gesture";
import { useLoad, type PendingGesture } from "../../_lib/hooks";
import type { WarehousePartnerRow } from "../../_lib/partners";
import { IdentifyPanel, MAX_BOX_PIECES, NO_IDENT, identFromGtin, identLabel, materializeItem, type Ident } from "../../_components/box";
import { CasePrintNote, QtyStepper, caseCodeOf, caseHref, isArticleBarcode } from "../../_components/cases";
import { FeedbackBanner, ScanInput, useScanFlow } from "../../_components/scan";
import { ItemHero } from "../../_components/units";
import { Btn, Card, Field, Notice, PageHeader, Segmented, Toggle, inputCls } from "../../_components/ui";

type Owner = "OWN" | "PARTNER";
type CreateBody = {
  siteId: string;
  itemId: string;
  locationId: string;
  quantity: number;
  ownerKind: Owner;
  ownerPartnerId?: string;
  condition: UnitCondition;
  print: boolean;
  note?: string;
  acceptManualFull?: boolean;
};
type Done = { code: string; inBox: number; locationShortCode: string | null; print: CreateCaseResult["print"]; overCapacity: boolean; taskId: string | null; title: string };

/** Where a box may stand: a rack level, a storage zone, the reception desk or a cart (it is then put away as one). */
const BOX_PLACES = ["LEVEL", "STORAGE", "RECEIVING", "CART"];

export default function NewBoxPage() {
  const router = useRouter();
  const { siteId, readOnly } = useWarehouse();
  const [ident, setIdent] = useState<Ident>(NO_IDENT);
  const identRef = useRef(ident);
  identRef.current = ident;
  const [loc, setLoc] = useState<LocationSummary | null>(null);
  const [qty, setQty] = useState(1);
  const [scanned, setScanned] = useState(0);
  const [owner, setOwner] = useState<Owner>("OWN");
  const [partnerId, setPartnerId] = useState("");
  const [condition, setCondition] = useState<UnitCondition>("NEW");
  const [print, setPrint] = useState(true);
  const [note, setNote] = useState("");
  const [confirm, setConfirm] = useState<{ opKey: string; body: CreateBody; label: string; message: string } | null>(null);
  const [done, setDone] = useState<Done | null>(null);

  const partners = useLoad<WarehousePartnerRow[]>(() => whGet<WarehousePartnerRow[]>("partners"), []);
  const activePartners = (partners.data ?? []).filter((p) => p.active);

  const reset = () => {
    setIdent(NO_IDENT);
    setLoc(null);
    setQty(1);
    setScanned(0);
    setNote("");
    setConfirm(null);
    setDone(null);
  };

  const applyCreated = (r: CreateCaseResult, label: string) => {
    setConfirm(null);
    setDone({ code: r.case.code, inBox: r.case.inBox, locationShortCode: r.case.locationShortCode, print: r.print, overCapacity: r.overCapacity, taskId: r.taskId, title: label });
    flow.notify(
      "ok",
      `Boîte ${r.case.code} créée : ${plural(r.case.inBox, "pièce", "pièces")}${r.case.locationShortCode ? ` sur ${r.case.locationShortCode}` : ""}`,
      r.print.status === "QUEUED" ? "Collez l'étiquette sur la boîte : elle ne changera plus." : "Imprimez l'étiquette (PDF) et collez-la sur la boîte."
    );
  };

  const flow = useScanFlow((code) => handleScan(code));
  const gesture = useGesture<CreateCaseResult>("warehouse.pending.case.create", flow, (result, pending: PendingGesture) => {
    applyCreated(result, String(pending.extra?.label ?? "Boîte"));
  });

  // ----- the article: its barcode identifies it; each further scan of it counts one piece -----

  const articleGtins = (i: Ident): (string | null)[] => (i.step === "ready" ? [i.gtin, i.item?.gtin ?? null, i.candidate?.gtin ?? null] : []);

  const onPiece = () => {
    const n = scanned === 0 ? 1 : qty + 1;
    if (n > MAX_BOX_PIECES) {
      flow.notify("error", `${MAX_BOX_PIECES} pièces au plus à la création : ajoutez les suivantes depuis la boîte.`);
      return;
    }
    setScanned(scanned + 1);
    setQty(n);
    flow.notify("ok", `${plural(n, "pièce scannée", "pièces scannées")}`, "Continuez, ou validez quand tout est dans la boîte.");
  };

  async function handleScan(code: string) {
    if (readOnly) return flow.notify("error", "Lecture seule : aucun geste n'est enregistré.");
    if (gesture.pending) return flow.notify("warn", "Une action attend d'être vérifiée : utilisez « Vérifier » avant de scanner.");
    if (confirm) return flow.notify("warn", "Confirmez ou annulez d'abord la place pleine.");
    const current = identRef.current;
    if (done) return flow.notify("info", `Boîte ${done.code} déjà créée.`, "« Nouvelle boîte » pour en commencer une autre.");
    if (isArticleBarcode(code, articleGtins(current))) return onPiece();
    const res = await whGet<ScanResolution>("scan", { code }, { timeoutMs: SCAN_TIMEOUT_MS });
    const boxCode = caseCodeOf(res);
    if (boxCode) {
      return flow.notify(
        "warn",
        `${boxCode} est déjà une boîte : pour la remplir, ouvrez-la.`,
        <Link className="underline" href={caseHref(boxCode)}>
          Ouvrir la boîte {boxCode}
        </Link>
      );
    }
    switch (res.kind) {
      case "EMPTY":
        return;
      case "LOCATION": {
        const l = res.location;
        if (siteId && l.siteId !== siteId) return flow.notify("error", `${l.code} est sur un autre site.`);
        if (!BOX_PLACES.includes(l.kind) || !l.holdsUnits) return flow.notify("error", `${l.code} : une boîte se pose sur un niveau, en zone de stockage, en réception ou sur un chariot.`);
        if (l.status !== "ACTIVE") return flow.notify("error", `${l.code} est ${l.status === "BLOCKED" ? "bloqué" : "retiré"} : choisissez une autre place.`);
        setLoc(l);
        return flow.notify(
          "ok",
          `Place : ${l.shortCode}`,
          l.kind === "RECEIVING" || l.kind === "CART" ? "Posée ici, la boîte sera rangée ensuite, d'un seul geste." : `${l.code} · ${LOCATION_KIND_LABELS[l.kind] ?? l.kind}`
        );
      }
      case "GTIN": {
        const r = res.resolution;
        if (current.step === "ready") {
          if (r.status === "ITEM" && current.item && r.item.id === current.item.id) return onPiece();
          return flow.notify("error", "Autre article : une boîte ne contient qu'un seul article. Pièce non comptée.", `Code lu : ${r.gtin}`);
        }
        if (current.step !== "none") return flow.notify("warn", "Choisissez d'abord l'article dans la liste.");
        if (r.status === "PACKAGING") return flow.notify("error", r.message, r.containedGtin ? `Code probable de l'article : ${r.containedGtin}` : `Code lu : ${r.gtin}`);
        const next = identFromGtin(r);
        setIdent(next);
        // The scan that identifies the article is the first piece.
        setScanned(1);
        setQty(1);
        if (next.step === "ready" && next.warning) return flow.notify("warn", "Code-barres à vérifier : les sources ne décrivent pas le même article.", next.warning);
        if (next.step === "ready") return flow.notify("ok", `Article : ${identLabel(next)}`, loc ? "Scannez les autres pièces, ou tapez le nombre." : "Scannez maintenant la place de la boîte.");
        if (next.step === "unknown") return flow.notify("error", `Code-barres inconnu (${r.gtin}) : cherchez l'article.`);
        return flow.notify("warn", "Plusieurs articles possibles : choisissez le bon.");
      }
      case "UNIT":
        return flow.notify("error", `Étiquette de paire (${res.unit.shortRef}) : scannez le code-barres du fabricant, sur la pièce ou son emballage.`);
      default: {
        const digits = code.replace(/\D/g, "");
        if (current.step === "none" && digits.length >= 8 && digits.length <= 14 && digits.length === code.trim().length) {
          setIdent({ step: "unknown", gtin: digits, checksumValid: true, liveLookup: "MISS" });
          return flow.notify("error", "Code-barres inconnu : cherchez l'article ci-dessous.", `Code lu : ${code}`);
        }
        return flow.notify("error", "hint" in res ? res.hint : "Code non reconnu.", `Code lu : ${code}`);
      }
    }
  }

  // ----- creation -----

  const sendCreate = async (body: CreateBody, opKey: string, label: string) => {
    try {
      const r = await gesture.send("cases", body as unknown as Record<string, unknown>, `Nouvelle boîte : ${label}`, { prefix: "cas", opKey, extra: { label } });
      if (r) applyCreated(r, label);
    } catch (err) {
      // A level marked full by hand: the operator sees the shelf and may confirm (same key, nothing was recorded).
      if (isWhError(err) && err.details?.confirm === "acceptManualFull") {
        setConfirm({ opKey, body, label, message: err.message });
        flow.notify("warn", err.message, "Confirmez, ou scannez une autre place.");
        return;
      }
      throw err;
    }
  };

  const create = () =>
    flow.run(async () => {
      if (ident.step !== "ready" || !loc || !siteId || readOnly || gesture.pending || done) return;
      if (owner === "PARTNER" && !partnerId) return flow.notify("error", "Choisissez le déposant.");
      const label = identLabel(ident);
      const item = await materializeItem(ident);
      const body: CreateBody = {
        siteId,
        itemId: item.id,
        locationId: loc.id,
        quantity: qty,
        ownerKind: owner,
        ...(owner === "PARTNER" ? { ownerPartnerId: partnerId } : {}),
        condition,
        print,
        ...(note.trim() ? { note: note.trim() } : {}),
      };
      await sendCreate(body, newOpKey("cas"), label);
    });

  const confirmFull = () =>
    flow.run(async () => {
      if (!confirm) return;
      await sendCreate({ ...confirm.body, acceptManualFull: true }, confirm.opKey, confirm.label);
    });

  // ----- render -----

  const ready = ident.step === "ready";
  const view = ready ? (ident.item ?? (ident.candidate ? { ...ident.candidate, status: "ACTIVE" } : null)) : null;
  const missing = [!ready ? "l'article" : null, !loc ? "la place" : null, owner === "PARTNER" && !partnerId ? "le déposant" : null].filter(Boolean) as string[];
  const prompt = gesture.pending
    ? "Vérifiez l'action en attente"
    : done
      ? `Boîte ${done.code} créée`
      : ident.step === "none"
        ? "Scannez le code-barres d'une pièce"
        : !ready
          ? "Choisissez l'article"
          : !loc
            ? "Scannez la place de la boîte"
            : "Scannez chaque pièce, ou tapez le nombre";

  return (
    <div className="space-y-4">
      <Link href="/warehouse/boites" className="text-sm text-slate-500 hover:underline dark:text-slate-400">
        ← Boîtes
      </Link>
      <PageHeader title="Nouvelle boîte" subtitle="Une seule fois : l'article, la place, ce qu'il y a dedans. L'étiquette sort, on la colle sur la boîte, elle ne change plus." />

      <div className="space-y-3 rounded-lg border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
        <ScanInput
          prompt={prompt}
          busy={flow.busy}
          disabled={readOnly}
          onScan={flow.submit}
          onEmptyEnter={() => (confirm ? void confirmFull() : ready && loc && !done ? void create() : undefined)}
          hint={done ? undefined : "Article (code-barres du fabricant), puis la place (étiquette du niveau). Chaque scan suivant de l'article compte une pièce."}
          right={
            ident.step === "none" && !done ? (
              <Btn disabled={flow.busy || readOnly} onClick={() => setIdent({ step: "unknown", gtin: null, checksumValid: true })}>
                Chercher l'article à la main
              </Btn>
            ) : null
          }
        />
        <FeedbackBanner feedback={flow.feedback} />
        <PendingGestureCard gesture={gesture} />
      </div>

      {done ? (
        <div className="rounded-lg border-2 border-[#02B334] bg-[#E6F9EB] p-4 text-slate-900 dark:bg-emerald-950/50 dark:text-emerald-100">
          <div className="text-xs font-bold uppercase tracking-wide">Boîte créée</div>
          <div className="mt-1 font-mono text-3xl font-bold">{done.code}</div>
          <div className="mt-1 text-lg font-semibold">
            {done.title} · {plural(done.inBox, "pièce", "pièces")} dedans{done.locationShortCode ? ` · place ${done.locationShortCode}` : ""}
          </div>
          {done.overCapacity ? <p className="mt-1 text-sm">Capacité du niveau dépassée : elle s'ajuste toute seule.</p> : null}
          {done.taskId ? <p className="mt-1 text-sm">Elle attend d'être rangée : Rangement, scannez son étiquette puis le niveau.</p> : null}
          <CasePrintNote print={done.print} code={done.code} className="mt-3 text-sm" />
          <div className="mt-4 flex flex-wrap gap-2">
            <Btn variant="primary" size="lg" onClick={() => router.push(caseHref(done.code))}>
              Ouvrir la boîte
            </Btn>
            <Btn size="lg" onClick={reset}>
              Nouvelle boîte
            </Btn>
          </div>
        </div>
      ) : (
        <>
          <IdentifyPanel
            ident={ident}
            busy={flow.busy}
            onCancel={() => {
              setIdent(NO_IDENT);
              setScanned(0);
              setQty(1);
            }}
            onPick={(next) => {
              setIdent(next);
              if (next.step === "ready") flow.notify("ok", `Article : ${identLabel(next)}`, loc ? "Scannez les pièces, ou tapez le nombre." : "Scannez maintenant la place de la boîte.");
            }}
          />

          <div className="grid gap-4 lg:grid-cols-2">
            <Card
              title="1 · Article"
              actions={
                ready ? (
                  <Btn
                    size="sm"
                    disabled={flow.busy}
                    onClick={() => {
                      setIdent(NO_IDENT);
                      setScanned(0);
                      setQty(1);
                    }}
                  >
                    Changer d'article
                  </Btn>
                ) : null
              }
            >
              {view ? (
                <ItemHero item={view} gtin={ready ? ident.gtin : null} />
              ) : (
                <p className="text-sm text-slate-500 dark:text-slate-400">Scannez le code-barres du fabricant sur une pièce (ou son emballage). Une boîte ne contient qu'un seul article, d'une seule taille.</p>
              )}
              {ready && ident.warning ? (
                <Notice tone="amber" className="mt-3">
                  {ident.warning}
                </Notice>
              ) : null}
            </Card>

            <Card
              title="2 · Place"
              actions={
                loc ? (
                  <Btn size="sm" disabled={flow.busy} onClick={() => setLoc(null)}>
                    Changer de place
                  </Btn>
                ) : null
              }
            >
              {loc ? (
                <div>
                  <div className="font-mono text-5xl font-bold leading-none tracking-tight text-slate-900 dark:text-slate-100">{loc.shortCode}</div>
                  <div className="mt-2 font-mono text-sm text-slate-500 dark:text-slate-400">
                    {loc.code} · {LOCATION_KIND_LABELS[loc.kind] ?? loc.kind}
                  </div>
                  {loc.kind === "RECEIVING" || loc.kind === "CART" ? <p className="mt-2 text-sm text-slate-600 dark:text-slate-300">Posée ici, elle sera rangée ensuite d'un seul geste : toutes ses pièces suivent.</p> : null}
                  {loc.manuallyFull ? <p className="mt-2 text-sm text-amber-700 dark:text-amber-400">Niveau marqué plein : il faudra confirmer.</p> : null}
                </div>
              ) : (
                <p className="text-sm text-slate-500 dark:text-slate-400">Scannez l'étiquette de la place où la boîte sera posée : un niveau, une zone de stockage, la réception ou un chariot. La boîte y prend une place, quel que soit son contenu.</p>
              )}
            </Card>

            <Card title="3 · Ce qu'il y a dedans">
              <div className="flex flex-wrap items-center gap-4">
                <QtyStepper value={qty} onChange={setQty} min={0} max={MAX_BOX_PIECES} label="Pièces dans la boîte" testId="new-case-qty" />
                <div className="text-sm text-slate-600 dark:text-slate-300">
                  {scanned > 0 ? <div className="font-semibold">{plural(scanned, "pièce scannée", "pièces scannées")}</div> : null}
                  <div>Tapez le nombre, ou scannez chaque pièce : chaque scan en compte une.</div>
                  {qty === 0 ? <div className="font-semibold text-amber-700 dark:text-amber-400">Boîte vide : elle sera remplie plus tard en la scannant.</div> : null}
                </div>
              </div>
              <div className="mt-4">
                <div className="mb-1 text-xs font-medium text-slate-600 dark:text-slate-300">État des pièces</div>
                <Segmented<UnitCondition>
                  value={condition}
                  onChange={setCondition}
                  options={[
                    { value: "NEW", label: "Neuves" },
                    { value: "USED", label: "Utilisées" },
                    { value: "DAMAGED", label: "Abîmées" },
                  ]}
                />
              </div>
            </Card>

            <Card title="4 · Propriétaire et étiquette">
              <Segmented<Owner>
                value={owner}
                onChange={setOwner}
                options={[
                  { value: "OWN", label: "Stock propre" },
                  { value: "PARTNER", label: "Dépôt d'un partenaire" },
                ]}
              />
              {owner === "PARTNER" ? (
                <Field label="Déposant" className="mt-3">
                  <select value={partnerId} onChange={(e) => setPartnerId(e.target.value)} className={inputCls}>
                    <option value="">Choisir…</option>
                    {activePartners.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                        {p.depositorCode ? ` (${p.depositorCode})` : ""}
                      </option>
                    ))}
                  </select>
                </Field>
              ) : null}
              <div className="mt-3">
                <Toggle checked={print} onChange={setPrint} label="Imprimer l'étiquette de la boîte maintenant" />
              </div>
              <Field label="Note (facultatif)" className="mt-3">
                <input value={note} onChange={(e) => setNote(e.target.value)} className={inputCls} placeholder="ex. bac bleu, rangée du fond" maxLength={500} />
              </Field>
            </Card>
          </div>

          {confirm ? (
            <div className="rounded-lg border-2 border-amber-400 bg-[#FEF9E9] p-4 dark:bg-amber-950/50">
              <div className="text-base font-semibold text-slate-900 dark:text-amber-100">{confirm.message}</div>
              <div className="mt-3 flex flex-wrap gap-2">
                <Btn variant="warn" size="lg" busy={flow.busy} onClick={() => void confirmFull()}>
                  Poser la boîte quand même
                </Btn>
                <Btn size="lg" disabled={flow.busy} onClick={() => setConfirm(null)}>
                  Annuler
                </Btn>
              </div>
            </div>
          ) : null}

          <div className="flex flex-wrap items-center gap-3">
            <Btn variant="primary" size="xl" busy={flow.busy} disabled={readOnly || missing.length > 0 || Boolean(gesture.pending) || Boolean(confirm)} onClick={() => void create()}>
              {`Créer la boîte (${plural(qty, "pièce", "pièces")})`}
            </Btn>
            {missing.length ? <span className="text-sm text-slate-500 dark:text-slate-400">Il manque {missing.join(", ")}.</span> : null}
          </div>
        </>
      )}
    </div>
  );
}

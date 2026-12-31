"use client";

import { useEffect, useRef, useState } from "react";
import type { SaleAllocationView, SaleReturnRow } from "@/lib/warehouse/sales";
import type { ScanResolution } from "@/lib/warehouse/units";
import { whGet } from "../_lib/api";
import { useWarehouse } from "../_lib/context";
import { PRESENCE, QC, SALE, fmtDateTime, itemTitle, ownerLabel, ownerTone } from "../_lib/format";
import { useLoad } from "../_lib/hooks";
import { PairRef, ReturnModal, saleChannelName } from "../_components/sales";
import { FeedbackBanner, ScanInput, useScanFlow } from "../_components/scan";
import { Btn, Card, Chip, EmptyState, ErrorNote, Loading, Modal, PageHeader, Thumb } from "../_components/ui";
import { InspectReturnModal } from "./InspectReturnModal";
import { ReturnIntakePairs, fetchReturnPairs } from "./ReturnIntake";
import type { ReturnPair } from "@/shopify/returns/returnPairs";
import { fileMatchesModel } from "./match";

type ScanAnswer = { scan: ScanResolution; sale: { active: SaleAllocationView | null; lastSale: SaleAllocationView | null } | null };

/** A customer return file (the parcel announced by the customer), as the returns follow-up lists it. */
type CustomerReturn = {
  id: string;
  orderName: string;
  productTitle: string | null;
  lineItems: { title: string | null; variantTitle: string | null; gtin?: string | null; sku?: string | null }[];
  tracking: string | null;
  localStatus: string;
  createdAt: string;
  stale: boolean;
  platform?: string;
  imageUrl?: string | null;
  imageFallbackUrl?: string | null;
  receivedAt?: string | null;
  post?: { state: "DELIVERED" | "ON_THE_WAY" | "NOT_POSTED"; title: string | null; at: string | null; expectedFrom: string | null; expectedTo: string | null } | null;
  intake?: { expected: number; done: number; skipped: boolean } | null;
};
const dayOf = (iso: string) => new Date(/^\d{4}-\d{2}-\d{2}$/.test(iso) ? `${iso}T12:00:00Z` : iso).toLocaleDateString("fr-CH", { weekday: "short", day: "2-digit", month: "2-digit", timeZone: "Europe/Zurich" });
/** Where La Poste has the return parcel, in a few words. */
function postWords(p: NonNullable<CustomerReturn["post"]>): { tone: "green" | "blue" | "slate"; text: string } {
  if (p.state === "DELIVERED") return { tone: "green", text: `Arrivé ${p.at ? fmtDateTime(p.at) : ""} : à contrôler` };
  if (p.state === "ON_THE_WAY") {
    const eta = p.expectedFrom ? (p.expectedTo && p.expectedTo !== p.expectedFrom ? `prévu ${dayOf(p.expectedFrom)}–${dayOf(p.expectedTo)}` : `prévu ${dayOf(p.expectedFrom)}`) : "date pas encore donnée";
    return { tone: "blue", text: `En route · ${eta}` };
  }
  return { tone: "slate", text: "Pas encore déposé par le client" };
}
const POST_RANK = { DELIVERED: 0, ON_THE_WAY: 1, NOT_POSTED: 2 } as const;
const AWAITED = new Set(["pending_receipt", "failed"]);

/** Customer return files matching a parcel tracking number or an order number. Empty when none or unreachable. */
async function findCustomerReturns(code: string): Promise<CustomerReturn[]> {
  try {
    const res = await fetch(`/api/ops/returns?scan=${encodeURIComponent(code)}`, { cache: "no-store" });
    const d = await res.json();
    return d?.ok && Array.isArray(d.rows) ? (d.rows as CustomerReturn[]) : [];
  } catch {
    return [];
  }
}
async function listAwaitedReturns(): Promise<{ items: CustomerReturn[]; toTakeIn: CustomerReturn[] }> {
  // Every channel's return files: a Decathlon or Galaxus parcel is controlled at this desk like a shop one.
  const res = await fetch("/api/ops/returns?scope=warehouse", { cache: "no-store" });
  const d = await res.json().catch(() => null);
  if (!d?.ok) throw new Error(d?.message ?? "Les dossiers retours clients ne répondent pas.");
  const rows = d.rows as CustomerReturn[];
  return {
    items: rows.filter((r) => AWAITED.has(r.localStatus)),
    // Checked « ok » but not yet a warehouse pair (before the warehouse became the stock, or put back by customer service).
    toTakeIn: rows.filter((r) => r.intake && !r.intake.skipped && r.intake.done < r.intake.expected),
  };
}
const CHANNEL_WORD: Record<string, string> = { shopify: "boutique", decathlon: "Decathlon", galaxus: "Galaxus" };
const channelWord = (r: CustomerReturn) => CHANNEL_WORD[String(r.platform ?? "shopify").toLowerCase()] ?? r.platform ?? "boutique";
const returnProduct = (r: CustomerReturn) => {
  const first = r.lineItems[0];
  return first?.title ? `${first.title}${first.variantTitle ? ` · ${first.variantTitle}` : ""}${r.lineItems.length > 1 ? ` (+${r.lineItems.length - 1})` : ""}` : (r.productTitle ?? "Article");
};

/** Return desk: a sold pair is back in hand. Scan its label, say where it is put down and in which state. */
export default function WarehouseReturnsPage() {
  const wh = useWarehouse();
  const [returning, setReturning] = useState<SaleAllocationView | null>(null);
  const list = useLoad<{ items: SaleReturnRow[] }>(() => whGet("sales/returns", { limit: 80 }), []);
  const awaited = useLoad<{ items: CustomerReturn[]; toTakeIn: CustomerReturn[] }>(listAwaitedReturns, []);
  // A return checked « ok » whose pairs are taken in now: their pairs, read from Shopify.
  const [takingIn, setTakingIn] = useState<{ file: CustomerReturn; pairs: ReturnPair[]; scannedGtin: string | null } | null>(null);
  const [takeInError, setTakeInError] = useState<string | null>(null);
  /** The box barcode scanned for the file being checked: it gives the pair its barcode when the file has none. */
  const [scannedGtin, setScannedGtin] = useState<{ fileId: string; gtin: string } | null>(null);
  const startTakeIn = async (r: CustomerReturn, gtin: string | null = null) => {
    setTakeInError(null);
    try {
      setTakingIn({ file: r, pairs: await fetchReturnPairs(r.id), scannedGtin: gtin });
    } catch (err) {
      setTakeInError(`${r.orderName} : ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  const skipTakeIn = async (r: CustomerReturn) => {
    if (!window.confirm(`${r.orderName} : la paire n'est pas sur place (vendue entre-temps, jamais revenue) ? Elle quitte cette liste.`)) return;
    setTakeInError(null);
    const res = await fetch(`/api/ops/returns/${r.id}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "intake-skip" }) });
    const d = await res.json().catch(() => null);
    if (!res.ok || d?.ok === false) setTakeInError(String(d?.message ?? `Erreur ${res.status}`));
    void awaited.reload();
  };
  // The customer file of the pair being returned, to inspect it once the pair is put down.
  const [file, setFile] = useState<CustomerReturn | null>(null);
  const [inspecting, setInspecting] = useState<CustomerReturn | null>(null);
  // Old files (no parcel after 30 days) are the owner's and customer service's to sort out; a scan still finds them.
  // Arrived first (to inspect now), then on the way by expected day, then not handed over.
  const expected = (awaited.data?.items.filter((r) => !r.stale || r.localStatus === "failed" || r.post?.state === "DELIVERED") ?? []).sort(
    (a, b) => (a.post ? POST_RANK[a.post.state] : 3) - (b.post ? POST_RANK[b.post.state] : 3) || String(a.post?.expectedFrom ?? "").localeCompare(String(b.post?.expectedFrom ?? ""))
  );
  const oldCount = (awaited.data?.items.length ?? 0) - expected.length;

  const flow = useScanFlow(async (code) => {
    const res = await whGet<ScanAnswer>("sales/scan", { code });
    if (res.scan.kind === "GTIN") {
      // A product barcode names a model and a size, not a parcel: say what it is and offer the announced returns of that model.
      const g = res.scan.resolution;
      const model = g.status === "ITEM" ? g.item : g.status === "CANDIDATES" ? g.candidates[0] : null;
      const label = model ? `${itemTitle(model.brand ?? null, model.name ?? null)}${model.sizeLabel ? ` · taille ${model.sizeLabel}` : ""}` : null;
      if (!model || !label) {
        flow.notify("warn", `Code-barres ${g.gtin} inconnu de l'entrepôt.`, "Scanner l'étiquette de la paire revenue, ou le numéro de suivi du colis retour.");
        return;
      }
      const hits = expected.filter((r) => fileMatchesModel(r, { brand: model.brand ?? null, name: model.name ?? "", sizeLabel: model.sizeLabel ?? null, sizeEu: "sizeEu" in model ? model.sizeEu : null, gtin: g.gtin, styleCode: model.styleCode ?? null }));
      if (hits.length === 1) {
        flow.notify("info", `${label} : colis retour de la commande ${hits[0].orderName}.`);
        setScannedGtin({ fileId: hits[0].id, gtin: g.gtin });
        setInspecting(hits[0]);
      } else if (hits.length > 1) {
        flow.notify("warn", `${label} : ${hits.length} retours annoncés pour ce modèle (commandes ${hits.map((h) => h.orderName).join(", ")}).`, "Choisir le bon dans la liste « Colis retour attendus » et cliquer sur Contrôler.");
      } else {
        // Already checked « ok » (or a parcel refused by the customer and checked) but not yet a warehouse pair: take it in.
        const toTake = (awaited.data?.toTakeIn ?? []).filter((r) => fileMatchesModel(r, { brand: model.brand ?? null, name: model.name ?? "", sizeLabel: model.sizeLabel ?? null, sizeEu: "sizeEu" in model ? model.sizeEu : null, gtin: g.gtin, styleCode: model.styleCode ?? null }));
        if (toTake.length === 1) {
          flow.notify("info", `${label} : retour contrôlé de la commande ${toTake[0].orderName}, à rentrer en stock.`);
          void startTakeIn(toTake[0], g.gtin);
        } else if (toTake.length > 1) {
          flow.notify("warn", `${label} : ${toTake.length} retours contrôlés à rentrer (commandes ${toTake.map((h) => h.orderName).join(", ")}).`, "Choisir le bon dans « À rentrer en stock ».");
        } else {
          flow.notify("warn", `${label} : aucun retour ouvert pour ce modèle (annoncé, colis refusé ou à rentrer).`, "Scanner le suivi du colis ou le n° de commande ; sinon la chercher dans Stock.");
        }
      }
      return;
    }
    if (res.scan.kind !== "UNIT") {
      // Not a pair label: it may be the return parcel's tracking number, or an order number.
      const files = await findCustomerReturns(code);
      const found = files.find((f) => AWAITED.has(f.localStatus)) ?? files[0];
      if (found) {
        if (!AWAITED.has(found.localStatus)) flow.notify("warn", `Le retour de la commande ${found.orderName} a déjà été contrôlé.`);
        else {
          flow.notify("info", `Colis retour ${channelWord(found)}, commande ${found.orderName} : ${returnProduct(found)}.`);
          setInspecting(found);
        }
        return;
      }
      flow.notify("warn", "Scanner l'étiquette de la paire revenue, ou le numéro de suivi du colis retour.", "hint" in res.scan ? res.scan.hint : undefined);
      return;
    }
    const unit = res.scan.unit;
    if (unit.presence === "OUT" && unit.outReason === "SOLD" && res.sale?.lastSale) {
      setReturning(res.sale.lastSale);
      flow.notify("info", `Paire vendue sur ${saleChannelName(res.sale.lastSale.channel)}, commande ${res.sale.lastSale.orderRef}.`);
      setFile((await findCustomerReturns(res.sale.lastSale.orderRef)).find((f) => AWAITED.has(f.localStatus)) ?? null);
      return;
    }
    if (unit.presence === "PRESENT") {
      flow.notify("warn", "Cette paire est déjà comptée en stock.", unit.currentLocationCode ? `Emplacement enregistré : ${unit.currentLocationCode}` : undefined);
      return;
    }
    flow.notify("warn", "Cette paire n'est pas sortie pour une vente : ouvrir sa fiche pour la remettre en stock.", `${itemTitle(unit.itemBrand, unit.itemName)} ${unit.itemSizeLabel ?? ""}`);
  });

  // Opened from Réception with the code it just scanned (?code=): the same scan runs here, once the files are read.
  const handed = useRef(false);
  useEffect(() => {
    if (handed.current || !awaited.data) return;
    const code = new URLSearchParams(window.location.search).get("code");
    if (!code) return;
    handed.current = true;
    void flow.submit(code);
  }, [awaited.data, flow]);

  return (
    <>
      <PageHeader
        title="Retours"
        subtitle="Une paire vendue revient : scanner son étiquette (ou le suivi du colis), dire où elle est posée et dans quel état."
      />
      <div className="mb-4 space-y-3">
        <ScanInput prompt="Scanner la paire revenue ou le colis retour" hint="Sans étiquette lisible : chercher la paire dans Stock (commande ou modèle), puis « Retour » depuis Commandes › Sorties et retours." busy={flow.busy} disabled={wh.readOnly} onScan={flow.submit} />
        <FeedbackBanner feedback={flow.feedback} />
      </div>

      <Card title={`Colis retour attendus${awaited.data ? ` (${expected.length})` : ""}`} subtitle={oldCount > 0 ? `Ces 30 derniers jours. ${oldCount} plus anciens sont masqués : un colis qui arrive se retrouve en le scannant.` : "Retours annoncés par les clients, pas encore contrôlés."} flush className="mb-4">
        {awaited.loading && !awaited.data ? (
          <Loading />
        ) : awaited.error ? (
          <ErrorNote error={awaited.error} onRetry={() => void awaited.reload()} className="m-3" />
        ) : expected.length === 0 ? (
          <EmptyState title="Aucun colis retour attendu">Les retours ouverts par le service client apparaîtront ici.</EmptyState>
        ) : (
          <ul>
            {expected.slice(0, 40).map((r) => (
              <li key={r.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-slate-100 px-4 py-3 last:border-0 dark:border-slate-800">
                <Thumb src={r.imageUrl} fallback={r.imageFallbackUrl} size={56} />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm font-medium text-slate-900 dark:text-slate-100">{returnProduct(r)}</div>
                  <div className="text-xs text-slate-500">
                    Commande {r.orderName} · ouvert le {fmtDateTime(r.createdAt)}
                    {r.tracking ? ` · suivi ${r.tracking}` : ""}
                  </div>
                </div>
                {(r.platform ?? "shopify") !== "shopify" ? <Chip tone="blue">{channelWord(r)}</Chip> : null}
                {r.post ? <Chip tone={postWords(r.post).tone}>{postWords(r.post).text}</Chip> : null}
                {r.localStatus === "failed" ? <Chip tone="red">À reprendre</Chip> : null}
                <Btn disabled={wh.readOnly} onClick={() => setInspecting(r)}>
                  Contrôler
                </Btn>
              </li>
            ))}
          </ul>
        )}
      </Card>

      {(awaited.data?.toTakeIn.length ?? 0) > 0 ? (
        <Card
          title={`À rentrer en stock (${awaited.data!.toTakeIn.length})`}
          subtitle="Retours contrôlés « ok » qui ne sont pas encore des paires de l'entrepôt : imprimer l'étiquette et ranger à la place donnée."
          flush
          className="mb-4"
        >
          {takeInError ? <p className="px-4 pt-3 text-sm font-medium text-red-600">{takeInError}</p> : null}
          <ul>
            {awaited.data!.toTakeIn.slice(0, 60).map((r) => (
              <li key={r.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-slate-100 px-4 py-3 last:border-0 dark:border-slate-800">
                <Thumb src={r.imageUrl} fallback={r.imageFallbackUrl} size={56} />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm font-medium text-slate-900 dark:text-slate-100">{returnProduct(r)}</div>
                  <div className="text-xs text-slate-500">
                    Commande {r.orderName}
                    {r.receivedAt ? ` · contrôlé le ${fmtDateTime(r.receivedAt)}` : ""}
                    {r.intake && r.intake.done > 0 ? ` · ${r.intake.done}/${r.intake.expected} déjà rentrée(s)` : ""}
                  </div>
                </div>
                <Btn variant="primary" disabled={wh.readOnly} onClick={() => void startTakeIn(r)}>
                  Rentrer en stock
                </Btn>
                <Btn disabled={wh.readOnly} onClick={() => void skipTakeIn(r)}>
                  Pas sur place
                </Btn>
              </li>
            ))}
          </ul>
        </Card>
      ) : null}

      <Card title="Paires revenues" subtitle="Les plus récentes d'abord, avec leur état actuel." flush>
        {list.loading && !list.data ? (
          <Loading />
        ) : list.error ? (
          <ErrorNote error={list.error} onRetry={() => void list.reload()} className="m-3" />
        ) : (list.data?.items.length ?? 0) === 0 ? (
          <EmptyState title="Aucun retour enregistré">Les paires revenues apparaîtront ici.</EmptyState>
        ) : (
          <ul>
            {list.data?.items.map((r, i) => (
              <li key={`${r.unitId}-${r.at}-${i}`} className="grid gap-3 border-b border-slate-100 px-4 py-3 last:border-0 dark:border-slate-800 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.5fr)_minmax(0,1.8fr)] lg:items-center">
                <div>
                  <div className="text-sm font-semibold text-slate-900 dark:text-slate-100">{r.reason ?? "Retour"}</div>
                  <div className="text-xs text-slate-500">
                    {fmtDateTime(r.at)}
                    {r.orderRef ? ` · commande ${r.orderRef}` : ""}
                    {r.returnRef ? ` · retour ${r.returnRef}` : ""}
                  </div>
                  {r.note ? <div className="mt-0.5 text-xs text-slate-600 dark:text-slate-300">{r.note}</div> : null}
                </div>
                <div className="flex min-w-0 items-center gap-3">
                  <Thumb src={r.itemImageUrl} size={44} />
                  <div className="min-w-0">
                    <div className="truncate text-sm font-medium text-slate-900 dark:text-slate-100">{itemTitle(r.itemBrand, r.itemName)}</div>
                    <div className="text-xs text-slate-500">{r.itemSizeLabel ? `Taille ${r.itemSizeLabel}` : ""}</div>
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <PairRef unitId={r.unitId} shortRef={r.shortRef} location={r.locationCode} />
                  <Chip tone={ownerTone(r.ownerKind)}>{ownerLabel(r.ownerKind, r.ownerName)}</Chip>
                  {r.presence !== "PRESENT" ? <Chip tone={PRESENCE[r.presence]?.tone ?? "slate"}>{PRESENCE[r.presence]?.label ?? r.presence}</Chip> : null}
                  <Chip tone={QC[r.qcState]?.tone ?? "slate"}>{QC[r.qcState]?.label ?? r.qcState}</Chip>
                  <Chip tone={SALE[r.saleState]?.tone ?? "slate"}>{SALE[r.saleState]?.label ?? r.saleState}</Chip>
                </div>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <ReturnModal
        sale={returning}
        onClose={() => setReturning(null)}
        onDone={(message) => {
          flow.notify(
            "ok",
            message,
            file ? (
              <button type="button" className="font-semibold underline" onClick={() => setInspecting(file)}>
                Le client avait annoncé ce retour : faire le contrôle
              </button>
            ) : undefined
          );
          void list.reload();
        }}
      />

      {takingIn ? (
        <Modal
          open
          title={`Retour ${takingIn.file.orderName} : en stock`}
          onClose={() => {
            setTakingIn(null);
            void awaited.reload();
            void list.reload();
          }}
          footer={
            <div className="flex justify-end">
              <Btn
                variant="primary"
                onClick={() => {
                  setTakingIn(null);
                  void awaited.reload();
                  void list.reload();
                }}
              >
                Terminé
              </Btn>
            </div>
          }
        >
          <ReturnIntakePairs
            key={takingIn.file.id}
            returnId={takingIn.file.id}
            orderName={takingIn.file.orderName}
            pairs={takingIn.pairs}
            imageUrl={takingIn.file.imageUrl}
            scannedGtin={takingIn.scannedGtin}
            fallbackName={returnProduct(takingIn.file)}
          />
        </Modal>
      ) : null}

      {inspecting ? (
        <InspectReturnModal
          key={inspecting.id}
          target={{ id: inspecting.id, orderName: inspecting.orderName, product: returnProduct(inspecting), imageUrl: inspecting.imageUrl, platform: inspecting.platform ?? "shopify" }}
          scannedGtin={scannedGtin?.fileId === inspecting.id ? scannedGtin.gtin : null}
          onClose={() => setInspecting(null)}
          onDone={(message) => {
            setInspecting(null);
            setFile(null);
            flow.notify("ok", message);
            void awaited.reload();
            void list.reload();
          }}
        />
      ) : null}
    </>
  );
}

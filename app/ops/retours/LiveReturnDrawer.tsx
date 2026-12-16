"use client";

import * as React from "react";
import { toast } from "sonner";
import { ArrowUpRight, CheckCheck, Download, Loader2, PackageCheck, PackagePlus, Wallet, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/input";
import { Checkbox, Label, RadioCard, RadioGroup } from "@/components/ui/misc";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/dialog";
import { DescriptionList, Stepper } from "@/components/ops/patterns";
import { cn } from "@/lib/cn";
import { chf, dateTimeLabel } from "../_lib/format";
import { CONDITION, METHOD, STAGE, stageOf, type Condition, type LiveReturn, type LiveRole } from "./live";
import { SavCleanupPanel } from "./SavCleanupPanel";

const STEPS = ["Demandé", "En route", "Contrôle", "Remboursement", "Terminé"];
const STEP_INDEX: Record<ReturnType<typeof stageOf>, number> = {
  transit: 1,
  stale: 1,
  inspect: 2,
  busy: 2,
  refund: 3,
  done: 5,
  refused: 3,
  canceled: 5,
  flat: 1,
};

async function post(id: string, body: Record<string, unknown>) {
  const res = await fetch(`/api/ops/returns/${id}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data?.ok === false) throw new Error(String(data?.message || `Erreur ${res.status}`));
  return data;
}

export function LiveReturnDrawer({
  ret,
  role,
  onClose,
  onChanged,
}: {
  ret: LiveReturn | null;
  role: LiveRole;
  onClose: () => void;
  onChanged: () => void;
}) {
  const canInspect = role === "admin" || role === "logistics";
  const canRefund = role === "admin" || role === "sav";
  const stage = ret ? stageOf(ret) : null;
  const shopifyRow = ret?.platform === "shopify";

  return (
    <Sheet open={!!ret} onOpenChange={(v) => !v && onClose()}>
      <SheetContent className="sm:max-w-[560px]">
        {ret && stage && (
          <>
            <div className="flex items-start gap-3 border-b px-5 py-4">
              <div className="min-w-0 flex-1">
                <div className="mb-2 flex items-center gap-1.5">
                  <Badge tone={STAGE[stage].tone}>{STAGE[stage].label}</Badge>
                  <Badge tone="outline">{shopifyRow ? "Shopify" : ret.platform}</Badge>
                  {ret.cleanup.length > 0 && <Badge tone="warning">À remettre à plat</Badge>}
                </div>
                <SheetTitle>
                  {ret.returnName ?? "Retour"} · {ret.orderName}
                </SheetTitle>
                <SheetDescription className="mt-1">{STAGE[stage].hint}</SheetDescription>
              </div>
              <Button variant="ghost" size="icon-sm" onClick={onClose} aria-label="Fermer">
                <X />
              </Button>
            </div>

            <div className="flex-1 space-y-6 overflow-y-auto px-5 py-5">
              <Stepper steps={STEPS} current={STEP_INDEX[stage]} failedAt={stage === "refused" ? 3 : undefined} />

              <div className="space-y-1.5 rounded-lg border p-3">
                {(ret.lineItems.length ? ret.lineItems : [{ title: ret.productTitle, variantTitle: null, sku: ret.sku, quantity: ret.quantity ?? 1, unitAmount: null }]).map(
                  (l, i) => (
                    <div key={i} className="flex items-start gap-2 text-sm">
                      <div className="min-w-0 flex-1">
                        <div className="truncate font-medium">
                          {l.quantity > 1 ? `${l.quantity} × ` : ""}
                          {l.title ?? "Article"}
                        </div>
                        <div className="truncate text-xs text-muted-foreground">
                          {[l.variantTitle, l.sku].filter(Boolean).join(" · ")}
                        </div>
                      </div>
                      {l.unitAmount != null && <span className="tabular-nums">{chf(l.unitAmount)}</span>}
                    </div>
                  ),
                )}
              </div>

              <DescriptionList
                items={[
                  { label: "Client", value: ret.customerEmail ?? "—" },
                  { label: "Motif", value: ret.reason ?? "—" },
                  {
                    label: "Suivi retour",
                    value: ret.tracking ? (
                      ret.trackingUrl ? (
                        <a href={ret.trackingUrl} target="_blank" rel="noreferrer" className="underline-offset-2 hover:underline">
                          {ret.tracking}
                        </a>
                      ) : (
                        ret.tracking
                      )
                    ) : (
                      <span className="text-muted-foreground">aucun</span>
                    ),
                    mono: !!ret.tracking,
                  },
                  { label: "Valeur", value: chf(ret.gross) },
                  { label: "Ouvert le", value: dateTimeLabel(ret.createdAt) },
                  { label: "Reçu le", value: ret.receivedAt ? dateTimeLabel(ret.receivedAt) : "—" },
                ]}
              />

              {ret.failureMessage && (
                <p className="rounded-md border border-danger/30 bg-danger/5 px-3 py-2 text-sm text-danger">{ret.failureMessage}</p>
              )}
              {ret.inspection && <InspectionSummary ret={ret} />}
              {ret.refund && <RefundSummary ret={ret} />}
              {ret.refusal && (
                <p className="rounded-md border border-danger/30 bg-danger/5 px-3 py-2 text-sm text-danger">
                  Refusé : {ret.refusal.reason ?? "—"}
                </p>
              )}

              {canRefund && (ret.cleanup.length > 0 || ret.savActions.length > 0) && (
                <SavCleanupPanel key={`flat-${ret.id}`} ret={ret} onDone={onChanged} />
              )}

              {shopifyRow && (stage === "transit" || stage === "stale" || stage === "inspect") &&
                (canInspect ? (
                  <InspectPanel key={ret.id} ret={ret} onDone={onChanged} />
                ) : (
                  <WaitingNote
                    text={
                      stage === "stale"
                        ? `Ouvert depuis le ${dateTimeLabel(ret.createdAt)} sans colis reçu. Relancer le client, ou fermer le retour dans Shopify s'il n'envoie rien.`
                        : "La logistique contrôle la paire à l'arrivée. Le remboursement se débloque ensuite ici."
                    }
                  />
                ))}
              {shopifyRow && stage === "refund" &&
                (canRefund ? (
                  <RefundHandoff key={ret.id} ret={ret} />
                ) : (
                  <WaitingNote text="Contrôle fait. Le SAV décide du remboursement sur la fiche SAV de la commande." />
                ))}
            </div>

            {ret.labelUrl && (
              <div className="flex items-center gap-2 border-t bg-muted/30 px-5 py-3">
                <Button variant="secondary" size="sm" asChild>
                  <a href={ret.labelUrl} target="_blank" rel="noreferrer">
                    <Download />
                    Étiquette retour
                    <ArrowUpRight />
                  </a>
                </Button>
              </div>
            )}
          </>
        )}
      </SheetContent>
    </Sheet>
  );
}

function WaitingNote({ text }: { text: string }) {
  return <p className="rounded-md bg-muted px-3 py-2 text-sm text-muted-foreground">{text}</p>;
}

function InspectPanel({ ret, onDone }: { ret: LiveReturn; onDone: () => void }) {
  const [condition, setCondition] = React.useState<Condition | "">("");
  const [boxOk, setBoxOk] = React.useState(true);
  const [note, setNote] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const needsNote = condition !== "" && condition !== "ok";

  const submit = async () => {
    if (!condition || busy) return;
    setBusy(true);
    try {
      const res = await post(ret.id, { action: "inspect", condition, boxOk, note });
      toast.success(`${ret.orderName} contrôlé`, {
        description: res.restocked
          ? "Paire bonne pour le stock : l'entrepôt la rentre (Retours › À rentrer en stock). Le SAV peut rembourser."
          : "Paire mise de côté. Le SAV décide.",
      });
      onDone();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4 rounded-lg border p-4">
      <div className="flex items-center gap-2 text-sm font-semibold">
        <PackageCheck className="size-4" />
        Colis reçu : contrôle de la paire
      </div>
      <RadioGroup value={condition} onValueChange={(v) => setCondition(v as Condition)} className="grid gap-2 sm:grid-cols-2">
        {(Object.keys(CONDITION) as Condition[]).map((c) => (
          <RadioCard key={c} value={c} title={CONDITION[c].label} description={CONDITION[c].description} />
        ))}
      </RadioGroup>
      <label className="flex items-center gap-2 text-sm">
        <Checkbox checked={boxOk} onCheckedChange={(v) => setBoxOk(v === true)} />
        Boîte d&apos;origine en bon état
      </label>
      <div className="space-y-1.5">
        <Label htmlFor="inspect-note">Note pour le SAV{needsNote ? " (obligatoire)" : ""}</Label>
        <Textarea
          id="inspect-note"
          value={note}
          onChange={(e) => setNote(e.target.value)}
          rows={2}
          placeholder={needsNote ? "Ce que tu vois : usure, dégât, article reçu…" : "Optionnel"}
        />
      </div>
      <Button className="w-full" disabled={!condition || (needsNote && !note.trim()) || busy} onClick={submit}>
        {busy ? <Loader2 className="animate-spin" /> : <CheckCheck />}
        Valider le contrôle
      </Button>
    </div>
  );
}

/** One door for the money: the refund (or the refusal) is decided on the SAV order sheet, never here. */
function RefundHandoff({ ret }: { ret: LiveReturn }) {
  const flagged = ret.inspection && ret.inspection.condition !== "ok";
  return (
    <div className="space-y-3 rounded-lg border p-4">
      <div className="flex items-center gap-2 text-sm font-medium">
        <Wallet className="size-4" />
        Remboursement
      </div>
      <p className="text-sm text-muted-foreground">
        Paire contrôlée{flagged ? ` (${CONDITION[ret.inspection!.condition].label.toLowerCase()})` : ""}. Le remboursement, ou le
        refus, se décide uniquement sur la fiche SAV de la commande : montant proposé, frais, avoir ou carte.
      </p>
      <Button asChild>
        <a href={`/sav/commande?q=${encodeURIComponent(ret.orderName)}`}>
          Ouvrir la fiche SAV {ret.orderName}
          <ArrowUpRight />
        </a>
      </Button>
    </div>
  );
}

function InspectionSummary({ ret }: { ret: LiveReturn }) {
  const i = ret.inspection!;
  return (
    <div className="rounded-lg border p-3 text-sm">
      <div className="mb-1 flex items-center gap-2">
        <span className="font-medium">Contrôle</span>
        <Badge tone={CONDITION[i.condition].tone}>{CONDITION[i.condition].label}</Badge>
        {i.restocked ? <Badge tone="stock">Remise en stock</Badge> : <Badge tone="neutral">De côté</Badge>}
        <span className="ml-auto text-xs text-muted-foreground">
          {i.by} · {dateTimeLabel(i.at)}
        </span>
      </div>
      <div className="text-xs text-muted-foreground">{i.boxOk ? "Boîte d'origine ok" : "Boîte abîmée ou manquante"}</div>
      {i.note && <p className="mt-1">{i.note}</p>}
    </div>
  );
}

function RefundSummary({ ret }: { ret: LiveReturn }) {
  const r = ret.refund!;
  return (
    <div className="rounded-lg border border-success/30 bg-success/5 p-3 text-sm">
      <div className="flex items-center gap-2">
        <span className="font-medium">{chf(Number(r.amount))} remboursés</span>
        <span className="text-muted-foreground">· {METHOD[r.method].label}</span>
        {r.by && r.at && (
          <span className="ml-auto text-xs text-muted-foreground">
            {r.by} · {dateTimeLabel(r.at)}
          </span>
        )}
      </div>
      {r.legacy && <div className="text-xs text-muted-foreground">Remboursé automatiquement au scan (ancien flux)</div>}
      {r.correction && <div className="text-xs text-muted-foreground">Note : {r.correction}</div>}
    </div>
  );
}

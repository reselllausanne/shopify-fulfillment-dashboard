"use client";

import * as React from "react";
import Link from "next/link";
import { toast } from "sonner";
import { ArrowUpRight, Ban, CheckCheck, PackageCheck, ScanLine, Wallet, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input, Textarea } from "@/components/ui/input";
import { Checkbox, Label, RadioCard, RadioGroup } from "@/components/ui/misc";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/dialog";
import { DescriptionList, Stepper } from "@/components/ops/patterns";
import { cn } from "@/lib/cn";
import { chf, dateTimeLabel } from "../_lib/format";
import { ORDERS } from "../_lib/mock";
import {
  REFUND_METHOD,
  REFUND_POLICY,
  RETURN_CONDITION,
  RETURN_STATE,
  RETURN_STEPS,
  defaultRefund,
} from "../_lib/vocabulary";
import type { RefundMethod, ReturnCase, ReturnCondition, Role } from "../_lib/types";
import { ChannelTag, ProductCell } from "../_components/parts";
import { useOps } from "../_components/store";

const ACTOR: Record<Role, string> = { owner: "Théo", sav: "Inès", logistics: "Marco" };

const isGalaxus = (r: ReturnCase) => r.channel === "galaxus_dd" || r.channel === "galaxus_wh";

export function ReturnDrawer({ ret, onClose }: { ret: ReturnCase | null; onClose: () => void }) {
  const { role } = useOps();
  const canInspect = role === "owner" || role === "logistics";
  const canRefund = role === "owner" || role === "sav";
  const orderExists = ret ? ORDERS.some((o) => o.id === ret.orderId) : false;

  return (
    <Sheet open={!!ret} onOpenChange={(v) => !v && onClose()}>
      <SheetContent className="sm:max-w-[560px]">
        {ret && (
          <>
            <div className="flex items-start gap-3 border-b px-5 py-4">
              <div className="min-w-0 flex-1">
                <div className="mb-2 flex items-center gap-1.5">
                  <Badge tone={RETURN_STATE[ret.state].tone}>{RETURN_STATE[ret.state].label}</Badge>
                  <ChannelTag channel={ret.channel} />
                </div>
                <SheetTitle>
                  {ret.ref} · {ret.orderRef}
                </SheetTitle>
                <SheetDescription className="mt-1">{RETURN_STATE[ret.state].hint}</SheetDescription>
              </div>
              <Button variant="ghost" size="icon-sm" onClick={onClose} aria-label="Fermer">
                <X />
              </Button>
            </div>

            <div className="flex-1 space-y-6 overflow-y-auto px-5 py-5">
              <Stepper
                steps={RETURN_STEPS}
                current={ret.state === "refunded" ? 5 : ret.state === "refused" ? 3 : RETURN_STATE[ret.state].step}
                failedAt={ret.state === "refused" ? 3 : undefined}
              />

              <div className="rounded-lg border p-3">
                <ProductCell product={ret.product} />
              </div>

              <DescriptionList
                items={[
                  { label: "Client", value: ret.customer },
                  { label: "Motif", value: ret.reason },
                  { label: "Payé", value: chf(ret.paid) },
                  { label: "Suivi retour", value: ret.tracking ?? <span className="text-muted-foreground">aucun</span>, mono: !!ret.tracking },
                  { label: "Demandé le", value: dateTimeLabel(ret.createdAt) },
                  { label: "Reçu le", value: ret.receivedAt ? dateTimeLabel(ret.receivedAt) : "—" },
                ]}
              />

              {ret.inspection && <InspectionSummary ret={ret} />}
              {ret.refund && <RefundSummary ret={ret} />}
              {ret.refusal && (
                <p className="rounded-md border border-danger/30 bg-danger/5 px-3 py-2 text-sm text-danger">Refusé : {ret.refusal}</p>
              )}

              {(ret.state === "requested" || ret.state === "in_transit") && <InTransitPanel ret={ret} canInspect={canInspect} />}
              {ret.state === "received" &&
                (canInspect ? (
                  <InspectPanel key={ret.id} ret={ret} actor={ACTOR[role]} />
                ) : (
                  <WaitingNote text="La logistique doit contrôler la paire. Le remboursement se débloque ensuite ici." />
                ))}
              {ret.state === "ready" &&
                (canRefund ? (
                  <RefundPanel key={ret.id} ret={ret} actor={ACTOR[role]} />
                ) : (
                  <WaitingNote text="Contrôle fait. Le SAV vérifie le montant et rembourse le client." />
                ))}
            </div>

            {orderExists && (
              <div className="flex items-center gap-2 border-t bg-muted/30 px-5 py-3">
                <Button variant="secondary" size="sm" asChild>
                  <Link href={`/ops/commandes/${ret.orderId}`}>
                    Voir la commande
                    <ArrowUpRight />
                  </Link>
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

function InTransitPanel({ ret, canInspect }: { ret: ReturnCase; canInspect: boolean }) {
  const { updateReturn } = useOps();
  if (isGalaxus(ret) && !ret.tracking) {
    return <WaitingNote text="Retour ouvert par Galaxus. Le colis arrive avec l'étiquette Galaxus ; le scanner à la réception." />;
  }
  if (!canInspect) return <WaitingNote text="Rien à faire : le colis est en route." />;
  return (
    <div className="space-y-2">
      <WaitingNote text="À la réception, scanner l'étiquette retour sur le poste de scan : le retour passe en « À contrôler »." />
      <Button
        size="sm"
        variant="secondary"
        onClick={() => {
          updateReturn(ret.id, { state: "received", receivedAt: new Date().toISOString() });
          toast.success(`${ret.ref} reçu`, { description: "Prototype : équivaut au scan de l'étiquette retour." });
        }}
      >
        <ScanLine />
        Simuler le scan de réception
      </Button>
    </div>
  );
}

function InspectPanel({ ret, actor }: { ret: ReturnCase; actor: string }) {
  const { updateReturn } = useOps();
  const [condition, setCondition] = React.useState<ReturnCondition | "">("");
  const [originalBox, setOriginalBox] = React.useState(true);
  const [tagsAttached, setTagsAttached] = React.useState(true);
  const [note, setNote] = React.useState("");
  const needsNote = condition !== "" && condition !== "ok";

  const submit = () => {
    if (!condition) return;
    const restocked = condition === "ok";
    updateReturn(ret.id, {
      state: "ready",
      inspection: { condition, originalBox, tagsAttached, note: note.trim(), restocked, by: actor, at: new Date().toISOString() },
    });
    toast.success(`${ret.ref} prêt pour le SAV`, {
      description: restocked ? "Paire remise en stock." : "Paire mise de côté, le SAV décide.",
    });
  };

  return (
    <div className="space-y-4 rounded-lg border p-4">
      <div className="flex items-center gap-2 text-sm font-semibold">
        <PackageCheck className="size-4" />
        Contrôle de la paire
      </div>
      <RadioGroup value={condition} onValueChange={(v) => setCondition(v as ReturnCondition)} className="grid gap-2 sm:grid-cols-2">
        {(Object.keys(RETURN_CONDITION) as ReturnCondition[]).map((c) => (
          <RadioCard key={c} value={c} title={RETURN_CONDITION[c].label} description={RETURN_CONDITION[c].description} />
        ))}
      </RadioGroup>
      <div className="flex flex-wrap gap-4">
        <label className="flex items-center gap-2 text-sm">
          <Checkbox checked={originalBox} onCheckedChange={(v) => setOriginalBox(v === true)} />
          Boîte d'origine
        </label>
        <label className="flex items-center gap-2 text-sm">
          <Checkbox checked={tagsAttached} onCheckedChange={(v) => setTagsAttached(v === true)} />
          Étiquettes attachées
        </label>
      </div>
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
      <Button className="w-full" disabled={!condition || (needsNote && !note.trim())} onClick={submit}>
        <CheckCheck />
        Marquer prêt pour le remboursement
      </Button>
    </div>
  );
}

function RefundPanel({ ret, actor }: { ret: ReturnCase; actor: string }) {
  const { updateReturn } = useOps();
  const galaxus = isGalaxus(ret);
  const [method, setMethod] = React.useState<RefundMethod>(REFUND_POLICY.defaultMethod);
  const suggested = defaultRefund(ret.paid, method);
  const [amount, setAmount] = React.useState(suggested.amount.toFixed(2));
  const [correction, setCorrection] = React.useState("");
  const [refusing, setRefusing] = React.useState(false);
  const [refusal, setRefusal] = React.useState("");

  React.useEffect(() => setAmount(defaultRefund(ret.paid, method).amount.toFixed(2)), [method, ret.paid]);

  if (galaxus) {
    return (
      <div className="space-y-3 rounded-lg border p-4">
        <WaitingNote text="Galaxus rembourse le client lui-même. Confirmer à Galaxus que la paire est reçue et dans quel état." />
        <Button
          className="w-full"
          onClick={() => {
            updateReturn(ret.id, {
              state: "refunded",
              refund: { method: "original", gross: ret.paid, fee: 0, amount: ret.paid, correction: "Remboursé par Galaxus", by: actor, at: new Date().toISOString() },
            });
            toast.success(`${ret.ref} confirmé à Galaxus`);
          }}
        >
          <CheckCheck />
          Réception confirmée à Galaxus
        </Button>
      </div>
    );
  }

  const value = Number(amount.replace(",", "."));
  const valid = Number.isFinite(value) && value >= 0 && value <= ret.paid;
  const corrected = valid && Math.abs(value - suggested.amount) >= 0.01;
  const inspectionFlag = ret.inspection && ret.inspection.condition !== "ok";

  const refund = () => {
    updateReturn(ret.id, {
      state: "refunded",
      refund: {
        method,
        gross: ret.paid,
        fee: Math.round((ret.paid - value) * 100) / 100,
        amount: value,
        correction: corrected ? correction.trim() : null,
        by: actor,
        at: new Date().toISOString(),
      },
    });
    toast.success(`${chf(value)} remboursés`, { description: `${REFUND_METHOD[method].label} · client prévenu par mail (prototype)` });
  };

  return (
    <div className="space-y-4 rounded-lg border p-4">
      <div className="flex items-center gap-2 text-sm font-semibold">
        <Wallet className="size-4" />
        Remboursement
      </div>
      {inspectionFlag && (
        <p className="rounded-md border border-warning/30 bg-warning/5 px-3 py-2 text-sm">
          Contrôle : <strong>{RETURN_CONDITION[ret.inspection!.condition].label}</strong>
          {ret.inspection!.note ? ` · ${ret.inspection!.note.replace(/\.\s*$/, "")}` : ""}. Décide d'une retenue ou d'un refus.
        </p>
      )}
      <RadioGroup value={method} onValueChange={(v) => setMethod(v as RefundMethod)} className="grid gap-2">
        {(Object.keys(REFUND_METHOD) as RefundMethod[]).map((m) => (
          <RadioCard key={m} value={m} title={REFUND_METHOD[m].label} description={REFUND_METHOD[m].description} />
        ))}
      </RadioGroup>

      <div className="rounded-md bg-muted/60 px-3 py-2 text-sm">
        <div className="flex justify-between">
          <span className="text-muted-foreground">Payé</span>
          <span className="tabular-nums">{chf(ret.paid)}</span>
        </div>
        <div className="flex justify-between">
          <span className="text-muted-foreground">Frais de retour ({REFUND_POLICY.feePct} %)</span>
          <span className="tabular-nums">− {chf(suggested.fee)}</span>
        </div>
        <div className="mt-1 flex justify-between border-t pt-1 font-medium">
          <span>Montant proposé</span>
          <span className="tabular-nums">{chf(suggested.amount)}</span>
        </div>
      </div>

      <div className="grid gap-3 sm:grid-cols-[140px_1fr]">
        <div className="space-y-1.5">
          <Label htmlFor="refund-amount">Montant remboursé</Label>
          <Input
            id="refund-amount"
            inputMode="decimal"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            className={cn("tabular-nums", !valid && "border-danger")}
          />
        </div>
        {corrected && (
          <div className="space-y-1.5">
            <Label htmlFor="refund-why">Pourquoi ce montant ? (obligatoire)</Label>
            <Input id="refund-why" value={correction} onChange={(e) => setCorrection(e.target.value)} placeholder="Ex. défaut réel, sans frais" />
          </div>
        )}
      </div>

      {refusing ? (
        <div className="space-y-2 rounded-md border border-danger/30 p-3">
          <Label htmlFor="refuse-why">Motif du refus, envoyé au client</Label>
          <Textarea id="refuse-why" rows={2} value={refusal} onChange={(e) => setRefusal(e.target.value)} />
          <div className="flex gap-2">
            <Button variant="ghost" size="sm" onClick={() => setRefusing(false)}>
              Annuler
            </Button>
            <Button
              variant="destructive"
              size="sm"
              className="ml-auto"
              disabled={!refusal.trim()}
              onClick={() => {
                updateReturn(ret.id, { state: "refused", refusal: refusal.trim() });
                toast(`${ret.ref} refusé`);
              }}
            >
              Refuser le retour
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex gap-2">
          <Button variant="destructive-ghost" size="sm" onClick={() => setRefusing(true)}>
            <Ban />
            Refuser
          </Button>
          <Button className="ml-auto" disabled={!valid || (corrected && !correction.trim())} onClick={refund}>
            <Wallet />
            Rembourser {valid ? chf(value) : ""}
          </Button>
        </div>
      )}
    </div>
  );
}

function InspectionSummary({ ret }: { ret: ReturnCase }) {
  const i = ret.inspection!;
  return (
    <div className="rounded-lg border p-3 text-sm">
      <div className="mb-1 flex items-center gap-2">
        <span className="font-medium">Contrôle</span>
        <Badge tone={RETURN_CONDITION[i.condition].tone}>{RETURN_CONDITION[i.condition].label}</Badge>
        {i.restocked && <Badge tone="stock">Remise en stock</Badge>}
        <span className="ml-auto text-xs text-muted-foreground">
          {i.by} · {dateTimeLabel(i.at)}
        </span>
      </div>
      <div className="text-xs text-muted-foreground">
        {i.originalBox ? "Boîte d'origine" : "Sans boîte d'origine"} · {i.tagsAttached ? "étiquettes attachées" : "sans étiquettes"}
      </div>
      {i.note && <p className="mt-1">{i.note}</p>}
    </div>
  );
}

function RefundSummary({ ret }: { ret: ReturnCase }) {
  const r = ret.refund!;
  return (
    <div className="rounded-lg border border-success/30 bg-success/5 p-3 text-sm">
      <div className="flex items-center gap-2">
        <span className="font-medium">{chf(r.amount)} remboursés</span>
        <span className="text-muted-foreground">· {REFUND_METHOD[r.method].label}</span>
        <span className="ml-auto text-xs text-muted-foreground">
          {r.by} · {dateTimeLabel(r.at)}
        </span>
      </div>
      {r.fee > 0 && <div className="text-xs text-muted-foreground">Retenue {chf(r.fee)}</div>}
      {r.correction && <div className="text-xs text-muted-foreground">Note : {r.correction}</div>}
    </div>
  );
}

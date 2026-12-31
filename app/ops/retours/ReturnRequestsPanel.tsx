"use client";

import * as React from "react";
import { toast } from "sonner";
import { Check, Loader2, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { EmptyState } from "@/components/ops/patterns";
import { chf, dateLabel } from "../_lib/format";

/**
 * « Demandes à valider »: customer return requests made on the shop (Shopify status REQUESTED). Nothing is accepted
 * on its own: the SAV accepts (the return opens in « En route »; the customer buys his label at the Post, or gets
 * ours when the reason is on our side) or refuses (Shopify e-mails the customer the reason).
 */

type LabelChoice = "return_license" | "standard_license" | "none";

type RequestLine = {
  id: string;
  title: string;
  sku: string | null;
  variantTitle: string | null;
  quantity: number;
  returnReasonLabel: string | null;
  customerNote: string | null;
};

export type ReturnRequest = {
  returnId: string;
  returnName: string;
  createdAt: string | null;
  orderName: string;
  lineItems: RequestLine[];
  totalAmount: number | null;
  refundChoice?: "original_payment" | "store_credit" | null;
  defaultLabelMode?: LabelChoice;
  /** Delivered in the EU: the server never makes a Post label, the customer gets our return address by mail. */
  euDelivery?: boolean;
  /** EU withdrawal: a legal right for 14 days after delivery, refusable only when that period is over. */
  euWithdrawal?: boolean;
};

// The rule of 2026-12-20 (lib/sav/returnFees.ts): store credit +10, card in full.
const REFUND_CHOICE_LABEL = {
  store_credit: "Avoir magasin (+10 offerts)",
  original_payment: "Remboursement carte / TWINT (montant payé)",
} as const;

const REASONS = [
  { value: "RETURN_PERIOD_ENDED", label: "Délai de retour dépassé" },
  { value: "FINAL_SALE", label: "Article non retournable" },
  { value: "OTHER", label: "Autre raison" },
] as const;

const daysSince = (iso: string | null) => (iso ? Math.floor((Date.now() - Date.parse(iso)) / 86_400_000) : null);

export function ReturnRequestsPanel({
  rows,
  loading,
  onChanged,
}: {
  rows: ReturnRequest[] | null;
  loading: boolean;
  onChanged: () => void;
}) {
  const [busy, setBusy] = React.useState<string | null>(null);
  const [refusing, setRefusing] = React.useState<string | null>(null);
  const [reason, setReason] = React.useState<string>("OTHER");
  const [note, setNote] = React.useState("");
  // Label rule per request, default from the server (customer pays for a voluntary return, we pay for a defect).
  const [labelOverride, setLabelOverride] = React.useState<Record<string, LabelChoice>>({});
  const labelModeOf = (r: ReturnRequest) => labelOverride[r.returnId] ?? r.defaultLabelMode ?? "return_license";

  const act = async (r: ReturnRequest, action: "accept" | "decline") => {
    const labelMode = labelModeOf(r);
    if (
      action === "accept" &&
      !window.confirm(
        `Accepter le retour ${r.orderName} ? ` +
          (r.euDelivery
            ? "Commande livrée dans l'UE : pas d'étiquette. Le client reçoit par e-mail notre adresse de retour, l'envoi est à ses frais (sauf défaut ou mauvais article)."
            : labelMode === "none"
            ? "Le client reçoit les instructions par e-mail, sans étiquette."
            : labelMode === "standard_license"
              ? "Le client reçoit par e-mail notre étiquette prépayée (à nos frais)."
              : "Le client reçoit par e-mail l'étiquette La Poste : il paie l'envoi au guichet.")
      )
    )
      return;
    if (action === "decline" && !note.trim() && reason === "OTHER") {
      toast.error("Écris la raison du refus : le client la reçoit.");
      return;
    }
    setBusy(r.returnId);
    try {
      const res = await fetch("/api/ops/returns/requests", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ returnId: r.returnId, action, reason, note, labelMode }),
      });
      const d = await res.json();
      if (!res.ok || !d?.ok) throw new Error(d?.message ?? "Action impossible");
      toast.success(
        action === "accept"
          ? `${r.orderName} accepté${d.tracking ? ` · étiquette ${d.tracking}` : ""}`
          : `${r.orderName} refusé, client prévenu`
      );
      setRefusing(null);
      setNote("");
      onChanged();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  if (!rows?.length) {
    return (
      <EmptyState
        icon={Check}
        title={rows === null || loading ? "Chargement…" : "Aucune demande à valider"}
        description={rows === null ? undefined : "Les demandes de retour faites par les clients sur le site arrivent ici."}
      />
    );
  }

  return (
    <div className="space-y-3">
      {rows.map((r) => {
        const age = daysSince(r.createdAt);
        const isBusy = busy === r.returnId;
        return (
          <div key={r.returnId} className="rounded-lg border bg-card p-4">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0 space-y-1">
                <div className="flex items-center gap-2">
                  <span className="text-sm font-medium tabular-nums">{r.orderName}</span>
                  <span className="text-xs text-muted-foreground">
                    {r.createdAt ? `demandé le ${dateLabel(r.createdAt)}` : "date inconnue"}
                    {age != null ? ` · il y a ${age} j` : ""}
                  </span>
                  {age != null && age > 14 && <Badge tone="warning">plus de 14 jours</Badge>}
                  {r.euWithdrawal && <Badge tone="info">Rétractation UE : droit légal de 14 jours</Badge>}
                </div>
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <Badge tone={r.refundChoice ? "info" : "warning"}>
                    {r.refundChoice ? REFUND_CHOICE_LABEL[r.refundChoice] : "Choix avoir / remboursement non précisé"}
                  </Badge>
                  {r.euDelivery ? (
                    <span className="inline-flex h-7 items-center rounded-md border bg-background px-2 text-xs">
                      Livraison UE : sans étiquette, notre adresse de retour par e-mail
                    </span>
                  ) : (
                    <select
                      value={labelModeOf(r)}
                      onChange={(e) => setLabelOverride((prev) => ({ ...prev, [r.returnId]: e.target.value as LabelChoice }))}
                      className="h-7 rounded-md border bg-background px-2 text-xs"
                      aria-label="Étiquette de retour"
                    >
                      <option value="return_license">Étiquette La Poste, le client paie au guichet</option>
                      <option value="standard_license">Étiquette prépayée (à nos frais)</option>
                      <option value="none">Sans étiquette</option>
                    </select>
                  )}
                </div>
                {r.lineItems.map((l) => (
                  <div key={l.id} className="text-sm">
                    <span>{l.quantity > 1 ? `${l.quantity} × ` : ""}{l.title}</span>
                    {l.variantTitle && <span className="text-muted-foreground"> · {l.variantTitle}</span>}
                    {l.sku && <span className="text-xs text-muted-foreground"> · {l.sku}</span>}
                    <div className="text-xs text-muted-foreground">
                      Motif : {l.returnReasonLabel ?? "—"}
                      {l.customerNote ? ` · « ${l.customerNote} »` : ""}
                    </div>
                  </div>
                ))}
              </div>
              <div className="flex items-center gap-2">
                <span className="text-sm tabular-nums text-muted-foreground">{r.totalAmount != null ? chf(r.totalAmount) : ""}</span>
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={isBusy}
                  onClick={() => {
                    setRefusing(refusing === r.returnId ? null : r.returnId);
                    // An EU withdrawal can only be refused because the 14 days are over (the server checks it too).
                    setReason(r.euWithdrawal ? "RETURN_PERIOD_ENDED" : "OTHER");
                  }}
                >
                  <X />
                  Refuser
                </Button>
                <Button size="sm" disabled={isBusy} onClick={() => void act(r, "accept")}>
                  {isBusy ? <Loader2 className="animate-spin" /> : <Check />}
                  Accepter
                </Button>
              </div>
            </div>
            {refusing === r.returnId && (
              <div className="mt-3 flex flex-wrap items-center gap-2 border-t pt-3">
                <select
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  className="h-8 rounded-md border bg-background px-2 text-sm"
                >
                  {REASONS.filter((x) => !r.euWithdrawal || x.value === "RETURN_PERIOD_ENDED").map((x) => (
                    <option key={x.value} value={x.value}>
                      {x.label}
                    </option>
                  ))}
                </select>
                {r.euWithdrawal && (
                  <p className="w-full text-xs text-muted-foreground">
                    Rétractation UE : seul motif de refus possible, plus de 14 jours après la livraison. Sinon accepter : l&apos;état de l&apos;article se contrôle à l&apos;arrivée du colis.
                  </p>
                )}
                <Input
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  placeholder="Message au client (il le reçoit par e-mail)"
                  className="h-8 flex-1 text-sm"
                />
                <Button size="sm" variant="destructive" disabled={isBusy} onClick={() => void act(r, "decline")}>
                  {isBusy ? <Loader2 className="animate-spin" /> : <X />}
                  Confirmer le refus
                </Button>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

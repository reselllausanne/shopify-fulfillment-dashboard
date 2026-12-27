"use client";

import * as React from "react";
import { toast } from "sonner";
import { ArrowUpRight, Loader2, RefreshCw, SearchCheck, Wrench } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/input";
import { Checkbox, Label, RadioCard, RadioGroup } from "@/components/ui/misc";
import { chf, dateTimeLabel } from "../_lib/format";
import { CONDITION, type Condition, type LiveReturn, type SavCleanupAction } from "./live";

/**
 * « À remettre à plat » inside a return: why it is flagged, the « Vérifier » read (Shopify, La Poste, Gorgias, our
 * journal, the warehouse) with a suggested decision, and the SAV actions. Each action shows its preview (what changes
 * here, what would change on Shopify) before the confirmation. Never a refund from here.
 */

const LABEL: Record<SavCleanupAction, string> = {
  close_done: "Fermer (déjà traité)",
  close_no_refund: "Fermer sans remboursement",
  reopen: "Rouvrir",
  mark_received: "Marquer reçu/contrôlé",
  cancel: "Annuler le retour",
};

type Check = {
  at: string;
  facts: {
    shopify: {
      found: boolean;
      status: string | null;
      closedAt: string | null;
      orderCancelledAt: string | null;
      financialStatus: string | null;
      refundsSinceReturn: Array<{ at: string; amount: number; currency: string; method: string; note: string | null }>;
      storeCreditsSinceReturn: Array<{ at: string; amount: number; currency: string }>;
    } | null;
    parcel: { status: string | null; text: string | null; lastScanAt: string | null } | null;
    receivedHere: { at: string | null; how: string } | null;
  };
  suggestion: { text: string; action: string | null };
  shopifyError: string | null;
  parcelError: string | null;
  tracking: string | null;
  audit: Array<{ at: string | null; text: string }>;
  warehouse: Array<{ at: string; text: string; status: string }>;
  gorgias: { error: string | null; tickets: Array<{ id: number; subject: string | null; status: string | null; updatedAt: string | null; url: string; messages: Array<{ at: string | null; who: string; text: string }> }> };
};

type Plan = { label: string; local: string; shopify: { mutation: string; description: string } | null; shopifyNote: string; shopifyEnabled: boolean };

const when = (iso: string | null | undefined) => (iso ? dateTimeLabel(iso) : "?");

export function SavCleanupPanel({ ret, onDone }: { ret: LiveReturn; onDone: () => void }) {
  const [check, setCheck] = React.useState<Check | null>(null);
  const [checking, setChecking] = React.useState(false);
  const [action, setAction] = React.useState<SavCleanupAction | null>(null);

  const verify = async (fresh = false) => {
    setChecking(true);
    try {
      const res = await fetch(`/api/ops/returns/${ret.id}/check${fresh ? "?fresh=1" : ""}`, { cache: "no-store" });
      const d = await res.json();
      if (!d?.ok) throw new Error(d?.message ?? "Vérification impossible");
      setCheck(d.check);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setChecking(false);
    }
  };

  return (
    <div className="space-y-3 rounded-lg border border-warning/40 p-4">
      <div className="flex items-center gap-2 text-sm font-semibold">
        <Wrench className="size-4" />
        Remettre à plat
      </div>
      {ret.cleanup.length > 0 && (
        <ul className="list-disc space-y-1 pl-5 text-sm text-warning">
          {ret.cleanup.map((c, i) => (
            <li key={i}>{c.text}</li>
          ))}
        </ul>
      )}
      {ret.savCleanup && (
        <p className="text-xs text-muted-foreground">
          Dernière action SAV : {LABEL[ret.savCleanup.action as SavCleanupAction] ?? ret.savCleanup.action} ({ret.savCleanup.reason}), {ret.savCleanup.by}, {when(ret.savCleanup.at)}
        </p>
      )}

      {!check ? (
        <Button variant="secondary" size="sm" onClick={() => verify()} disabled={checking}>
          {checking ? <Loader2 className="animate-spin" /> : <SearchCheck />}
          Vérifier (Shopify, La Poste, Gorgias)
        </Button>
      ) : (
        <CheckView check={check} onRefresh={() => verify(true)} refreshing={checking} />
      )}

      {ret.savActions.length > 0 && (
        <div className="flex flex-wrap gap-2 border-t pt-3">
          {ret.savActions.map((a) => (
            <Button key={a} size="sm" variant={check?.suggestion.action === a ? "default" : "secondary"} onClick={() => setAction(action === a ? null : a)}>
              {LABEL[a]}
            </Button>
          ))}
        </div>
      )}
      {action && <ActionForm key={action} ret={ret} action={action} onDone={onDone} onCancel={() => setAction(null)} />}
    </div>
  );
}

function CheckView({ check, onRefresh, refreshing }: { check: Check; onRefresh: () => void; refreshing: boolean }) {
  const sh = check.facts.shopify;
  const p = check.facts.parcel;
  return (
    <div className="space-y-3 text-sm">
      <div className="rounded-md border border-primary/30 bg-primary/5 px-3 py-2">
        <div className="text-xs font-medium uppercase text-muted-foreground">Décision suggérée</div>
        <div className="font-medium">{check.suggestion.text}</div>
      </div>

      <Section title="Shopify">
        {check.shopifyError ? (
          <p className="text-danger">Lecture impossible : {check.shopifyError}</p>
        ) : !sh ? (
          <p className="text-muted-foreground">Pas un retour Shopify.</p>
        ) : !sh.found ? (
          <p>Retour introuvable sur Shopify.</p>
        ) : (
          <>
            <p>
              Retour : <strong>{sh.status}</strong>
              {sh.closedAt ? `, fermé le ${when(sh.closedAt)}` : ""} · commande {sh.financialStatus ?? "?"}
              {sh.orderCancelledAt ? `, annulée le ${when(sh.orderCancelledAt)}` : ""}
            </p>
            {sh.refundsSinceReturn.length ? (
              sh.refundsSinceReturn.map((r, i) => (
                <p key={i}>
                  Remboursé {chf(r.amount)} ({r.method}) le {when(r.at)}
                  {r.note ? ` · ${r.note}` : ""}
                </p>
              ))
            ) : (
              <p className="text-muted-foreground">Aucun remboursement depuis l&apos;ouverture du retour.</p>
            )}
            {sh.storeCreditsSinceReturn.map((c, i) => (
              <p key={i}>
                Avoir crédité {chf(c.amount)} le {when(c.at)}
              </p>
            ))}
          </>
        )}
      </Section>

      <Section title="Colis retour (La Poste)">
        {!check.tracking ? (
          <p className="text-muted-foreground">Aucune étiquette retour.</p>
        ) : check.parcelError ? (
          <p className="text-muted-foreground">
            {check.tracking} : {check.parcelError}
          </p>
        ) : (
          <p>
            {check.tracking} : <strong>{p?.text ?? p?.status ?? "?"}</strong>
            {p?.lastScanAt ? ` (dernier scan ${when(p.lastScanAt)})` : ""}
          </p>
        )}
        {check.facts.receivedHere && (
          <p>
            Reçu chez nous : {check.facts.receivedHere.how}
            {check.facts.receivedHere.at ? `, ${when(check.facts.receivedHere.at)}` : ""}
          </p>
        )}
        {check.warehouse.map((w, i) => (
          <p key={i} className="text-xs text-muted-foreground">
            Entrepôt {when(w.at)} : {w.text} ({w.status})
          </p>
        ))}
      </Section>

      <Section title="Gorgias (e-mails du client)">
        {check.gorgias.error ? (
          <p className="text-muted-foreground">{check.gorgias.error}</p>
        ) : !check.gorgias.tickets.length ? (
          <p className="text-muted-foreground">Aucun ticket pour ce client.</p>
        ) : (
          check.gorgias.tickets.map((t) => (
            <div key={t.id} className="space-y-1 rounded border px-2 py-1.5">
              <a href={t.url} target="_blank" rel="noreferrer" className="flex items-center gap-1 font-medium hover:underline">
                {t.subject ?? `Ticket ${t.id}`} <ArrowUpRight className="size-3" />
              </a>
              <div className="text-xs text-muted-foreground">
                {t.status} · {when(t.updatedAt)}
              </div>
              {t.messages.map((m, i) => (
                <p key={i} className="whitespace-pre-line text-xs">
                  <strong>{m.who}</strong> ({when(m.at)}) : {m.text}
                </p>
              ))}
            </div>
          ))
        )}
      </Section>

      <Section title="Historique du dossier">
        {check.audit.length ? (
          check.audit.map((a, i) => (
            <p key={i} className="text-xs">
              <span className="text-muted-foreground">{when(a.at)}</span> {a.text}
            </p>
          ))
        ) : (
          <p className="text-muted-foreground">Vide.</p>
        )}
      </Section>

      <div className="flex items-center gap-2 text-xs text-muted-foreground">
        Lu le {when(check.at)}
        <Button variant="ghost" size="sm" onClick={onRefresh} disabled={refreshing}>
          {refreshing ? <Loader2 className="animate-spin" /> : <RefreshCw />}
          Relire
        </Button>
      </div>
    </div>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="space-y-1">
      <div className="text-xs font-medium uppercase text-muted-foreground">{title}</div>
      {children}
    </div>
  );
}

function ActionForm({ ret, action, onDone, onCancel }: { ret: LiveReturn; action: SavCleanupAction; onDone: () => void; onCancel: () => void }) {
  const [reason, setReason] = React.useState("");
  const [condition, setCondition] = React.useState<Condition | "">("");
  const [boxOk, setBoxOk] = React.useState(true);
  // Cancelling only here leaves the return open on Shopify, and the same article can then not get a new return.
  const [withShopify, setWithShopify] = React.useState(action === "cancel" && ret.platform === "shopify");
  const [plan, setPlan] = React.useState<Plan | null>(null);
  const [busy, setBusy] = React.useState(false);
  const opKey = React.useMemo(() => `${ret.id}-${action}-${Date.now().toString(36)}`, [ret.id, action]);

  const send = async (confirm: boolean) => {
    setBusy(true);
    try {
      const res = await fetch(`/api/ops/returns/${ret.id}/sav`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, reason, condition: condition || null, boxOk, withShopify, confirm, opKey }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok || d?.ok === false) throw new Error(String(d?.message || `Erreur ${res.status}`));
      if (!confirm) {
        setPlan(d.plan);
        return;
      }
      toast.success(`${ret.orderName} : ${LABEL[action]}`, { description: d.repeated ? "Déjà fait, rien de changé." : undefined });
      onDone();
      onCancel();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const ready = reason.trim().length >= 3 && (action !== "mark_received" || condition !== "");
  return (
    <div className="space-y-3 rounded-md border p-3">
      {action === "mark_received" && (
        <>
          <p className="text-xs text-muted-foreground">
            Seulement si le colis est vraiment ici (scan entrepôt ou La Poste « livré »). Sinon : « Demandes à Théo ».
          </p>
          <RadioGroup value={condition} onValueChange={(v) => { setCondition(v as Condition); setPlan(null); }} className="grid gap-2 sm:grid-cols-2">
            {(Object.keys(CONDITION) as Condition[]).map((c) => (
              <RadioCard key={c} value={c} title={CONDITION[c].label} description={c === "ok" ? "Comme neuve. Reste de côté jusqu'à la remise en stock." : CONDITION[c].description} />
            ))}
          </RadioGroup>
          <label className="flex items-center gap-2 text-sm">
            <Checkbox checked={boxOk} onCheckedChange={(v) => setBoxOk(v === true)} />
            Boîte d&apos;origine en bon état
          </label>
        </>
      )}
      <div className="space-y-1.5">
        <Label htmlFor="sav-reason">Raison (obligatoire, gardée dans l&apos;historique)</Label>
        <Textarea
          id="sav-reason"
          rows={2}
          value={reason}
          onChange={(e) => { setReason(e.target.value); setPlan(null); }}
          placeholder="Ex. remboursé à la main le 12.11 (Shopify), client prévenu dans Gorgias"
        />
      </div>
      {action !== "mark_received" && ret.platform === "shopify" && (
        <label className="flex items-center gap-2 text-sm">
          <Checkbox checked={withShopify} onCheckedChange={(v) => { setWithShopify(v === true); setPlan(null); }} />
          Aussi sur Shopify (si les actions Shopify sont allumées)
        </label>
      )}
      {plan && (
        <div className="space-y-1 rounded-md bg-muted px-3 py-2 text-sm">
          <p>{plan.local}</p>
          <p className={plan.shopify && withShopify ? "font-medium" : "text-muted-foreground"}>{plan.shopifyNote}</p>
          <p className="text-xs text-muted-foreground">Aucun remboursement n&apos;est fait par ce bouton.</p>
        </div>
      )}
      <div className="flex gap-2">
        <Button variant="ghost" size="sm" onClick={onCancel}>
          Annuler
        </Button>
        {!plan ? (
          <Button size="sm" className="ml-auto" disabled={!ready || busy} onClick={() => send(false)}>
            {busy && <Loader2 className="animate-spin" />}
            Voir ce qui va se passer
          </Button>
        ) : (
          <Button size="sm" className="ml-auto" disabled={!ready || busy} onClick={() => send(true)}>
            {busy && <Loader2 className="animate-spin" />}
            Confirmer : {LABEL[action]}
          </Button>
        )}
      </div>
    </div>
  );
}

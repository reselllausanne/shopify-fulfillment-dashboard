"use client";

import * as React from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { toast } from "sonner";
import {
  ArrowLeft,
  ArrowRight,
  Check,
  CircleCheck,
  Download,
  Info,
  Loader2,
  Mail,
  ScanLine,
  Search,
  Tag,
  TriangleAlert,
  Truck,
} from "lucide-react";
import { cn } from "@/lib/cn";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input, Textarea } from "@/components/ui/input";
import { Checkbox, Label, RadioCard, RadioGroup, Segmented } from "@/components/ui/misc";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { isEuCountry } from "@/shopify/returns/restockingFee";
import { chf } from "../../_lib/format";
import { REFUND_POLICY } from "../../_lib/vocabulary";
import { PageBody, TopBar } from "../../_components/parts";

const STEPS = ["Commande", "Articles", "Conditions", "Confirmer"];

const REASONS = [
  { value: "SIZE_CHANGE", label: "Taille ne va pas" },
  { value: "CHANGE_OF_MIND", label: "Rétractation" },
  { value: "DEFECTIVE_ITEM", label: "Défaut" },
  { value: "WRONG_ITEM_RECEIVED", label: "Mauvais article reçu" },
  { value: "NON_CONFORMITY", label: "Ne correspond pas à l'annonce" },
  { value: "OTHER", label: "Autre" },
] as const;
/** Our fault: the return is on us, whatever the customer wants back (the choice of label stays open below). */
const OUR_FAULT = new Set(["DEFECTIVE_ITEM", "WRONG_ITEM_RECEIVED", "NON_CONFORMITY"]);
const reasonLabel = (v: string) => REASONS.find((r) => r.value === v)?.label ?? v;

type LabelMode = "return_license" | "standard_license" | "none";
const LABEL_MODES: Record<LabelMode, { title: string; short: string; description: string }> = {
  return_license: {
    title: "Étiquette La Poste, à payer par le client",
    short: "Étiquette La Poste (client paie)",
    description: "Étiquette avec code-barres et suivi, sans affranchissement : le client paie l'envoi au guichet. Pour un remboursement sur carte.",
  },
  standard_license: {
    title: "Étiquette prépayée par nous",
    short: "Étiquette prépayée",
    description: "Étiquette sur notre licence d'envoi La Poste, gratuite pour le client. Pour un avoir, un échange ou une erreur de notre part.",
  },
  none: {
    title: "Pas d'étiquette",
    short: "Sans étiquette",
    description: "Le client renvoie à ses frais, sans étiquette. Shopify lui envoie les instructions de retour.",
  },
};

type CustomerChoice = "card" | "store_credit" | "exchange";
const CHOICES: Record<CustomerChoice, { title: string; description: string; label: LabelMode }> = {
  card: {
    title: "Remboursement sur carte / TWINT / facture",
    description: "Prix remboursé en entier après contrôle du colis. Le client paie l'envoi du retour.",
    label: "return_license",
  },
  store_credit: {
    title: "Avoir (bon d'achat)",
    description: "Prix + bonus en avoir après contrôle du colis. Étiquette prépayée.",
    label: "standard_license",
  },
  exchange: {
    title: "Échange de taille",
    description: "Étiquette prépayée. Une fois le retour ouvert, choisir la nouvelle taille sur sa fiche (bouton Échange).",
    label: "standard_license",
  },
};

type FeeChoice = "default" | "none" | "custom";

type ReturnableItem = {
  fulfillmentLineItemId: string;
  lineItemId: string;
  sku: string | null;
  title: string;
  quantity: number;
  unitAmount: number | null;
  currencyCode: string | null;
};

type ExistingReturn = { externalReturnId: string; productTitle: string | null; localStatus: string | null; createdAt: string };

type Lookup = {
  orderId: string;
  orderName: string;
  items: ReturnableItem[];
  existingReturns?: ExistingReturn[];
  /** Delivery country of the order, when Shopify has it. */
  countryCode?: string | null;
  /** Fee the server applies when none is chosen: the shop rule (env override wins), none in the EU. */
  defaultRestockingFeePercent?: number;
};

type Created = {
  name: string;
  returnLabelUrl: string | null;
  returnTrackingNumber: string | null;
};

function StepNav({ step }: { step: number }) {
  return (
    <ol className="mb-6 flex items-center gap-2 text-sm">
      {STEPS.map((s, i) => (
        <li key={s} className="flex items-center gap-2">
          <span
            className={cn(
              "flex size-6 items-center justify-center rounded-full border text-xs font-semibold",
              i < step && "border-primary bg-primary text-primary-foreground",
              i === step && "border-primary text-primary",
              i > step && "text-muted-foreground",
            )}
          >
            {i < step ? <Check className="size-3.5" /> : i + 1}
          </span>
          <span className={cn("hidden sm:inline", i === step ? "font-medium" : "text-muted-foreground")}>{s}</span>
          {i < STEPS.length - 1 && <span className="mx-1 h-px w-6 bg-border sm:w-10" />}
        </li>
      ))}
    </ol>
  );
}

async function postJson<T>(url: string, body: unknown): Promise<T> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data?.ok === false) {
    throw new Error(String(data?.message || `Erreur ${res.status}`));
  }
  return data as T;
}

function lookupErrorMessage(message: string) {
  if (/not found|no order/i.test(message)) return "Commande introuvable sur Shopify.";
  if (/no returnable|nothing to return/i.test(message)) return "Aucun article retournable sur cette commande.";
  return message;
}

function NewReturn() {
  const params = useSearchParams();
  const [step, setStep] = React.useState(0);
  const [orderNumber, setOrderNumber] = React.useState(params.get("numero") ?? "");
  const [lookup, setLookup] = React.useState<Lookup | null>(null);
  const [lookupError, setLookupError] = React.useState<string | null>(null);
  const [loading, setLoading] = React.useState(false);

  const [picked, setPicked] = React.useState<Record<string, number>>({});
  const [reasons, setReasons] = React.useState<Record<string, string>>({});
  const [fee, setFee] = React.useState<FeeChoice>("default");
  const [customFee, setCustomFee] = React.useState("");
  const [labelMode, setLabelMode] = React.useState<LabelMode>("return_license");
  const [choice, setChoiceState] = React.useState<CustomerChoice>("card");
  const labelFor = (c: CustomerChoice, why: Record<string, string>): LabelMode => (Object.values(why).some((r) => OUR_FAULT.has(r)) ? "standard_license" : CHOICES[c].label);
  const setChoice = (c: CustomerChoice) => {
    setChoiceState(c);
    setLabelMode(labelFor(c, reasons));
  };
  const setReason = (id: string, value: string) => {
    const next = { ...reasons, [id]: value };
    setReasons(next);
    setLabelMode(labelFor(choice, next));
  };
  const [note, setNote] = React.useState("");

  const [submitting, setSubmitting] = React.useState(false);
  const [submitError, setSubmitError] = React.useState<string | null>(null);
  const [created, setCreated] = React.useState<Created | null>(null);

  const search = async () => {
    const n = orderNumber.trim();
    if (!n) return;
    setLoading(true);
    setLookupError(null);
    setLookup(null);
    setPicked({});
    setReasons({});
    try {
      const data = await postJson<Lookup>("/api/ops/returns/returnable", { orderNumber: n });
      setLookup(data);
      if (data.items.length === 1) setPicked({ [data.items[0].fulfillmentLineItemId]: data.items[0].quantity });
      if (data.items.length === 0) setLookupError("Aucun article retournable sur cette commande.");
    } catch (e) {
      setLookupError(lookupErrorMessage(e instanceof Error ? e.message : String(e)));
    } finally {
      setLoading(false);
    }
  };

  const autoSearched = React.useRef(false);
  React.useEffect(() => {
    if (autoSearched.current || !orderNumber.trim()) return;
    autoSearched.current = true;
    void search();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const items = lookup?.items ?? [];
  const selected = items.filter((it) => (picked[it.fulfillmentLineItemId] ?? 0) > 0);
  const eu = isEuCountry(lookup?.countryCode);
  // The rule for this order as the server applies it (env override, EU in full); the code's rule if it said nothing.
  const ruleFee = lookup?.defaultRestockingFeePercent ?? (eu ? 0 : REFUND_POLICY.feePct);
  const feePercent = fee === "default" ? ruleFee : fee === "none" ? 0 : Number(customFee);
  const feeValid = Number.isFinite(feePercent) && feePercent >= 0 && feePercent <= 100 && (fee !== "custom" || customFee.trim() !== "");
  const gross = selected.reduce((s, it) => s + (it.unitAmount ?? 0) * (picked[it.fulfillmentLineItemId] ?? 0), 0);
  const feeAmount = Math.round(gross * feePercent) / 100;

  const canNext =
    (step === 0 && !!lookup && items.length > 0) ||
    (step === 1 && selected.length > 0 && selected.every((it) => reasons[it.fulfillmentLineItemId])) ||
    (step === 2 && feeValid);

  const submit = async () => {
    if (!lookup || submitting) return;
    setSubmitting(true);
    setSubmitError(null);
    try {
      const first = reasons[selected[0].fulfillmentLineItemId] ?? "OTHER";
      const data = await postJson<Created>("/api/ops/returns/open", {
        orderNumber: lookup.orderName,
        reason: first,
        details: note.trim(),
        labelMode,
        customerChoice: choice,
        // Rule chosen: sent empty, the server applies its own rule for this order.
        restockingFeePercent: fee === "default" ? undefined : feePercent,
        items: selected.map((it) => ({
          fulfillmentLineItemId: it.fulfillmentLineItemId,
          quantity: picked[it.fulfillmentLineItemId],
          reason: reasons[it.fulfillmentLineItemId],
        })),
      });
      setCreated(data);
      toast.success(`Retour ${data.name} ouvert sur Shopify`);
    } catch (e) {
      setSubmitError(e instanceof Error ? e.message : String(e));
    } finally {
      setSubmitting(false);
    }
  };

  if (created && lookup) {
    return (
      <PageBody className="max-w-2xl">
        <Card className="p-8 text-center">
          <div className="mx-auto mb-4 flex size-12 items-center justify-center rounded-full bg-success/10">
            <CircleCheck className="size-6 text-success" />
          </div>
          <h1 className="text-lg font-semibold">Retour {created.name} ouvert</h1>
          <p className="mx-auto mt-1 max-w-md text-sm text-muted-foreground">
            Commande {lookup.orderName}, {selected.length > 1 ? `${selected.length} articles` : "1 article"}.{" "}
            {labelMode === "none"
              ? "Shopify a envoyé les instructions de retour au client, sans étiquette."
              : labelMode === "standard_license"
                ? "Le client a reçu par mail l'étiquette prépayée et la marche à suivre."
                : "Le client a reçu par mail l'étiquette La Poste (envoi à sa charge) et la marche à suivre."}
            {choice === "exchange" ? " Ouvrir maintenant la fiche du retour pour choisir la nouvelle taille (bouton Échange)." : ""}
          </p>
          {created.returnTrackingNumber && (
            <div className="mx-auto mt-4 inline-flex items-center gap-2 rounded-md border px-3 py-1.5 text-sm">
              <Truck className="size-4 text-muted-foreground" />
              <span className="tabular-nums">{created.returnTrackingNumber}</span>
            </div>
          )}
          <div className="mx-auto mt-6 flex max-w-md items-start gap-2.5 rounded-lg border border-info/25 bg-info/[0.06] p-3 text-left text-sm">
            <ScanLine className="mt-0.5 size-4 shrink-0 text-info" />
            À l&apos;arrivée du colis, l&apos;entrepôt le scanne sur la page Retours : il est reconnu par son n° de suivi
            ou sa commande.
          </div>
          <div className="mt-6 flex flex-wrap justify-center gap-2">
            {created.returnLabelUrl && (
              <Button asChild>
                <a href={created.returnLabelUrl} target="_blank" rel="noreferrer">
                  <Download />
                  Étiquette PDF
                </a>
              </Button>
            )}
            <Button variant="secondary" asChild>
              <Link href="/ops/retours">Voir les retours</Link>
            </Button>
            <Button
              variant="ghost"
              onClick={() => {
                setCreated(null);
                setLookup(null);
                setOrderNumber("");
                setNote("");
                setStep(0);
              }}
            >
              Ouvrir un autre retour
            </Button>
          </div>
        </Card>
      </PageBody>
    );
  }

  return (
    <PageBody className="max-w-3xl">
      <h1 className="mb-1 text-xl font-semibold tracking-tight">Ouvrir un retour</h1>
      <p className="mb-6 text-sm text-muted-foreground">
        Commandes Shopify. Le retour est créé sur Shopify et le client reçoit le mail. Les retours Galaxus et Decathlon sont
        ouverts par la plateforme.
      </p>
      <StepNav step={step} />

      <Card className="overflow-hidden">
        <div className="p-5">
          {step === 0 && (
            <div className="space-y-4">
              <form
                className="flex gap-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  void search();
                }}
              >
                <div className="relative flex-1">
                  <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
                  <Input
                    autoFocus
                    value={orderNumber}
                    onChange={(e) => setOrderNumber(e.target.value)}
                    placeholder="N° de commande Shopify, ex. 7965"
                    className="h-10 pl-9"
                  />
                </div>
                <Button type="submit" className="h-10" disabled={loading || !orderNumber.trim()}>
                  {loading ? <Loader2 className="animate-spin" /> : <Search />}
                  Chercher
                </Button>
              </form>
              {lookupError && (
                <div className="flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/[0.06] p-3 text-sm">
                  <TriangleAlert className="mt-0.5 size-4 shrink-0 text-destructive" />
                  {lookupError}
                </div>
              )}
              {lookup && items.length > 0 && (
                <div className="rounded-lg border p-3">
                  <div className="flex items-center gap-2">
                    <span className="font-medium tabular-nums">{lookup.orderName}</span>
                    <Badge tone="outline">Shopify</Badge>
                    <span className="ml-auto text-xs text-muted-foreground">
                      {items.length} article{items.length > 1 ? "s" : ""} retournable{items.length > 1 ? "s" : ""}
                    </span>
                  </div>
                  <ul className="mt-2 space-y-1 text-sm text-muted-foreground">
                    {items.map((it) => (
                      <li key={it.fulfillmentLineItemId} className="flex gap-2">
                        <span className="truncate">{it.title}</span>
                        <span className="ml-auto shrink-0 tabular-nums">
                          {it.quantity > 1 ? `${it.quantity} × ` : ""}
                          {it.unitAmount != null ? chf(it.unitAmount) : "?"}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {lookup && (lookup.existingReturns?.length ?? 0) > 0 && (
                <div className="flex items-start gap-2 rounded-lg border border-warning/30 bg-warning/[0.08] p-3 text-sm">
                  <TriangleAlert className="mt-0.5 size-4 shrink-0 text-warning" />
                  <div>
                    <div className="font-medium">Déjà {lookup.existingReturns!.length} retour(s) sur cette commande</div>
                    <ul className="mt-1 space-y-0.5 text-muted-foreground">
                      {lookup.existingReturns!.map((r) => (
                        <li key={r.externalReturnId}>
                          {new Date(r.createdAt).toLocaleDateString("fr-CH")} · {r.productTitle ?? "Article"} ·{" "}
                          {r.localStatus === "pending_receipt" ? "en attente du colis" : r.localStatus ?? "?"}
                        </li>
                      ))}
                    </ul>
                    <div className="mt-1 text-muted-foreground">Vérifie avant d&apos;en ouvrir un deuxième.</div>
                  </div>
                </div>
              )}
            </div>
          )}

          {step === 1 && lookup && (
            <div className="space-y-3">
              <div className="text-sm text-muted-foreground">
                Commande <span className="font-medium text-foreground">{lookup.orderName}</span>. Coche les articles
                retournés et indique le motif.
              </div>
              {items.map((it) => {
                const id = it.fulfillmentLineItemId;
                const qty = picked[id] ?? 0;
                const checked = qty > 0;
                return (
                  <div key={id} className={cn("rounded-lg border p-3 transition-colors", checked && "border-primary/60 bg-primary/[0.03]")}>
                    <label className="flex cursor-pointer items-center gap-3">
                      <Checkbox
                        checked={checked}
                        onCheckedChange={(v) => setPicked((p) => ({ ...p, [id]: v ? it.quantity : 0 }))}
                      />
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-sm font-medium">{it.title}</div>
                        {it.sku && <div className="truncate text-xs text-muted-foreground">{it.sku}</div>}
                      </div>
                      <span className="w-24 text-right text-sm tabular-nums">
                        {it.unitAmount != null ? chf(it.unitAmount) : "?"}
                      </span>
                    </label>
                    {checked && (
                      <div className="mt-3 flex flex-wrap items-end gap-4 pl-7">
                        <div className="grid gap-1.5">
                          <Label>Motif</Label>
                          <Select value={reasons[id] ?? ""} onValueChange={(v) => setReason(id, v)}>
                            <SelectTrigger className="w-64">
                              <SelectValue placeholder="Choisir un motif" />
                            </SelectTrigger>
                            <SelectContent>
                              {REASONS.map((r) => (
                                <SelectItem key={r.value} value={r.value}>
                                  {r.label}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        </div>
                        {it.quantity > 1 && (
                          <div className="grid gap-1.5">
                            <Label>Quantité</Label>
                            <Input
                              type="number"
                              min={1}
                              max={it.quantity}
                              value={qty}
                              onChange={(e) =>
                                setPicked((p) => ({
                                  ...p,
                                  [id]: Math.min(it.quantity, Math.max(1, Number(e.target.value) || 1)),
                                }))
                              }
                              className="w-20"
                            />
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {step === 2 && (
            <div className="space-y-5">
              <div className="grid gap-1.5">
                <Label className="block">Frais de retour (retenus sur un remboursement carte)</Label>
                <div className="flex flex-wrap items-center gap-3">
                  <Segmented
                    value={fee}
                    onChange={setFee}
                    options={[
                      { value: "default", label: eu ? "0 % (client UE)" : `${ruleFee} % (règle)` },
                      { value: "none", label: "Aucun" },
                      { value: "custom", label: "Autre" },
                    ]}
                  />
                  {fee === "custom" && (
                    <div className="flex items-center gap-1.5">
                      <Input
                        type="number"
                        min={0}
                        max={100}
                        value={customFee}
                        onChange={(e) => setCustomFee(e.target.value)}
                        className="h-8 w-20"
                        autoFocus
                      />
                      <span className="text-sm text-muted-foreground">%</span>
                    </div>
                  )}
                </div>
                <p className="text-xs text-muted-foreground">
                  {eu
                    ? `Client livré dans l'UE${lookup?.countryCode ? ` (${lookup.countryCode})` : ""} : remboursement intégral, sans frais.`
                    : `Règle du 20.12 : carte ou TWINT intégral (étiquette au client), avoir +${REFUND_POLICY.storeCreditBonusChf} CHF avec étiquette offerte. Le client choisit au remboursement.`}
                </p>
              </div>
              <div className="grid gap-1.5">
                <Label className="block">Ce que le client veut</Label>
                <RadioGroup value={choice} onValueChange={(v) => setChoice(v as CustomerChoice)} className="grid gap-2">
                  {(Object.keys(CHOICES) as CustomerChoice[]).map((c) => (
                    <RadioCard
                      key={c}
                      value={c}
                      icon={<Tag className="size-4 text-muted-foreground" />}
                      title={c === "store_credit" && !eu ? `${CHOICES[c].title} +${REFUND_POLICY.storeCreditBonusChf} CHF` : CHOICES[c].title}
                      description={CHOICES[c].description}
                    />
                  ))}
                </RadioGroup>
                <p className="text-xs text-muted-foreground">
                  Le client reçoit le mail qui correspond à ce choix, dans sa langue, avec l&apos;étiquette.
                </p>
              </div>
              <div className="grid gap-1.5">
                <Label className="block">Étiquette envoyée au client</Label>
                <RadioGroup value={labelMode} onValueChange={(v) => setLabelMode(v as LabelMode)} className="grid gap-2">
                  {(Object.keys(LABEL_MODES) as LabelMode[]).map((m) => (
                    <RadioCard
                      key={m}
                      value={m}
                      icon={
                        m === "none" ? (
                          <Truck className="size-4 text-muted-foreground" />
                        ) : (
                          <Tag className="size-4 text-muted-foreground" />
                        )
                      }
                      title={LABEL_MODES[m].title}
                      description={LABEL_MODES[m].description}
                    />
                  ))}
                </RadioGroup>
              </div>
              <div className="grid gap-1.5">
                <Label>Note (enregistrée sur le retour Shopify)</Label>
                <Textarea value={note} onChange={(e) => setNote(e.target.value)} placeholder="Ex. client souhaite un échange en EU 40" />
              </div>
            </div>
          )}

          {step === 3 && lookup && (
            <div className="space-y-4">
              <div className="grid gap-3 rounded-lg border p-4 text-sm sm:grid-cols-3">
                <div>
                  <div className="text-xs text-muted-foreground">Commande</div>
                  <div className="font-medium tabular-nums">{lookup.orderName}</div>
                </div>
                <div>
                  <div className="text-xs text-muted-foreground">Étiquette</div>
                  <div className="font-medium">{LABEL_MODES[labelMode].short}</div>
                </div>
                <div>
                  <div className="text-xs text-muted-foreground">Frais de retour</div>
                  <div className="font-medium">{feePercent > 0 ? `${feePercent} %` : "Aucun"}</div>
                </div>
              </div>
              <div className="space-y-2">
                {selected.map((it) => (
                  <div key={it.fulfillmentLineItemId} className="flex items-center gap-3 rounded-lg border px-3 py-2 text-sm">
                    <span className="min-w-0 flex-1 truncate">
                      {(picked[it.fulfillmentLineItemId] ?? 1) > 1 ? `${picked[it.fulfillmentLineItemId]} × ` : ""}
                      {it.title}
                    </span>
                    <Badge tone="outline">{reasonLabel(reasons[it.fulfillmentLineItemId])}</Badge>
                  </div>
                ))}
              </div>
              <div className="rounded-lg border p-4 text-sm">
                <div className="flex justify-between">
                  <span className="text-muted-foreground">Valeur des articles</span>
                  <span className="tabular-nums">{chf(gross)}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-muted-foreground">Frais de retour</span>
                  <span className="tabular-nums">− {chf(feeAmount)}</span>
                </div>
                <div className="mt-1 flex justify-between border-t pt-1 font-medium">
                  <span>Remboursement prévu (carte)</span>
                  <span className="tabular-nums">{chf(gross - feeAmount)}</span>
                </div>
                <div className="mt-2 text-xs text-muted-foreground">
                  Rien n&apos;est remboursé à l&apos;ouverture. Le remboursement se fait à la réception du colis.
                </div>
              </div>
              <div className="flex gap-2.5 rounded-lg border border-warning/30 bg-warning/[0.08] p-3 text-sm">
                <Mail className="mt-0.5 size-4 shrink-0 text-warning" />
                Action réelle : le retour est créé sur Shopify et le client reçoit un mail tout de suite.
              </div>
              {submitError && (
                <div className="flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/[0.06] p-3 text-sm">
                  <TriangleAlert className="mt-0.5 size-4 shrink-0 text-destructive" />
                  {submitError}
                </div>
              )}
            </div>
          )}
        </div>

        <div className="flex items-center justify-between border-t bg-muted/30 px-5 py-3">
          <Button variant="ghost" onClick={() => setStep((s) => Math.max(0, s - 1))} disabled={step === 0 || submitting}>
            <ArrowLeft />
            Retour
          </Button>
          {step < 3 ? (
            <Button onClick={() => setStep((s) => s + 1)} disabled={!canNext}>
              Continuer
              <ArrowRight />
            </Button>
          ) : (
            <Button onClick={submit} disabled={submitting}>
              {submitting ? <Loader2 className="animate-spin" /> : <Check />}
              Ouvrir le retour et prévenir le client
            </Button>
          )}
        </div>
      </Card>
      <div className="mt-3 flex items-start gap-2 text-xs text-muted-foreground">
        <Info className="mt-0.5 size-3.5 shrink-0" />
        Portail client : {REFUND_POLICY.windowDays} jours après la livraison. Ici, pas de limite ni d&apos;exclusion soldes : le SAV décide.
      </div>
    </PageBody>
  );
}

export default function Page() {
  return (
    <>
      <TopBar crumbs={[{ label: "Retours", href: "/ops/retours" }, { label: "Ouvrir un retour" }]} />
      <React.Suspense>
        <NewReturn />
      </React.Suspense>
    </>
  );
}

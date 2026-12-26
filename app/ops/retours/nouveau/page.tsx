"use client";

import * as React from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { toast } from "sonner";
import {
  ArrowLeft,
  ArrowLeftRight,
  ArrowRight,
  Check,
  CircleCheck,
  Download,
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
import { EXCHANGE_OFFER_BELOW, exchangeSplit, suggestedCustomerPays, typedCustomerPays } from "@/shopify/returns/exchangeOffer";
import { ByHandBox, DifferenceField } from "@/app/sav/_components/DifferenceField";
import { chf } from "../../_lib/format";
import { REFUND_POLICY } from "../../_lib/vocabulary";
import { PageBody, TopBar } from "../../_components/parts";
import { ModelPicker, SizePicker, deltaWords, type Replacement } from "./ReplacementPicker";

const STEPS = ["Commande", "Articles", "Solution", "Confirmer"];

const REASONS = [
  { value: "SIZE_CHANGE", label: "Changement de taille" },
  { value: "STYLE", label: "Changement de modèle" },
  { value: "CHANGE_OF_MIND", label: "Ne veut plus l'article" },
  { value: "DEFECTIVE_ITEM", label: "Défaut" },
  { value: "WRONG_ITEM_RECEIVED", label: "Mauvais article reçu" },
  { value: "NON_CONFORMITY", label: "Ne correspond pas à l'annonce" },
  { value: "OTHER", label: "Autre" },
] as const;
/** Our fault: the return is on us, whatever the customer wants back (the choice of label stays open below). */
const OUR_FAULT = new Set(["DEFECTIVE_ITEM", "WRONG_ITEM_RECEIVED", "NON_CONFORMITY"]);
const reasonLabel = (v: string) => REASONS.find((r) => r.value === v)?.label ?? v;

type LabelMode = "return_license" | "standard_license" | "none";
const EXISTING_WORD: Record<string, string> = {
  pending_receipt: "en attente du colis",
  inspecting: "en contrôle",
  inspected: "contrôlé, à rembourser",
  refunding: "remboursement en cours",
  completed: "terminé",
  rejected: "refusé",
  failed: "en erreur",
};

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

type CustomerChoice = "exchange_size" | "exchange_model" | "store_credit" | "card";
const CHOICES: Record<CustomerChoice, { title: string; description: string; label: LabelMode; exchange?: boolean }> = {
  exchange_size: {
    title: "Échange de taille",
    description: "Même article, autre taille. Étiquette prépayée. L'achat part tout seul une fois la paire revenue et contrôlée.",
    label: "standard_license",
    exchange: true,
  },
  exchange_model: {
    title: "Échange contre un autre modèle",
    description: "Un autre article du site. Étiquette prépayée. L'achat part tout seul une fois la paire revenue et contrôlée.",
    label: "standard_license",
    exchange: true,
  },
  store_credit: {
    title: "Avoir",
    description: "Le client choisit lui-même sur le site. Étiquette prépayée.",
    label: "standard_license",
  },
  card: {
    title: "Remboursement",
    description: "Prix remboursé en entier sur le moyen de paiement, après contrôle. Le client paie l'envoi du retour.",
    label: "return_license",
  },
};
const CHOICE_ORDER: CustomerChoice[] = ["exchange_size", "exchange_model", "store_credit", "card"];
/** What the reason calls for: the next step opens on it. */
const CHOICE_FOR_REASON: Record<string, CustomerChoice> = { SIZE_CHANGE: "exchange_size", STYLE: "exchange_model" };
/** Changing size or model: the customer comes back anyway, no CHF 10 on top of his store credit (Théo, 2026-12-26). */
const NO_BONUS_REASONS = new Set(["SIZE_CHANGE", "STYLE"]);

type ReturnableItem = {
  fulfillmentLineItemId: string;
  lineItemId: string;
  sku: string | null;
  title: string;
  variantId: string | null;
  variantLabel: string | null;
  imageUrl: string | null;
  quantity: number;
  unitAmount: number | null;
  currencyCode: string | null;
};
const sizeOf = (it: ReturnableItem) => (it.variantLabel ?? "").replace(/^(taille|size)\s*:\s*/i, "").trim() || null;

type ExistingReturn = { externalReturnId: string; productTitle: string | null; localStatus: string | null; createdAt: string; undeliverable?: boolean };

type Lookup = {
  orderId: string;
  orderName: string;
  items: ReturnableItem[];
  existingReturns?: ExistingReturn[];
  /** Delivery country of the order, when Shopify has it. */
  countryCode?: string | null;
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
    throw Object.assign(new Error(String(data?.message || `Erreur ${res.status}`)), { code: data?.code ?? null });
  }
  return data as T;
}

/** Every article is already in a return: a second one cannot be opened, the open one is changed on the order file. */
const isAlreadyInReturn = (e: unknown): boolean => (e as { code?: unknown } | null)?.code === "RETURN_ALREADY_IN_PROGRESS";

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
  /** The order searched, when all its articles are already in an open return. */
  const [alreadyOpen, setAlreadyOpen] = React.useState<string | null>(null);
  const [loading, setLoading] = React.useState(false);

  const [picked, setPicked] = React.useState<Record<string, number>>({});
  const [reasons, setReasons] = React.useState<Record<string, string>>({});
  const [labelMode, setLabelMode] = React.useState<LabelMode>("return_license");
  const [choice, setChoiceState] = React.useState<CustomerChoice>("card");
  const [bonus, setBonus] = React.useState(true);
  /** Exchange: what each article is replaced with. */
  const [replacements, setReplacementsState] = React.useState<Record<string, Replacement>>({});
  /** Exchange towards a dearer article: what the customer pays on top, as typed. Absent: the rule. */
  const [pays, setPays] = React.useState<Record<string, string | null>>({});
  /** Null: untouched, by hand when GOAT is where the article is best bought. */
  const [byHand, setByHand] = React.useState<boolean | null>(null);
  const clearReplacements = () => {
    setReplacementsState({});
    setPays({});
    setByHand(null);
  };
  /** Exchange of size asked, size not said yet: chosen later on the return file. */
  const [sizeUnknown, setSizeUnknown] = React.useState(false);
  const labelFor = (c: CustomerChoice, why: Record<string, string>): LabelMode => (Object.values(why).some((r) => OUR_FAULT.has(r)) ? "standard_license" : CHOICES[c].label);
  const setChoice = (c: CustomerChoice) => {
    setChoiceState(c);
    setLabelMode(labelFor(c, reasons));
    clearReplacements();
    setSizeUnknown(false);
  };
  const setReason = (id: string, value: string) => {
    const next = { ...reasons, [id]: value };
    setReasons(next);
    // The reason opens the solution that goes with it; the SAV can still pick another one.
    const c = eu ? "card" : (CHOICE_FOR_REASON[value] ?? "card");
    setChoiceState(c);
    setLabelMode(labelFor(c, next));
    setBonus(!Object.values(next).some((r) => NO_BONUS_REASONS.has(r)));
    clearReplacements();
    setSizeUnknown(false);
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
    setAlreadyOpen(null);
    setLookup(null);
    setPicked({});
    setReasons({});
    try {
      const data = await postJson<Lookup>("/api/ops/returns/returnable", { orderNumber: n });
      setLookup(data);
      if (data.items.length === 1) setPicked({ [data.items[0].fulfillmentLineItemId]: data.items[0].quantity });
      if (data.items.length === 0) setLookupError("Aucun article retournable sur cette commande.");
    } catch (e) {
      if (isAlreadyInReturn(e)) setAlreadyOpen(n);
      else setLookupError(lookupErrorMessage(e instanceof Error ? e.message : String(e)));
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
  const gross = selected.reduce((s, it) => s + (it.unitAmount ?? 0) * (picked[it.fulfillmentLineItemId] ?? 0), 0);
  const exchange = Boolean(CHOICES[choice].exchange);
  const choices = CHOICE_ORDER.filter((c) => !(eu && CHOICES[c].exchange));
  const replaced = selected.every((it) => replacements[it.fulfillmentLineItemId]);
  const later = choice === "exchange_size" && sizeUnknown;
  /** The difference of one article when it is dearer enough for the SAV to have a say, else null. */
  const dearer = (it: ReturnableItem): number | null => {
    const price = replacements[it.fulfillmentLineItemId]?.price ?? null;
    if (!exchange || price === null || it.unitAmount === null) return null;
    const delta = Math.round((price - it.unitAmount) * 100) / 100;
    return delta >= EXCHANGE_OFFER_BELOW ? delta : null;
  };
  const costOf = (it: ReturnableItem) => replacements[it.fulfillmentLineItemId]?.cost ?? null;
  const suggest = (it: ReturnableItem) => suggestedCustomerPays(it.unitAmount, dearer(it), costOf(it));
  /** Per article. Null: the rule. Undefined: what is typed is not an amount. */
  const customerPays = (it: ReturnableItem) => {
    const delta = dearer(it);
    return delta === null ? null : typedCustomerPays(pays[it.fulfillmentLineItemId] ?? null, delta, suggest(it));
  };
  const anyDearer = selected.some((it) => dearer(it) !== null);
  const hand = anyDearer && (byHand ?? selected.some((it) => dearer(it) !== null && costOf(it)?.source === "GOAT"));
  /** Exchange: what the customer pays (+) or gets back (−) once the difference rule is applied, article by article. */
  const split = selected.reduce(
    (sum, it) => {
      const r = replacements[it.fulfillmentLineItemId];
      const qty = picked[it.fulfillmentLineItemId] ?? 1;
      if (!r || r.price === null || it.unitAmount === null) return sum;
      const one = exchangeSplit(r.price - it.unitAmount, customerPays(it) ?? null);
      return { offered: sum.offered + one.offered * qty, due: sum.due + one.due * qty, credit: sum.credit + one.credit * qty };
    },
    { offered: 0, due: 0, credit: 0 },
  );
  const creditBonus = bonus ? REFUND_POLICY.storeCreditBonusChf : 0;

  const canNext =
    (step === 0 && !!lookup && items.length > 0) ||
    (step === 1 && selected.length > 0 && selected.every((it) => reasons[it.fulfillmentLineItemId])) ||
    (step === 2 && (!exchange || later || (replaced && selected.every((it) => customerPays(it) !== undefined && !replacements[it.fulfillmentLineItemId]?.checking))));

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
        customerChoice: exchange ? "exchange" : choice,
        storeCreditBonus: choice !== "store_credit" || bonus,
        buyByHand: !later && hand,
        items: selected.map((it) => ({
          fulfillmentLineItemId: it.fulfillmentLineItemId,
          quantity: picked[it.fulfillmentLineItemId],
          reason: reasons[it.fulfillmentLineItemId],
          ...(exchange && !later ? { replacementVariantId: replacements[it.fulfillmentLineItemId]?.variantId, customerPays: customerPays(it) } : {}),
        })),
      });
      setCreated(data);
      toast.success(`${exchange ? "Échange" : "Retour"} ${data.name} ouvert`);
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
          <h1 className="text-lg font-semibold">
            {exchange ? "Échange" : "Retour"} {created.name} ouvert
          </h1>
          <p className="mx-auto mt-1 max-w-md text-sm text-muted-foreground">
            Commande {lookup.orderName}, {selected.length > 1 ? `${selected.length} articles` : "1 article"}.{" "}
            {labelMode === "none"
              ? "Shopify a envoyé les instructions de retour au client, sans étiquette."
              : labelMode === "standard_license"
                ? "Le client a reçu par mail l'étiquette prépayée et la marche à suivre."
                : "Le client a reçu par mail l'étiquette La Poste (envoi à sa charge) et la marche à suivre."}
            {later
              ? " Dès que tu connais la taille : fiche commande, « Changer en échange »."
              : exchange
                ? ` Dès que la paire revenue est contrôlée, le nouvel article ${hand ? "est à acheter à la main" : "part à l'achat tout seul"}.${split.due > 0 ? ` Le client reçoit alors la demande de paiement de ${chf(split.due)}.` : ""}`
                : ""}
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
                clearReplacements();
                setSizeUnknown(false);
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
              {alreadyOpen && (
                <div className="flex items-start gap-2 rounded-lg border border-warning/30 bg-warning/[0.08] p-3 text-sm">
                  <TriangleAlert className="mt-0.5 size-4 shrink-0 text-warning" />
                  <div>
                    <div className="font-medium">Un retour est déjà ouvert sur cette commande</div>
                    <div className="mt-1 text-muted-foreground">Pour choisir une autre taille ou rembourser, continue dans la fiche de la commande.</div>
                    <Button asChild size="sm" className="mt-2">
                      <Link href={`/sav/commande?q=${encodeURIComponent(alreadyOpen)}`}>
                        Ouvrir la fiche <ArrowRight />
                      </Link>
                    </Button>
                  </div>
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
                        <span className="truncate">
                          {it.title}
                          {sizeOf(it) ? `, ${sizeOf(it)}` : ""}
                        </span>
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
                    <div className="font-medium">
                      {lookup.existingReturns!.every((r) => r.undeliverable) ? "Un colis de cette commande nous est revenu (non livré)" : `Déjà ${lookup.existingReturns!.length} dossier(s) sur cette commande`}
                    </div>
                    <ul className="mt-1 space-y-0.5 text-muted-foreground">
                      {lookup.existingReturns!.map((r) => (
                        <li key={r.externalReturnId}>
                          {new Date(r.createdAt).toLocaleDateString("fr-CH")} · {r.productTitle ?? "Article"} ·{" "}
                          {r.undeliverable ? "colis revenu, pas encore renvoyé au client" : (EXISTING_WORD[r.localStatus ?? ""] ?? r.localStatus ?? "?")}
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
                        <div className="truncate text-xs text-muted-foreground">{[sizeOf(it) ? `Taille ${sizeOf(it)}` : null, it.sku].filter(Boolean).join(" · ")}</div>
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
                <Label className="block">Ce que le client veut</Label>
                <RadioGroup value={choice} onValueChange={(v) => setChoice(v as CustomerChoice)} className="grid gap-2">
                  {choices.map((c) => (
                    <RadioCard key={c} value={c} icon={CHOICES[c].exchange ? <ArrowLeftRight className="size-4 text-muted-foreground" /> : <Tag className="size-4 text-muted-foreground" />} title={CHOICES[c].title} description={CHOICES[c].description} />
                  ))}
                </RadioGroup>
                {eu && <p className="text-xs text-muted-foreground">Client livré dans l&apos;UE{lookup?.countryCode ? ` (${lookup.countryCode})` : ""} : pas d&apos;échange ni d&apos;étiquette, le client renvoie à notre adresse et recommande.</p>}
              </div>

              {exchange && (
                <div className="grid gap-3 rounded-lg border border-primary/40 p-3">
                  {selected.map((it) => {
                    const id = it.fulfillmentLineItemId;
                    const pick = (r: Replacement) => {
                      setSizeUnknown(false);
                      setReplacementsState((p) => ({ ...p, [id]: r }));
                      setPays((p) => ({ ...p, [id]: null }));
                      setByHand(null);
                    };
                    /** GOAT's answer, unless another size was picked meanwhile. */
                    const checked = (r: Replacement) => setReplacementsState((p) => (p[id]?.variantId === r.variantId && p[id].checking ? { ...p, [id]: r } : p));
                    return (
                      <div key={id} className="grid gap-2">
                        <Label className="block">
                          {choice === "exchange_size" ? "Nouvelle taille" : "Nouveau modèle"}
                          <span className="font-normal text-muted-foreground">
                            {" "}
                            à la place de {it.title}
                            {sizeOf(it) ? `, ${sizeOf(it)}` : ""}
                            {it.unitAmount != null ? ` (payé ${chf(it.unitAmount)})` : ""}
                          </span>
                        </Label>
                        {choice === "exchange_size" ? (
                          <SizePicker variantId={it.variantId} title={it.title} paid={it.unitAmount} currentSize={sizeOf(it)} value={replacements[id] ?? null} onPick={pick} onChecked={checked} />
                        ) : (
                          <ModelPicker paid={it.unitAmount} currentSize={sizeOf(it)} value={replacements[id] ?? null} onPick={pick} onChecked={checked} />
                        )}
                        {replacements[id] && (
                          <p className="text-sm">
                            <Check className="mr-1 inline size-4 text-success" />
                            {replacements[id].title}, {replacements[id].size} : {dearer(it) !== null ? `${chf(dearer(it)!)} de plus sur le site` : deltaWords(it.unitAmount, replacements[id].price)}
                          </p>
                        )}
                        {replacements[id]?.checking && <p className="text-sm text-muted-foreground">Bien plus chère sur StockX : on regarde sur GOAT, quelques secondes…</p>}
                        {dearer(it) !== null && !replacements[id]?.checking && <DifferenceField delta={dearer(it)!} unsure={replacements[id]?.unsure} cost={costOf(it)} suggested={suggest(it)} value={pays[id] ?? null} onChange={(v) => setPays((p) => ({ ...p, [id]: v }))} />}
                      </div>
                    );
                  })}
                  {anyDearer && <ByHandBox checked={hand} onChange={setByHand} />}
                  {choice === "exchange_size" && (
                    <label className="flex cursor-pointer items-center gap-2 text-sm text-muted-foreground">
                      <Checkbox
                        checked={sizeUnknown}
                        onCheckedChange={(v) => {
                          setSizeUnknown(Boolean(v));
                          if (v) clearReplacements();
                        }}
                      />
                      Le client n&apos;a pas encore dit quelle taille : la choisir plus tard
                    </label>
                  )}
                </div>
              )}

              {choice === "store_credit" && (
                <div className="grid gap-1.5">
                  <Label className="block">Montant de l&apos;avoir</Label>
                  <Segmented
                    value={bonus ? "bonus" : "plain"}
                    onChange={(v: string) => setBonus(v === "bonus")}
                    options={[
                      { value: "plain", label: `Prix payé, ${chf(gross)}` },
                      { value: "bonus", label: `Avec ${REFUND_POLICY.storeCreditBonusChf} CHF offerts, ${chf(gross + REFUND_POLICY.storeCreditBonusChf)}` },
                    ]}
                  />
                </div>
              )}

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
                <Textarea value={note} onChange={(e) => setNote(e.target.value)} placeholder="Ex. a écrit sur WhatsApp" />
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
                  <div className="text-xs text-muted-foreground">Solution</div>
                  <div className="font-medium">{CHOICES[choice].title}</div>
                </div>
              </div>
              <div className="space-y-2">
                {selected.map((it) => (
                  <div key={it.fulfillmentLineItemId} className="flex items-center gap-3 rounded-lg border px-3 py-2 text-sm">
                    <span className="min-w-0 flex-1 truncate">
                      {(picked[it.fulfillmentLineItemId] ?? 1) > 1 ? `${picked[it.fulfillmentLineItemId]} × ` : ""}
                      {it.title}
                      {sizeOf(it) ? `, ${sizeOf(it)}` : ""}
                      {exchange && replacements[it.fulfillmentLineItemId] ? (
                        <span className="block truncate font-medium">
                          → {replacements[it.fulfillmentLineItemId].title}, {replacements[it.fulfillmentLineItemId].size}
                        </span>
                      ) : null}
                    </span>
                    <Badge tone="outline">{reasonLabel(reasons[it.fulfillmentLineItemId])}</Badge>
                  </div>
                ))}
              </div>
              <div className="rounded-lg border p-4 text-sm">
                <div className="flex justify-between font-medium">
                  <span>
                    {later
                      ? "Taille à choisir plus tard"
                      : exchange
                        ? split.due > 0
                          ? "À payer par le client, après contrôle"
                          : split.credit > 0
                            ? "Rendu au client, après contrôle"
                            : "Même prix, rien à payer"
                        : choice === "store_credit"
                          ? "Avoir prévu"
                          : "Remboursement prévu"}
                  </span>
                  <span className="tabular-nums">
                    {later ? "" : exchange ? (split.due || split.credit ? chf(split.due || split.credit) : "") : chf(choice === "store_credit" ? gross + creditBonus : gross)}
                  </span>
                </div>
                <div className="mt-1 text-xs text-muted-foreground">
                  {hand ? "Achat à la main, quand la paire est revenue et contrôlée en bon état." : exchange ? "Rien n'est acheté à l'ouverture : seulement quand la paire est revenue et contrôlée en bon état." : "Rien n'est remboursé à l'ouverture : seulement quand la paire est revenue et contrôlée."}
                </div>
              </div>
              <div className="flex gap-2.5 rounded-lg border border-warning/30 bg-warning/[0.08] p-3 text-sm">
                <Mail className="mt-0.5 size-4 shrink-0 text-warning" />
                Action réelle : {exchange ? "l'échange" : "le retour"} est créé sur Shopify et le client reçoit le mail tout de suite, dans sa langue.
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
              {exchange ? "Ouvrir l'échange" : "Ouvrir le retour"} et prévenir le client
            </Button>
          )}
        </div>
      </Card>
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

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
  Mail,
  ScanLine,
  Search,
  Tag,
  Truck,
} from "lucide-react";
import { cn } from "@/lib/cn";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input, Textarea } from "@/components/ui/input";
import { Checkbox, Label, RadioCard, RadioGroup } from "@/components/ui/misc";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { chf, dateLabel, hoursAgo } from "../../_lib/format";
import { CURRENT_USER, ORDERS } from "../../_lib/mock";
import type { Order } from "../../_lib/types";
import { ChannelTag, LineStateBadge, PageBody, ProductCell, TopBar } from "../../_components/parts";
import { useOps } from "../../_components/store";

const STEPS = ["Commande", "Articles", "Étiquette", "Confirmer"];
const isGalaxus = (o: Order) => o.channel.startsWith("galaxus");
const REASONS = ["Taille trop petite", "Taille trop grande", "Ne correspond pas à la photo", "Défaut", "Rétractation", "Autre"];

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

function NewReturn() {
  const params = useSearchParams();
  const { addReturn, returns } = useOps();
  const found = ORDERS.find((o) => o.id === params.get("commande")) ?? null;
  const preselected = found && !isGalaxus(found) ? found : null;

  const [step, setStep] = React.useState(preselected ? 1 : 0);
  const [query, setQuery] = React.useState("");
  const [order, setOrder] = React.useState<Order | null>(preselected);
  const [lineIds, setLineIds] = React.useState<string[]>(
    preselected && preselected.lines.length === 1 ? [preselected.lines[0].id] : [],
  );
  const [reasons, setReasons] = React.useState<Record<string, string>>({});
  const [label, setLabel] = React.useState("prepaid");
  const [note, setNote] = React.useState("");
  const [created, setCreated] = React.useState<string | null>(null);

  const q = query.trim().toLowerCase();
  const results = q
    ? ORDERS.filter((o) =>
        [o.ref, o.customer.name, o.customer.email, ...o.lines.map((l) => l.product.name)].join(" ").toLowerCase().includes(q),
      )
    : ORDERS.filter((o) => o.lines.some((l) => l.state === "shipped" || l.state === "delivered")).slice(0, 5);

  const selectedLines = order?.lines.filter((l) => lineIds.includes(l.id)) ?? [];
  const canNext =
    (step === 0 && !!order) ||
    (step === 1 && selectedLines.length > 0 && selectedLines.every((l) => reasons[l.id])) ||
    step === 2 ||
    step === 3;

  const submit = () => {
    if (!order) return;
    const lastRef = Math.max(...returns.map((r) => Number(r.ref.replace(/\D/g, "")) || 0));
    const ref = `R-${String(lastRef + 1).padStart(4, "0")}`;
    for (const l of selectedLines) {
      addReturn({
        id: `r-new-${l.id}-${Date.now()}`,
        ref,
        orderId: order.id,
        orderRef: order.ref,
        channel: order.channel,
        customer: order.customer.name,
        product: l.product,
        reason: reasons[l.id],
        state: "requested",
        createdAt: hoursAgo(0),
        tracking: label === "prepaid" ? "99.60.123456.00031900" : null,
        createdBy: `${CURRENT_USER.name} (SAV)`,
        paid: l.price,
        receivedAt: null,
        inspection: null,
        refund: null,
        refusal: null,
      });
    }
    setCreated(ref);
    toast.success(`Retour ${ref} créé`);
  };

  if (created && order) {
    return (
      <PageBody className="max-w-2xl">
        <Card className="p-8 text-center">
          <div className="mx-auto mb-4 flex size-12 items-center justify-center rounded-full bg-success/10">
            <CircleCheck className="size-6 text-success" />
          </div>
          <h1 className="text-lg font-semibold">Retour {created} créé</h1>
          <p className="mx-auto mt-1 max-w-md text-sm text-muted-foreground">
            Lié à la commande {order.ref} et à {selectedLines.length > 1 ? `${selectedLines.length} articles` : "la paire"}.
            {label === "prepaid" ? " L'étiquette est prête." : " Le client envoie le colis lui-même."}
          </p>
          <div className="mx-auto mt-6 max-w-md space-y-2 text-left">
            {selectedLines.map((l) => (
              <div key={l.id} className="flex items-center gap-3 rounded-lg border px-3 py-2">
                <ProductCell product={l.product} compact />
                <Badge tone="outline" className="ml-auto">
                  {reasons[l.id]}
                </Badge>
              </div>
            ))}
          </div>
          <div className="mx-auto mt-6 flex max-w-md items-start gap-2.5 rounded-lg border border-info/25 bg-info/[0.06] p-3 text-left text-sm">
            <ScanLine className="mt-0.5 size-4 shrink-0 text-info" />À la réception, l'entrepôt scanne le colis : le retour {created} est reconnu
            automatiquement, plus besoin de chercher à qui il appartient.
          </div>
          <div className="mt-6 flex flex-wrap justify-center gap-2">
            {label === "prepaid" && (
              <Button onClick={() => toast("Prototype : étiquette PDF")}>
                <Download />
                Télécharger l'étiquette
              </Button>
            )}
            <Button variant="secondary" onClick={() => toast.success("Prototype : mail envoyé au client")}>
              <Mail />
              Envoyer au client
            </Button>
            <Button variant="ghost" asChild>
              <Link href={`/ops/commandes/${order.id}`}>Voir la commande</Link>
            </Button>
          </div>
        </Card>
      </PageBody>
    );
  }

  return (
    <PageBody className="max-w-3xl">
      <h1 className="mb-1 text-xl font-semibold tracking-tight">Créer un retour</h1>
      <p className="mb-6 text-sm text-muted-foreground">
        Même étiquette que le portail client, mais le retour est enregistré et lié à la paire.
      </p>
      <StepNav step={step} />

      <Card className="overflow-hidden">
        <div className="p-5">
          {step === 0 && (
            <div className="space-y-4">
              <div className="relative">
                <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
                <Input
                  autoFocus
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="N° de commande, nom ou email du client…"
                  className="h-10 pl-9"
                />
              </div>
              <div className="text-xs text-muted-foreground">{q ? `${results.length} résultat(s)` : "Commandes expédiées récentes"}</div>
              <div className="space-y-2">
                {results.map((o) => (
                  <button
                    key={o.id}
                    type="button"
                    disabled={isGalaxus(o)}
                    title={isGalaxus(o) ? "Les retours Galaxus sont ouverts par Galaxus : ils apparaissent tout seuls dans Retours." : undefined}
                    onClick={() => {
                      setOrder(o);
                      setLineIds(o.lines.length === 1 ? [o.lines[0].id] : []);
                    }}
                    className={cn(
                      "flex w-full items-center gap-3 rounded-lg border p-3 text-left transition-colors hover:bg-accent/50 disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-transparent",
                      order?.id === o.id && "border-primary bg-primary/5",
                    )}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="font-medium tabular-nums">{o.ref}</span>
                        <ChannelTag channel={o.channel} />
                        {isGalaxus(o) && <span className="text-xs text-muted-foreground">· retour ouvert par Galaxus</span>}
                      </div>
                      <div className="truncate text-sm text-muted-foreground">
                        {o.customer.name} · {o.lines.map((l) => `${l.product.name} ${l.product.size}`).join(", ")}
                      </div>
                    </div>
                    <div className="text-right text-xs text-muted-foreground">
                      <div className="text-sm font-medium tabular-nums text-foreground">{chf(o.total)}</div>
                      {dateLabel(o.createdAt)}
                    </div>
                    {order?.id === o.id && <Check className="size-4 text-primary" />}
                  </button>
                ))}
              </div>
            </div>
          )}

          {step === 1 && order && (
            <div className="space-y-3">
              <div className="text-sm text-muted-foreground">
                Commande <span className="font-medium text-foreground">{order.ref}</span> · {order.customer.name}. Coche les
                articles retournés et indique le motif.
              </div>
              {order.lines.map((l) => {
                const checked = lineIds.includes(l.id);
                return (
                  <div key={l.id} className={cn("rounded-lg border p-3 transition-colors", checked && "border-primary/60 bg-primary/[0.03]")}>
                    <label className="flex cursor-pointer items-center gap-3">
                      <Checkbox
                        checked={checked}
                        onCheckedChange={(v) => setLineIds((p) => (v ? [...p, l.id] : p.filter((x) => x !== l.id)))}
                      />
                      <div className="min-w-0 flex-1">
                        <ProductCell product={l.product} />
                      </div>
                      <LineStateBadge state={l.state} />
                      <span className="w-20 text-right text-sm tabular-nums">{chf(l.price)}</span>
                    </label>
                    {checked && (
                      <div className="mt-3 grid gap-1.5 pl-7">
                        <Label>Motif</Label>
                        <Select value={reasons[l.id] ?? ""} onValueChange={(v) => setReasons((p) => ({ ...p, [l.id]: v }))}>
                          <SelectTrigger className="max-w-xs">
                            <SelectValue placeholder="Choisir un motif" />
                          </SelectTrigger>
                          <SelectContent>
                            {REASONS.map((r) => (
                              <SelectItem key={r} value={r}>
                                {r}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {step === 2 && (
            <div className="space-y-4">
              <RadioGroup value={label} onValueChange={setLabel} className="grid gap-2">
                <RadioCard
                  value="prepaid"
                  icon={<Tag className="size-4 text-muted-foreground" />}
                  title="Étiquette La Poste générée maintenant"
                  description="Même étiquette que le portail client. Le n° de suivi est lié au retour."
                />
                <RadioCard
                  value="self"
                  icon={<Truck className="size-4 text-muted-foreground" />}
                  title="Le client envoie lui-même"
                  description="Pas d'étiquette. Le retour est quand même reconnu au scan grâce à la référence."
                />
              </RadioGroup>
              <div className="grid gap-1.5">
                <Label>Note interne (optionnelle)</Label>
                <Textarea value={note} onChange={(e) => setNote(e.target.value)} placeholder="Ex. client souhaite un échange en EU 40" />
              </div>
            </div>
          )}

          {step === 3 && order && (
            <div className="space-y-4">
              <div className="grid gap-3 rounded-lg border p-4 text-sm sm:grid-cols-2">
                <div>
                  <div className="text-xs text-muted-foreground">Commande</div>
                  <div className="font-medium">
                    {order.ref} · {order.customer.name}
                  </div>
                </div>
                <div>
                  <div className="text-xs text-muted-foreground">Étiquette</div>
                  <div className="font-medium">{label === "prepaid" ? "La Poste, générée maintenant" : "Envoi par le client"}</div>
                </div>
              </div>
              <div className="space-y-2">
                {selectedLines.map((l) => (
                  <div key={l.id} className="flex items-center gap-3 rounded-lg border px-3 py-2">
                    <ProductCell product={l.product} compact />
                    <Badge tone="outline" className="ml-auto">
                      {reasons[l.id]}
                    </Badge>
                  </div>
                ))}
              </div>
              <div className="flex gap-2.5 rounded-lg border border-info/25 bg-info/[0.06] p-3 text-sm">
                <Info className="mt-0.5 size-4 shrink-0 text-info" />
                Le remboursement se fait à la réception, après contrôle, selon les règles du playbook SAV.
              </div>
            </div>
          )}
        </div>

        <div className="flex items-center justify-between border-t bg-muted/30 px-5 py-3">
          <Button variant="ghost" onClick={() => setStep((s) => Math.max(0, s - 1))} disabled={step === 0}>
            <ArrowLeft />
            Retour
          </Button>
          {step < 3 ? (
            <Button onClick={() => setStep((s) => s + 1)} disabled={!canNext}>
              Continuer
              <ArrowRight />
            </Button>
          ) : (
            <Button onClick={submit}>
              <Check />
              Créer le retour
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
      <TopBar crumbs={[{ label: "Retours", href: "/ops/retours" }, { label: "Créer un retour" }]} />
      <React.Suspense>
        <NewReturn />
      </React.Suspense>
    </>
  );
}

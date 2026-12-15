"use client";

import * as React from "react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { toast } from "sonner";
import {
  AlertTriangle,
  Ban,
  Copy,
  FileQuestion,
  Mail,
  MoreHorizontal,
  Package,
  ReceiptText,
  RefreshCw,
  Send,
  ShoppingCart,
  Tag,
  Truck,
  Undo2,
  Warehouse,
  type LucideIcon,
} from "lucide-react";
import { cn } from "@/lib/cn";
import { Badge, type BadgeTone } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Textarea } from "@/components/ui/input";
import { Label, Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/misc";
import { DescriptionList, EmptyState, Stepper, Timeline } from "@/components/ops/patterns";
import { chf, dateTimeLabel, marginPct } from "../../_lib/format";
import { findOrder } from "../../_lib/mock";
import { FULFILMENT_STEPS, orderState, stepOf } from "../../_lib/state";
import { CHANNEL, RETURN_STATE, TASK_TYPE } from "../../_lib/vocabulary";
import type { OrderLine, TimelineEvent } from "../../_lib/types";
import { LineStateBadge, PageBody, ProductCell, TaskTypeBadge, TopBar } from "../../_components/parts";
import { useOps } from "../../_components/store";

const EVENT_ICON: Record<TimelineEvent["kind"], LucideIcon> = {
  order: ReceiptText,
  buy: ShoppingCart,
  tracking: Truck,
  warehouse: Warehouse,
  ship: Send,
  mail: Mail,
  task: AlertTriangle,
  note: Copy,
  return: Undo2,
  alert: AlertTriangle,
};

const BANNER_TONE: Partial<Record<BadgeTone, string>> = {
  danger: "border-danger/25 bg-danger/[0.05] hover:bg-danger/[0.08]",
  warning: "border-warning/30 bg-warning/[0.06] hover:bg-warning/[0.1]",
  info: "border-info/25 bg-info/[0.05] hover:bg-info/[0.08]",
  neutral: "bg-card hover:bg-accent/50",
};

function LineCard({ line, sale }: { line: OrderLine; sale: number }) {
  const step = stepOf(line.state);
  const margin = line.buy ? marginPct(sale, line.buy.cost) : null;
  return (
    <div className="rounded-lg border bg-card">
      <div className="flex flex-wrap items-center gap-3 p-4">
        <div className="min-w-0 flex-1">
          <ProductCell product={line.product} />
        </div>
        <div className="text-right">
          <div className="text-sm font-medium tabular-nums">{chf(line.price)}</div>
          <div className="text-xs text-muted-foreground">Qté {line.qty}</div>
        </div>
        <LineStateBadge state={line.state} />
      </div>
      <div className="border-t px-4 py-4">
        <Stepper steps={FULFILMENT_STEPS} current={step.current} failedAt={step.failedAt} />
      </div>
      <div className="grid gap-4 border-t bg-muted/30 px-4 py-3 sm:grid-cols-[1fr_auto]">
        {line.buy ? (
          <DescriptionList
            columns={3}
            items={[
              { label: "Achat", value: line.buy.source },
              { label: "N° d'achat", value: line.buy.ref, mono: true },
              {
                label: "Coût · marge",
                value: (
                  <span>
                    {chf(line.buy.cost)}{" "}
                    {margin != null && (
                      <span className={cn("font-medium", margin < 0 ? "text-danger" : "text-success")}>· {margin.toFixed(0)} %</span>
                    )}
                  </span>
                ),
              },
              { label: "N° de suivi", value: line.buy.tracking ?? <span className="text-warning">pas encore</span>, mono: !!line.buy.tracking },
              { label: "Arrivée prévue", value: line.buy.eta ? dateTimeLabel(line.buy.eta) : "—" },
            ]}
          />
        ) : line.state === "warehouse_stock" || line.state === "shipped" ? (
          <p className="self-center text-sm text-muted-foreground">Servie depuis le stock entrepôt.</p>
        ) : (
          <p className="self-center text-sm text-muted-foreground">Aucun achat lié pour l'instant.</p>
        )}
        <div className="flex items-start gap-2">
          {(line.state === "to_buy" || line.state === "blocked") && (
            <Button size="sm" onClick={() => toast.success("Prototype : achat lancé")}>
              <ShoppingCart />
              Acheter
            </Button>
          )}
          {line.state === "bought" && (
            <Button size="sm" variant="secondary" onClick={() => toast("Prototype : synchronisation du suivi relancée")}>
              <RefreshCw />
              Relancer le suivi
            </Button>
          )}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button size="icon-sm" variant="ghost" aria-label="Actions sur la ligne">
                <MoreHorizontal />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onSelect={() => toast("Prototype : lier un achat existant")}>
                <Copy />
                Lier un achat existant
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => toast("Prototype : servir depuis le stock")}>
                <Warehouse />
                Servir depuis le stock
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>
    </div>
  );
}

function CancelDialog({ open, onOpenChange, total }: { open: boolean; onOpenChange: (v: boolean) => void; total: number }) {
  const [reason, setReason] = React.useState("");
  const overCap = total > 1000;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Annuler et rembourser</DialogTitle>
          <DialogDescription>
            Le client est remboursé de {chf(total)}. L'action est enregistrée dans le journal avec ton nom.
          </DialogDescription>
        </DialogHeader>
        {overCap && (
          <div className="flex gap-2 rounded-lg border border-warning/30 bg-warning/10 p-3 text-sm">
            <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" />
            Au-dessus de 1 000 CHF : validation de Théo requise.
          </div>
        )}
        <div className="grid gap-1.5">
          <Label>Motif (obligatoire)</Label>
          <Textarea value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Ex. produit introuvable, client prévenu par mail" />
        </div>
        <DialogFooter>
          <Button variant="secondary" onClick={() => onOpenChange(false)}>
            Retour
          </Button>
          <Button
            variant="destructive"
            disabled={reason.trim().length < 4}
            onClick={() => {
              onOpenChange(false);
              toast.success(overCap ? "Demande envoyée à Théo" : "Prototype : commande annulée et remboursée");
            }}
          >
            {overCap ? "Demander validation" : "Annuler et rembourser"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export default function OrderPage() {
  const { id } = useParams<{ id: string }>();
  const order = findOrder(decodeURIComponent(id));
  const { tasks, returns } = useOps();
  const [cancelOpen, setCancelOpen] = React.useState(false);

  if (!order) {
    return (
      <>
        <TopBar crumbs={[{ label: "Commandes", href: "/ops/commandes" }, { label: id }]} />
        <PageBody>
          <EmptyState
            icon={FileQuestion}
            title="Commande introuvable"
            description="Cette commande n'existe pas dans les données du prototype."
            action={
              <Button variant="secondary" asChild>
                <Link href="/ops/commandes">Retour aux commandes</Link>
              </Button>
            }
          />
        </PageBody>
      </>
    );
  }

  const state = orderState(order);
  const orderTasks = tasks.filter((t) => t.orderId === order.id && t.status !== "resolved");
  const orderReturns = returns.filter((r) => r.orderId === order.id);
  const cost = order.lines.reduce((s, l) => s + (l.buy?.cost ?? 0), 0);
  const allCosted = order.lines.every((l) => l.buy);
  const margin = allCosted ? marginPct(order.total, cost) : null;

  return (
    <>
      <TopBar
        crumbs={[{ label: "Commandes", href: "/ops/commandes" }, { label: order.ref }]}
        actions={
          <>
            {!order.channel.startsWith("galaxus") && (
              <Button variant="secondary" size="sm" asChild>
                <Link href={`/ops/retours/nouveau?numero=${encodeURIComponent(order.ref.replace(/^#/, ""))}`}>
                  <Undo2 />
                  Créer un retour
                </Link>
              </Button>
            )}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="secondary" size="icon-sm" aria-label="Plus d'actions">
                  <MoreHorizontal />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-56">
                <DropdownMenuItem onSelect={() => toast("Prototype : mail de suivi renvoyé")}>
                  <Mail />
                  Renvoyer le mail de suivi
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => toast("Prototype : étiquette regénérée")}>
                  <Tag />
                  Regénérer l'étiquette
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => toast("Prototype : renvoi créé")}>
                  <Package />
                  Créer un renvoi
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem destructive onSelect={() => setCancelOpen(true)}>
                  <Ban />
                  Annuler et rembourser
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </>
        }
      />
      <PageBody>
        <div className="mb-6 flex flex-wrap items-start gap-x-6 gap-y-3">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-xl font-semibold tabular-nums tracking-tight">{order.ref}</h1>
              <LineStateBadge state={state} />
              {orderTasks.length > 0 && (
                <Badge tone="danger">
                  {orderTasks.length} tâche{orderTasks.length > 1 ? "s" : ""} ouverte{orderTasks.length > 1 ? "s" : ""}
                </Badge>
              )}
            </div>
            <p className="mt-1 text-sm text-muted-foreground">
              {CHANNEL[order.channel].label} · {dateTimeLabel(order.createdAt)} · {order.customer.name}
            </p>
          </div>
          <div className="flex gap-6 text-right">
            <div>
              <div className="text-xs text-muted-foreground">Montant</div>
              <div className="text-lg font-semibold tabular-nums">{chf(order.total)}</div>
            </div>
            <div>
              <div className="text-xs text-muted-foreground">Marge</div>
              <div className={cn("text-lg font-semibold tabular-nums", margin == null ? "text-muted-foreground" : margin < 0 ? "text-danger" : "text-success")}>
                {margin == null ? "—" : `${margin.toFixed(0)} %`}
              </div>
            </div>
          </div>
        </div>

        {orderTasks.length > 0 && (
          <div className="mb-6 space-y-2">
            {orderTasks.map((t) => (
              <Link
                key={t.id}
                href={`/ops/a-traiter?t=${t.id}`}
                className={cn(
                  "flex items-center gap-3 rounded-lg border px-4 py-3 text-sm transition-colors",
                  BANNER_TONE[TASK_TYPE[t.type].tone] ?? BANNER_TONE.neutral,
                )}
              >
                <TaskTypeBadge type={t.type} />
                <span className="min-w-0 flex-1 truncate">{t.cause}</span>
                <span className="shrink-0 font-medium text-primary">{t.suggestedAction} →</span>
              </Link>
            ))}
          </div>
        )}

        <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_320px]">
          <div className="min-w-0">
            <Tabs defaultValue="lines">
              <TabsList className="mb-4">
                <TabsTrigger value="lines">Articles ({order.lines.length})</TabsTrigger>
                <TabsTrigger value="activity">Activité ({order.timeline.length})</TabsTrigger>
                <TabsTrigger value="returns">Retours ({orderReturns.length})</TabsTrigger>
              </TabsList>
              <TabsContent value="lines" className="space-y-4">
                {order.lines.map((l) => (
                  <LineCard key={l.id} line={l} sale={l.price} />
                ))}
              </TabsContent>
              <TabsContent value="activity">
                <Card>
                  <CardContent>
                    <Timeline
                      items={[...order.timeline].reverse().map((e) => ({
                        id: e.id,
                        title: e.title,
                        detail: [e.detail, e.actor ? `par ${e.actor}` : null].filter(Boolean).join(" · ") || undefined,
                        meta: dateTimeLabel(e.at),
                        icon: EVENT_ICON[e.kind],
                        tone: e.tone,
                      }))}
                    />
                  </CardContent>
                </Card>
              </TabsContent>
              <TabsContent value="returns">
                {orderReturns.length ? (
                  <div className="space-y-2">
                    {orderReturns.map((r) => (
                      <div key={r.id} className="flex items-center gap-3 rounded-lg border bg-card px-4 py-3">
                        <Undo2 className="size-4 text-muted-foreground" />
                        <span className="font-medium">{r.ref}</span>
                        <span className="text-sm text-muted-foreground">{r.reason}</span>
                        <Badge tone={RETURN_STATE[r.state].tone} className="ml-auto">
                          {RETURN_STATE[r.state].label}
                        </Badge>
                      </div>
                    ))}
                  </div>
                ) : (
                  <Card>
                    <EmptyState
                      icon={Undo2}
                      title="Aucun retour"
                      description={
                        order.channel.startsWith("galaxus")
                          ? "Les retours Galaxus sont ouverts par Galaxus et apparaissent ici automatiquement."
                          : "Un retour créé ici est lié à la paire : l'entrepôt le reconnaît au scan."
                      }
                      action={
                        order.channel.startsWith("galaxus") ? undefined : (
                          <Button size="sm" asChild>
                            <Link href={`/ops/retours/nouveau?numero=${encodeURIComponent(order.ref.replace(/^#/, ""))}`}>Créer un retour</Link>
                          </Button>
                        )
                      }
                    />
                  </Card>
                )}
              </TabsContent>
            </Tabs>
          </div>

          <aside className="space-y-4">
            <Card>
              <CardHeader>
                <CardTitle>Client</CardTitle>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Copier l'email"
                  onClick={() => {
                    void navigator.clipboard?.writeText(order.customer.email);
                    toast("Email copié");
                  }}
                >
                  <Copy />
                </Button>
              </CardHeader>
              <CardContent className="space-y-3">
                <DescriptionList
                  columns={1}
                  items={[
                    { label: "Nom", value: order.customer.name },
                    { label: "Email", value: order.customer.email },
                    { label: "Adresse de livraison", value: <span className="whitespace-normal">{order.customer.address}</span> },
                  ]}
                />
              </CardContent>
            </Card>
            <Card>
              <CardHeader>
                <CardTitle>Résumé</CardTitle>
              </CardHeader>
              <CardContent className="space-y-2 text-sm">
                <div className="flex justify-between">
                  <span className="text-muted-foreground">Vente</span>
                  <span className="tabular-nums">{chf(order.total)}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-muted-foreground">Coût d'achat</span>
                  <span className="tabular-nums">{allCosted ? chf(cost) : "incomplet"}</span>
                </div>
                <div className="flex justify-between border-t pt-2 font-medium">
                  <span>Marge</span>
                  <span className="tabular-nums">{allCosted ? chf(order.total - cost) : "—"}</span>
                </div>
              </CardContent>
            </Card>
          </aside>
        </div>
      </PageBody>
      <CancelDialog open={cancelOpen} onOpenChange={setCancelOpen} total={order.total} />
    </>
  );
}

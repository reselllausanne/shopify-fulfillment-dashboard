"use client";

import * as React from "react";
import Link from "next/link";
import type { ColumnDef } from "@tanstack/react-table";
import { toast } from "sonner";
import { Ban, Check, MessageCircle, MoreHorizontal, Plus, Search, X } from "lucide-react";
import { cn } from "@/lib/cn";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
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
import { Input, Textarea } from "@/components/ui/input";
import { Label, Segmented, Tabs, TabsList, TabsTrigger } from "@/components/ui/misc";
import { DataTable, SortHeader } from "@/components/ops/data-table";
import { EmptyState, KpiCard } from "@/components/ops/patterns";
import { ageLabel, NOW, dateTimeLabel } from "../_lib/format";
import { ORDERS } from "../_lib/mock";
import { CANCEL_STATE } from "../_lib/vocabulary";
import type { CancelRequest } from "../_lib/types";
import { ChannelTag, PageBody, PageTitle, ProductCell, TopBar } from "../_components/parts";
import { useOps } from "../_components/store";

const hoursSince = (iso: string) => (NOW.getTime() - new Date(iso).getTime()) / 3_600_000;
const isOpen = (c: CancelRequest) => c.state === "new" || c.state === "pinged" || c.state === "confirmed";

function PingDialog({ req, onClose }: { req: CancelRequest | null; onClose: () => void }) {
  const { updateCancel } = useOps();
  const [msg, setMsg] = React.useState("");
  React.useEffect(() => {
    if (req)
      setMsg(
        `Salut, pour la commande ${req.orderRef} (${req.product.name} ${req.product.size}) : tu confirmes qu'on annule ? Raison notée : ${req.reason.toLowerCase()}.`,
      );
  }, [req]);
  return (
    <Dialog open={!!req} onOpenChange={(v) => !v && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Relancer le partenaire sur Discord</DialogTitle>
          <DialogDescription>Le message part dans le salon partenaire. La réponse revient ici et met à jour la demande.</DialogDescription>
        </DialogHeader>
        <Textarea value={msg} onChange={(e) => setMsg(e.target.value)} className="min-h-[110px]" />
        <DialogFooter>
          <Button variant="secondary" onClick={onClose}>
            Annuler
          </Button>
          <Button
            disabled={!msg.trim()}
            onClick={() => {
              if (req) updateCancel(req.id, { state: "pinged", lastPingAt: NOW.toISOString() });
              toast.success("Message envoyé sur Discord");
              onClose();
            }}
          >
            <MessageCircle />
            Envoyer
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

const FROM: CancelRequest["from"][] = ["Partenaire", "Client", "Galaxus"];
const VIA = ["Discord", "WhatsApp", "Mail", "Téléphone"] as const;

function NewCancelDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { addCancel } = useOps();
  const [from, setFrom] = React.useState<CancelRequest["from"]>("Partenaire");
  const [via, setVia] = React.useState<(typeof VIA)[number]>("Discord");
  const [ref, setRef] = React.useState("");
  const [lineId, setLineId] = React.useState("");
  const [reason, setReason] = React.useState("");

  const needle = ref.replace(/[#\s]/g, "");
  const order = needle.length >= 4 ? ORDERS.find((o) => o.ref.replace(/[#\s]/g, "").includes(needle)) : undefined;
  const line = order?.lines.find((l) => l.id === lineId) ?? (order?.lines.length === 1 ? order.lines[0] : undefined);

  React.useEffect(() => {
    if (!open) {
      setRef("");
      setLineId("");
      setReason("");
    }
  }, [open]);

  const submit = () => {
    if (!order || !line) return;
    addCancel({
      id: `c-new-${Date.now()}`,
      from,
      via,
      orderId: order.id,
      orderRef: order.ref,
      channel: order.channel,
      product: line.product,
      reason: reason.trim(),
      state: "new",
      createdAt: NOW.toISOString(),
      lastPingAt: null,
    });
    toast.success(`Demande ajoutée pour ${order.ref}`);
    onClose();
  };

  return (
    <Dialog open={open} onOpenChange={(v) => !v && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Nouvelle demande d'annulation</DialogTitle>
          <DialogDescription>Recopier ici une demande reçue sur Discord, WhatsApp ou par mail, pour qu'elle ne se perde pas.</DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <div className="grid gap-3">
            <div className="space-y-1.5">
              <Label className="block">De qui</Label>
              <Segmented value={from} onChange={setFrom} options={FROM.map((f) => ({ value: f, label: f }))} />
            </div>
            <div className="space-y-1.5">
              <Label className="block">Reçue par</Label>
              <Segmented value={via} onChange={setVia} options={VIA.map((v) => ({ value: v, label: v }))} />
            </div>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="cancel-ref">N° de commande</Label>
            <Input id="cancel-ref" value={ref} onChange={(e) => setRef(e.target.value)} placeholder="#58212 ou 207449311" autoFocus />
            {needle.length >= 4 && !order && <p className="text-xs text-danger">Aucune commande trouvée.</p>}
          </div>
          {order && order.lines.length > 1 && (
            <div className="space-y-1.5">
              <Label className="block">Article</Label>
              <div className="grid gap-1.5">
                {order.lines.map((l) => (
                  <button
                    key={l.id}
                    type="button"
                    onClick={() => setLineId(l.id)}
                    className={cn(
                      "rounded-md border px-3 py-2 text-left transition-colors hover:bg-accent/50",
                      line?.id === l.id && "border-primary bg-primary/5",
                    )}
                  >
                    <ProductCell product={l.product} compact />
                  </button>
                ))}
              </div>
            </div>
          )}
          {order && line && order.lines.length === 1 && (
            <div className="rounded-md border px-3 py-2">
              <ProductCell product={line.product} compact />
            </div>
          )}
          <div className="space-y-1.5">
            <Label htmlFor="cancel-reason">Raison</Label>
            <Textarea id="cancel-reason" rows={2} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Ex. paire introuvable chez le partenaire" />
          </div>
        </div>
        <DialogFooter>
          <Button variant="secondary" onClick={onClose}>
            Annuler
          </Button>
          <Button disabled={!order || !line || !reason.trim()} onClick={submit}>
            <Plus />
            Ajouter la demande
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export default function CancelsPage() {
  const { cancels, updateCancel, density } = useOps();
  const [tab, setTab] = React.useState<"open" | "all">("open");
  const [query, setQuery] = React.useState("");
  const [pinging, setPinging] = React.useState<CancelRequest | null>(null);
  const [creating, setCreating] = React.useState(false);

  const open = cancels.filter(isOpen);
  const rows = tab === "open" ? open : cancels;
  const stale = open.filter((c) => c.from === "Partenaire" && c.state !== "confirmed" && hoursSince(c.lastPingAt ?? c.createdAt) > 12).length;

  const finish = (c: CancelRequest) => {
    updateCancel(c.id, { state: "done" });
    toast.success(c.channel.startsWith("galaxus") ? "Annulée sur Galaxus, partenaire prévenu" : "Commande annulée et remboursée", {
      action: { label: "Annuler", onClick: () => updateCancel(c.id, { state: c.state }) },
    });
  };

  const columns = React.useMemo<ColumnDef<CancelRequest, any>[]>(
    () => [
      {
        id: "order",
        accessorFn: (c) => `${c.orderRef} ${c.product.name} ${c.from} ${c.reason}`,
        header: "Commande",
        size: 140,
        cell: ({ row }) => (
          <div className="leading-tight">
            <Link
              href={`/ops/commandes/${row.original.orderId}`}
              onClick={(e) => e.stopPropagation()}
              className="block text-sm font-medium tabular-nums hover:underline"
            >
              {row.original.orderRef}
            </Link>
            <ChannelTag channel={row.original.channel} />
          </div>
        ),
      },
      {
        id: "product",
        header: "Article",
        cell: ({ row }) => <ProductCell product={row.original.product} compact={density === "compact"} />,
      },
      {
        id: "from",
        header: "Demandée par",
        size: 140,
        cell: ({ row }) => (
          <div className="leading-tight">
            <div className="text-sm">{row.original.from}</div>
            <div className="text-xs text-muted-foreground">{row.original.via}</div>
          </div>
        ),
      },
      {
        id: "reason",
        accessorKey: "reason",
        header: "Motif",
        cell: ({ row }) => <span className="text-sm text-muted-foreground">{row.original.reason}</span>,
      },
      {
        id: "state",
        accessorKey: "state",
        size: 120,
        header: "État",
        cell: ({ row }) => <Badge tone={CANCEL_STATE[row.original.state].tone}>{CANCEL_STATE[row.original.state].label}</Badge>,
      },
      {
        id: "age",
        accessorFn: (c) => hoursSince(c.createdAt),
        size: 130,
        header: ({ column }) => <SortHeader column={column}>Âge</SortHeader>,
        cell: ({ row }) => {
          const c = row.original;
          const waitH = hoursSince(c.lastPingAt ?? c.createdAt);
          return (
            <div className="leading-tight">
              <div className="text-sm tabular-nums">{ageLabel(hoursSince(c.createdAt))}</div>
              {c.from === "Partenaire" && (
                <div className={waitH > 12 && isOpen(c) ? "text-xs text-danger" : "text-xs text-muted-foreground"}>
                  {c.lastPingAt ? `relancé ${dateTimeLabel(c.lastPingAt)}` : "jamais relancé"}
                </div>
              )}
            </div>
          );
        },
      },
      {
        id: "actions",
        size: 200,
        header: () => <span className="sr-only">Actions</span>,
        cell: ({ row }) => {
          const c = row.original;
          if (!isOpen(c)) return null;
          return (
            <div className="flex items-center justify-end gap-1" onClick={(e) => e.stopPropagation()}>
              {c.from === "Partenaire" && c.state !== "confirmed" ? (
                <Button variant="secondary" size="sm" onClick={() => setPinging(c)}>
                  <MessageCircle />
                  Relancer
                </Button>
              ) : (
                <Button size="sm" onClick={() => finish(c)}>
                  <Check />
                  Annuler la commande
                </Button>
              )}
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="ghost" size="icon-sm" aria-label="Plus">
                    <MoreHorizontal />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem onSelect={() => updateCancel(c.id, { state: "confirmed" })}>
                    <Check />
                    Marquer confirmée
                  </DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => finish(c)}>
                    <Ban />
                    Annuler la commande
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onSelect={() => updateCancel(c.id, { state: "refused" })}>
                    <X />
                    Refuser (on garde la commande)
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          );
        },
      },
    ],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [density, cancels],
  );

  return (
    <>
      <TopBar crumbs={[{ label: "Annulations" }]} />
      <PageBody>
        <PageTitle
          title="Annulations"
          description="Les demandes d'annulation du partenaire, des clients et de Galaxus au même endroit. Fini les demandes perdues dans le groupe WhatsApp."
          actions={
            <Button onClick={() => setCreating(true)}>
              <Plus />
              Nouvelle demande
            </Button>
          }
        />
        <div className="mb-6 grid grid-cols-2 gap-3 lg:grid-cols-3">
          <KpiCard label="À traiter" value={open.length} tone={open.length ? "warning" : "neutral"} />
          <KpiCard label="Sans réponse depuis 12 h" value={stale} tone={stale ? "danger" : "neutral"} hint="relancer le partenaire" />
          <KpiCard label="Annulées ce mois" value={cancels.filter((c) => c.state === "done").length + 11} tone="success" />
        </div>
        <Tabs value={tab} onValueChange={(v) => setTab(v as "open" | "all")} className="mb-4">
          <TabsList>
            <TabsTrigger value="open">En cours ({open.length})</TabsTrigger>
            <TabsTrigger value="all">Toutes ({cancels.length})</TabsTrigger>
          </TabsList>
        </Tabs>
        <DataTable
          data={rows}
          columns={columns}
          getRowId={(c) => c.id}
          density={density}
          globalFilter={query}
          keyboard={false}
          initialSorting={[{ id: "age", desc: true }]}
          toolbar={() => (
            <div className="relative w-full sm:w-72">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Commande, produit, motif…" className="h-7 pl-8 text-xs" />
            </div>
          )}
          empty={<EmptyState icon={Ban} title="Aucune demande en cours" description="Les nouvelles demandes du partenaire arrivent ici." />}
        />
      </PageBody>
      <PingDialog req={pinging} onClose={() => setPinging(null)} />
      <NewCancelDialog open={creating} onClose={() => setCreating(false)} />
    </>
  );
}

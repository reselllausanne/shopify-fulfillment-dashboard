"use client";

import * as React from "react";
import Link from "next/link";
import type { ColumnDef } from "@tanstack/react-table";
import { toast } from "sonner";
import { ClipboardCopy, PackageCheck, PackagePlus, Plus, ScanLine, Search, Truck, X } from "lucide-react";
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
  Sheet,
  SheetContent,
  SheetDescription,
  SheetTitle,
} from "@/components/ui/dialog";
import { Input, Textarea } from "@/components/ui/input";
import { Label, Tabs, TabsList, TabsTrigger } from "@/components/ui/misc";
import { DataTable, SortHeader } from "@/components/ops/data-table";
import { DescriptionList, EmptyState, KpiCard } from "@/components/ops/patterns";
import { NOW, chf, dateLabel, hoursAgo } from "../_lib/format";
import { SUPPLIER_ORDERS } from "../_lib/mock";
import { SUPPLIER_ORDER_STATE } from "../_lib/vocabulary";
import type { SupplierOrder } from "../_lib/types";
import { PageBody, PageTitle, ProductCell, ProductThumb, TopBar } from "../_components/parts";
import { useOps } from "../_components/store";

const units = (po: SupplierOrder) => po.lines.reduce((s, l) => s + l.ordered, 0);
const received = (po: SupplierOrder) => po.lines.reduce((s, l) => s + l.received, 0);
const allocated = (po: SupplierOrder) => po.lines.reduce((s, l) => s + l.allocated, 0);
const isLate = (po: SupplierOrder) => po.state !== "received" && !!po.eta && new Date(po.eta) < NOW;
const isOpen = (po: SupplierOrder) => po.state !== "received";

function Meter({ value, max, tone = "primary" }: { value: number; max: number; tone?: "primary" | "stock" }) {
  const pct = max ? Math.round((value / max) * 100) : 0;
  return (
    <div className="flex items-center gap-2">
      <div className="h-1.5 w-20 overflow-hidden rounded-full bg-muted">
        <div className={cn("h-full rounded-full", tone === "stock" ? "bg-stock" : "bg-primary")} style={{ width: `${pct}%` }} />
      </div>
      <span className="text-xs tabular-nums text-muted-foreground">
        {value}/{max}
      </span>
    </div>
  );
}

function NewSupplierOrder({ open, onOpenChange, onCreate }: { open: boolean; onOpenChange: (v: boolean) => void; onCreate: (po: SupplierOrder) => void }) {
  const [supplier, setSupplier] = React.useState("");
  const [lines, setLines] = React.useState("");
  const [paid, setPaid] = React.useState("");
  const parsed = lines
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => l.split(/[\t;,]+|\s{2,}/).map((x) => x.trim()));
  const count = parsed.reduce((s, p) => s + (Number(p[2]) || 0), 0);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-xl">
        <DialogHeader>
          <DialogTitle>Nouvelle commande fournisseur</DialogTitle>
          <DialogDescription>Colle les lignes depuis ton fichier : SKU, taille, quantité. Une ligne par taille.</DialogDescription>
        </DialogHeader>
        <div className="grid gap-3">
          <div className="grid gap-1.5">
            <Label>Fournisseur</Label>
            <Input value={supplier} onChange={(e) => setSupplier(e.target.value)} placeholder="Ex. Distributeur UGG" />
          </div>
          <div className="grid gap-1.5">
            <Label>Lignes</Label>
            <Textarea
              value={lines}
              onChange={(e) => setLines(e.target.value)}
              className="min-h-[120px] font-mono text-xs"
              placeholder={"1016222-CHE ; EU 37 ; 12\n1016222-CHE ; EU 39 ; 17\n1144032-BLK ; EU 39 ; 10"}
            />
            <span className="text-xs text-muted-foreground">
              {parsed.length} ligne{parsed.length > 1 ? "s" : ""} · {count} unités
            </span>
          </div>
          <div className="grid gap-1.5">
            <Label>Montant payé (CHF, optionnel)</Label>
            <Input value={paid} onChange={(e) => setPaid(e.target.value)} inputMode="decimal" placeholder="0.00" />
          </div>
        </div>
        <DialogFooter>
          <Button variant="secondary" onClick={() => onOpenChange(false)}>
            Annuler
          </Button>
          <Button
            disabled={!supplier.trim() || !count}
            onClick={() => {
              onCreate({
                id: `po-new-${Date.now()}`,
                ref: "F-0014",
                supplier: supplier.trim(),
                state: Number(paid) > 0 ? "paid" : "ordered",
                orderedAt: hoursAgo(0),
                eta: null,
                tracking: null,
                paid: Number(paid) || 0,
                lines: SUPPLIER_ORDERS[0].lines.slice(0, Math.min(parsed.length, 4)).map((l, i) => ({
                  product: l.product,
                  ordered: Number(parsed[i]?.[2]) || 1,
                  received: 0,
                  allocated: 0,
                })),
                waitingOrders: [],
              });
              onOpenChange(false);
              setSupplier("");
              setLines("");
              setPaid("");
            }}
          >
            <Plus />
            Créer
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function SupplierOrderDrawer({ po, onClose }: { po: SupplierOrder | null; onClose: () => void }) {
  const { role } = useOps();
  return (
    <Sheet open={!!po} onOpenChange={(v) => !v && onClose()}>
      <SheetContent className="sm:max-w-[620px]">
        {po && (
          <>
            <div className="flex items-start gap-3 border-b px-5 py-4">
              <div className="min-w-0 flex-1">
                <div className="mb-2 flex items-center gap-1.5">
                  <Badge tone={SUPPLIER_ORDER_STATE[po.state].tone}>{SUPPLIER_ORDER_STATE[po.state].label}</Badge>
                  {isLate(po) && <Badge tone="danger">En retard</Badge>}
                </div>
                <SheetTitle>
                  {po.ref} · {po.supplier}
                </SheetTitle>
                <SheetDescription className="mt-1">
                  {units(po)} unités · commandée le {dateLabel(po.orderedAt)}
                </SheetDescription>
              </div>
              <Button variant="ghost" size="icon-sm" onClick={onClose} aria-label="Fermer">
                <X />
              </Button>
            </div>

            <div className="flex-1 space-y-6 overflow-y-auto px-5 py-5">
              <DescriptionList
                items={[
                  { label: "Arrivée prévue", value: po.eta ? <span className={cn(isLate(po) && "font-medium text-danger")}>{dateLabel(po.eta)}</span> : "—" },
                  { label: "N° de suivi", value: po.tracking ?? <span className="text-muted-foreground">pas encore</span>, mono: !!po.tracking },
                  { label: "Payé", value: po.paid ? chf(po.paid) : "—" },
                  { label: "Reçu", value: `${received(po)} / ${units(po)}` },
                ]}
              />
              {po.note && <p className="rounded-md bg-muted px-3 py-2 text-sm text-muted-foreground">{po.note}</p>}

              <div>
                <div className="mb-2 text-xs font-medium text-muted-foreground">Contenu</div>
                <div className="overflow-hidden rounded-lg border">
                  <table className="w-full text-sm">
                    <thead className="bg-muted/60 text-xs text-muted-foreground">
                      <tr>
                        <th className="px-3 py-2 text-left font-medium">Produit</th>
                        <th className="px-2 py-2 text-right font-medium">Commandé</th>
                        <th className="px-2 py-2 text-right font-medium">Reçu</th>
                        <th className="px-2 py-2 text-right font-medium">Prévendu</th>
                        <th className="px-3 py-2 text-right font-medium">Libre</th>
                      </tr>
                    </thead>
                    <tbody>
                      {po.lines.map((l) => (
                        <tr key={l.product.sku + l.product.size} className="border-t">
                          <td className="px-3 py-2">
                            <ProductCell product={l.product} compact />
                          </td>
                          <td className="px-2 py-2 text-right tabular-nums">{l.ordered}</td>
                          <td className="px-2 py-2 text-right tabular-nums">{l.received}</td>
                          <td className="px-2 py-2 text-right tabular-nums text-stock">{l.allocated}</td>
                          <td className="px-3 py-2 text-right font-medium tabular-nums">{l.ordered - l.allocated}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>

              <div>
                <div className="mb-2 text-xs font-medium text-muted-foreground">
                  Commandes clients qui attendent cet arrivage ({po.waitingOrders.length})
                </div>
                {po.waitingOrders.length ? (
                  <div className="space-y-2">
                    {po.waitingOrders.map((w, i) => (
                      <div key={`${w.orderId}-${i}`} className="flex items-center gap-3 rounded-lg border px-3 py-2 text-sm">
                        <Link href={`/ops/commandes/${w.orderId}`} className="font-medium tabular-nums hover:underline">
                          {w.orderRef}
                        </Link>
                        <span className="min-w-0 flex-1 truncate text-muted-foreground">
                          {w.product} · {w.size}
                        </span>
                        <span className="text-xs text-muted-foreground">promis le {dateLabel(w.promisedAt)}</span>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="text-sm text-muted-foreground">Aucune commande client en attente.</p>
                )}
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2 border-t bg-muted/30 px-5 py-3">
              <Button
                variant="secondary"
                size="sm"
                onClick={() => {
                  const msg = `Votre commande arrive chez nous vers le ${po.eta ? dateLabel(po.eta) : "—"}, puis part chez vous sous 24 h.`;
                  void navigator.clipboard?.writeText(msg);
                  toast("Phrase pour le client copiée", { description: msg });
                }}
              >
                <ClipboardCopy />
                Copier le délai pour le client
              </Button>
              {role === "owner" && po.state !== "received" && (
                <Button variant="secondary" size="sm" onClick={() => toast("Prototype : n° de suivi ajouté")}>
                  <Truck />
                  Ajouter un suivi
                </Button>
              )}
              {(role === "owner" || role === "logistics") && po.state !== "received" && (
                <Button size="sm" className="ml-auto" asChild>
                  <Link href="/warehouse/receiving">
                    <ScanLine />
                    Réceptionner à l&apos;entrepôt
                  </Link>
                </Button>
              )}
            </div>
          </>
        )}
      </SheetContent>
    </Sheet>
  );
}

export default function IncomingPage() {
  const { role, density } = useOps();
  const [orders, setOrders] = React.useState<SupplierOrder[]>(SUPPLIER_ORDERS);
  const [tab, setTab] = React.useState<"open" | "all">("open");
  const [query, setQuery] = React.useState("");
  const [openId, setOpenId] = React.useState<string | null>(null);
  const [creating, setCreating] = React.useState(false);

  const openOrders = orders.filter(isOpen);
  const rows = tab === "open" ? openOrders : orders;
  const enRoute = openOrders.reduce((s, po) => s + units(po) - received(po), 0);
  const soon = openOrders.filter((po) => po.eta && new Date(po.eta).getTime() - NOW.getTime() < 7 * 86_400_000).length;
  const waiting = openOrders.reduce((s, po) => s + po.waitingOrders.length, 0);
  const late = openOrders.filter(isLate).length;

  const columns = React.useMemo<ColumnDef<SupplierOrder, any>[]>(
    () => [
      {
        id: "ref",
        accessorFn: (po) => `${po.ref} ${po.supplier} ${po.tracking ?? ""} ${po.lines.map((l) => `${l.product.name} ${l.product.sku}`).join(" ")}`,
        header: "Commande",
        size: 180,
        cell: ({ row }) => (
          <div className="leading-tight">
            <div className="text-sm font-medium">{row.original.ref}</div>
            <div className="text-xs text-muted-foreground">{row.original.supplier}</div>
          </div>
        ),
      },
      {
        id: "state",
        accessorKey: "state",
        size: 130,
        header: "État",
        cell: ({ row }) => (
          <div className="flex items-center gap-1">
            <Badge tone={SUPPLIER_ORDER_STATE[row.original.state].tone}>{SUPPLIER_ORDER_STATE[row.original.state].label}</Badge>
            {isLate(row.original) && <Badge tone="danger">Retard</Badge>}
          </div>
        ),
      },
      {
        id: "content",
        header: "Contenu",
        cell: ({ row }) => (
          <div className="flex items-center gap-2">
            <div className="flex -space-x-2">
              {row.original.lines.slice(0, 3).map((l) => (
                <span key={l.product.sku + l.product.size} className="rounded-md ring-2 ring-card">
                  <ProductThumb product={l.product} size="sm" />
                </span>
              ))}
            </div>
            <span className="text-sm text-muted-foreground">
              {units(row.original)} unités · {row.original.lines.length} tailles
            </span>
          </div>
        ),
      },
      {
        id: "received",
        header: "Reçu",
        size: 130,
        cell: ({ row }) => <Meter value={received(row.original)} max={units(row.original)} />,
      },
      {
        id: "allocated",
        header: "Prévendu",
        size: 130,
        cell: ({ row }) => <Meter value={allocated(row.original)} max={units(row.original)} tone="stock" />,
      },
      {
        id: "eta",
        accessorFn: (po) => (po.eta ? new Date(po.eta).getTime() : Number.MAX_SAFE_INTEGER),
        size: 120,
        header: ({ column }) => <SortHeader column={column}>Arrivée</SortHeader>,
        cell: ({ row }) => (
          <span className={cn("text-sm tabular-nums", isLate(row.original) ? "font-medium text-danger" : "text-muted-foreground")}>
            {row.original.eta ? dateLabel(row.original.eta) : "—"}
          </span>
        ),
      },
    ],
    [],
  );

  return (
    <>
      <TopBar
        crumbs={[{ label: "Arrivages" }]}
        actions={
          role === "owner" ? (
            <Button size="sm" onClick={() => setCreating(true)}>
              <Plus />
              Nouvelle commande fournisseur
            </Button>
          ) : null
        }
      />
      <PageBody>
        <PageTitle
          title="Arrivages"
          description="Ce que tu as commandé chez tes fournisseurs, où ça en est, et quelles commandes clients l'attendent. Réponse directe à « quand est-ce que ça arrive ? »."
        />

        <div className="mb-6 grid grid-cols-2 gap-3 lg:grid-cols-4">
          <KpiCard label="Unités en route" value={enRoute} hint={`${openOrders.length} commandes fournisseur`} />
          <KpiCard label="Arrivent sous 7 jours" value={soon} hint="commandes fournisseur" />
          <KpiCard label="Clients qui attendent" value={waiting} tone={waiting ? "warning" : "neutral"} hint="commandes prévendues" />
          <KpiCard label="En retard" value={late} tone={late ? "danger" : "neutral"} hint="date d'arrivée dépassée" />
        </div>

        <Tabs value={tab} onValueChange={(v) => setTab(v as "open" | "all")} className="mb-4">
          <TabsList>
            <TabsTrigger value="open">En cours ({openOrders.length})</TabsTrigger>
            <TabsTrigger value="all">Toutes ({orders.length})</TabsTrigger>
          </TabsList>
        </Tabs>

        <DataTable
          data={rows}
          columns={columns}
          getRowId={(po) => po.id}
          density={density}
          globalFilter={query}
          activeRowId={openId}
          initialSorting={[{ id: "eta", desc: false }]}
          onRowOpen={(po) => setOpenId(po.id)}
          toolbar={() => (
            <div className="relative w-full sm:w-72">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Réf, fournisseur, SKU, produit, suivi…"
                className="h-7 pl-8 text-xs"
              />
            </div>
          )}
          empty={
            <EmptyState
              icon={PackagePlus}
              title="Aucun arrivage en cours"
              description={role === "owner" ? "Crée une commande fournisseur pour suivre ce qui arrive." : "Rien n'est en route pour l'instant."}
            />
          }
        />
      </PageBody>

      <SupplierOrderDrawer po={orders.find((o) => o.id === openId) ?? null} onClose={() => setOpenId(null)} />
      <NewSupplierOrder
        open={creating}
        onOpenChange={setCreating}
        onCreate={(po) => {
          setOrders((p) => [po, ...p]);
          toast.success(`Commande fournisseur ${po.ref} créée`, { icon: <PackageCheck className="size-4" /> });
        }}
      />
    </>
  );
}

"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import type { ColumnDef } from "@tanstack/react-table";
import { Download, ReceiptText, Search } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Tabs, TabsList, TabsTrigger, Tooltip } from "@/components/ui/misc";
import { DataTable, FacetFilter, ResetFilters, SortHeader, inList } from "@/components/ops/data-table";
import { EmptyState } from "@/components/ops/patterns";
import { chf, dateTimeLabel } from "../_lib/format";
import { ORDERS } from "../_lib/mock";
import { orderState } from "../_lib/state";
import { CHANNEL, LINE_STATE } from "../_lib/vocabulary";
import type { LineState, Order } from "../_lib/types";
import { ChannelTag, LineStateBadge, PageBody, PageTitle, ProductThumb, TopBar } from "../_components/parts";
import { useOps } from "../_components/store";

type ChannelTab = "all" | "shopify" | "galaxus" | "decathlon";

export default function OrdersPage() {
  const router = useRouter();
  const { density } = useOps();
  const [tab, setTab] = React.useState<ChannelTab>("all");
  const [query, setQuery] = React.useState("");

  const rows = ORDERS.filter((o) =>
    tab === "all" ? true : tab === "galaxus" ? o.channel.startsWith("galaxus") : o.channel === tab,
  );

  const columns = React.useMemo<ColumnDef<Order, any>[]>(
    () => [
      {
        id: "ref",
        accessorFn: (o) => `${o.ref} ${o.customer.name} ${o.customer.email} ${o.lines.map((l) => `${l.product.name} ${l.product.sku}`).join(" ")}`,
        header: "Commande",
        size: 150,
        cell: ({ row }) => (
          <div className="leading-tight">
            <div className="text-sm font-medium tabular-nums">{row.original.ref}</div>
            <ChannelTag channel={row.original.channel} />
          </div>
        ),
      },
      {
        id: "date",
        accessorFn: (o) => new Date(o.createdAt).getTime(),
        size: 130,
        header: ({ column }) => <SortHeader column={column}>Date</SortHeader>,
        cell: ({ row }) => <span className="text-sm tabular-nums text-muted-foreground">{dateTimeLabel(row.original.createdAt)}</span>,
      },
      {
        id: "customer",
        accessorFn: (o) => o.customer.name,
        header: "Client",
        cell: ({ row }) => (
          <div className="leading-tight">
            <div className="text-sm">{row.original.customer.name}</div>
            <div className="text-xs text-muted-foreground">{row.original.customer.city}</div>
          </div>
        ),
      },
      {
        id: "items",
        header: "Articles",
        cell: ({ row }) => (
          <div className="flex items-center gap-2">
            <div className="flex -space-x-2">
              {row.original.lines.slice(0, 3).map((l) => (
                <Tooltip key={l.id} content={`${l.product.name} · ${l.product.size} · ${LINE_STATE[l.state].label}`}>
                  <span className="rounded-md ring-2 ring-card">
                    <ProductThumb product={l.product} size="sm" />
                  </span>
                </Tooltip>
              ))}
            </div>
            <span className="truncate text-sm text-muted-foreground">
              {row.original.lines.length === 1
                ? row.original.lines[0].product.name
                : `${row.original.lines.length} articles`}
            </span>
          </div>
        ),
      },
      {
        id: "state",
        accessorFn: (o) => orderState(o),
        size: 150,
        filterFn: inList as never,
        header: "Statut",
        cell: ({ row }) => <LineStateBadge state={orderState(row.original)} />,
      },
      {
        id: "total",
        accessorKey: "total",
        size: 110,
        header: ({ column }) => (
          <div className="text-right">
            <SortHeader column={column} align="right">
              Montant
            </SortHeader>
          </div>
        ),
        cell: ({ row }) => <div className="text-right text-sm font-medium tabular-nums">{chf(row.original.total)}</div>,
      },
    ],
    [],
  );

  const stateOptions = (Object.keys(LINE_STATE) as LineState[]).map((s) => ({ value: s, label: LINE_STATE[s].label }));

  return (
    <>
      <TopBar crumbs={[{ label: "Commandes" }]} />
      <PageBody>
        <PageTitle
          title="Commandes"
          description="Tous les canaux au même endroit. Un seul statut par ligne, calculé de la même façon partout."
          actions={
            <Button variant="secondary" onClick={() => toast("Prototype : export CSV")}>
              <Download />
              Exporter
            </Button>
          }
        />

        <Tabs value={tab} onValueChange={(v) => setTab(v as ChannelTab)} className="mb-4">
          <TabsList>
            <TabsTrigger value="all">Tous les canaux</TabsTrigger>
            <TabsTrigger value="shopify">{CHANNEL.shopify.label}</TabsTrigger>
            <TabsTrigger value="galaxus">Galaxus</TabsTrigger>
            <TabsTrigger value="decathlon">{CHANNEL.decathlon.label}</TabsTrigger>
          </TabsList>
        </Tabs>

        <DataTable
          data={rows}
          columns={columns}
          getRowId={(o) => o.id}
          density={density}
          globalFilter={query}
          initialSorting={[{ id: "date", desc: true }]}
          onRowOpen={(o) => router.push(`/ops/commandes/${o.id}`)}
          toolbar={(table) => (
            <>
              <div className="relative w-full sm:w-72">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
                <Input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="N° de commande, client, email, SKU…"
                  className="h-7 pl-8 text-xs"
                />
              </div>
              <FacetFilter table={table} columnId="state" title="Statut" options={stateOptions} />
              <ResetFilters table={table} />
            </>
          )}
          empty={<EmptyState icon={ReceiptText} title="Aucune commande" description="Essaie un autre filtre ou un autre canal." />}
        />
      </PageBody>
    </>
  );
}

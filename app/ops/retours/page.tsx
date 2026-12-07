"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import type { ColumnDef } from "@tanstack/react-table";
import { Plus, Search, Undo2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { DataTable, FacetFilter, ResetFilters, SortHeader, inList } from "@/components/ops/data-table";
import { EmptyState, KpiCard } from "@/components/ops/patterns";
import { dateLabel } from "../_lib/format";
import { CHANNEL, RETURN_STATE } from "../_lib/vocabulary";
import type { Channel, ReturnCase, ReturnState } from "../_lib/types";
import { ChannelTag, PageBody, PageTitle, ProductCell, TopBar } from "../_components/parts";
import { useOps } from "../_components/store";

const PIPELINE: ReturnState[] = ["requested", "in_transit", "received", "checked"];

export default function ReturnsPage() {
  const router = useRouter();
  const { returns, density } = useOps();
  const [query, setQuery] = React.useState("");

  const columns = React.useMemo<ColumnDef<ReturnCase, any>[]>(
    () => [
      {
        id: "ref",
        accessorFn: (r) => `${r.ref} ${r.orderRef} ${r.customer} ${r.tracking ?? ""}`,
        header: "Retour",
        size: 130,
        cell: ({ row }) => (
          <div className="leading-tight">
            <div className="text-sm font-medium">{row.original.ref}</div>
            <div className="text-xs tabular-nums text-muted-foreground">{row.original.orderRef}</div>
          </div>
        ),
      },
      {
        id: "product",
        accessorFn: (r) => `${r.product.name} ${r.product.size}`,
        header: "Article",
        cell: ({ row }) => <ProductCell product={row.original.product} compact={density === "compact"} />,
      },
      {
        id: "customer",
        accessorKey: "customer",
        header: "Client",
        cell: ({ row }) => (
          <div className="leading-tight">
            <div className="text-sm">{row.original.customer}</div>
            <ChannelTag channel={row.original.channel} />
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
        size: 140,
        filterFn: inList as never,
        header: "État",
        cell: ({ row }) => <Badge tone={RETURN_STATE[row.original.state].tone}>{RETURN_STATE[row.original.state].label}</Badge>,
      },
      {
        id: "channel",
        accessorKey: "channel",
        filterFn: inList as never,
      },
      {
        id: "date",
        accessorFn: (r) => new Date(r.createdAt).getTime(),
        size: 100,
        header: ({ column }) => <SortHeader column={column}>Créé</SortHeader>,
        cell: ({ row }) => (
          <div className="leading-tight">
            <div className="text-sm tabular-nums text-muted-foreground">{dateLabel(row.original.createdAt)}</div>
            <div className="text-xs text-muted-foreground">{row.original.createdBy}</div>
          </div>
        ),
      },
    ],
    [density],
  );

  return (
    <>
      <TopBar crumbs={[{ label: "Retours" }]} />
      <PageBody>
        <PageTitle
          title="Retours"
          description="Shopify, Galaxus et Decathlon dans une seule liste. Chaque retour est lié à la paire vendue."
          actions={
            <Button asChild>
              <Link href="/ops/retours/nouveau">
                <Plus />
                Créer un retour
              </Link>
            </Button>
          }
        />

        <div className="mb-6 grid grid-cols-2 gap-3 lg:grid-cols-4">
          {PIPELINE.map((s) => (
            <KpiCard key={s} label={RETURN_STATE[s].label} value={returns.filter((r) => r.state === s).length} />
          ))}
        </div>

        <DataTable
          data={returns}
          columns={columns}
          getRowId={(r) => r.id}
          hiddenColumns={["channel"]}
          density={density}
          globalFilter={query}
          initialSorting={[{ id: "date", desc: true }]}
          onRowOpen={(r) => router.push(`/ops/commandes/${r.orderId}`)}
          toolbar={(table) => (
            <>
              <div className="relative w-full sm:w-72">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
                <Input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="N° de retour, commande, client, suivi…"
                  className="h-7 pl-8 text-xs"
                />
              </div>
              <FacetFilter
                table={table}
                columnId="state"
                title="État"
                options={(Object.keys(RETURN_STATE) as ReturnState[]).map((s) => ({ value: s, label: RETURN_STATE[s].label }))}
              />
              <FacetFilter
                table={table}
                columnId="channel"
                title="Canal"
                options={(Object.keys(CHANNEL) as Channel[]).map((c) => ({ value: c, label: CHANNEL[c].short }))}
              />
              <ResetFilters table={table} />
            </>
          )}
          empty={<EmptyState icon={Undo2} title="Aucun retour" />}
        />
      </PageBody>
    </>
  );
}

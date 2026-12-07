"use client";

import * as React from "react";
import Link from "next/link";
import type { ColumnDef } from "@tanstack/react-table";
import { Plus, Search, Undo2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/misc";
import { DataTable, FacetFilter, ResetFilters, SortHeader, inList } from "@/components/ops/data-table";
import { EmptyState, KpiCard } from "@/components/ops/patterns";
import { chf, dateLabel } from "../_lib/format";
import { CHANNEL, RETURN_CONDITION, RETURN_STATE } from "../_lib/vocabulary";
import type { Channel, ReturnCase, ReturnState } from "../_lib/types";
import { ChannelTag, PageBody, PageTitle, ProductCell, TopBar } from "../_components/parts";
import { returnsForRole, useOps } from "../_components/store";
import { ReturnDrawer } from "./ReturnDrawer";

type View = "mine" | "received" | "ready" | "transit" | "done" | "all";

const VIEW_FILTER: Record<Exclude<View, "mine">, (r: ReturnCase) => boolean> = {
  received: (r) => r.state === "received",
  ready: (r) => r.state === "ready",
  transit: (r) => r.state === "requested" || r.state === "in_transit",
  done: (r) => r.state === "refunded" || r.state === "refused",
  all: () => true,
};

export default function ReturnsPage() {
  const { returns, density, role } = useOps();
  const [query, setQuery] = React.useState("");
  const [view, setView] = React.useState<View>("mine");
  const [openId, setOpenId] = React.useState<string | null>(null);
  const open = returns.find((r) => r.id === openId) ?? null;

  const mine = returnsForRole(returns, role);
  const data = view === "mine" ? mine : returns.filter(VIEW_FILTER[view]);
  const count = (f: (r: ReturnCase) => boolean) => returns.filter(f).length;

  const views: { value: View; label: string; n: number }[] = [
    { value: "mine", label: role === "logistics" ? "À contrôler" : role === "sav" ? "À rembourser" : "À traiter", n: mine.length },
    ...(role === "owner"
      ? [
          { value: "received" as View, label: "À contrôler", n: count(VIEW_FILTER.received) },
          { value: "ready" as View, label: "À rembourser", n: count(VIEW_FILTER.ready) },
        ]
      : []),
    { value: "transit", label: "En route", n: count(VIEW_FILTER.transit) },
    { value: "done", label: "Terminés", n: count(VIEW_FILTER.done) },
    { value: "all", label: "Tous", n: returns.length },
  ];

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
        cell: ({ row }) => {
          const i = row.original.inspection;
          return (
            <div className="leading-tight">
              <div className="text-sm text-muted-foreground">{row.original.reason}</div>
              {i && i.condition !== "ok" && (
                <Badge tone={RETURN_CONDITION[i.condition].tone} className="mt-0.5">
                  {RETURN_CONDITION[i.condition].label}
                </Badge>
              )}
            </div>
          );
        },
      },
      {
        id: "paid",
        accessorKey: "paid",
        size: 90,
        header: ({ column }) => <SortHeader column={column}>Payé</SortHeader>,
        cell: ({ row }) => <span className="text-sm tabular-nums">{chf(row.original.paid)}</span>,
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
        accessorFn: (r) => new Date(r.receivedAt ?? r.createdAt).getTime(),
        size: 110,
        header: ({ column }) => <SortHeader column={column}>Date</SortHeader>,
        cell: ({ row }) => (
          <div className="leading-tight">
            <div className="text-sm tabular-nums text-muted-foreground">{dateLabel(row.original.receivedAt ?? row.original.createdAt)}</div>
            <div className="text-xs text-muted-foreground">{row.original.receivedAt ? "reçu" : row.original.createdBy}</div>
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
          description="La logistique contrôle la paire reçue, le SAV vérifie le montant et rembourse. Rien n'est remboursé sans ces deux étapes."
          actions={
            role !== "logistics" && (
              <Button asChild>
                <Link href="/ops/retours/nouveau">
                  <Plus />
                  Créer un retour
                </Link>
              </Button>
            )
          }
        />

        <div className="mb-6 grid grid-cols-2 gap-3 lg:grid-cols-4">
          <KpiCard label="En route" value={count(VIEW_FILTER.transit)} active={view === "transit"} onClick={() => setView("transit")} />
          <KpiCard
            label="À contrôler (logistique)"
            value={count(VIEW_FILTER.received)}
            tone={count(VIEW_FILTER.received) ? "warning" : "neutral"}
            active={view === "received"}
            onClick={() => setView(role === "logistics" ? "mine" : role === "owner" ? "received" : "all")}
          />
          <KpiCard
            label="À rembourser (SAV)"
            value={count(VIEW_FILTER.ready)}
            active={view === "ready"}
            onClick={() => setView(role === "sav" ? "mine" : role === "owner" ? "ready" : "all")}
          />
          <KpiCard
            label="Remboursé"
            value={chf(returns.filter((r) => r.refund).reduce((s, r) => s + (r.refund?.amount ?? 0), 0))}
          />
        </div>

        <Tabs value={view} onValueChange={(v) => setView(v as View)} className="mb-4">
          <TabsList className="overflow-x-auto">
            {views.map((v) => (
              <TabsTrigger key={v.value} value={v.value}>
                {v.label}
                <span className="rounded bg-muted px-1.5 text-[11px] tabular-nums text-muted-foreground">{v.n}</span>
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>

        <DataTable
          data={data}
          columns={columns}
          getRowId={(r) => r.id}
          hiddenColumns={["channel"]}
          density={density}
          globalFilter={query}
          initialSorting={[{ id: "date", desc: true }]}
          onRowOpen={(r) => setOpenId(r.id)}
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
          empty={
            <EmptyState
              icon={Undo2}
              title={view === "mine" ? "Rien à faire sur les retours" : "Aucun retour"}
              description={view === "mine" ? "Les retours apparaissent ici quand ils attendent ton action." : undefined}
            />
          }
        />
      </PageBody>
      <ReturnDrawer ret={open} onClose={() => setOpenId(null)} />
    </>
  );
}

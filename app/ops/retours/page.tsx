"use client";

import * as React from "react";
import Link from "next/link";
import type { ColumnDef } from "@tanstack/react-table";
import { toast } from "sonner";
import { Loader2, Plus, RefreshCw, ScanLine, Search, Undo2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/misc";
import { DataTable, SortHeader } from "@/components/ops/data-table";
import { EmptyState, KpiCard } from "@/components/ops/patterns";
import { chf, dateLabel } from "../_lib/format";
import { PageBody, PageTitle, TopBar } from "../_components/parts";
import { useLiveRole } from "../_components/useLiveRole";
import { LiveReturnDrawer } from "./LiveReturnDrawer";
import { ReturnRequestsPanel, type ReturnRequest } from "./ReturnRequestsPanel";
import { CONDITION, STAGE, stageOf, type LiveReturn, type LiveRole, type Stage } from "./live";

type View = "requests" | "todo" | "refund" | "transit" | "stale" | "flat" | "done" | "all";

const IN_VIEW: Record<Exclude<View, "requests" | "todo" | "flat">, (s: Stage) => boolean> = {
  refund: (s) => s === "refund",
  transit: (s) => s === "transit",
  stale: (s) => s === "stale",
  done: (s) => s === "done" || s === "refused" || s === "canceled",
  all: () => true,
};

export default function ReturnsPage() {
  const role = useLiveRole();
  if (!role) return <TopBar crumbs={[{ label: "Retours" }]} />;
  return <ReturnsView role={role} />;
}

function ReturnsView({ role }: { role: LiveRole }) {
  const [rows, setRows] = React.useState<LiveReturn[] | null>(null);
  const [loading, setLoading] = React.useState(false);
  const [query, setQuery] = React.useState("");
  const [view, setView] = React.useState<View>("todo");
  const [openId, setOpenId] = React.useState<string | null>(null);
  const [scan, setScan] = React.useState("");
  const [scanning, setScanning] = React.useState(false);
  const scanRef = React.useRef<HTMLInputElement>(null);
  const canDecide = role === "admin" || role === "sav";
  const [requests, setRequests] = React.useState<ReturnRequest[] | null>(null);
  const [loadingRequests, setLoadingRequests] = React.useState(false);

  // Customer return requests waiting for the SAV (Shopify « demande »): read live from Shopify.
  const loadRequests = React.useCallback(async () => {
    if (!canDecide) return;
    setLoadingRequests(true);
    try {
      const res = await fetch("/api/ops/returns/requests", { cache: "no-store" });
      const d = await res.json();
      if (!d?.ok) throw new Error(d?.message ?? "Demandes de retour illisibles");
      setRequests(d.rows);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
      setRequests((prev) => prev ?? []);
    } finally {
      setLoadingRequests(false);
    }
  }, [canDecide]);

  const load = React.useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch("/api/ops/returns", { cache: "no-store" });
      const data = await res.json();
      if (!data?.ok) throw new Error(data?.message ?? "Chargement impossible");
      setRows(data.rows);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  React.useEffect(() => {
    void load();
    void loadRequests();
    const params = new URLSearchParams(window.location.search);
    const initial = params.get("scan");
    if (initial) void doScan(initial);
    const one = params.get("retour");
    if (one) void openById(one);
  }, [load, loadRequests]);

  // Opened from the order sheet: the file is fetched by id, whatever its state.
  const openById = async (id: string) => {
    try {
      const res = await fetch(`/api/ops/returns?id=${encodeURIComponent(id)}`, { cache: "no-store" });
      const d = await res.json();
      const found: LiveReturn[] = d?.rows ?? [];
      if (!found.length) return;
      setRows((prev) => {
        const map = new Map((prev ?? []).map((r) => [r.id, r]));
        for (const r of found) map.set(r.id, r);
        return [...map.values()];
      });
      setOpenId(found[0].id);
    } catch {}
  };

  const everything = rows ?? [];
  const canFlat = role === "admin" || role === "sav";
  const flat = everything.filter((r) => r.cleanup?.length > 0);
  // Other marketplaces only show in « À remettre à plat ». A parcel of ours that came back undelivered is not a return
  // (nothing to refund from a return, amount 0.00): the SAV handles it in « Colis revenus » only (owner, 2026-12-21).
  const all = everything.filter((r) => r.platform === "shopify" && !r.undeliverable);
  const open = everything.find((r) => r.id === openId) ?? null;
  const canInspect = role === "admin" || role === "logistics";
  const todoStages: Stage[] =
    role === "logistics" ? ["inspect"] : role === "sav" ? ["refund"] : ["inspect", "refund"];
  const data =
    view === "requests"
      ? []
      : view === "flat"
      ? flat
      : view === "todo"
        ? all.filter((r) => todoStages.includes(stageOf(r)))
        : all.filter((r) => IN_VIEW[view](stageOf(r)));
  const count = (f: (s: Stage) => boolean) => all.filter((r) => f(stageOf(r))).length;

  const doScan = async (raw: string = scan) => {
    const code = raw.trim();
    if (!code || scanning) return;
    setScanning(true);
    try {
      const res = await fetch(`/api/ops/returns?scan=${encodeURIComponent(code)}`, { cache: "no-store" });
      const d = await res.json();
      const found: LiveReturn[] = d?.rows ?? [];
      if (!found.length) {
        toast.error(`Aucun retour Shopify pour « ${code} »`, {
          description: "Vérifier le n° de suivi, ou chercher par n° de commande.",
        });
        return;
      }
      setRows((prev) => {
        const map = new Map((prev ?? []).map((r) => [r.id, r]));
        for (const r of found) map.set(r.id, r);
        return [...map.values()];
      });
      setOpenId(found[0].id);
      if (found.length > 1) toast(`${found.length} retours pour ce code : le plus récent est ouvert.`);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setScan("");
      setScanning(false);
    }
  };

  const views: { value: View; label: string; n: number }[] = [
    ...(canDecide ? [{ value: "requests" as View, label: "Demandes à valider", n: requests?.length ?? 0 }] : []),
    {
      value: "todo",
      label: role === "logistics" ? "À contrôler" : role === "sav" ? "À rembourser" : "À traiter",
      n: all.filter((r) => todoStages.includes(stageOf(r))).length,
    },
    ...(role === "admin" ? [{ value: "refund" as View, label: "À rembourser", n: count(IN_VIEW.refund) }] : []),
    { value: "transit", label: "En route", n: count(IN_VIEW.transit) },
    { value: "stale", label: "Sans nouvelles", n: count(IN_VIEW.stale) },
    ...(canFlat ? [{ value: "flat" as View, label: "À remettre à plat", n: flat.length }] : []),
    { value: "done", label: "Terminés", n: count(IN_VIEW.done) },
    { value: "all", label: "Tous", n: all.length },
  ];

  const columns = React.useMemo<ColumnDef<LiveReturn, any>[]>(
    () => [
      {
        id: "ref",
        accessorFn: (r) => `${r.returnName ?? ""} ${r.orderName} ${r.customerEmail ?? ""} ${r.tracking ?? ""}`,
        header: "Retour",
        size: 140,
        cell: ({ row }) => (
          <div className="leading-tight">
            <div className="text-sm font-medium tabular-nums">{row.original.orderName}</div>
            <div className="text-xs tabular-nums text-muted-foreground">{row.original.tracking ?? "sans étiquette"}</div>
          </div>
        ),
      },
      {
        id: "product",
        accessorFn: (r) => `${r.productTitle ?? ""} ${r.sku ?? ""}`,
        header: "Article",
        cell: ({ row }) => (
          <div className="min-w-0 leading-tight">
            <div className="truncate text-sm">{row.original.productTitle ?? "—"}</div>
            <div className="truncate text-xs text-muted-foreground">{row.original.sku}</div>
          </div>
        ),
      },
      {
        id: "reason",
        accessorFn: (r) => r.reason ?? "",
        header: "Motif",
        size: 160,
        cell: ({ row }) => {
          const i = row.original.inspection;
          return (
            <div className="leading-tight">
              <div className="truncate text-sm text-muted-foreground">{row.original.reason}</div>
              {i && i.condition !== "ok" && (
                <Badge tone={CONDITION[i.condition].tone} className="mt-0.5">
                  {CONDITION[i.condition].label}
                </Badge>
              )}
            </div>
          );
        },
      },
      {
        id: "gross",
        accessorKey: "gross",
        size: 90,
        header: ({ column }) => <SortHeader column={column}>Valeur</SortHeader>,
        cell: ({ row }) => <span className="text-sm tabular-nums">{chf(row.original.gross)}</span>,
      },
      {
        id: "state",
        accessorFn: (r) => stageOf(r),
        size: 130,
        header: "État",
        cell: ({ row }) => {
          const s = stageOf(row.original);
          const why = row.original.cleanup?.[0]?.text;
          return (
            <div className="leading-tight">
              <Badge tone={STAGE[s].tone}>{STAGE[s].label}</Badge>
              {why && view === "flat" && <div className="mt-0.5 max-w-[260px] whitespace-normal text-xs text-warning">{why}</div>}
            </div>
          );
        },
      },
      {
        id: "date",
        accessorFn: (r) => new Date(r.receivedAt ?? r.createdAt).getTime(),
        size: 110,
        header: ({ column }) => <SortHeader column={column}>Date</SortHeader>,
        cell: ({ row }) => (
          <div className="leading-tight">
            <div className="text-sm tabular-nums text-muted-foreground">
              {dateLabel(row.original.receivedAt ?? row.original.createdAt)}
            </div>
            <div className="text-xs text-muted-foreground">{row.original.receivedAt ? "reçu" : "ouvert"}</div>
          </div>
        ),
      },
    ],
    [view],
  );

  return (
    <>
      <TopBar crumbs={[{ label: "Retours" }]} />
      <PageBody>
        <PageTitle
          title="Retours"
          description="La logistique scanne le colis et contrôle la paire. Le SAV vérifie le montant et rembourse. Rien n'est remboursé avant ces deux étapes."
          actions={
            <div className="flex gap-2">
              <Button variant="ghost" size="icon-sm" onClick={() => { void load(); void loadRequests(); }} aria-label="Recharger" disabled={loading}>
                <RefreshCw className={loading ? "animate-spin" : undefined} />
              </Button>
              {role !== "logistics" && (
                <Button asChild>
                  <Link href="/ops/retours/nouveau">
                    <Plus />
                    Ouvrir un retour
                  </Link>
                </Button>
              )}
            </div>
          }
        />

        {canInspect && (
          <form
            className="mb-6 flex gap-2 rounded-lg border bg-card p-3"
            onSubmit={(e) => {
              e.preventDefault();
              void doScan();
            }}
          >
            <div className="relative flex-1">
              <ScanLine className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                ref={scanRef}
                autoFocus
                value={scan}
                onChange={(e) => setScan(e.target.value)}
                placeholder="Scanner l'étiquette du colis retour, ou taper le n° de commande"
                className="h-11 pl-9 text-base"
              />
            </div>
            <Button type="submit" className="h-11" disabled={!scan.trim() || scanning}>
              {scanning ? <Loader2 className="animate-spin" /> : <Search />}
              Trouver
            </Button>
          </form>
        )}

        {canDecide && (requests?.length ?? 0) > 0 && view !== "requests" && (
          <button
            type="button"
            onClick={() => setView("requests")}
            className="mb-4 w-full rounded-lg border border-warning/40 bg-warning/10 px-4 py-3 text-left text-sm"
          >
            {requests!.length} demande{requests!.length > 1 ? "s" : ""} de retour à valider : le client attend ta réponse.
          </button>
        )}

        <div className="mb-6 grid grid-cols-2 gap-3 lg:grid-cols-4">
          <KpiCard label="En route" value={count(IN_VIEW.transit)} active={view === "transit"} onClick={() => setView("transit")} />
          <KpiCard
            label="À rembourser (SAV)"
            value={count(IN_VIEW.refund)}
            tone={count(IN_VIEW.refund) ? "warning" : "neutral"}
            active={view === "refund" || (view === "todo" && role === "sav")}
            onClick={() => setView(role === "admin" ? "refund" : role === "sav" ? "todo" : "all")}
          />
          <KpiCard label="Sans nouvelles (30 j +)" value={count(IN_VIEW.stale)} active={view === "stale"} onClick={() => setView("stale")} />
          <KpiCard label="Terminés (45 j)" value={count(IN_VIEW.done)} active={view === "done"} onClick={() => setView("done")} />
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

        {view === "requests" ? (
          <ReturnRequestsPanel
            rows={requests}
            loading={loadingRequests}
            onChanged={() => {
              void loadRequests();
              void load();
            }}
          />
        ) : (
        <DataTable
          data={data}
          columns={columns}
          getRowId={(r) => r.id}
          globalFilter={query}
          initialSorting={[{ id: "date", desc: true }]}
          onRowOpen={(r) => setOpenId(r.id)}
          toolbar={() => (
            <div className="relative w-full sm:w-72">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Commande, client, suivi, article…"
                className="h-7 pl-8 text-xs"
              />
            </div>
          )}
          empty={
            <EmptyState
              icon={Undo2}
              title={rows === null ? "Chargement…" : view === "todo" ? "Rien à faire sur les retours" : view === "flat" ? "Tout est à plat" : "Aucun retour"}
              description={
                view === "todo" && rows !== null
                  ? role === "logistics"
                    ? "Scanne un colis retour à son arrivée : il s'ouvre ici pour le contrôle."
                    : "Les retours apparaissent ici quand ils attendent ton action."
                  : undefined
              }
            />
          }
        />
        )}
      </PageBody>
      <LiveReturnDrawer
        ret={open}
        role={role}
        onClose={() => {
          setOpenId(null);
          scanRef.current?.focus();
        }}
        onChanged={() => {
          void load();
        }}
      />
    </>
  );
}

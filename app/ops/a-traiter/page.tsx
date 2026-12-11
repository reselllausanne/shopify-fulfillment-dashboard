"use client";

import * as React from "react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import type { ColumnDef } from "@tanstack/react-table";
import {
  AlarmClock,
  AlertTriangle,
  Bot,
  CheckCircle2,
  ExternalLink,
  Flag,
  Link2,
  Mail,
  MoreHorizontal,
  PartyPopper,
  RefreshCw,
  Rows3,
  Rows4,
  Search,
  ShoppingCart,
  UserPlus,
} from "lucide-react";
import { cn } from "@/lib/cn";
import { Badge, Dot } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Avatar, Segmented, Skeleton, Tabs, TabsList, TabsTrigger, Tooltip } from "@/components/ui/misc";
import { DataTable, FacetFilter, ResetFilters, SortHeader, inList, selectionColumn } from "@/components/ops/data-table";
import { EmptyState, KpiCard } from "@/components/ops/patterns";
import { Card } from "@/components/ui/card";
import { ageLabel, chf, dateTimeLabel } from "../_lib/format";
import { CURRENT_USER, TEAM } from "../_lib/mock";
import { CHANNEL, ROLE, SEVERITY, TASK_TYPE } from "../_lib/vocabulary";
import type { AutoEvent, Channel, Role, Task, TaskType } from "../_lib/types";
import { ChannelTag, PageBody, PageTitle, ProductCell, TaskTypeBadge, TopBar } from "../_components/parts";
import { isActionable, orderHref, tasksForRole, useOps } from "../_components/store";
import { SNOOZE_PRESETS, TaskDrawer, useTaskActions } from "./TaskDrawer";
import { AubonneWaitingCard } from "@/app/aubonne/_components/AubonneWaitingCard";

type View = "all" | "mine" | "urgent" | "sav" | "logistique" | "compta" | "system" | "auto";

const VIEWS: { value: View; label: string; match: (t: Task) => boolean; roles: Role[] }[] = [
  { value: "all", label: "Toutes", match: (t) => t.type !== "link_accounting" && t.type !== "to_buy", roles: ["owner", "sav", "logistics"] },
  { value: "mine", label: "Pour moi", match: (t) => t.assignee === CURRENT_USER.name, roles: ["owner", "sav", "logistics"] },
  { value: "urgent", label: "Urgentes", match: (t) => t.severity === "urgent" && t.type !== "to_buy", roles: ["owner", "sav", "logistics"] },
  { value: "sav", label: "SAV", match: (t) => TASK_TYPE[t.type].group === "sav", roles: ["owner"] },
  {
    value: "logistique",
    label: "Logistique",
    match: (t) => TASK_TYPE[t.type].group === "logistique" || TASK_TYPE[t.type].group === "retours",
    roles: ["owner"],
  },
  { value: "compta", label: "Non liées", match: (t) => TASK_TYPE[t.type].group === "compta", roles: ["owner", "sav"] },
  { value: "system", label: "Système", match: (t) => t.type === "to_buy", roles: ["owner"] },
];

const AUTO_ICON = { buy: ShoppingCart, tracking: RefreshCw, mail: Mail, closed: CheckCircle2, link: Link2 } as const;

function AutoLog({ events }: { events: AutoEvent[] }) {
  return (
    <Card>
      <div className="flex items-center gap-2 border-b px-4 py-3 text-sm">
        <Bot className="size-4 text-muted-foreground" />
        <span className="font-medium">Réglé par le système, sans intervention</span>
        <span className="text-muted-foreground">· achats des dernières 24 h, rien à faire</span>
      </div>
      {events.length === 0 ? (
        <div className="px-4 py-6 text-sm text-muted-foreground">Aucun achat automatique sur les dernières 24 h.</div>
      ) : (
        <ul className="divide-y">
          {events.map((e) => {
            const Icon = AUTO_ICON[e.kind];
            return (
              <li key={e.id} className="flex items-start gap-3 px-4 py-3">
                <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-full border bg-muted">
                  <Icon className="size-3.5 text-muted-foreground" />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-medium">{e.title}</div>
                  <div className="text-sm text-muted-foreground">{e.detail}</div>
                </div>
                <div className="shrink-0 text-right leading-tight">
                  <div className="text-sm font-medium tabular-nums">{e.orderRef}</div>
                  {e.channel ? <ChannelTag channel={e.channel} /> : null}
                </div>
                <span className="w-24 shrink-0 text-right text-xs tabular-nums text-muted-foreground">{dateTimeLabel(e.at)}</span>
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}

function RowMenu({ task, onOpen }: { task: Task; onOpen: () => void }) {
  const { assign, snooze, escalate, resolve } = useTaskActions();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="icon-sm"
          onClick={(e) => e.stopPropagation()}
          className="opacity-60 group-hover:opacity-100 data-[state=open]:opacity-100"
          aria-label="Actions"
        >
          <MoreHorizontal />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" onClick={(e) => e.stopPropagation()} className="w-52">
        <DropdownMenuItem onSelect={onOpen}>
          <ExternalLink />
          Ouvrir le détail
        </DropdownMenuItem>
        <DropdownMenuItem asChild>
          <Link href={orderHref(task)} target={task.live ? "_blank" : undefined}>
            <ExternalLink />
            Ouvrir la commande
          </Link>
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => assign([task.id], CURRENT_USER.name)}>
          <UserPlus />
          M'assigner
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => snooze([task.id], SNOOZE_PRESETS[1])}>
          <AlarmClock />
          Reporter à demain
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => escalate(task.id)}>
          <Flag />
          Escalader à Théo
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => resolve([task.id], "Pas un problème")}>
          <CheckCircle2 />
          Marquer résolue
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function PriceCell({ task }: { task: Task }) {
  const n = task.numbers;
  const sell = n?.sellChf ?? (task.salePrice || null);
  const buy = n?.bestBuyChf ?? task.bestBuyPrice;
  const gap = n?.gapPct ?? (sell && buy ? Math.round(((sell - buy) / sell) * 100) : null);
  return (
    <div className="leading-tight tabular-nums">
      <div className="text-sm">{chf(sell)}</div>
      <div className="text-xs text-muted-foreground">
        {buy != null ? (
          <>
            achat {chf(buy)}
            {n?.bestLane ? <span className="opacity-70"> {n.bestLane.toLowerCase()}</span> : null}
            {gap != null ? (
              <span className={cn("ml-1 font-medium", gap < 0 ? "text-danger" : gap < 10 ? "text-warning" : "text-success")}>
                {gap > 0 ? "+" : ""}
                {Math.round(gap)} %
              </span>
            ) : null}
          </>
        ) : (
          "achat —"
        )}
      </div>
    </div>
  );
}

function InboxPage() {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const { role, tasks, density, setDensity, live } = useOps();
  const { resolve, assign, snooze } = useTaskActions();
  const [view, setView] = React.useState<View>("all");
  const [query, setQuery] = React.useState("");

  const openId = params.get("t");
  const queue = tasksForRole(tasks, role).filter((t) => t.status !== "snoozed");
  const openTask = tasks.find((t) => t.id === openId) ?? null;
  const views = VIEWS.filter((v) => v.roles.includes(role));
  const viewDef = views.find((v) => v.value === view) ?? views[0];
  const visible = queue.filter(viewDef.match);

  const setOpen = React.useCallback(
    (id: string | null) => {
      const sp = new URLSearchParams(params.toString());
      if (id) sp.set("t", id);
      else sp.delete("t");
      router.replace(`${pathname}${sp.toString() ? `?${sp}` : ""}`, { scroll: false });
    },
    [params, pathname, router],
  );

  const actionable = queue.filter(isActionable);
  const systemCount = queue.filter((t) => t.type === "to_buy").length;
  const urgent = actionable.filter((t) => t.severity === "urgent").length;
  const overdue = actionable.filter((t) => t.ageHours > t.slaHours).length;
  const blockedChf = Math.round(actionable.reduce((s, t) => s + (t.numbers?.sellChf ?? t.salePrice ?? 0), 0));
  const resolvedByHand = tasks.filter((t) => t.status === "resolved").length;
  const auto = live.auto;

  const columns = React.useMemo<ColumnDef<Task, any>[]>(
    () => [
      selectionColumn<Task>(),
      {
        id: "severity",
        accessorFn: (t) => SEVERITY[t.severity].rank,
        size: 28,
        header: () => <span className="sr-only">Priorité</span>,
        cell: ({ row }) => (
          <Tooltip content={SEVERITY[row.original.severity].label}>
            <span className="flex items-center">
              <Dot
                tone={row.original.severity === "urgent" ? "danger" : row.original.severity === "low" ? "outline" : "neutral"}
                className="size-2"
              />
            </span>
          </Tooltip>
        ),
      },
      {
        id: "type",
        accessorKey: "type",
        size: 190,
        filterFn: inList as never,
        header: ({ column }) => <SortHeader column={column}>Type</SortHeader>,
        cell: ({ row }) => (
          <div className="flex flex-col items-start gap-1">
            <TaskTypeBadge type={row.original.type} />
            {row.original.express ? (
              <Badge tone="warning" className="text-[10px]">
                Express
              </Badge>
            ) : null}
          </div>
        ),
      },
      {
        id: "channel",
        accessorKey: "channel",
        size: 140,
        filterFn: inList as never,
        header: "Commande",
        cell: ({ row }) => (
          <div className="leading-tight">
            <div className="text-sm font-medium tabular-nums">{row.original.orderRef}</div>
            <ChannelTag channel={row.original.channel} />
          </div>
        ),
      },
      {
        id: "product",
        accessorFn: (t) => `${t.product.name} ${t.product.variant} ${t.product.size} ${t.product.sku} ${t.product.ean} ${t.orderRef} ${t.reason ?? ""}`,
        header: "Produit",
        cell: ({ row }) => <ProductCell product={row.original.product} compact={density === "compact"} />,
      },
      {
        id: "price",
        accessorFn: (t) => t.numbers?.gapPct ?? 0,
        size: 150,
        header: ({ column }) => <SortHeader column={column}>Vente · achat live</SortHeader>,
        cell: ({ row }) => <PriceCell task={row.original} />,
      },
      {
        id: "cause",
        accessorKey: "cause",
        header: "Pourquoi",
        cell: ({ row }) => (
          <span className="line-clamp-2 max-w-[320px] text-sm text-muted-foreground">{row.original.cause}</span>
        ),
      },
      {
        id: "age",
        accessorKey: "ageHours",
        size: 80,
        header: ({ column }) => <SortHeader column={column}>Âge</SortHeader>,
        cell: ({ row }) => {
          const t = row.original;
          const late = t.ageHours > t.slaHours;
          return (
            <Tooltip content={`Délai visé : ${ageLabel(t.slaHours)}`}>
              <span className={cn("text-sm tabular-nums", late ? "font-medium text-danger" : "text-muted-foreground")}>
                {ageLabel(t.ageHours)}
              </span>
            </Tooltip>
          );
        },
      },
      {
        id: "assignee",
        accessorFn: (t) => t.assignee ?? "Non assignée",
        size: 60,
        filterFn: inList as never,
        header: () => <span className="sr-only">Responsable</span>,
        cell: ({ row }) =>
          row.original.assignee ? (
            <Avatar name={row.original.assignee} />
          ) : (
            <Tooltip content="Non assignée">
              <span className="inline-flex size-6 items-center justify-center rounded-full border border-dashed text-muted-foreground">
                <UserPlus className="size-3" />
              </span>
            </Tooltip>
          ),
      },
      {
        id: "action",
        size: 220,
        header: () => <span className="sr-only">Action</span>,
        cell: ({ row }) => (
          <div className="flex items-center justify-end gap-1">
            <Button
              variant="secondary"
              size="sm"
              className="max-w-[190px]"
              onClick={(e) => {
                e.stopPropagation();
                setOpen(row.original.id);
              }}
            >
              <span className="truncate">{row.original.suggestedAction}</span>
            </Button>
            <RowMenu task={row.original} onOpen={() => setOpen(row.original.id)} />
          </div>
        ),
      },
    ],
    [density, setOpen],
  );

  const typeOptions = (Object.keys(TASK_TYPE) as TaskType[])
    .filter((k) => visible.some((t) => t.type === k))
    .map((k) => {
      const Icon = TASK_TYPE[k].icon;
      return { value: k, label: TASK_TYPE[k].label, icon: <Icon className="size-3.5 text-muted-foreground" /> };
    });
  const channelOptions = (Object.keys(CHANNEL) as Channel[]).map((c) => ({ value: c, label: CHANNEL[c].short }));
  const assigneeOptions = ["Non assignée", ...TEAM].map((a) => ({ value: a, label: a }));

  return (
    <>
      <TopBar
        crumbs={[{ label: "À traiter" }]}
        actions={
          <>
            {live.generatedAt ? (
              <span className="hidden text-xs tabular-nums text-muted-foreground md:inline">calculé {dateTimeLabel(live.generatedAt)}</span>
            ) : null}
            <Button variant="ghost" size="icon-sm" onClick={() => void live.refresh()} aria-label="Actualiser" title="Actualiser">
              <RefreshCw className={cn(live.loading && "animate-spin")} />
            </Button>
            <Badge tone="outline" className="hidden sm:inline-flex">
              Vue : {ROLE[role].label}
            </Badge>
          </>
        }
      />
      <PageBody>
        <PageTitle
          title="À traiter"
          description="Uniquement ce qui demande une décision humaine, calculé depuis les verdicts du buyer et les commandes. Les achats se font seuls : si la file est vide, il n'y a rien à faire."
        />

        {live.error ? (
          <div className="mb-4 flex items-center gap-2 rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-sm">
            <AlertTriangle className="size-4 text-danger" />
            <span>Impossible de charger la file : {live.error}</span>
            <Button variant="secondary" size="sm" className="ml-auto" onClick={() => void live.refresh()}>
              Réessayer
            </Button>
          </div>
        ) : null}
        {live.warnings.map((w) => (
          <div key={w} className="mb-3 flex items-center gap-2 rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-sm">
            <AlertTriangle className="size-4 text-warning" />
            <span>{w}</span>
          </div>
        ))}

        {role !== "sav" ? <AubonneWaitingCard /> : null}

        <div className="mb-6 grid grid-cols-2 gap-3 lg:grid-cols-5">
          <KpiCard
            label="Ouvertes"
            value={live.loading ? <Skeleton className="h-7 w-10" /> : actionable.length}
            hint={role === "owner" && systemCount ? `+ ${systemCount} alertes système` : "hors tâches reportées"}
            active={view === "all"}
            onClick={() => setView("all")}
          />
          <KpiCard
            label="Urgentes"
            value={live.loading ? <Skeleton className="h-7 w-10" /> : urgent}
            tone={urgent ? "danger" : "neutral"}
            hint="client ou argent en jeu"
            active={view === "urgent"}
            onClick={() => setView("urgent")}
          />
          <KpiCard label="Hors délai" value={live.loading ? <Skeleton className="h-7 w-10" /> : overdue} tone={overdue ? "warning" : "neutral"} hint="âge > délai visé" />
          <KpiCard label="Argent bloqué" value={live.loading ? <Skeleton className="h-7 w-16" /> : chf(blockedChf)} hint="ventes des lignes ouvertes" />
          <KpiCard
            label="Réglées (24 h)"
            value={live.loading ? <Skeleton className="h-7 w-10" /> : resolvedByHand + auto.length}
            tone="success"
            hint={`dont ${auto.length} par le système`}
            active={view === "auto"}
            onClick={() => setView("auto")}
          />
        </div>

        <Tabs value={view} onValueChange={(v) => setView(v as View)} className="mb-4">
          <TabsList className="overflow-x-auto">
            {views.map((v) => {
              const count = queue.filter(v.match).length;
              return (
                <TabsTrigger key={v.value} value={v.value}>
                  {v.label}
                  <span className="rounded bg-muted px-1 text-[11px] tabular-nums text-muted-foreground">{count}</span>
                </TabsTrigger>
              );
            })}
            <TabsTrigger value="auto" className="ml-auto">
              <Bot className="size-3.5" />
              Fait automatiquement
              <span className="rounded bg-muted px-1 text-[11px] tabular-nums text-muted-foreground">{auto.length}</span>
            </TabsTrigger>
          </TabsList>
        </Tabs>

        {view === "auto" ? (
          <AutoLog events={auto} />
        ) : live.loading ? (
          <Card className="space-y-2 p-4">
            {Array.from({ length: 6 }).map((_, i) => (
              <Skeleton key={i} className="h-10 w-full" />
            ))}
          </Card>
        ) : (
          <DataTable
            data={visible}
            columns={columns}
            getRowId={(t) => t.id}
            density={density}
            globalFilter={query}
            activeRowId={openId}
            onRowOpen={(t) => setOpen(t.id)}
            initialSorting={[]}
            toolbar={(table) => (
              <>
                <div className="relative w-full sm:w-64">
                  <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
                  <Input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Filtrer…" className="h-7 pl-8 text-xs" />
                </div>
                <FacetFilter table={table} columnId="type" title="Type" options={typeOptions} />
                <FacetFilter table={table} columnId="channel" title="Canal" options={channelOptions} />
                <FacetFilter table={table} columnId="assignee" title="Responsable" options={assigneeOptions} />
                <ResetFilters table={table} />
                <Segmented
                  className="ml-auto h-7"
                  value={density}
                  onChange={setDensity}
                  options={[
                    { value: "comfortable", label: <Rows3 />, title: "Confortable" },
                    { value: "compact", label: <Rows4 />, title: "Compact" },
                  ]}
                />
              </>
            )}
            bulkActions={(rows, clear) => {
              const ids = rows.map((r) => r.original.id);
              return (
                <>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      assign(ids, CURRENT_USER.name);
                      clear();
                    }}
                  >
                    <UserPlus />
                    M'assigner
                  </Button>
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button variant="ghost" size="sm">
                        <AlarmClock />
                        Reporter
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent side="top">
                      <DropdownMenuLabel>Revient dans la file…</DropdownMenuLabel>
                      {SNOOZE_PRESETS.map((p) => (
                        <DropdownMenuItem
                          key={p}
                          onSelect={() => {
                            snooze(ids, p);
                            clear();
                          }}
                        >
                          {p}
                        </DropdownMenuItem>
                      ))}
                    </DropdownMenuContent>
                  </DropdownMenu>
                  <Button
                    size="sm"
                    onClick={() => {
                      resolve(ids, "");
                      clear();
                    }}
                  >
                    <CheckCircle2 />
                    Résoudre
                  </Button>
                </>
              );
            }}
            empty={
              <EmptyState
                icon={PartyPopper}
                title="Rien à traiter ici"
                description="Toutes les lignes de cette vue sont achetées, expédiées ou en cours d'achat automatique. Les nouvelles arrivent toutes seules."
              />
            }
          />
        )}
      </PageBody>

      <TaskDrawer task={openTask} onClose={() => setOpen(null)} />
    </>
  );
}

export default function Page() {
  return (
    <React.Suspense>
      <InboxPage />
    </React.Suspense>
  );
}

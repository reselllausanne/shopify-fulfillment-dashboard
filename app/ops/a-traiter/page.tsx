"use client";

import * as React from "react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import type { ColumnDef } from "@tanstack/react-table";
import {
  AlarmClock,
  CheckCircle2,
  ExternalLink,
  Flag,
  MoreHorizontal,
  PartyPopper,
  Rows3,
  Rows4,
  Search,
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
import { Avatar, Segmented, Tabs, TabsList, TabsTrigger, Tooltip } from "@/components/ui/misc";
import { DataTable, FacetFilter, ResetFilters, SortHeader, inList, selectionColumn } from "@/components/ops/data-table";
import { EmptyState, KpiCard } from "@/components/ops/patterns";
import { ageLabel } from "../_lib/format";
import { CURRENT_USER, TEAM } from "../_lib/mock";
import { CHANNEL, ROLE, SEVERITY, TASK_TYPE } from "../_lib/vocabulary";
import type { Channel, Task, TaskType } from "../_lib/types";
import { ChannelTag, PageBody, PageTitle, ProductCell, TaskTypeBadge, TopBar } from "../_components/parts";
import { isActionable, tasksForRole, useOps } from "../_components/store";
import { SNOOZE_PRESETS, TaskDrawer, useTaskActions } from "./TaskDrawer";

type View = "all" | "mine" | "urgent" | "achats" | "logistique" | "retours" | "sav" | "compta";

const VIEWS: { value: View; label: string; match: (t: Task) => boolean }[] = [
  { value: "all", label: "Toutes", match: (t) => t.type !== "link_accounting" },
  { value: "mine", label: "Pour moi", match: (t) => t.assignee === CURRENT_USER.name || t.ownerRole === "owner" },
  { value: "urgent", label: "Urgentes", match: (t) => t.severity === "urgent" },
  { value: "achats", label: "Achats", match: (t) => TASK_TYPE[t.type].group === "achats" },
  { value: "logistique", label: "Logistique", match: (t) => TASK_TYPE[t.type].group === "logistique" },
  { value: "retours", label: "Retours", match: (t) => TASK_TYPE[t.type].group === "retours" },
  { value: "sav", label: "SAV", match: (t) => TASK_TYPE[t.type].group === "sav" },
  { value: "compta", label: "Rattachement", match: (t) => TASK_TYPE[t.type].group === "compta" },
];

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
          <Link href={`/ops/commandes/${task.orderId}`}>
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

function InboxPage() {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const { role, tasks, density, setDensity } = useOps();
  const { resolve, assign, snooze } = useTaskActions();
  const [view, setView] = React.useState<View>("all");
  const [query, setQuery] = React.useState("");

  const openId = params.get("t");
  const queue = tasksForRole(tasks, role).filter((t) => t.status !== "snoozed");
  const openTask = tasks.find((t) => t.id === openId) ?? null;
  const viewDef = VIEWS.find((v) => v.value === view)!;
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
  const accountingCount = queue.length - actionable.length;
  const urgent = actionable.filter((t) => t.severity === "urgent").length;
  const overdue = actionable.filter((t) => t.ageHours > t.slaHours).length;
  const resolvedToday = 7 + tasks.filter((t) => t.status === "resolved").length;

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
        cell: ({ row }) => <TaskTypeBadge type={row.original.type} />,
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
        accessorFn: (t) => `${t.product.name} ${t.product.variant} ${t.product.size} ${t.product.sku} ${t.orderRef}`,
        header: "Produit",
        cell: ({ row }) => <ProductCell product={row.original.product} compact={density === "compact"} />,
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
          <Badge tone="outline" className="hidden sm:inline-flex">
            Vue : {ROLE[role].label}
          </Badge>
        }
      />
      <PageBody>
        <PageTitle
          title="À traiter"
          description="Tout ce qui demande une décision humaine. Le reste est automatique : si la file est vide, il n'y a rien à faire."
        />

        <div className="mb-6 grid grid-cols-2 gap-3 lg:grid-cols-4">
          <KpiCard
            label="Ouvertes"
            value={actionable.length}
            hint={accountingCount ? `+ ${accountingCount} rattachements sans urgence` : "hors tâches reportées"}
            active={view === "all"}
            onClick={() => setView("all")}
          />
          <KpiCard
            label="Urgentes"
            value={urgent}
            tone={urgent ? "danger" : "neutral"}
            hint="client ou argent en jeu"
            active={view === "urgent"}
            onClick={() => setView("urgent")}
          />
          <KpiCard label="Hors délai" value={overdue} tone={overdue ? "warning" : "neutral"} hint="âge > délai visé" />
          <KpiCard label="Résolues aujourd'hui" value={resolvedToday} tone="success" hint="dont 4 automatiquement" />
        </div>

        <Tabs value={view} onValueChange={(v) => setView(v as View)} className="mb-4">
          <TabsList className="overflow-x-auto">
            {VIEWS.map((v) => {
              const count = queue.filter(v.match).length;
              return (
                <TabsTrigger key={v.value} value={v.value}>
                  {v.label}
                  <span className="rounded bg-muted px-1 text-[11px] tabular-nums text-muted-foreground">{count}</span>
                </TabsTrigger>
              );
            })}
          </TabsList>
        </Tabs>

        <DataTable
          data={visible}
          columns={columns}
          getRowId={(t) => t.id}
          density={density}
          globalFilter={query}
          activeRowId={openId}
          onRowOpen={(t) => setOpen(t.id)}
          initialSorting={[{ id: "severity", desc: false }, { id: "age", desc: true }]}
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
              description="Toutes les tâches de cette vue sont réglées. Les nouvelles arrivent automatiquement."
            />
          }
        />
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

"use client";

import * as React from "react";
import Link from "next/link";
import { toast } from "sonner";
import {
  ArrowUpRight,
  CheckCircle2,
  Copy,
  ExternalLink,
  Flag,
  Info,
  PauseCircle,
  RotateCcw,
  X,
} from "lucide-react";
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
import { Label } from "@/components/ui/misc";
import { DescriptionList, Timeline } from "@/components/ops/patterns";
import { ageLabel, chf, dateTimeLabel, marginPct } from "../_lib/format";
import { CHANNEL, ROLE, SEVERITY, TASK_ACTION_LABEL } from "../_lib/vocabulary";
import type { Task, TaskAction } from "../_lib/types";
import { ProductCell, TaskTypeBadge } from "../_components/parts";
import { orderHref, useOps } from "../_components/store";

/* ------------------------------------------------------------------ Real buyer actions */

async function postAction(body: Record<string, unknown>): Promise<{ ok: boolean; message?: string; error?: string }> {
  const res = await fetch("/api/ops/tasks/action", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const json = (await res.json().catch(() => ({}))) as { ok?: boolean; message?: string; error?: string };
  return { ok: Boolean(json.ok), message: json.message, error: json.error ?? (res.ok ? undefined : `HTTP ${res.status}`) };
}

function base(task: Task) {
  // The server signs with the role of the account that is logged in.
  return { lineKey: task.lineKey, channel: task.channel, orderRef: task.orderRef };
}

function CapDialog({ task, open, onOpenChange, onDone }: { task: Task; open: boolean; onOpenChange: (v: boolean) => void; onDone: () => void }) {
  const n = task.numbers;
  const suggested = n?.bestBuyChf != null ? Math.ceil(n.bestBuyChf * 1.02) : n?.sellChf != null ? Math.ceil(n.sellChf) : 0;
  const [cap, setCap] = React.useState(String(suggested || ""));
  const [busy, setBusy] = React.useState(false);
  const capNum = Number(cap);
  const loss = n?.sellChf != null && n.sellChf > 0 && Number.isFinite(capNum) ? Math.round(((capNum - n.sellChf) / n.sellChf) * 1000) / 10 : null;
  const ownerNeeded = loss != null && loss > 10;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Accepter un plafond d'achat</DialogTitle>
          <DialogDescription>
            {task.orderRef} · vente {chf(n?.sellChf)}
            {n?.bestBuyChf != null ? ` · meilleur achat live ${chf(n.bestBuyChf)}${n.bestLane ? ` (${n.bestLane.toLowerCase()})` : ""}` : ""}. Le buyer rachète dès que le total StockX passe sous ce plafond.
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-3">
          <div className="grid gap-1.5">
            <Label>Plafond tout compris (CHF)</Label>
            <Input type="number" min={1} max={5000} value={cap} onChange={(e) => setCap(e.target.value)} />
          </div>
          {loss != null && (
            <p className={cn("text-sm", loss > 0 ? "text-danger" : "text-muted-foreground")}>
              {loss > 0 ? `Perte acceptée : ${loss} % (${chf(capNum - (n?.sellChf ?? 0))})` : `Marge restante : ${-loss} %`}
              {ownerNeeded ? " · décision admin (> 10 %)" : ""}
            </p>
          )}
        </div>
        <DialogFooter>
          <Button variant="secondary" onClick={() => onOpenChange(false)}>
            Annuler
          </Button>
          <Button
            disabled={busy || !(capNum > 0)}
            onClick={async () => {
              setBusy(true);
              const r = await postAction({ action: "accept_cap", ...base(task), capChf: capNum, galaxusLineId: task.channel === "shopify" ? null : task.lineId, lossPct: loss, maxUnits: 1 });
              setBusy(false);
              if (r.ok) {
                toast.success(r.message ?? "Plafond enregistré");
                onOpenChange(false);
                onDone();
              } else toast.error(r.error ?? "Échec");
            }}
          >
            <CheckCircle2 />
            Enregistrer et relancer
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function HoldDialog({ task, open, onOpenChange, onDone }: { task: Task; open: boolean; onOpenChange: (v: boolean) => void; onDone: () => void }) {
  const [reason, setReason] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Mettre l'achat en attente</DialogTitle>
          <DialogDescription>Le buyer ne touchera plus cette ligne jusqu'à « Relancer l'achat ». Exemple : achat sur GOAT à la main.</DialogDescription>
        </DialogHeader>
        <div className="grid gap-1.5">
          <Label>Motif (obligatoire)</Label>
          <Textarea value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Pourquoi on n'achète pas sur StockX…" />
        </div>
        <DialogFooter>
          <Button variant="secondary" onClick={() => onOpenChange(false)}>
            Annuler
          </Button>
          <Button
            disabled={busy || reason.trim().length < 3}
            onClick={async () => {
              setBusy(true);
              const r = await postAction({ action: "hold", ...base(task), reason: reason.trim() });
              setBusy(false);
              if (r.ok) {
                toast.success(r.message ?? "En attente");
                onOpenChange(false);
                onDone();
              } else toast.error(r.error ?? "Échec");
            }}
          >
            <PauseCircle />
            Mettre en attente
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

const LANE_FR: Record<string, string> = { STANDARD: "Standard", EXPRESS: "Express (en stock StockX)", EXPEDITED: "Express expédié" };

function LivePrices({ task }: { task: Task }) {
  const n = task.numbers;
  if (!n?.liveLanes || !Object.keys(n.liveLanes).length) return null;
  const rows = Object.entries(n.liveLanes).sort((a, b) => a[1] - b[1]);
  return (
    <div className="rounded-lg border bg-card">
      <div className="flex items-center justify-between border-b px-3 py-2 text-xs font-medium text-muted-foreground">
        <span>Prix StockX live, tout compris (CH)</span>
        {n.checkedAt ? <span>vérifié {dateTimeLabel(new Date(n.checkedAt).toISOString())}</span> : null}
      </div>
      <table className="w-full text-sm">
        <tbody>
          {rows.map(([lane, v]) => {
            const gap = n.sellChf ? Math.round(((n.sellChf - v) / n.sellChf) * 100) : null;
            return (
              <tr key={lane} className="border-b last:border-0">
                <td className="px-3 py-1.5">{LANE_FR[lane] ?? lane}</td>
                <td className="px-3 py-1.5 text-right tabular-nums">{chf(v)}</td>
                <td className={cn("px-3 py-1.5 text-right tabular-nums", gap == null ? "" : gap < 0 ? "text-danger" : gap < 10 ? "text-warning" : "text-success")}>
                  {gap == null ? "" : `${gap > 0 ? "+" : ""}${gap} %`}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

const STATUS_FR: Record<string, string> = {
  bought: "Acheté",
  done: "Rien à acheter",
  too_expensive: "Trop cher",
  no_sellers: "Aucune offre",
  not_stockx: "Pas sur StockX",
  needs_review: "À vérifier",
  held: "En attente",
  retry: "Nouvel essai",
  parked: "Mis de côté",
  released: "Relancé",
};
const SOURCE_FR: Record<string, string> = {
  live_gate: "prix live, sans navigateur",
  checkout: "page StockX",
  rebuy_sweep: "balayage rachat",
  queue_skip: "file (jamais tenté)",
  manual: "action humaine",
};

export function TaskDrawer({ task, onClose }: { task: Task | null; onClose: () => void }) {
  const { live, role } = useOps();
  const [capOpen, setCapOpen] = React.useState(false);
  const [holdOpen, setHoldOpen] = React.useState(false);
  const [busy, setBusy] = React.useState<TaskAction | null>(null);
  const margin = task ? marginPct(task.salePrice, task.bestBuyPrice) : null;
  const overdue = task ? task.ageHours > task.slaHours : false;

  const afterAction = () => {
    void live.refresh();
    onClose();
  };

  const runAction = async (a: TaskAction) => {
    if (!task) return;
    if (a === "accept_cap") return setCapOpen(true);
    if (a === "hold") return setHoldOpen(true);
    // Both open the screen that really does it, on this order.
    if (a === "open_sav") return void window.open(`/sav/commande?q=${encodeURIComponent(task.orderRef)}`, "_blank");
    if (a === "link_manual") return void window.open(`/admin/achats?q=${encodeURIComponent(task.orderRef)}`, "_blank");
    if (a === "release") {
      setBusy(a);
      const r = await postAction({ action: "release", ...base(task) });
      setBusy(null);
      if (r.ok) {
        toast.success("Achat relancé", { description: "Le buyer reprend la ligne à son prochain passage." });
        afterAction();
      } else toast.error(r.error ?? "Échec");
    }
  };

  const actions: TaskAction[] = task?.actions ?? [];

  return (
    <Sheet open={!!task} onOpenChange={(v) => !v && onClose()}>
      <SheetContent className="sm:max-w-[560px]">
        {task && (
          <>
            <div className="flex items-start gap-3 border-b px-5 py-4">
              <div className="min-w-0 flex-1">
                <div className="mb-2 flex flex-wrap items-center gap-1.5">
                  <TaskTypeBadge type={task.type} />
                  {task.severity !== "normal" && <Badge tone={SEVERITY[task.severity].tone}>{SEVERITY[task.severity].label}</Badge>}
                  {task.express && <Badge tone="warning">Express</Badge>}
                  {task.ownerRole === "owner" && task.type !== "to_buy" && (
                    <Badge tone="warning">
                      <Flag />
                      Pour Théo
                    </Badge>
                  )}
                  {task.reason ? <span className="font-mono text-[11px] text-muted-foreground">{task.reason}</span> : null}
                </div>
                <SheetTitle className="text-base leading-snug">{task.cause}</SheetTitle>
                <SheetDescription className="mt-1 flex flex-wrap items-center gap-1.5">
                  Commande
                  <Link href={orderHref(task)} target={task.live ? "_blank" : undefined} className="inline-flex items-center gap-1 font-medium text-foreground hover:underline">
                    {task.orderRef}
                    {task.live ? <ExternalLink className="size-3" /> : null}
                  </Link>
                  · {CHANNEL[task.channel].label}
                  {task.stockxOrderNumber ? <span>· StockX {task.stockxOrderNumber}</span> : null}
                </SheetDescription>
              </div>
              <Button variant="ghost" size="icon-sm" onClick={onClose} aria-label="Fermer">
                <X />
              </Button>
            </div>

            <div className="flex-1 space-y-6 overflow-y-auto px-5 py-5">
              <div className="rounded-lg border bg-card p-3">
                <ProductCell product={task.product} />
                <div className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
                  {task.product.sku ? (
                    <span>
                      SKU <span className="font-mono text-foreground">{task.product.sku}</span>
                    </span>
                  ) : null}
                  {task.product.ean ? (
                    <button
                      type="button"
                      className="inline-flex items-center gap-1 hover:text-foreground"
                      onClick={() => {
                        void navigator.clipboard?.writeText(task.product.ean);
                        toast("EAN copié");
                      }}
                    >
                      EAN <span className="font-mono text-foreground">{task.product.ean}</span>
                      <Copy className="size-3" />
                    </button>
                  ) : null}
                  {task.lineKey ? (
                    <button
                      type="button"
                      className="inline-flex items-center gap-1 hover:text-foreground"
                      onClick={() => {
                        void navigator.clipboard?.writeText(task.lineKey ?? "");
                        toast("Clé copiée");
                      }}
                    >
                      clé <span className="font-mono text-foreground">{task.lineKey}</span>
                      <Copy className="size-3" />
                    </button>
                  ) : null}
                </div>
              </div>

              <div className="flex gap-2.5 rounded-lg border border-info/25 bg-info/[0.06] p-3 text-sm">
                <Info className="mt-0.5 size-4 shrink-0 text-info" />
                <p className="leading-relaxed">{task.explanation}</p>
              </div>

              <DescriptionList
                items={[
                  { label: "Prix de vente", value: chf(task.salePrice || null) },
                  {
                    label: "Meilleur achat live",
                    value: task.bestBuyPrice != null ? `${chf(task.bestBuyPrice)}${task.numbers?.bestLane ? ` · ${task.numbers.bestLane.toLowerCase()}` : ""}` : "—",
                  },
                  {
                    label: "Écart",
                    value:
                      margin == null ? (
                        "—"
                      ) : (
                        <span className={cn("font-medium", margin < 0 ? "text-danger" : margin < 10 ? "text-warning" : "text-success")}>
                          {margin > 0 ? "+" : ""}
                          {margin.toFixed(0)} %
                        </span>
                      ),
                  },
                  {
                    label: "Âge",
                    value: (
                      <span className={cn(overdue && "font-medium text-danger")}>
                        {ageLabel(task.ageHours)} <span className="text-muted-foreground">/ délai {ageLabel(task.slaHours)}</span>
                      </span>
                    ),
                  },
                  { label: "Équipe", value: task.ownerRole === "owner" ? "Théo" : ROLE[task.ownerRole].label },
                ]}
              />

              <LivePrices task={task} />

              <div className="rounded-lg border bg-card">
                <div className="border-b px-3 py-2 text-xs font-medium text-muted-foreground">
                  Actions
                </div>
                <div className="flex flex-col gap-2 p-3">
                  {actions.length ? (
                      actions.map((a, i) => (
                        <Button
                          key={a}
                          variant={i === 0 ? "default" : "secondary"}
                          className={cn("w-full", i === 0 ? "justify-between" : "justify-start")}
                          disabled={busy != null || (a === "accept_cap" && task.ownerRole === "owner" && role !== "owner")}
                          onClick={() => void runAction(a)}
                        >
                          {a === "release" ? <RotateCcw /> : a === "hold" ? <PauseCircle /> : null}
                          {TASK_ACTION_LABEL[a]}
                          {i === 0 ? <ArrowUpRight /> : null}
                        </Button>
                      ))
                  ) : (
                    <p className="text-sm text-muted-foreground">Rien à déclencher ici : {task.suggestedAction.toLowerCase()}.</p>
                  )}
                </div>
              </div>

              <div>
                <div className="mb-3 text-xs font-medium text-muted-foreground">Ce que le buyer a décidé</div>
                <Timeline
                  items={[
                    ...(task.history ?? []).map((h, i) => ({
                      id: `h${i}`,
                      title: `${STATUS_FR[h.status] ?? h.status}${h.reason ? ` · ${h.reason}` : ""}`,
                      detail: [
                        h.cheapestChf != null ? `meilleur achat ${chf(h.cheapestChf)}` : null,
                        h.pageTotalChf != null ? `total page ${chf(h.pageTotalChf)}${h.chosenLane ? ` ${h.chosenLane.toLowerCase()}` : ""}` : null,
                        h.detail,
                        SOURCE_FR[h.source] ?? h.source,
                      ]
                        .filter(Boolean)
                        .join(" · "),
                      meta: dateTimeLabel(h.at),
                      tone: (h.status === "bought" ? "success" : h.status === "too_expensive" || h.status === "no_sellers" ? "danger" : h.status === "released" || h.status === "held" ? "info" : "neutral") as
                        | "success"
                        | "danger"
                        | "info"
                        | "neutral",
                    })),
                  ]}
                />
              </div>
            </div>

            {task.live && <CapDialog key={`cap-${task.id}`} task={task} open={capOpen} onOpenChange={setCapOpen} onDone={afterAction} />}
            {task.live && <HoldDialog key={`hold-${task.id}`} task={task} open={holdOpen} onOpenChange={setHoldOpen} onDone={afterAction} />}
          </>
        )}
      </SheetContent>
    </Sheet>
  );
}

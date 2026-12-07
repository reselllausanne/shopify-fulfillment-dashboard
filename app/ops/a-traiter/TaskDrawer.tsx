"use client";

import * as React from "react";
import Link from "next/link";
import { toast } from "sonner";
import {
  AlarmClock,
  ArrowUpRight,
  CheckCircle2,
  ChevronDown,
  Copy,
  Flag,
  Info,
  MessageSquare,
  UserPlus,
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
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Textarea } from "@/components/ui/input";
import { Avatar, Label } from "@/components/ui/misc";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { DescriptionList, Timeline } from "@/components/ops/patterns";
import { ageLabel, chf, dateTimeLabel, marginPct } from "../_lib/format";
import { CURRENT_USER, ORDERS, TEAM } from "../_lib/mock";
import { CHANNEL, RESOLUTION_CODES, SEVERITY } from "../_lib/vocabulary";
import type { Task } from "../_lib/types";
import { ProductCell, TaskTypeBadge } from "../_components/parts";
import { useOps } from "../_components/store";

export function useTaskActions() {
  const { updateTask, updateTasks } = useOps();

  const resolve = (ids: string[], label: string) => {
    updateTasks(ids, { status: "resolved" });
    toast.success(ids.length > 1 ? `${ids.length} tâches résolues` : label ? `Tâche résolue · ${label}` : "Tâche résolue", {
      action: { label: "Annuler", onClick: () => updateTasks(ids, { status: "open" }) },
    });
  };
  const assign = (ids: string[], who: string | null) => {
    updateTasks(ids, { assignee: who });
    toast(who ? `Assignée à ${who}` : "Désassignée");
  };
  const snooze = (ids: string[], label: string) => {
    updateTasks(ids, { status: "snoozed" });
    toast(`Reportée · ${label}`, {
      action: { label: "Annuler", onClick: () => updateTasks(ids, { status: "open" }) },
    });
  };
  const escalate = (id: string) => {
    updateTask(id, { ownerRole: "owner", severity: "urgent" });
    toast.warning("Escaladée à Théo", { description: "Notification push envoyée avec le contexte." });
  };
  return { resolve, assign, snooze, escalate };
}

export const SNOOZE_PRESETS = ["Dans 3 heures", "Demain 9:00", "Lundi 9:00", "Quand le suivi arrive"];

function ResolveDialog({
  task,
  open,
  onOpenChange,
  onDone,
}: {
  task: Task;
  open: boolean;
  onOpenChange: (v: boolean) => void;
  onDone: () => void;
}) {
  const { resolve } = useTaskActions();
  const [code, setCode] = React.useState<string>("");
  const [note, setNote] = React.useState("");
  const needsNote = code === "not_an_issue";
  const valid = code && (!needsNote || note.trim().length > 3);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Résoudre la tâche</DialogTitle>
          <DialogDescription>
            {task.id} · {task.orderRef}. Le motif est enregistré dans le journal.
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-3">
          <div className="grid gap-1.5">
            <Label>Comment c'est réglé ?</Label>
            <Select value={code} onValueChange={setCode}>
              <SelectTrigger>
                <SelectValue placeholder="Choisir un motif" />
              </SelectTrigger>
              <SelectContent>
                {RESOLUTION_CODES.map((c) => (
                  <SelectItem key={c.value} value={c.value}>
                    {c.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="grid gap-1.5">
            <Label>Note {needsNote ? "(obligatoire)" : "(optionnelle)"}</Label>
            <Textarea value={note} onChange={(e) => setNote(e.target.value)} placeholder="Ce qu'il faut savoir…" />
          </div>
        </div>
        <DialogFooter>
          <Button variant="secondary" onClick={() => onOpenChange(false)}>
            Annuler
          </Button>
          <Button
            disabled={!valid}
            onClick={() => {
              resolve([task.id], RESOLUTION_CODES.find((c) => c.value === code)?.label ?? "");
              onOpenChange(false);
              onDone();
            }}
          >
            <CheckCircle2 />
            Résoudre
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function TaskDrawer({ task, onClose }: { task: Task | null; onClose: () => void }) {
  const { resolve, assign, snooze, escalate } = useTaskActions();
  const [resolveOpen, setResolveOpen] = React.useState(false);
  const [comment, setComment] = React.useState("");
  const [comments, setComments] = React.useState<Record<string, { at: string; text: string }[]>>({});

  const order = task ? ORDERS.find((o) => o.id === task.orderId) : undefined;
  const margin = task ? marginPct(task.salePrice, task.bestBuyPrice) : null;
  const overdue = task ? task.ageHours > task.slaHours : false;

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
                  {task.ownerRole === "owner" && (
                    <Badge tone="warning">
                      <Flag />
                      Escaladée
                    </Badge>
                  )}
                  <span className="text-xs text-muted-foreground">{task.id}</span>
                </div>
                <SheetTitle className="text-base leading-snug">{task.cause}</SheetTitle>
                <SheetDescription className="mt-1 flex items-center gap-1.5">
                  Commande
                  <Link href={`/ops/commandes/${task.orderId}`} className="font-medium text-foreground hover:underline">
                    {task.orderRef}
                  </Link>
                  · {CHANNEL[task.channel].label}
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
                  <span>
                    SKU <span className="font-mono text-foreground">{task.product.sku}</span>
                  </span>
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
                </div>
              </div>

              <div className="flex gap-2.5 rounded-lg border border-info/25 bg-info/[0.06] p-3 text-sm">
                <Info className="mt-0.5 size-4 shrink-0 text-info" />
                <p className="leading-relaxed">{task.explanation}</p>
              </div>

              <DescriptionList
                items={[
                  { label: "Prix de vente", value: chf(task.salePrice) },
                  { label: "Meilleur prix d'achat", value: chf(task.bestBuyPrice) },
                  {
                    label: "Marge",
                    value:
                      margin == null ? (
                        "—"
                      ) : (
                        <span className={cn("font-medium", margin < 0 ? "text-danger" : margin < 10 ? "text-warning" : "text-success")}>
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
                  {
                    label: "Responsable",
                    value: task.assignee ? (
                      <span className="inline-flex items-center gap-1.5">
                        <Avatar name={task.assignee} className="size-5" />
                        {task.assignee}
                      </span>
                    ) : (
                      <span className="text-muted-foreground">Non assignée</span>
                    ),
                  },
                  { label: "Équipe", value: task.ownerRole === "sav" ? "SAV" : task.ownerRole === "owner" ? "Théo" : "Opérations" },
                ]}
              />

              {task.sourcesChecked.length > 0 && (
                <div>
                  <div className="mb-1.5 text-xs text-muted-foreground">Sources déjà vérifiées</div>
                  <div className="flex flex-wrap gap-1.5">
                    {task.sourcesChecked.map((s) => (
                      <Badge key={s} tone="outline">
                        <CheckCircle2 className="text-success" />
                        {s}
                      </Badge>
                    ))}
                  </div>
                </div>
              )}

              <div className="rounded-lg border bg-card">
                <div className="border-b px-3 py-2 text-xs font-medium text-muted-foreground">Action suggérée</div>
                <div className="flex flex-col gap-2 p-3">
                  <Button
                    className="w-full justify-between"
                    onClick={() => {
                      resolve([task.id], task.suggestedAction);
                      onClose();
                    }}
                  >
                    {task.suggestedAction}
                    <ArrowUpRight />
                  </Button>
                  {task.alternatives.map((a) => (
                    <Button key={a} variant="secondary" className="w-full justify-start" onClick={() => toast(`Prototype : « ${a} »`)}>
                      {a}
                    </Button>
                  ))}
                </div>
              </div>

              <div>
                <div className="mb-3 text-xs font-medium text-muted-foreground">Activité</div>
                <Timeline
                  items={[
                    ...(order?.timeline ?? []).map((e) => ({
                      id: e.id,
                      title: e.title,
                      detail: e.detail,
                      meta: dateTimeLabel(e.at),
                      tone: e.tone,
                    })),
                    ...(comments[task.id] ?? []).map((c, i) => ({
                      id: `c${i}`,
                      title: `${CURRENT_USER.name} a commenté`,
                      detail: c.text,
                      meta: c.at,
                      icon: MessageSquare,
                    })),
                  ]}
                />
                <div className="mt-4 flex gap-2">
                  <Textarea
                    value={comment}
                    onChange={(e) => setComment(e.target.value)}
                    placeholder="Ajouter un commentaire… (⌘↵ pour envoyer)"
                    className="min-h-[38px]"
                    onKeyDown={(e) => {
                      if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && comment.trim()) {
                        setComments((p) => ({ ...p, [task.id]: [...(p[task.id] ?? []), { at: "à l'instant", text: comment.trim() }] }));
                        setComment("");
                      }
                    }}
                  />
                </div>
              </div>
            </div>

            <div className="flex items-center gap-2 border-t bg-muted/30 px-5 py-3">
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="secondary" size="sm">
                    <UserPlus />
                    Assigner
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start">
                  {TEAM.map((m) => (
                    <DropdownMenuItem key={m} onSelect={() => assign([task.id], m)}>
                      <Avatar name={m} className="size-5" />
                      {m}
                      {m === CURRENT_USER.name ? <span className="text-muted-foreground">(moi)</span> : null}
                    </DropdownMenuItem>
                  ))}
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onSelect={() => assign([task.id], null)}>Retirer l'assignation</DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="secondary" size="sm">
                    <AlarmClock />
                    Reporter
                    <ChevronDown />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start">
                  <DropdownMenuLabel>Revient dans la file…</DropdownMenuLabel>
                  {SNOOZE_PRESETS.map((p) => (
                    <DropdownMenuItem
                      key={p}
                      onSelect={() => {
                        snooze([task.id], p);
                        onClose();
                      }}
                    >
                      {p}
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
              {task.ownerRole !== "owner" && (
                <Button variant="ghost" size="sm" onClick={() => escalate(task.id)}>
                  <Flag />
                  Escalader
                </Button>
              )}
              <Button size="sm" className="ml-auto" onClick={() => setResolveOpen(true)}>
                <CheckCircle2 />
                Résoudre
              </Button>
            </div>

            <ResolveDialog task={task} open={resolveOpen} onOpenChange={setResolveOpen} onDone={onClose} />
          </>
        )}
      </SheetContent>
    </Sheet>
  );
}

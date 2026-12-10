import * as React from "react";
import { Check, type LucideIcon } from "lucide-react";
import { cn } from "@/lib/cn";

export function KpiCard({
  label,
  value,
  hint,
  tone = "neutral",
  active,
  onClick,
}: {
  label: string;
  value: React.ReactNode;
  hint?: React.ReactNode;
  tone?: "neutral" | "danger" | "warning" | "success";
  active?: boolean;
  onClick?: () => void;
}) {
  const toneText = {
    neutral: "text-foreground",
    danger: "text-danger",
    warning: "text-warning",
    success: "text-success",
  }[tone];
  const Comp = onClick ? "button" : "div";
  return (
    <Comp
      type={onClick ? "button" : undefined}
      onClick={onClick}
      className={cn(
        "flex flex-col gap-1 rounded-lg border bg-card px-4 py-3 text-left shadow-sm transition-colors",
        onClick && "hover:border-foreground/20",
        active && "border-primary/50 ring-1 ring-primary/30",
      )}
    >
      <span className="text-xs font-medium text-muted-foreground">{label}</span>
      <span className={cn("text-2xl font-semibold tabular-nums tracking-tight", toneText)}>{value}</span>
      {hint ? <span className="text-xs text-muted-foreground">{hint}</span> : null}
    </Comp>
  );
}

export function EmptyState({
  icon: Icon,
  title,
  description,
  action,
  className,
}: {
  icon: LucideIcon;
  title: string;
  description?: React.ReactNode;
  action?: React.ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("flex flex-col items-center justify-center gap-3 px-6 py-16 text-center", className)}>
      <div className="flex size-11 items-center justify-center rounded-full border bg-muted">
        <Icon className="size-5 text-muted-foreground" />
      </div>
      <div className="max-w-sm">
        <div className="text-sm font-semibold">{title}</div>
        {description ? <div className="mt-1 text-sm text-muted-foreground">{description}</div> : null}
      </div>
      {action}
    </div>
  );
}

export function DescriptionList({
  items,
  className,
  columns = 2,
}: {
  items: { label: string; value: React.ReactNode; mono?: boolean }[];
  className?: string;
  columns?: 1 | 2 | 3;
}) {
  return (
    <dl
      className={cn(
        "grid gap-x-6 gap-y-3",
        columns === 1 && "grid-cols-1",
        columns === 2 && "grid-cols-2",
        columns === 3 && "grid-cols-2 sm:grid-cols-3",
        className,
      )}
    >
      {items.map((it) => (
        <div key={it.label} className="min-w-0">
          <dt className="text-xs text-muted-foreground">{it.label}</dt>
          <dd className={cn("mt-0.5 truncate text-sm", it.mono && "font-mono text-[13px]")}>{it.value}</dd>
        </div>
      ))}
    </dl>
  );
}

export type TimelineItem = {
  id: string;
  title: React.ReactNode;
  detail?: React.ReactNode;
  meta?: React.ReactNode;
  icon?: LucideIcon;
  tone?: "neutral" | "success" | "warning" | "danger" | "info";
};

export function Timeline({ items }: { items: TimelineItem[] }) {
  const toneRing = {
    neutral: "text-muted-foreground",
    success: "text-success bg-success/10 border-success/30",
    warning: "text-warning bg-warning/10 border-warning/30",
    danger: "text-danger bg-danger/10 border-danger/30",
    info: "text-info bg-info/10 border-info/30",
  };
  return (
    <ol className="relative">
      {items.map((it, i) => {
        const Icon = it.icon;
        return (
          <li key={it.id} className="relative flex gap-3 pb-5 last:pb-0">
            {i < items.length - 1 && <span className="absolute left-[11px] top-6 h-[calc(100%-18px)] w-px bg-border" />}
            <span
              className={cn(
                "relative z-[1] flex size-6 shrink-0 items-center justify-center rounded-full border bg-background",
                toneRing[it.tone ?? "neutral"],
              )}
            >
              {Icon ? <Icon className="size-3" /> : <span className="size-1.5 rounded-full bg-current" />}
            </span>
            <div className="min-w-0 flex-1 pt-0.5">
              <div className="flex flex-wrap items-baseline justify-between gap-x-3">
                <span className="text-sm font-medium">{it.title}</span>
                {it.meta ? <span className="text-xs tabular-nums text-muted-foreground">{it.meta}</span> : null}
              </div>
              {it.detail ? <div className="mt-0.5 text-sm text-muted-foreground">{it.detail}</div> : null}
            </div>
          </li>
        );
      })}
    </ol>
  );
}

export function Stepper({
  steps,
  current,
  failedAt,
}: {
  steps: string[];
  current: number;
  failedAt?: number;
}) {
  return (
    <ol className="flex w-full items-center">
      {steps.map((s, i) => {
        const done = i < current;
        const isCurrent = i === current;
        const failed = failedAt === i;
        return (
          <li key={s} className={cn("flex items-center", i < steps.length - 1 && "flex-1")}>
            <div className="flex flex-col items-center gap-1.5">
              <span
                className={cn(
                  "flex size-6 items-center justify-center rounded-full border text-[11px] font-semibold tabular-nums",
                  done && "border-primary bg-primary text-primary-foreground",
                  isCurrent && !failed && "border-primary bg-background text-primary ring-4 ring-primary/15",
                  failed && "border-danger bg-danger/10 text-danger ring-4 ring-danger/15",
                  !done && !isCurrent && !failed && "bg-background text-muted-foreground",
                )}
              >
                {done ? <Check className="size-3.5" /> : i + 1}
              </span>
              <span
                className={cn(
                  "whitespace-nowrap text-[11px]",
                  done || isCurrent ? "font-medium text-foreground" : "text-muted-foreground",
                  failed && "text-danger",
                )}
              >
                {s}
              </span>
            </div>
            {i < steps.length - 1 && (
              <span className={cn("mx-2 mb-5 h-px flex-1", i < current ? "bg-primary" : "bg-border")} />
            )}
          </li>
        );
      })}
    </ol>
  );
}

export function Section({
  title,
  description,
  actions,
  children,
  className,
}: {
  title: string;
  description?: React.ReactNode;
  actions?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <section className={cn("flex flex-col gap-3", className)}>
      <div className="flex items-end justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold">{title}</h2>
          {description ? <p className="mt-0.5 text-xs text-muted-foreground">{description}</p> : null}
        </div>
        {actions}
      </div>
      {children}
    </section>
  );
}

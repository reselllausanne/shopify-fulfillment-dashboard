"use client";

import * as React from "react";
import Link from "next/link";
import { ChevronRight, Menu } from "lucide-react";
import { cn } from "@/lib/cn";
import { Badge } from "@/components/ui/badge";
import { Tooltip } from "@/components/ui/misc";
import { CHANNEL, LINE_STATE, TASK_TYPE } from "../_lib/vocabulary";
import type { Channel, LineState, Product, TaskType } from "../_lib/types";
import { useOps } from "./store";
import { OPS_PROTOTYPE } from "../_lib/flags";

export function TopBar({
  crumbs,
  actions,
}: {
  crumbs: { label: string; href?: string }[];
  actions?: React.ReactNode;
}) {
  const { setMobileNavOpen } = useOps();
  return (
    <header
      className={cn(
        "sticky z-30 flex h-12 shrink-0 items-center gap-2 border-b bg-background/85 px-4 backdrop-blur supports-[backdrop-filter]:bg-background/70 lg:px-6",
        OPS_PROTOTYPE ? "top-0" : "top-14",
      )}
    >
      {OPS_PROTOTYPE && (
      <button
        type="button"
        onClick={() => setMobileNavOpen(true)}
        className="-ml-1 rounded-md p-1.5 text-muted-foreground hover:bg-accent lg:hidden"
        aria-label="Menu"
      >
        <Menu className="size-4" />
      </button>
      )}
      <nav className="flex min-w-0 items-center gap-1 text-sm">
        {crumbs.map((c, i) => (
          <React.Fragment key={`${c.label}-${i}`}>
            {i > 0 && <ChevronRight className="size-3.5 shrink-0 text-muted-foreground/60" />}
            {c.href ? (
              <Link href={c.href} className="truncate text-muted-foreground hover:text-foreground">
                {c.label}
              </Link>
            ) : (
              <span className="truncate font-medium">{c.label}</span>
            )}
          </React.Fragment>
        ))}
      </nav>
      <div className="ml-auto flex items-center gap-2">{actions}</div>
    </header>
  );
}

export function PageBody({ children, className }: { children: React.ReactNode; className?: string }) {
  return <div className={cn("mx-auto w-full max-w-[1400px] flex-1 px-4 py-5 lg:px-6", className)}>{children}</div>;
}

export function PageTitle({
  title,
  description,
  actions,
}: {
  title: React.ReactNode;
  description?: React.ReactNode;
  actions?: React.ReactNode;
}) {
  return (
    <div className="mb-5 flex flex-wrap items-start justify-between gap-3">
      <div className="min-w-0">
        <h1 className="text-xl font-semibold tracking-tight">{title}</h1>
        {description ? <p className="mt-1 text-sm text-muted-foreground">{description}</p> : null}
      </div>
      {actions ? <div className="flex flex-wrap items-center gap-2">{actions}</div> : null}
    </div>
  );
}

export function ChannelTag({ channel, className }: { channel: Channel; className?: string }) {
  return (
    <span className={cn("inline-flex items-center gap-1.5 whitespace-nowrap text-xs text-muted-foreground", className)}>
      <span className={cn("size-2 shrink-0 rounded-[3px]", CHANNEL[channel].swatch)} />
      {CHANNEL[channel].short}
    </span>
  );
}

export function LineStateBadge({ state }: { state: LineState }) {
  const s = LINE_STATE[state];
  const Icon = s.icon;
  const badge = (
    <Badge tone={s.tone}>
      <Icon />
      {s.label}
    </Badge>
  );
  return s.hint ? <Tooltip content={s.hint}>{badge}</Tooltip> : badge;
}

export function TaskTypeBadge({ type }: { type: TaskType }) {
  const t = TASK_TYPE[type];
  const Icon = t.icon;
  return (
    <Badge tone={t.tone}>
      <Icon />
      {t.label}
    </Badge>
  );
}

export function ProductThumb({ product, size = "md" }: { product: Product; size?: "sm" | "md" | "lg" }) {
  const initials = product.name
    .split(/\s+/)
    .filter((w) => /^[A-Za-z]/.test(w))
    .slice(0, 2)
    .map((w) => w[0])
    .join("");
  return (
    <span
      className={cn(
        "flex shrink-0 items-center justify-center rounded-md border text-[10px] font-semibold",
        size === "sm" && "size-7",
        size === "md" && "size-9",
        size === "lg" && "size-14 text-sm",
      )}
      style={{
        background: `linear-gradient(135deg, hsl(${product.hue} 45% 92%), hsl(${product.hue} 35% 82%))`,
        color: `hsl(${product.hue} 40% 28%)`,
      }}
    >
      {initials}
    </span>
  );
}

export function ProductCell({ product, compact }: { product: Product; compact?: boolean }) {
  return (
    <div className="flex min-w-0 items-center gap-2.5">
      <ProductThumb product={product} size={compact ? "sm" : "md"} />
      <div className="min-w-0 leading-tight">
        <div className="truncate text-sm font-medium">{product.name}</div>
        <div className="truncate text-xs text-muted-foreground">
          {product.variant} · <span className="font-medium text-foreground/80">{product.size}</span>
        </div>
      </div>
    </div>
  );
}

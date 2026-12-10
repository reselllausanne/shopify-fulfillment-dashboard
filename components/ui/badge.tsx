import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/lib/cn";

const badgeVariants = cva(
  "inline-flex items-center gap-1 whitespace-nowrap rounded-md px-1.5 py-0.5 text-xs font-medium ring-1 ring-inset [&_svg]:size-3 [&_svg]:shrink-0",
  {
    variants: {
      tone: {
        neutral: "bg-muted text-muted-foreground ring-border",
        success: "bg-success/10 text-success ring-success/20",
        warning: "bg-warning/10 text-warning ring-warning/25",
        danger: "bg-danger/10 text-danger ring-danger/20",
        info: "bg-info/10 text-info ring-info/20",
        stock: "bg-stock/10 text-stock ring-stock/20",
        primary: "bg-primary/10 text-primary ring-primary/20",
        outline: "bg-transparent text-foreground ring-border",
      },
    },
    defaultVariants: { tone: "neutral" },
  },
);

export type BadgeTone = NonNullable<VariantProps<typeof badgeVariants>["tone"]>;

export interface BadgeProps extends React.HTMLAttributes<HTMLSpanElement>, VariantProps<typeof badgeVariants> {}

export function Badge({ className, tone, ...props }: BadgeProps) {
  return <span className={cn(badgeVariants({ tone }), className)} {...props} />;
}

export function Dot({ tone = "neutral", className }: { tone?: BadgeTone; className?: string }) {
  const color: Record<BadgeTone, string> = {
    neutral: "bg-muted-foreground/50",
    success: "bg-success",
    warning: "bg-warning",
    danger: "bg-danger",
    info: "bg-info",
    stock: "bg-stock",
    primary: "bg-primary",
    outline: "bg-border",
  };
  return <span className={cn("inline-block size-1.5 shrink-0 rounded-full", color[tone], className)} />;
}

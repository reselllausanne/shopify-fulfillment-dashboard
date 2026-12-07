import Link from "next/link";
import { ArrowUpRight, type LucideIcon } from "lucide-react";

export type LinkTile = { label: string; description: string; href: string; icon: LucideIcon; legacy?: boolean };

export function LinkGrid({ tiles }: { tiles: LinkTile[] }) {
  return (
    <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
      {tiles.map((t) => {
        const Icon = t.icon;
        return (
          <Link
            key={t.href}
            href={t.href}
            className="group flex items-start gap-3 rounded-lg border bg-card p-4 shadow-sm transition-colors hover:border-foreground/20"
          >
            <span className="flex size-9 shrink-0 items-center justify-center rounded-md border bg-muted">
              <Icon className="size-4 text-muted-foreground group-hover:text-foreground" />
            </span>
            <span className="min-w-0 flex-1">
              <span className="flex items-center gap-1.5 text-sm font-medium">
                {t.label}
                {t.legacy ? <span className="rounded bg-muted px-1 text-[10px] font-medium text-muted-foreground">ancien écran</span> : null}
              </span>
              <span className="mt-0.5 block text-xs text-muted-foreground">{t.description}</span>
            </span>
            <ArrowUpRight className="size-4 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100" />
          </Link>
        );
      })}
    </div>
  );
}

"use client";

import * as React from "react";
import { usePathname, useRouter } from "next/navigation";
import { Toaster } from "sonner";
import { PauseCircle } from "lucide-react";
import { OPS_PROTOTYPE } from "../_lib/flags";
import { cn } from "@/lib/cn";
import { useTheme } from "@/app/components/ThemeProvider";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/dialog";
import { Skeleton, TooltipProvider } from "@/components/ui/misc";
import { CommandPalette } from "./CommandPalette";
import { SidebarContent } from "./Sidebar";
import { OpsStoreProvider, useOps } from "./store";
import { LiveRoleProvider } from "./useLiveRole";

const GO_SHORTCUTS: Record<string, string> = OPS_PROTOTYPE
  ? {
      t: "/ops/a-traiter",
      c: "/ops/commandes",
      r: "/ops/retours",
      l: "/ops/logistique",
      a: "/ops/arrivages",
    }
  : { t: "/ops/a-traiter", r: "/ops/retours" };

/** Pages backed by real data; mock pages only with NEXT_PUBLIC_OPS_PROTOTYPE=1. */
const LIVE_PREFIXES = ["/ops/retours", "/ops/a-traiter", "/ops/regles"];

function isTyping(target: EventTarget | null) {
  const el = target as HTMLElement | null;
  if (!el) return false;
  return el.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName);
}

function useGlobalShortcuts() {
  const router = useRouter();
  const { setPaletteOpen, sidebarCollapsed, setSidebarCollapsed } = useOps();
  React.useEffect(() => {
    let pendingG = 0;
    const onKey = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      if (OPS_PROTOTYPE && mod && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen(true);
        return;
      }
      if (mod && e.key.toLowerCase() === "b") {
        e.preventDefault();
        setSidebarCollapsed(!sidebarCollapsed);
        return;
      }
      if (mod || e.altKey || isTyping(e.target)) return;
      if (e.key === "/") {
        e.preventDefault();
        setPaletteOpen(true);
        return;
      }
      if (e.key.toLowerCase() === "g") {
        pendingG = Date.now();
        return;
      }
      if (Date.now() - pendingG < 1000) {
        const href = GO_SHORTCUTS[e.key.toLowerCase()];
        pendingG = 0;
        if (href) {
          e.preventDefault();
          router.push(href);
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [router, setPaletteOpen, sidebarCollapsed, setSidebarCollapsed]);
}

/** Real buyer state (api/ops/tasks): halted, stopped, dead heartbeat, card alert. */
function BuyerBanner() {
  const { live } = useOps();
  const b = live.buyer;
  if (!b) return null;
  let text: string | null = null;
  if (b.halted) text = `Achats automatiques arrêtés · ${b.halted.replace(/^\S+T\S+\s*/, "")}`;
  else if (b.cardAlert) text = `Carte refusée sur ${b.cardAlert.orderRef} (${b.cardAlert.title}) · recharger ou débloquer la carte`;
  else if (!b.on) text = "Achats automatiques éteints (buyer.on absent)";
  else if (!b.alive) text = "Buyer allumé mais sans battement depuis plus de 10 min";
  if (!text) return null;
  return (
    <div className="flex items-center gap-2 border-b border-warning/30 bg-warning/10 px-4 py-2 text-sm lg:px-6">
      <PauseCircle className="size-4 shrink-0 text-warning" />
      <span className="font-medium">{text}</span>
      <span className="text-muted-foreground">· Ce qui n'est pas acheté attend la reprise, inutile de le signaler.</span>
      {b.spentChf != null && b.spendCapChf != null ? (
        <span className="ml-auto hidden text-xs tabular-nums text-muted-foreground sm:inline">
          Dépensé {Math.round(b.spentChf)} / {Math.round(b.spendCapChf)} CHF
        </span>
      ) : null}
    </div>
  );
}

function ShellFrame({ children }: { children: React.ReactNode }) {
  const { sidebarCollapsed, mobileNavOpen, setMobileNavOpen } = useOps();
  const { theme } = useTheme();
  const pathname = usePathname();
  useGlobalShortcuts();
  const live = OPS_PROTOTYPE || LIVE_PREFIXES.some((p) => pathname === p || pathname.startsWith(p + "/"));

  return (
    <div className={cn("flex bg-canvas text-foreground", OPS_PROTOTYPE ? "min-h-screen" : "min-h-[calc(100vh-3.5rem)]")}>
      {/* Live pages use the single staff menu (AppNav); this sidebar belongs to the prototype. */}
      {OPS_PROTOTYPE && (
        <>
          <aside
            className={cn(
              "sticky top-0 hidden h-screen shrink-0 border-r border-sidebar-border bg-sidebar transition-[width] duration-200 lg:block",
              sidebarCollapsed ? "w-[52px]" : "w-60",
            )}
          >
            <SidebarContent collapsed={sidebarCollapsed} />
          </aside>

          <Sheet open={mobileNavOpen} onOpenChange={setMobileNavOpen}>
            <SheetContent side="left" className="w-64 bg-sidebar p-0">
              <SheetTitle className="sr-only">Navigation</SheetTitle>
              <SidebarContent />
            </SheetContent>
          </Sheet>
        </>
      )}

      <main className="flex min-w-0 flex-1 flex-col">
        <BuyerBanner />
        {live ? children : null}
      </main>

      {OPS_PROTOTYPE && <CommandPalette />}
      <Toaster theme={theme} position="bottom-right" closeButton toastOptions={{ className: "text-sm" }} />
    </div>
  );
}

function ShellSkeleton() {
  return (
    <div className="flex min-h-screen bg-canvas">
      <div className={cn("w-60 shrink-0 border-r border-sidebar-border bg-sidebar p-3", OPS_PROTOTYPE ? "hidden lg:block" : "hidden")}>
        <Skeleton className="h-7 w-32" />
        <Skeleton className="mt-4 h-8 w-full" />
        <div className="mt-5 space-y-2">
          {Array.from({ length: 6 }, (_, i) => (
            <Skeleton key={i} className="h-6 w-full" />
          ))}
        </div>
      </div>
      <div className="flex-1">
        <div className="h-12 border-b bg-background" />
        <div className="mx-auto max-w-[1400px] space-y-4 px-6 py-5">
          <Skeleton className="h-7 w-48" />
          <Skeleton className="h-64 w-full" />
        </div>
      </div>
    </div>
  );
}

/**
 * Client-only shell: React 19.2 + Radix `useId` produce server/client id mismatches
 * (radix-ui/primitives#3700). The console is internal and auth-gated, so no SSR is lost.
 */
export function OpsShell({ children }: { children: React.ReactNode }) {
  const [mounted, setMounted] = React.useState(false);
  React.useEffect(() => {
    document.documentElement.dataset.ops = "1";
    setMounted(true);
    return () => {
      delete document.documentElement.dataset.ops;
    };
  }, []);

  if (!mounted) return <ShellSkeleton />;

  return (
    <OpsStoreProvider>
      <TooltipProvider delayDuration={300}>
        <LiveRoleProvider>
          <ShellFrame>{children}</ShellFrame>
        </LiveRoleProvider>
      </TooltipProvider>
    </OpsStoreProvider>
  );
}

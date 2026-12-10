"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import {
  ArrowUpRight,
  ChevronsUpDown,
  LayoutDashboard,
  LogOut,
  Monitor,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Search,
  Sun,
  UserCog,
} from "lucide-react";
import { cn } from "@/lib/cn";
import { useTheme } from "@/app/components/ThemeProvider";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Avatar, Kbd, Tooltip } from "@/components/ui/misc";
import { CURRENT_USER } from "../_lib/mock";
import { ROLE } from "../_lib/vocabulary";
import type { Role } from "../_lib/types";
import { PRIMARY_NAV, SECONDARY_NAV, navForRole, type NavItem } from "./nav";
import { isActionable, returnsForRole, tasksForRole, useOps } from "./store";
import { OPS_PROTOTYPE } from "../_lib/flags";
import { useLiveRole } from "./useLiveRole";

const LIVE_NAV_KEYS = new Set(["returns", "sav"]);
const LIVE_ROLE_LABEL = {
  admin: "Admin",
  logistics: "Logistique",
  sav: "SAV",
} as const;

const NEW_RETURN: NavItem = {
  key: "new-return",
  label: "Ouvrir un retour",
  href: "/ops/retours/nouveau",
  icon: Plus,
  roles: [],
};

function matches(pathname: string, href: string) {
  return pathname === href || pathname.startsWith(`${href}/`);
}

/** Most specific nav href for the current path, so only one entry is highlighted. */
function useActiveHref() {
  const pathname = usePathname() || "";
  return [...PRIMARY_NAV, ...SECONDARY_NAV, NEW_RETURN]
    .filter((i) => !i.external && matches(pathname, i.href))
    .sort((a, b) => b.href.length - a.href.length)[0]?.href;
}

function NavLink({
  item,
  collapsed,
  count,
}: {
  item: NavItem;
  collapsed: boolean;
  count?: number;
}) {
  const { setMobileNavOpen } = useOps();
  const active = useActiveHref() === item.href;
  const Icon = item.icon;
  const link = (
    <Link
      href={item.href}
      target={item.external ? "_blank" : undefined}
      onClick={() => setMobileNavOpen(false)}
      className={cn(
        "group flex h-8 items-center gap-2.5 rounded-md px-2 text-sm font-medium text-sidebar-foreground transition-colors hover:bg-sidebar-accent hover:text-foreground",
        active && "bg-sidebar-accent text-foreground",
        collapsed && "justify-center px-0",
      )}
    >
      <Icon
        className={cn(
          "size-4 shrink-0",
          active
            ? "text-foreground"
            : "text-muted-foreground group-hover:text-foreground",
        )}
      />
      {!collapsed && (
        <>
          <span className="flex-1 truncate">{item.label}</span>
          {item.external ? (
            <ArrowUpRight className="size-3.5 text-muted-foreground" />
          ) : null}
          {count ? (
            <span className="rounded bg-foreground/[0.07] px-1.5 text-[11px] font-semibold tabular-nums text-foreground">
              {count}
            </span>
          ) : null}
        </>
      )}
    </Link>
  );
  return collapsed ? (
    <Tooltip content={item.label} side="right">
      {link}
    </Tooltip>
  ) : (
    link
  );
}

export function SidebarContent({ collapsed = false }: { collapsed?: boolean }) {
  const router = useRouter();
  const {
    role,
    setRole,
    tasks,
    cancels,
    returns,
    setPaletteOpen,
    setSidebarCollapsed,
    setMobileNavOpen,
  } = useOps();
  const { theme, toggleTheme } = useTheme();
  const liveRole = useLiveRole() ?? "sav";
  const navRole: Role = OPS_PROTOTYPE
    ? role
    : liveRole === "admin"
      ? "owner"
      : liveRole;
  const visible = (items: NavItem[]) =>
    navForRole(items, navRole).filter(
      (i) => OPS_PROTOTYPE || LIVE_NAV_KEYS.has(i.key),
    );
  const inboxCount = tasksForRole(tasks, role).filter(isActionable).length;
  const openCancels = cancels.filter(
    (c) => c.state === "new" || c.state === "pinged",
  ).length;
  const counts: Record<string, number> = OPS_PROTOTYPE
    ? {
        inbox: inboxCount,
        cancels: openCancels,
        returns: returnsForRole(returns, role).length,
      }
    : {};

  const logout = async () => {
    try {
      await fetch("/api/auth/logout", { method: "POST" });
    } catch {
      /* ignore */
    }
    router.push("/login");
  };

  return (
    <div className="flex h-full flex-col gap-2 p-2">
      <div
        className={cn(
          "flex h-10 items-center gap-2 px-1",
          collapsed && "justify-center px-0",
        )}
      >
        <div className="flex size-7 shrink-0 items-center justify-center rounded-md bg-foreground text-[11px] font-bold tracking-tight text-background">
          RL
        </div>
        {!collapsed && (
          <div className="min-w-0 flex-1 leading-tight">
            <div className="truncate text-sm font-semibold">
              Resell Lausanne
            </div>
            <div className="truncate text-[11px] text-muted-foreground">
              Console ops
            </div>
          </div>
        )}
        {!collapsed && (
          <button
            type="button"
            onClick={() => setSidebarCollapsed(true)}
            className="hidden rounded-md p-1 text-muted-foreground hover:bg-sidebar-accent hover:text-foreground lg:block"
            title="Réduire (⌘B)"
          >
            <PanelLeftClose className="size-4" />
          </button>
        )}
      </div>

      {OPS_PROTOTYPE && (
        <button
          type="button"
          onClick={() => {
            setMobileNavOpen(false);
            setPaletteOpen(true);
          }}
          className={cn(
            "flex h-8 items-center gap-2 rounded-md border bg-background px-2 text-sm text-muted-foreground shadow-sm transition-colors hover:text-foreground",
            collapsed && "justify-center px-0",
          )}
        >
          <Search className="size-4 shrink-0" />
          {!collapsed && (
            <>
              <span className="flex-1 text-left">Rechercher…</span>
              <Kbd>⌘K</Kbd>
            </>
          )}
        </button>
      )}

      <nav className="mt-2 flex flex-col gap-0.5">
        {visible(PRIMARY_NAV).map((item) => (
          <NavLink
            key={item.key}
            item={item}
            collapsed={collapsed}
            count={counts[item.key]}
          />
        ))}
      </nav>

      {(navRole === "owner" || navRole === "sav") && (
        <div className="mt-4">
          {!collapsed && (
            <div className="px-2 pb-1 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
              Raccourcis
            </div>
          )}
          <NavLink item={NEW_RETURN} collapsed={collapsed} />
        </div>
      )}

      <div className="mt-auto flex flex-col gap-0.5">
        {visible(SECONDARY_NAV).map((item) => (
          <NavLink key={item.key} item={item} collapsed={collapsed} />
        ))}
        {collapsed && (
          <Tooltip content="Agrandir (⌘B)" side="right">
            <button
              type="button"
              onClick={() => setSidebarCollapsed(false)}
              className="flex h-8 items-center justify-center rounded-md text-muted-foreground hover:bg-sidebar-accent hover:text-foreground"
            >
              <PanelLeftOpen className="size-4" />
            </button>
          </Tooltip>
        )}

        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              className={cn(
                "mt-1 flex h-11 items-center gap-2 rounded-md px-1.5 text-left transition-colors hover:bg-sidebar-accent data-[state=open]:bg-sidebar-accent",
                collapsed && "justify-center px-0",
              )}
            >
              <Avatar
                name={
                  OPS_PROTOTYPE ? CURRENT_USER.name : LIVE_ROLE_LABEL[liveRole]
                }
                className="size-7 text-[11px]"
              />
              {!collapsed && (
                <>
                  <span className="min-w-0 flex-1 leading-tight">
                    <span className="block truncate text-sm font-medium">
                      {OPS_PROTOTYPE
                        ? CURRENT_USER.name
                        : LIVE_ROLE_LABEL[liveRole]}
                    </span>
                    <span className="block truncate text-[11px] text-muted-foreground">
                      {OPS_PROTOTYPE ? ROLE[role].label : "Console ops"}
                    </span>
                  </span>
                  <ChevronsUpDown className="size-4 text-muted-foreground" />
                </>
              )}
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent side="top" align="start" className="w-64">
            {OPS_PROTOTYPE && (
              <>
                <DropdownMenuLabel className="flex items-center gap-1.5">
                  <UserCog className="size-3.5" />
                  Voir comme (prototype)
                </DropdownMenuLabel>
                <DropdownMenuRadioGroup
                  value={role}
                  onValueChange={(v) => setRole(v as Role)}
                >
                  {(Object.keys(ROLE) as Role[]).map((r) => (
                    <DropdownMenuRadioItem key={r} value={r}>
                      <span className="flex flex-col">
                        <span>{ROLE[r].label}</span>
                        <span className="text-[11px] text-muted-foreground">
                          {ROLE[r].description}
                        </span>
                      </span>
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
                <DropdownMenuSeparator />
              </>
            )}
            <DropdownMenuItem onSelect={toggleTheme}>
              {theme === "dark" ? <Sun /> : <Moon />}
              {theme === "dark" ? "Thème clair" : "Thème sombre"}
            </DropdownMenuItem>
            {OPS_PROTOTYPE && (
              <DropdownMenuItem asChild>
                <Link href="/ops/ui">
                  <Monitor />
                  Design system
                </Link>
              </DropdownMenuItem>
            )}
            <DropdownMenuItem asChild>
              <Link href="/">
                <LayoutDashboard />
                Ancien dashboard
              </Link>
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={logout}>
              <LogOut />
              Se déconnecter
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </div>
  );
}

"use client";

import { useEffect, useRef, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import Link from "next/link";
import ThemeToggle from "@/app/components/ThemeToggle";
import {
  VIEW_STORAGE_KEY,
  activeHref,
  navGroupsFor,
  resolveView,
  viewHome,
  viewOfPath,
  viewsFor,
  type NavGroup,
  type NavRole,
  type NavView,
} from "@/app/components/navConfig";

const VIEW_LABEL: Record<NavView, string> = { entrepot: "Entrepôt", sav: "SAV", admin: "Admin" };

// Routes that render their own auth/portal chrome — no staff nav there.
// /returns = public customer portal (Shopify embed + standalone), not ops dashboard.
// The /ops prototype keeps its own sidebar; the live /ops pages use this menu.
const HIDE_PREFIXES = ["/login", "/partners", "/track", "/returns", "/tv", "/warehouse/login"];
if (process.env.NEXT_PUBLIC_OPS_PROTOTYPE === "1") HIDE_PREFIXES.push("/ops");

export default function AppNav() {
  const pathname = usePathname() || "/";
  const router = useRouter();
  const [mobileOpen, setMobileOpen] = useState(false);
  const [openGroup, setOpenGroup] = useState<string | null>(null);
  const [warehouseEnabled, setWarehouseEnabled] = useState(false);
  const [role, setRole] = useState<NavRole | null>(null);
  // Emballage really ships (WAREHOUSE_SHIP_LIVE=1); until then Entrepôt also lists the real shipping (/scan).
  const [shipLive, setShipLive] = useState(false);
  // Questions to the owner still waiting for an answer (shown on the SAV menu).
  const [savOpen, setSavOpen] = useState(0);
  // The owner's chosen view (Entrepôt, SAV, Admin), remembered on this computer.
  const [storedView, setStoredView] = useState<string | null>(null);
  // Home page a view switch is on its way to: the old page must not pull the menu back meanwhile.
  const switchingTo = useRef<string | null>(null);

  useEffect(() => {
    try {
      setStoredView(window.localStorage.getItem(VIEW_STORAGE_KEY));
    } catch {
      /* private mode: the role's own view */
    }
  }, []);

  const rememberView = (next: NavView) => {
    setStoredView(next);
    try {
      window.localStorage.setItem(VIEW_STORAGE_KEY, next);
    } catch {
      /* ignore */
    }
  };

  const hidden = HIDE_PREFIXES.some((p) => pathname === p || pathname.startsWith(`${p}/`));

  useEffect(() => {
    // The SAV account has no warehouse access: asking would only log a refusal.
    if (hidden || !role || role === "sav") return;
    let cancelled = false;
    fetch("/api/warehouse/config", { cache: "no-store" })
      .then(async (res) => {
        if (!res.ok) return false;
        const body = await res.json().catch(() => null);
        return body?.ok === true;
      })
      .catch(() => false)
      .then((enabled) => {
        if (!cancelled) setWarehouseEnabled(enabled);
      });
    return () => {
      cancelled = true;
    };
  }, [hidden, role]);

  useEffect(() => {
    if (hidden) return;
    let cancelled = false;
    fetch("/api/ops/me", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .catch(() => null)
      .then((body) => {
        if (cancelled) return;
        setRole(body?.role ?? null);
        setShipLive(body?.shipLive === true);
      });
    return () => {
      cancelled = true;
    };
  }, [hidden, pathname]);

  useEffect(() => {
    if (hidden || (role !== "admin" && role !== "sav")) return;
    let cancelled = false;
    const load = () =>
      fetch("/api/sav/requests?count=1", { cache: "no-store" })
        .then((res) => (res.ok ? res.json() : null))
        .catch(() => null)
        .then((body) => {
          if (!cancelled) setSavOpen(Number(body?.open) || 0);
        });
    void load();
    const timer = setInterval(load, 120_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [hidden, role, pathname]);

  const view = role ? resolveView(role, storedView) : null;

  // A page opened from another view (a link on the admin home): the menu follows the page.
  useEffect(() => {
    if (hidden || role !== "admin" || !view) return;
    if (switchingTo.current) {
      if (pathname !== switchingTo.current) return;
      switchingTo.current = null;
    }
    const next = viewOfPath(pathname, role, warehouseEnabled, view, shipLive);
    if (next) rememberView(next);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hidden, role, pathname, warehouseEnabled, view, shipLive]);

  if (hidden) {
    return null;
  }

  const badge = (count: number) =>
    count > 0 ? (
      <span className="ml-1.5 inline-flex min-w-[1.25rem] items-center justify-center rounded-full bg-amber-500 px-1.5 text-[11px] font-semibold leading-5 text-white" aria-label={`${count} en attente`}>
        {count}
      </span>
    ) : null;
  const linkBadge = (href: string) => (href === "/sav/demandes" ? badge(savOpen) : null);

  // Nothing is listed until the account role is known.
  const navGroups = role ? navGroupsFor(role, warehouseEnabled, view, shipLive) : [];
  const views = role ? viewsFor(role) : [];
  const switchView = (next: NavView) => {
    const home = viewHome(next, shipLive);
    switchingTo.current = home === pathname ? null : home;
    rememberView(next);
    setMobileOpen(false);
    router.push(home);
  };
  const emptyNote = (group: NavGroup) =>
    group.sections.length === 0 && group.emptyNote ? <p className="px-3 py-2 text-sm text-slate-500 dark:text-slate-400">{group.emptyNote}</p> : null;
  const groupBadge = (key: string) => (key === "sav" || key === "admin" ? badge(savOpen) : null);
  const viewSwitch = (className: string) =>
    views.length > 1 && view ? (
      <div className={className} role="group" aria-label="Vue">
        <span className="whitespace-nowrap px-1.5 text-xs text-slate-400">Vue :</span>
        {views.map((v) => (
          <button
            key={v}
            type="button"
            onClick={() => switchView(v)}
            aria-pressed={v === view}
            className={`whitespace-nowrap rounded-md px-2.5 py-1 text-xs font-medium transition ${
              v === view
                ? "bg-slate-900 text-white dark:bg-[#55b3f3] dark:text-slate-950"
                : "text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800"
            }`}
          >
            {VIEW_LABEL[v]}
          </button>
        ))}
      </div>
    ) : null;
  const current = activeHref(pathname, navGroups);

  const logout = async () => {
    try {
      await fetch("/api/auth/logout", { method: "POST" });
    } catch {
      /* ignore */
    }
    router.push("/login");
  };

  return (
    <header
      data-admin-nav
      className="sticky top-0 z-50 border-b border-slate-200 bg-white/85 backdrop-blur supports-[backdrop-filter]:bg-white/70 dark:border-slate-800 dark:bg-slate-950/85 dark:supports-[backdrop-filter]:bg-slate-950/70"
    >
      <nav className="mx-auto flex h-14 max-w-[1600px] items-center gap-1 px-4">
        <Link href={view ? viewHome(view, shipLive) : "/"} className="mr-2 flex items-center gap-2 font-semibold text-slate-900 dark:text-slate-100">
          <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-slate-900 text-xs font-bold text-white">
            RO
          </span>
          <span className={`hidden whitespace-nowrap ${navGroups.length === 1 ? "2xl:inline" : "sm:inline"}`}>Resell Ops</span>
        </Link>

        {/* A view with a single menu (SAV, Entrepôt): its pages as buttons, no dropdown. */}
        {navGroups.length === 1 && pathname !== "/sav" ? (
          <div className="hidden min-w-0 items-center gap-0.5 overflow-x-auto md:flex">
            {navGroups[0].sections.flatMap((s) => s.links).map((link) => (
              <Link
                key={link.href}
                href={link.href}
                aria-current={link.href === current ? "page" : undefined}
                className={`whitespace-nowrap rounded-lg px-2.5 py-1.5 text-sm font-medium transition ${
                  link.href === current
                    ? "bg-slate-900 text-white dark:bg-[#55b3f3] dark:text-slate-950"
                    : "text-slate-600 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-white"
                }`}
              >
                {link.label}
                {linkBadge(link.href)}
              </Link>
            ))}
          </div>
        ) : null}

        {/* Desktop groups */}
        <div className={`hidden items-center gap-0.5 ${navGroups.length === 1 ? "" : "md:flex"}`}>
          {navGroups.map((group) => {
            const groupActive = group.sections.some((s) => s.links.some((l) => l.href === current));
            return (
              <div key={group.label} className="group relative">
                <button
                  className={`flex items-center gap-1 rounded-lg px-3 py-2 text-sm font-medium transition ${
                    group.collapsed && !groupActive
                      ? "text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:text-slate-500 dark:hover:bg-slate-800 dark:hover:text-slate-200"
                      : groupActive
                      ? "bg-slate-100 text-slate-900 dark:bg-slate-800 dark:text-slate-100"
                      : "text-slate-600 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-white"
                  }`}
                  type="button"
                >
                  {group.label}
                  {groupBadge(group.key)}
                  <svg className="h-3.5 w-3.5 opacity-60" viewBox="0 0 20 20" fill="currentColor">
                    <path
                      fillRule="evenodd"
                      d="M5.23 7.21a.75.75 0 0 1 1.06.02L10 11.17l3.71-3.94a.75.75 0 1 1 1.08 1.04l-4.25 4.5a.75.75 0 0 1-1.08 0l-4.25-4.5a.75.75 0 0 1 .02-1.06Z"
                      clipRule="evenodd"
                    />
                  </svg>
                </button>
                {/* bridge + panel */}
                <div className="invisible absolute left-0 top-full z-50 pt-1 opacity-0 transition group-hover:visible group-hover:opacity-100">
                  <div className="flex max-h-[80vh] w-max max-w-[min(92vw,880px)] flex-wrap gap-x-2 gap-y-3 overflow-y-auto rounded-xl border border-slate-200 bg-white p-2 shadow-lg dark:border-slate-700 dark:bg-slate-900">
                    {emptyNote(group)}
                    {group.sections.map((section) => (
                      <div key={section.title} className="min-w-[200px]">
                        <div className="px-3 pb-1 pt-1.5 text-[11px] font-semibold uppercase tracking-wide text-slate-400">
                          {section.title}
                        </div>
                        {section.links.map((link) => (
                          <Link
                            key={link.href}
                            href={link.href}
                            aria-current={link.href === current ? "page" : undefined}
                            className={`block rounded-lg px-3 py-1.5 text-sm transition ${
                              link.href === current
                                ? "bg-slate-900 text-white dark:bg-[#55b3f3] dark:text-slate-950"
                                : "text-slate-700 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800"
                            }`}
                          >
                            {link.label}
                            {linkBadge(link.href)}
                          </Link>
                        ))}
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            );
          })}
        </div>

        <div className="ml-auto flex shrink-0 items-center gap-2 whitespace-nowrap">
          {viewSwitch("hidden items-center gap-0.5 rounded-lg border border-slate-200 p-0.5 dark:border-slate-700 md:flex")}
          <ThemeToggle className="rounded-lg border border-slate-300 px-3 py-1.5 text-sm font-medium text-slate-600 transition hover:bg-slate-100 hover:text-slate-900 dark:border-slate-600 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-white" />
          <button
            onClick={logout}
            className="hidden rounded-lg border border-slate-300 px-3 py-1.5 text-sm font-medium text-slate-600 transition hover:bg-slate-100 hover:text-slate-900 dark:border-slate-600 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-white md:block"
          >
            Log out
          </button>
          {/* Mobile toggle */}
          <button
            onClick={() => setMobileOpen((v) => !v)}
            className="rounded-lg p-2 text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800 md:hidden"
            aria-label="Toggle menu"
            type="button"
          >
            <svg className="h-5 w-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              {mobileOpen ? (
                <path strokeLinecap="round" strokeLinejoin="round" d="M6 18 18 6M6 6l12 12" />
              ) : (
                <path strokeLinecap="round" strokeLinejoin="round" d="M4 6h16M4 12h16M4 18h16" />
              )}
            </svg>
          </button>
        </div>
      </nav>

      {/* Mobile menu */}
      {mobileOpen ? (
        <div className="max-h-[70vh] overflow-y-auto border-t border-slate-200 bg-white px-4 py-3 dark:border-slate-800 dark:bg-slate-950 md:hidden">
          {viewSwitch("mb-2 flex items-center gap-0.5 rounded-lg border border-slate-200 p-0.5 dark:border-slate-700")}
          {navGroups.map((group) => {
            const expanded = openGroup === group.label;
            return (
              <div key={group.label} className="border-b border-slate-100 last:border-0 dark:border-slate-800">
                <button
                  type="button"
                  onClick={() => setOpenGroup(expanded ? null : group.label)}
                  className="flex w-full items-center justify-between py-2.5 text-sm font-semibold text-slate-800 dark:text-slate-100"
                >
                  <span>
                    {group.label}
                    {groupBadge(group.key)}
                  </span>
                  <svg
                    className={`h-4 w-4 transition ${expanded ? "rotate-180" : ""}`}
                    viewBox="0 0 20 20"
                    fill="currentColor"
                  >
                    <path
                      fillRule="evenodd"
                      d="M5.23 7.21a.75.75 0 0 1 1.06.02L10 11.17l3.71-3.94a.75.75 0 1 1 1.08 1.04l-4.25 4.5a.75.75 0 0 1-1.08 0l-4.25-4.5a.75.75 0 0 1 .02-1.06Z"
                      clipRule="evenodd"
                    />
                  </svg>
                </button>
                {expanded ? (
                  <div className="pb-2">
                    {emptyNote(group)}
                    {group.sections.map((section) => (
                      <div key={section.title}>
                        <div className="px-3 pb-1 pt-2 text-[11px] font-semibold uppercase tracking-wide text-slate-400">
                          {section.title}
                        </div>
                        {section.links.map((link) => (
                          <Link
                            key={link.href}
                            href={link.href}
                            onClick={() => setMobileOpen(false)}
                            className={`block rounded-lg px-3 py-2 text-sm ${
                              link.href === current
                                ? "bg-slate-900 text-white dark:bg-[#55b3f3] dark:text-slate-950"
                                : "text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800"
                            }`}
                          >
                            {link.label}
                            {linkBadge(link.href)}
                          </Link>
                        ))}
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>
            );
          })}
          <div className="mt-3 flex flex-col gap-2">
            <ThemeToggle className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm font-medium text-slate-600 hover:bg-slate-100 dark:border-slate-600 dark:text-slate-300 dark:hover:bg-slate-800" />
            <button
              onClick={logout}
              className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm font-medium text-slate-600 hover:bg-slate-100 dark:border-slate-600 dark:text-slate-300 dark:hover:bg-slate-800"
            >
              Log out
            </button>
          </div>
        </div>
      ) : null}
    </header>
  );
}

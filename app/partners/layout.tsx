"use client";

import { usePathname, useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useState } from "react";
import { PartnerShell } from "./_components/PartnerShell";
import { PartnerApiError, isModuleDisabled, partnerApi, type PartnerStockSummary } from "./_lib/api";
import { PageSkeleton } from "./_components/Skeleton";
import { DROPSHIPPING_ACCESS_PATH, isLockedDropshippingPath } from "@/lib/partnerPortal/dropshipping";
import { PartnerPortalProvider, type PartnerInfo, type PartnerPortalValue, type PartnerUserInfo, type StockModuleState } from "./_lib/portal";

/** Remembers, for this browser tab, whether the stock area was shown — avoids a menu flicker. */
const NAV_HINT_KEY = "rl-partner-stock-nav";

/** Pages visited before signing in: no portal shell, no session check. */
const PUBLIC_PREFIXES = ["/partners/login", "/partners/apply", "/partners/inscription", "/partners/forgot-password", "/partners/set-password"];
const TERMS_PATH = "/partners/account/terms";

function readNavHint(): boolean {
  try {
    return window.sessionStorage.getItem(NAV_HINT_KEY) === "1";
  } catch {
    return false;
  }
}

function writeNavHint(enabled: boolean | null): void {
  try {
    if (enabled === null) window.sessionStorage.removeItem(NAV_HINT_KEY);
    else window.sessionStorage.setItem(NAV_HINT_KEY, enabled ? "1" : "0");
  } catch {
    // private mode: the hint is optional
  }
}

export default function PartnerLayout({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const [partner, setPartner] = useState<PartnerInfo | null>(null);
  const [user, setUser] = useState<PartnerUserInfo | null>(null);
  const [termsPending, setTermsPending] = useState(false);
  // Nothing of the page is shown (so nothing is requested) until the first identity answer is in: a session whose
  // terms are pending must be sent to the agreement, not bounced to the login by a page's own request.
  const [gateReady, setGateReady] = useState(false);
  const [loading, setLoading] = useState(false);
  const [moduleState, setModuleState] = useState<StockModuleState>("loading");
  const [summary, setSummary] = useState<PartnerStockSummary | null>(null);
  const [summaryError, setSummaryError] = useState<PartnerApiError | null>(null);
  const [navHint, setNavHint] = useState(false);
  const [refreshTick, setRefreshTick] = useState(0);

  const showShell = useMemo(() => !PUBLIC_PREFIXES.some((prefix) => pathname?.startsWith(prefix)), [pathname]);

  useEffect(() => {
    setNavHint(readNavHint());
  }, []);

  // Dropshipping pages are locked for a partner without that mode: he is sent to the access page.
  useEffect(() => {
    if (partner && partner.dropshipping === false && isLockedDropshippingPath(pathname)) router.replace(DROPSHIPPING_ACCESS_PATH);
  }, [partner, pathname, router]);

  // On the login screen nothing of a previous session may remain in memory.
  useEffect(() => {
    if (showShell) return;
    setPartner(null);
    setUser(null);
    setTermsPending(false);
    setGateReady(false);
    setSummary(null);
    setSummaryError(null);
    setModuleState("loading");
  }, [showShell]);

  // Session check on every navigation (unchanged behaviour): 401 goes back to the partner login.
  // The stock summary is then asked once per navigation: it tells whether the stock module is
  // enabled for this partner (MODULE_DISABLED keeps the portal exactly as it was).
  useEffect(() => {
    if (!showShell) return;
    let active = true;
    const load = async () => {
      setLoading(true);
      let authenticated = false;
      try {
        const res = await fetch("/api/partners/me", { cache: "no-store" });
        if (res.status === 401) {
          const callbackUrl = encodeURIComponent(pathname ?? "/partners/dashboard");
          router.push(`/partners/login?callbackUrl=${callbackUrl}`);
          return;
        }
        const data = await res.json();
        if (active && data?.ok) {
          setPartner(data.partner ?? null);
          setUser(data.user ?? null);
          const pending = Boolean(data.termsPending);
          setTermsPending(pending);
          if (pending) {
            if (pathname !== TERMS_PATH) router.replace(TERMS_PATH);
          } else {
            authenticated = true;
          }
        }
      } catch {
        // ignore
      } finally {
        if (active) {
          setLoading(false);
          setGateReady(true);
        }
      }
      if (!active || !authenticated) return;

      try {
        const next = await partnerApi.summary();
        if (!active) return;
        setSummary(next);
        setSummaryError(null);
        setModuleState("enabled");
        setNavHint(true);
        writeNavHint(true);
      } catch (err) {
        if (!active) return;
        if (isModuleDisabled(err)) {
          setSummary(null);
          setSummaryError(null);
          setModuleState("disabled");
          setNavHint(false);
          writeNavHint(false);
          return;
        }
        if (err instanceof PartnerApiError && err.code === "UNAUTHORIZED") return; // redirect in progress
        setSummaryError(
          err instanceof PartnerApiError ? err : new PartnerApiError("UNKNOWN", "Une erreur inattendue est survenue. Réessayez dans un instant.", 0)
        );
        // Keep what was already known; never assume the module state from a failure.
        setModuleState((prev) => (prev === "enabled" ? "enabled" : "error"));
      }
    };
    load();
    return () => {
      active = false;
    };
  }, [pathname, router, showShell, refreshTick]);

  const logout = async () => {
    await fetch("/api/partners/auth/logout", { method: "POST" });
    writeNavHint(null);
    setPartner(null);
    setUser(null);
    setTermsPending(false);
    setGateReady(false);
    setSummary(null);
    setSummaryError(null);
    setModuleState("loading");
    setNavHint(false);
    router.push("/partners/login");
    router.refresh();
  };

  const refreshSummary = useCallback(() => setRefreshTick((t) => t + 1), []);

  const portal = useMemo<PartnerPortalValue>(
    () => ({ partner, user, termsPending, partnerLoading: loading, moduleState, summary, summaryError, refreshSummary }),
    [partner, user, termsPending, loading, moduleState, summary, summaryError, refreshSummary]
  );

  if (!showShell) {
    return <>{children}</>;
  }

  // Agreement not accepted yet: only the agreement page, without the menu.
  if (termsPending) {
    return (
      <PartnerPortalProvider value={portal}>
        <div lang="fr" className="min-h-screen bg-[#F7F8F7] px-4 py-8 text-[#141A16] dark:bg-slate-950 dark:text-slate-100">
          <div className="mx-auto max-w-2xl">{pathname === TERMS_PATH ? children : <PageSkeleton />}</div>
        </div>
      </PartnerPortalProvider>
    );
  }

  const showStock = moduleState === "enabled" || (moduleState === "loading" && navHint);

  return (
    <PartnerPortalProvider value={portal}>
      <PartnerShell
        pathname={pathname}
        partner={partner}
        partnerLoading={loading}
        user={user}
        showStock={showStock}
        navPending={moduleState === "loading" && !navHint}
        openRequests={summary?.openRequests ?? 0}
        onLogout={logout}
      >
        {gateReady ? children : <PageSkeleton />}
      </PartnerShell>
    </PartnerPortalProvider>
  );
}

"use client";

import * as React from "react";
import { CANCEL_REQUESTS, RETURNS } from "../_lib/mock";
import type { AutoEvent, BuyerStatus, CancelRequest, ReturnCase, Role, Task } from "../_lib/types";

export type Density = "compact" | "comfortable";

export type LiveState = {
  loading: boolean;
  error: string | null;
  generatedAt: string | null;
  auto: AutoEvent[];
  buyer: BuyerStatus | null;
  warnings: string[];
  refresh: () => Promise<void>;
};

type OpsStore = {
  role: Role;
  setRole: (r: Role) => void;
  density: Density;
  setDensity: (d: Density) => void;
  sidebarCollapsed: boolean;
  setSidebarCollapsed: (v: boolean) => void;
  mobileNavOpen: boolean;
  setMobileNavOpen: (v: boolean) => void;
  paletteOpen: boolean;
  setPaletteOpen: (v: boolean) => void;
  tasks: Task[];
  live: LiveState;
  returns: ReturnCase[];
  addReturn: (r: ReturnCase) => void;
  updateReturn: (id: string, patch: Partial<ReturnCase>) => void;
  cancels: CancelRequest[];
  updateCancel: (id: string, patch: Partial<CancelRequest>) => void;
  addCancel: (c: CancelRequest) => void;
};

const Ctx = React.createContext<OpsStore | null>(null);

/** Client-only (OpsShell mounts the store after hydration), so localStorage is safe in the initializer. */
function usePersisted<T extends string>(key: string, initial: T): [T, (v: T) => void] {
  const [value, setValue] = React.useState<T>(() => (localStorage.getItem(key) as T | null) ?? initial);
  const set = React.useCallback(
    (v: T) => {
      setValue(v);
      localStorage.setItem(key, v);
    },
    [key],
  );
  return [value, set];
}

/** Earlier versions kept « résolue », « reportée » and « assignée » in this browser only, which hid real tasks. */
const OLD_OVERLAY_KEY = "ops.taskOverlay.v1";

type ApiTask = Omit<Task, "status" | "orderId" | "alternatives" | "assignee" | "salePrice" | "bestBuyPrice" | "sourcesChecked"> & {
  numbers: NonNullable<Task["numbers"]>;
};

function fromApi(t: ApiTask): Task {
  return {
    ...t,
    status: "open",
    orderId: t.orderRef,
    alternatives: [],
    assignee: null,
    salePrice: t.numbers.sellChf ?? 0,
    bestBuyPrice: t.numbers.bestBuyChf,
    sourcesChecked: [],
    live: true,
  };
}

export function OpsStoreProvider({ children }: { children: React.ReactNode }) {
  const [rawRole, setRole] = usePersisted<Role>("ops.role", "owner");
  const role: Role = rawRole === "owner" || rawRole === "sav" || rawRole === "logistics" ? rawRole : "owner";
  const [density, setDensity] = usePersisted<Density>("ops.density", "comfortable");
  const [collapsed, setCollapsed] = usePersisted<"0" | "1">("ops.sidebar", "0");
  const [mobileNavOpen, setMobileNavOpen] = React.useState(false);
  const [paletteOpen, setPaletteOpen] = React.useState(false);
  const [tasks, setTasks] = React.useState<Task[]>([]);
  const [live, setLive] = React.useState<Omit<LiveState, "refresh">>({ loading: true, error: null, generatedAt: null, auto: [], buyer: null, warnings: [] });
  const [returns, setReturns] = React.useState<ReturnCase[]>(RETURNS);
  const [cancels, setCancels] = React.useState<CancelRequest[]>(CANCEL_REQUESTS);

  const refresh = React.useCallback(async () => {
    setLive((p) => ({ ...p, loading: p.generatedAt == null, error: null }));
    try {
      const res = await fetch("/api/ops/tasks", { cache: "no-store" });
      const json = (await res.json()) as {
        ok: boolean;
        error?: string;
        tasks?: ApiTask[];
        auto?: Array<{ id: string; at: string; kind: "buy" | "closed"; title: string; detail: string; orderRef: string; channel: Task["channel"] }>;
        buyer?: BuyerStatus;
        generatedAt?: string;
        warnings?: string[];
      };
      if (!res.ok || !json.ok) throw new Error(json.error || `HTTP ${res.status}`);
      setTasks((json.tasks ?? []).map(fromApi));
      setLive({
        loading: false,
        error: null,
        generatedAt: json.generatedAt ?? new Date().toISOString(),
        auto: (json.auto ?? []).map((a) => ({ ...a, orderId: a.orderRef })),
        buyer: json.buyer ?? null,
        warnings: json.warnings ?? [],
      });
    } catch (e) {
      setLive((p) => ({ ...p, loading: false, error: e instanceof Error ? e.message : String(e) }));
    }
  }, []);

  React.useEffect(() => {
    localStorage.removeItem(OLD_OVERLAY_KEY);
    void refresh();
    const id = window.setInterval(() => void refresh(), 60_000);
    const onFocus = () => void refresh();
    window.addEventListener("focus", onFocus);
    return () => {
      window.clearInterval(id);
      window.removeEventListener("focus", onFocus);
    };
  }, [refresh]);

  const value: OpsStore = {
    role,
    setRole,
    density,
    setDensity,
    sidebarCollapsed: collapsed === "1",
    setSidebarCollapsed: (v) => setCollapsed(v ? "1" : "0"),
    mobileNavOpen,
    setMobileNavOpen,
    paletteOpen,
    setPaletteOpen,
    tasks,
    live: { ...live, refresh },
    returns,
    addReturn: (r) => setReturns((prev) => [r, ...prev]),
    updateReturn: (id, patch) => setReturns((prev) => prev.map((r) => (r.id === id ? { ...r, ...patch } : r))),
    cancels,
    updateCancel: (id, patch) => setCancels((prev) => prev.map((c) => (c.id === id ? { ...c, ...patch } : c))),
    addCancel: (c) => setCancels((prev) => [c, ...prev]),
  };

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useOps() {
  const ctx = React.useContext(Ctx);
  if (!ctx) throw new Error("useOps must be used within OpsStoreProvider");
  return ctx;
}

/** Tasks visible to a role: admin sees all, SAV and logistics see their own queue. */
export function tasksForRole(tasks: Task[], role: Role) {
  const open = tasks.filter((t) => t.status !== "resolved");
  if (role === "owner") return open;
  return open.filter((t) => t.ownerRole === role);
}

/** Returns waiting on a role: logistics inspects received parcels, SAV refunds inspected ones. */
export function returnsForRole(returns: ReturnCase[], role: Role) {
  if (role === "logistics") return returns.filter((r) => r.state === "received");
  if (role === "sav") return returns.filter((r) => r.state === "ready");
  return returns.filter((r) => r.state === "received" || r.state === "ready");
}

/** System alerts and accounting links never count as open human work. */
export function isActionable(t: Task) {
  return t.type !== "link_accounting" && t.type !== "to_buy" && t.status !== "snoozed";
}

/** Where « Ouvrir la commande » goes: real tasks link to the existing dashboard pages. */
export function orderHref(t: Task): string {
  if (t.live) return t.links?.shopifyAdmin ?? t.links?.dashboard ?? "/";
  return `/ops/commandes/${t.orderId}`;
}

"use client";

import * as React from "react";
import { CANCEL_REQUESTS, RETURNS } from "../_lib/mock";
import type { AutoEvent, BuyerStatus, CancelRequest, ReturnCase, Role, Task, TaskStatus } from "../_lib/types";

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
  updateTask: (id: string, patch: Partial<Task>) => void;
  updateTasks: (ids: string[], patch: Partial<Task>) => void;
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

/* ------------------------------------------------------------------ Human overlay
 * The server recomputes every task from the database on each load. What a human did to a
 * task (assign, snooze, resolve by hand, hand to SAV) is kept here per task id until the line
 * closes by itself. A snooze ends at `until`; a manual resolve is forgotten after 7 days so a
 * line still open then comes back. Lot 2 moves this to an OpsTask table.
 */
type Overlay = { status?: TaskStatus; assignee?: string | null; ownerRole?: Role; severity?: Task["severity"]; until?: string; at: string };
const OVERLAY_KEY = "ops.taskOverlay.v1";
const RESOLVED_TTL_MS = 7 * 24 * 3_600_000;

function readOverlay(): Record<string, Overlay> {
  try {
    const raw = localStorage.getItem(OVERLAY_KEY);
    return raw ? (JSON.parse(raw) as Record<string, Overlay>) : {};
  } catch {
    return {};
  }
}

function applyOverlay(task: Task, o: Overlay | undefined, now: number): Task {
  if (!o) return task;
  const out: Task = { ...task };
  if (o.assignee !== undefined) out.assignee = o.assignee;
  if (o.ownerRole) out.ownerRole = o.ownerRole;
  if (o.severity) out.severity = o.severity;
  if (o.status === "snoozed" && o.until && Date.parse(o.until) > now) out.status = "snoozed";
  else if (o.status === "resolved" && now - Date.parse(o.at) < RESOLVED_TTL_MS) out.status = "resolved";
  else if (o.status === "in_progress") out.status = "in_progress";
  return out;
}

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
  const [rawTasks, setRawTasks] = React.useState<Task[]>([]);
  const [overlay, setOverlay] = React.useState<Record<string, Overlay>>(() => readOverlay());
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
      setRawTasks((json.tasks ?? []).map(fromApi));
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
    void refresh();
    const id = window.setInterval(() => void refresh(), 60_000);
    const onFocus = () => void refresh();
    window.addEventListener("focus", onFocus);
    return () => {
      window.clearInterval(id);
      window.removeEventListener("focus", onFocus);
    };
  }, [refresh]);

  const updateTasks = React.useCallback((ids: string[], patch: Partial<Task>) => {
    setOverlay((prev) => {
      const next = { ...prev };
      const at = new Date().toISOString();
      for (const id of ids) {
        const cur = next[id] ?? { at };
        const o: Overlay = { ...cur, at };
        if ("status" in patch) {
          o.status = patch.status;
          if (patch.status === "snoozed") o.until = (patch as { snoozedUntil?: string }).snoozedUntil ?? new Date(Date.now() + 3 * 3_600_000).toISOString();
          else delete o.until;
        }
        if ("assignee" in patch) o.assignee = patch.assignee ?? null;
        if (patch.ownerRole) o.ownerRole = patch.ownerRole;
        if (patch.severity) o.severity = patch.severity;
        next[id] = o;
      }
      // Forget stale entries so the file never grows for ever.
      const now = Date.now();
      for (const [k, v] of Object.entries(next)) {
        if (now - Date.parse(v.at) > 30 * 24 * 3_600_000) delete next[k];
      }
      localStorage.setItem(OVERLAY_KEY, JSON.stringify(next));
      return next;
    });
  }, []);

  const now = Date.now();
  const tasks = React.useMemo(() => rawTasks.map((t) => applyOverlay(t, overlay[t.id], now)), [rawTasks, overlay, now]);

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
    updateTask: (id, patch) => updateTasks([id], patch),
    updateTasks,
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

/** Snooze preset → absolute end time. */
export function snoozeUntil(preset: string, now = new Date()): string {
  const d = new Date(now);
  if (preset.startsWith("Dans 3")) d.setHours(d.getHours() + 3);
  else if (preset.startsWith("Demain")) {
    d.setDate(d.getDate() + 1);
    d.setHours(9, 0, 0, 0);
  } else if (preset.startsWith("Lundi")) {
    const add = ((8 - d.getDay()) % 7) || 7;
    d.setDate(d.getDate() + add);
    d.setHours(9, 0, 0, 0);
  } else d.setHours(d.getHours() + 24);
  return d.toISOString();
}

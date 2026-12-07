"use client";

import * as React from "react";
import { CANCEL_REQUESTS, RETURNS, TASKS } from "../_lib/mock";
import type { CancelRequest, ReturnCase, Role, Task } from "../_lib/types";

export type Density = "compact" | "comfortable";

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

export function OpsStoreProvider({ children }: { children: React.ReactNode }) {
  const [rawRole, setRole] = usePersisted<Role>("ops.role", "owner");
  const role: Role = rawRole === "owner" || rawRole === "sav" || rawRole === "logistics" ? rawRole : "owner";
  const [density, setDensity] = usePersisted<Density>("ops.density", "comfortable");
  const [collapsed, setCollapsed] = usePersisted<"0" | "1">("ops.sidebar", "0");
  const [mobileNavOpen, setMobileNavOpen] = React.useState(false);
  const [paletteOpen, setPaletteOpen] = React.useState(false);
  const [tasks, setTasks] = React.useState<Task[]>(TASKS);
  const [returns, setReturns] = React.useState<ReturnCase[]>(RETURNS);
  const [cancels, setCancels] = React.useState<CancelRequest[]>(CANCEL_REQUESTS);

  const updateTasks = React.useCallback((ids: string[], patch: Partial<Task>) => {
    setTasks((prev) => prev.map((t) => (ids.includes(t.id) ? { ...t, ...patch } : t)));
  }, []);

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

/** Accounting links on shipped lines are closed operationally: they never count as open work. */
export function isActionable(t: Task) {
  return t.type !== "link_accounting" && t.status !== "snoozed";
}

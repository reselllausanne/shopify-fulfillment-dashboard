"use client";

import * as React from "react";
import { OPS_PROTOTYPE } from "../_lib/flags";
import type { LiveRole } from "../retours/live";
import { useOps } from "./store";

const FROM_PROTOTYPE: Record<string, LiveRole> = { owner: "admin", sav: "sav", logistics: "logistics" };

const LiveRoleContext = React.createContext<LiveRole | null>(null);

export function LiveRoleProvider({ children }: { children: React.ReactNode }) {
  const [role, setRole] = React.useState<LiveRole | null>(null);
  React.useEffect(() => {
    if (OPS_PROTOTYPE) return;
    let alive = true;
    fetch("/api/ops/me", { cache: "no-store" })
      .then((r) => r.json())
      .then((d) => alive && d?.role && setRole(d.role))
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);
  return <LiveRoleContext.Provider value={role}>{children}</LiveRoleContext.Provider>;
}

/** Role of the signed-in account (null while loading); in prototype mode, the "Voir comme" switcher. */
export function useLiveRole(): LiveRole | null {
  const { role: prototypeRole } = useOps();
  const live = React.useContext(LiveRoleContext);
  return OPS_PROTOTYPE ? FROM_PROTOTYPE[prototypeRole] ?? "admin" : live;
}

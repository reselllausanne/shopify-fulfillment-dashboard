"use client";

import { useRouter } from "next/navigation";
import { useEffect, type ReactNode } from "react";
import { useWarehouse } from "../_lib/context";
import { Loading } from "./ui";

/**
 * An owner-only warehouse page (purchases, old comparisons). Warehouse staff are there for the logistics: any other
 * role is sent to its own screen, Emballage once it really ships (WAREHOUSE_SHIP_LIVE=1), /scan before. The owner
 * reaches these pages from the staff menu's Legacy group.
 */
export function AdminOnly({ children }: { children: ReactNode }) {
  const wh = useWarehouse();
  const router = useRouter();
  const role = wh.role;
  useEffect(() => {
    if (!role || role === "admin") return;
    let cancelled = false;
    fetch("/api/ops/me", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .catch(() => null)
      .then((body) => {
        if (!cancelled) router.replace(body?.shipLive === true ? "/warehouse/emballage" : "/scan");
      });
    return () => {
      cancelled = true;
    };
  }, [role, router]);
  if (role !== "admin") return <Loading label={role ? "Page réservée à l'admin, redirection…" : "Chargement…"} />;
  return <>{children}</>;
}

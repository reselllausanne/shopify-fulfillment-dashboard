"use client";

import { useEffect, useState } from "react";
import { Loading, Notice, PageHeader } from "@/app/warehouse/_components/ui";
import { Todo } from "@/app/warehouse/orders/Todo";
import { WarehouseProvider } from "@/app/warehouse/_lib/context";
import { AdminFrame } from "../_components/AdminFrame";

/**
 * Purchases in the Admin view: the customer pairs to buy, with « Meilleure source » and « Où acheter ailleurs »
 * on each line. Same list as the warehouse « Commandes » screen, read from api/orderbook (no warehouse module).
 * Owner only: buyer verdicts, paid purchases and customer mail hints never reach warehouse staff.
 */
export default function AdminPurchasesPage() {
  const [role, setRole] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    let cancelled = false;
    fetch("/api/ops/me", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .catch(() => null)
      .then((body) => {
        if (!cancelled) setRole(body?.role ?? null);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <AdminFrame>
      <PageHeader title="À acheter" subtitle="Les paires des clients à acheter, la meilleure source pour chacune, et ce que l'acheteur automatique en dit." />
      {role === undefined ? <Loading label="Vérification du compte…" /> : role === "admin" ? (
        <WarehouseProvider>
          <Todo isAdmin initialSearch={new URLSearchParams(window.location.search).get("q") ?? ""} />
        </WarehouseProvider>
      ) : <Notice tone="amber">Réservé à l&apos;admin.</Notice>}
    </AdminFrame>
  );
}

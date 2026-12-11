"use client";

import { PageHeader } from "@/app/warehouse/_components/ui";
import { Todo } from "@/app/warehouse/orders/Todo";
import { AdminFrame } from "../_components/AdminFrame";

/**
 * Purchases in the Admin view: the customer pairs to buy, with « Meilleure source » and « Où acheter ailleurs »
 * on each line. Same list as the warehouse « Commandes » screen, read from api/orderbook (no warehouse module).
 */
export default function AdminPurchasesPage() {
  return (
    <AdminFrame>
      <PageHeader title="À acheter" subtitle="Les paires des clients à acheter, la meilleure source pour chacune, et ce que l'acheteur automatique en dit." />
      <Todo />
    </AdminFrame>
  );
}

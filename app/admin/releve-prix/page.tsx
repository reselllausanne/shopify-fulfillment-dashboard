"use client";

import { WarehouseProvider } from "@/app/warehouse/_lib/context";
import PriceCapturePage from "@/app/warehouse/releve-prix/page";
import { AdminFrame } from "../_components/AdminFrame";

/**
 * Store price survey and the observations already taken, in the Admin view (api/price-observations needs only a
 * staff session). The provider gives the page its sound setting; with the warehouse module off no operator is
 * identified, so a price is saved without the operator's name.
 */
export default function AdminPriceSurveyPage() {
  return (
    <AdminFrame>
      <WarehouseProvider>
        <PriceCapturePage />
      </WarehouseProvider>
    </AdminFrame>
  );
}

"use client";

import { ShoppingBag } from "lucide-react";
import { Card } from "@/components/ui/card";
import { EmptyState } from "@/components/ops/patterns";
import { PageBody, PageTitle, TopBar } from "../_components/parts";

export default function BuyingPage() {
  return (
    <>
      <TopBar crumbs={[{ label: "Achats" }]} />
      <PageBody>
        <PageTitle title="Achats" description="Achats du jour et de la nuit, refus avec leur raison, commandes fournisseurs en gros." />
        <Card>
          <EmptyState
            icon={ShoppingBag}
            title="Prévu après la file « À traiter »"
            description="Achats automatiques (acheté, refusé, en échec), commandes fournisseurs en gros avec suivi et réception. Branché sur les vraies données au lot Achats."
          />
        </Card>
      </PageBody>
    </>
  );
}

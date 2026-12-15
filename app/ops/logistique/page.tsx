"use client";

import { BarChart3, PackageOpen, ScanLine, Send, Truck, Undo2 } from "lucide-react";
import { Section } from "@/components/ops/patterns";
import { LinkGrid } from "../_components/LinkGrid";
import { PageBody, PageTitle, TopBar } from "../_components/parts";

export default function LogisticsPage() {
  return (
    <>
      <TopBar crumbs={[{ label: "Logistique" }]} />
      <PageBody>
        <PageTitle
          title="Logistique"
          description="Les écrans de l'entrepôt. Ils restent les mêmes pour l'instant, ils seront simplifiés un par un."
        />
        <div className="space-y-8">
          <Section title="Entrepôt" description="Réception, expédition et retours physiques">
            <LinkGrid
              tiles={[
                { label: "Scan", description: "Réceptionner et expédier les paires", href: "/scan", icon: ScanLine, legacy: true },
                { label: "Livraison directe", description: "Paires à envoyer directement au client Galaxus", href: "/scan/direct-delivery", icon: Send, legacy: true },
                { label: "Réassort", description: "Remettre du stock en place", href: "/restock", icon: PackageOpen, legacy: true },
                { label: "Retours Decathlon", description: "Réception des retours Decathlon", href: "/decathlon/returns", icon: Undo2, legacy: true },
              ]}
            />
          </Section>
          <Section title="Suivi" description="Envois Galaxus et statistiques">
            <LinkGrid
              tiles={[
                { label: "Envois entrepôt Galaxus", description: "Colis vers l'entrepôt Galaxus", href: "/galaxus/warehouse-shipments", icon: Truck, legacy: true },
                { label: "Statistiques de scan", description: "Volume traité par jour", href: "/scan/stats", icon: BarChart3, legacy: true },
              ]}
            />
          </Section>
        </div>
      </PageBody>
    </>
  );
}

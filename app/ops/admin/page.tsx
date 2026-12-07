"use client";

import {
  Banknote,
  BarChart3,
  Bot,
  Database,
  FileText,
  Globe,
  Handshake,
  KeyRound,
  LineChart,
  Megaphone,
  Route,
  Tags,
  Wallet,
  Warehouse,
} from "lucide-react";
import { Section } from "@/components/ops/patterns";
import { LinkGrid } from "../_components/LinkGrid";
import { PageBody, PageTitle, TopBar } from "../_components/parts";

export default function AdminPage() {
  return (
    <>
      <TopBar crumbs={[{ label: "Admin" }]} />
      <PageBody>
        <PageTitle
          title="Admin"
          description="Réservé au propriétaire. Les anciens écrans, rangés par sujet au lieu d'un menu de 45 liens."
        />
        <div className="space-y-8">
          <Section title="Finance">
            <LinkGrid
              tiles={[
                { label: "Tableau de bord", description: "Ventes et marges", href: "/dashboard", icon: BarChart3, legacy: true },
                { label: "Financier", description: "Comptes de résultat", href: "/financial", icon: LineChart, legacy: true },
                { label: "Trésorerie", description: "Flux de trésorerie", href: "/cash-flow", icon: Wallet, legacy: true },
                { label: "Dépenses", description: "Charges fixes et variables", href: "/expenses", icon: Banknote, legacy: true },
                { label: "Finance admin", description: "Réglages finance", href: "/finance/admin", icon: FileText, legacy: true },
              ]}
            />
          </Section>
          <Section title="Catalogue et prix">
            <LinkGrid
              tiles={[
                { label: "Prix Galaxus", description: "Règles de prix et marges", href: "/galaxus/pricing", icon: Tags, legacy: true },
                { label: "Gestion Galaxus", description: "Feeds et publication", href: "/galaxus/management", icon: Globe, legacy: true },
                { label: "Base Galaxus", description: "Explorer les produits", href: "/galaxus/db", icon: Database, legacy: true },
                { label: "Stock fournisseurs", description: "Revue du stock", href: "/supplier-stock", icon: Warehouse, legacy: true },
                { label: "Sites surveillés", description: "Scrapers", href: "/scraper", icon: Globe, legacy: true },
                { label: "Problèmes de routage", description: "Commandes Galaxus mal routées", href: "/galaxus/routing-issues", icon: Route, legacy: true },
              ]}
            />
          </Section>
          <Section title="Marketing et partenaires">
            <LinkGrid
              tiles={[
                { label: "Publicités", description: "Analyse des dépenses pub", href: "/admin/ads-analytics", icon: Megaphone, legacy: true },
                { label: "Portail partenaires", description: "Catalogue, commandes, factures", href: "/partners/dashboard", icon: Handshake, legacy: true },
              ]}
            />
          </Section>
          <Section title="Outils techniques">
            <LinkGrid
              tiles={[
                { label: "Achat automatique", description: "Réglages de l'acheteur", href: "/admin/stockx-checkout", icon: Bot, legacy: true },
                { label: "Session fournisseur", description: "État de la connexion", href: "/admin/stockx-login", icon: KeyRound, legacy: true },
                { label: "Rattrapage des suivis", description: "Backfill des n° de suivi", href: "/admin/awb-backfill", icon: Route, legacy: true },
                { label: "Ancien accueil", description: "Playground et matching", href: "/", icon: FileText, legacy: true },
              ]}
            />
          </Section>
        </div>
      </PageBody>
    </>
  );
}

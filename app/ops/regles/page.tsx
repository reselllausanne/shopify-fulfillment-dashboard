"use client";

import { Ban, BookOpen, Clock, EyeOff, PackageCheck, Percent, PiggyBank, ShieldCheck, Undo2, Wallet } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { PageBody, PageTitle, TopBar } from "../_components/parts";

const RULES = [
  {
    id: "D-002",
    icon: PiggyBank,
    title: "Perte maximale à l'achat : 10 %",
    body: "Si le prix d'achat dépasse le prix de vente de plus de 10 %, rien n'est acheté automatiquement. La tâche part à la SAV.",
    example: "Vendu 143 CHF, meilleur achat 498 CHF : pas d'achat, on contacte le client.",
  },
  {
    id: "D-003",
    icon: ShieldCheck,
    title: "Jamais de double achat",
    body: "Une ligne déjà liée à un achat ne peut pas être rachetée. Vérifier l'onglet Articles de la commande avant toute action.",
  },
  {
    id: "SAV",
    icon: EyeOff,
    title: "Ne jamais nommer le fournisseur au client",
    body: "Aucun message client ou Galaxus ne mentionne StockX, GOAT ou un fournisseur. Parler de « notre partenaire » ou « l'entrepôt ».",
  },
  {
    id: "SAV",
    icon: Wallet,
    title: "Remboursement : plafond 1 000 CHF",
    body: "La SAV et les opérations remboursent seules jusqu'à 1 000 CHF. Au-delà, le bouton demande la validation de Théo.",
  },
  {
    id: "SAV",
    icon: Clock,
    title: "Offre fournisseur pas passée après 5 jours : on peut annuler",
    body: "Quand l'article est trop cher, on place une offre d'achat chez le fournisseur. Si elle n'est pas acceptée 5 jours après, la commande peut être annulée et remboursée.",
    example: "Tuto avec captures à venir : comment poser l'offre, où voir si elle est passée.",
  },
  {
    id: "RETOURS",
    icon: PackageCheck,
    title: "Retour : la logistique contrôle, le SAV rembourse",
    body: "Aucun remboursement au scan. La logistique contrôle la paire et la marque prête ; le SAV vérifie le montant proposé et rembourse. Tout montant différent demande une raison.",
  },
  {
    id: "RETOURS",
    icon: Percent,
    title: "Frais de retour : carte −5 %, avoir +5 %, client UE sans frais",
    body: "Retour demandé dans les 14 jours après la livraison. Remboursé sur la carte ou TWINT : 5 % de frais. En avoir : 5 % de bonus (pas encore versé par le bouton). Client livré dans l'UE : remboursé en entier. Le SAV propose les deux au client. Règle du 9.12.2026.",
    example: "Paire payée 200 CHF : 190 CHF sur la carte ou 210 CHF en avoir. Client livré en France : 200 CHF sur la carte.",
  },
  {
    id: "SAV",
    icon: Undo2,
    title: "Client avec échéance et article en retard",
    body: "Proposer l'annulation avec remboursement complet plutôt que de promettre une date.",
  },
  {
    id: "NEVER-BUY",
    icon: Ban,
    title: "Liste « ne jamais acheter »",
    body: "Nike Varsity Elite Backpack HM9965-010 : c'est du stock entrepôt. Ne jamais l'acheter chez le fournisseur.",
  },
];

export default function RulesPage() {
  return (
    <>
      <TopBar crumbs={[{ label: "Règles" }]} />
      <PageBody className="max-w-4xl">
        <PageTitle
          title="Règles"
          description="Les règles métier actives. Les boutons les appliquent déjà : cette page explique pourquoi."
        />
        <div className="grid gap-3">
          {RULES.map((r) => {
            const Icon = r.icon;
            return (
              <div key={r.title} className="flex gap-4 rounded-lg border bg-card p-4 shadow-sm">
                <span className="flex size-9 shrink-0 items-center justify-center rounded-md border bg-muted">
                  <Icon className="size-4 text-muted-foreground" />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="text-sm font-semibold">{r.title}</h2>
                    <Badge tone="outline">{r.id}</Badge>
                  </div>
                  <p className="mt-1 text-sm text-muted-foreground">{r.body}</p>
                  {r.example ? (
                    <p className="mt-2 rounded-md bg-muted px-2.5 py-1.5 text-xs text-muted-foreground">
                      <BookOpen className="mr-1 inline size-3" />
                      {r.example}
                    </p>
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>
      </PageBody>
    </>
  );
}

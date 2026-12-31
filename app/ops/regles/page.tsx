"use client";

import { Ban, BookOpen, Clock, EyeOff, Gift, PackageCheck, PackageSearch, Percent, PiggyBank, ShieldCheck, Timer, Undo2, Wallet } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { LOST_PARCEL_BUSINESS_DAYS } from "@/lib/lostParcel/stuck";
import { RETURN_FEE_POLICY } from "@/lib/sav/returnFees";
import { DEFAULT_SAV_POLICY, SAV_SELF_DECIDE_MAX_CHF } from "@/lib/sav/rules";
import { PageBody, PageTitle, TopBar } from "../_components/parts";

// SAV numbers come from the code that applies them (docs/sav/CADRE-SAV.md: one source of rules), so this page can
// never disagree with the buttons. The playbook and docs/sav/modeles.json quote the same values.
const P = DEFAULT_SAV_POLICY;
const F = RETURN_FEE_POLICY;
const chf = (n: number) => `${n.toLocaleString("fr-CH")} CHF`;
const EXAMPLE_PAID = 200;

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
    title: `Remboursement : seule jusqu'à ${chf(SAV_SELF_DECIDE_MAX_CHF)} par commande`,
    body: `Le client a raison par défaut : annulation, retour, défaut, geste, le SAV décide et le fait, sans demander, jusqu'à ${chf(SAV_SELF_DECIDE_MAX_CHF)} remboursés par commande. Au-delà, le bouton demande l'accord de Théo.`,
  },
  {
    id: "SAV",
    icon: Gift,
    title: `Geste commercial : ${chf(P.gestureMaxChf)} pour un petit désagrément, plus si le cas le mérite`,
    body: `Repère : ${P.gestureMaxPercent} % du montant payé, ${chf(P.gestureMaxChf)} au plus, pour un petit désagrément. Pour une vraie erreur de notre part, le SAV choisit le montant et écrit pourquoi en une ligne.`,
  },
  {
    id: "SAV",
    icon: Timer,
    title: "Commande en retard : différence express, sinon " + chf(P.lateCompensationFlatChf),
    body: `En retard = pas expédiée après ${P.lateAfterBusinessDays} jours ouvrables (${P.lateAfterBusinessDaysExpress} en express). Payée en express : on rembourse la différence entre le prix express et le prix normal, même grande. Pas de différence : ${chf(P.lateCompensationFlatChf)} fixes. Sans accord de Théo.`,
    example: `Payée 260 CHF en express, prix normal 220 CHF : 40 CHF remboursés. Commande normale : ${chf(P.lateCompensationFlatChf)}.`,
  },
  {
    id: "SAV",
    icon: PackageSearch,
    title: `Colis bloqué : ${LOST_PARCEL_BUSINESS_DAYS} jours ouvrables sans nouveau scan`,
    body: `Après ${LOST_PARCEL_BUSINESS_DAYS} jours ouvrables sans mouvement, l'appli ouvre un ticket « Colis bloqué » dans Gorgias : réclamation à La Poste, modèle SAV 4 au client.`,
  },
  {
    id: "SAV",
    icon: Clock,
    title: "Offre fournisseur pas passée après 5 jours : on peut annuler",
    body: "Quand l'article est trop cher, on place une offre d'achat chez le fournisseur. Si elle n'est pas acceptée 5 jours après, la commande peut être annulée et remboursée.",
    example: "Tuto avec captures à venir : comment poser l'offre, où voir si elle est passée.",
  },
  {
    id: "SAV",
    icon: Ban,
    title: "Annulation : oui tant que le colis n'est pas parti",
    body: "Pas achetée, en route vers nous ou déjà chez nous : on annule et on rembourse en entier, sans frais. La paire achetée entre dans notre stock. Colis parti : c'est un retour, gratuit en échange ou en avoir.",
  },
  {
    id: "RETOURS",
    icon: PackageCheck,
    title: "Retour : la logistique contrôle, le SAV rembourse",
    body: "Aucun remboursement avant le contrôle : le bouton reste bloqué tant que la logistique n'a pas scanné et contrôlé la paire. Ensuite le SAV vérifie le montant proposé et rembourse. Tout montant différent demande une raison.",
  },
  {
    id: "RETOURS",
    icon: Percent,
    title: `Retour : carte intégral (étiquette au client), avoir +${F.storeCreditBonusFlat} CHF et étiquette offerte`,
    body: `Retour demandé dans les ${F.windowDays} jours après la livraison. Remboursé sur la carte ou TWINT : intégral, le client achète son étiquette à la Poste. En avoir : ${F.storeCreditBonusFlat} CHF offerts en plus et étiquette prépayée (le bonus n'est pas encore versé par le bouton). Échange de taille ou de modèle : étiquette prépayée, choisi en ouvrant le retour, différence calculée sur ce que la taille nous coûte vraiment (même prix si moins de 50 CHF de surcoût), modifiable par le SAV ; si le client préfère recommander lui-même, avoir au prix payé, sans les ${F.storeCreditBonusFlat} CHF. Client livré dans l'UE : remboursé en entier. Pièce Luxe (article LUX-…) livrée en Suisse : vente finale, ni retour ni échange, sauf défaut non annoncé sur la fiche. Règle du 20.12.2026.`,
    example: `Paire payée ${chf(EXAMPLE_PAID)} : ${chf(EXAMPLE_PAID)} sur la carte, ou ${chf(EXAMPLE_PAID + F.storeCreditBonusFlat)} en avoir avec étiquette offerte.`,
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
          description="Les règles métier actives. Les chiffres viennent du code qui les applique : cette page et les boutons disent toujours la même chose."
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

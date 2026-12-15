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
    body: `Le SAV décide seul jusqu'à ${chf(SAV_SELF_DECIDE_MAX_CHF)} remboursés par commande. Au-delà : « Demander à Théo » dans la carte Gorgias.`,
  },
  {
    id: "SAV",
    icon: Gift,
    title: `Geste commercial : ${P.gestureMaxPercent} % de la commande, ${chf(P.gestureMaxChf)} maximum`,
    body: `Sans accord, un geste va jusqu'à ${P.gestureMaxPercent} % du montant payé, plafonné à ${chf(P.gestureMaxChf)}. Plus : « Demander à Théo ».`,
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
    id: "RETOURS",
    icon: PackageCheck,
    title: "Retour : la logistique contrôle, le SAV rembourse",
    body: "Aucun remboursement avant le contrôle : le bouton reste bloqué tant que la logistique n'a pas scanné et contrôlé la paire. Ensuite le SAV vérifie le montant proposé et rembourse. Tout montant différent demande une raison.",
  },
  {
    id: "RETOURS",
    icon: Percent,
    title: `Frais de retour : carte −${F.cardFeePercent} %, avoir +${F.storeCreditBonusPercent} %, client UE sans frais`,
    body: `Retour demandé dans les ${F.windowDays} jours après la livraison. Remboursé sur la carte ou TWINT : ${F.cardFeePercent} % de frais. En avoir : ${F.storeCreditBonusPercent} % de bonus (pas encore versé par le bouton). Client livré dans l'UE : remboursé en entier. Le SAV propose les deux au client. Règle du 9.12.2026.`,
    example: `Paire payée ${chf(EXAMPLE_PAID)} : ${chf((EXAMPLE_PAID * (100 - F.cardFeePercent)) / 100)} sur la carte ou ${chf((EXAMPLE_PAID * (100 + F.storeCreditBonusPercent)) / 100)} en avoir. Client livré en France : ${chf(EXAMPLE_PAID)} sur la carte.`,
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

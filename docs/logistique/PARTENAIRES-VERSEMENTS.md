# Partenaires : versements et trésorerie

Module livré le 10.12.2026, **éteint par défaut**. Code dans `lib/partnerPayouts`, pages Trésorerie (équipe) et Solde (partenaire).

## Le flux

1. **Vente.** Une paire d'un déposant sort (réservation `SHIPPED`). Le worker (toutes les 5 min, 30 s de retard) écrit trois écritures au grand livre : `SALE` (+ prix du déposant), `COMMISSION` (−), `FEE` (− frais par paire, si l'accord en prévoit). Clé `sale:<réservation>:<type>` : rejouer ne double rien.
2. **Accord figé.** Chaque écriture garde la version de l'accord et ses conditions du jour de la vente. Un accord modifié ensuite ne touche pas les ventes passées.
3. **Délai de retour.** L'argent devient payable après `returnWindowDays` (14 j). Avant : « en attente ».
4. **Retour.** Paire revenue ou expédition annulée : écritures `RETURN_REVERSAL` qui annulent la vente. Dans le délai, tout s'annule sur le même versement. Après versement, le solde passe en négatif et se compense sur le suivant (jamais de reprise bancaire). Les frais ne sont rendus que si l'accord le dit.
5. **Passage de versement.** Pour chaque déposant : solde payable ≥ minimum, coordonnées validées, pas de changement d'IBAN en attente, période due selon la fréquence. Création d'un **brouillon** par déposant (numéro `2026-000123`).
6. **Approbation** (admin, une ou plusieurs lignes) : écriture `PAYOUT` (−). **Export** pain.001.001.09 (XML) + CSV : statut `SENT`. Paiement dans l'e-banking.
7. **Retour banque.** `PAID` avec référence bancaire, ou `FAILED` / annulé : écriture `PAYOUT_REVERSAL`, l'argent revient au solde et sera repris au passage suivant.

Le grand livre est en ajout seul (la base refuse UPDATE et DELETE). Solde = somme des écritures.

## Interrupteurs

| Variable | Rôle |
|---|---|
| `PARTNER_PAYOUTS=1` | Allume tout : worker, API, pages, entrées de menu. Absent ou autre : rien ne démarre, API en 404. |
| `PARTNER_PAYOUTS_SINCE` | Date ISO : ventes expédiées depuis cette date sont réglées. Défaut : le premier passage du worker (aucune vente passée réglée par surprise). |
| `PARTNER_PAYOUTS_INTERVAL_MS` | Intervalle du worker (5 min par défaut, 1 min au minimum). |
| `PAYOUT_DEBTOR_NAME`, `PAYOUT_DEBTOR_IBAN`, `PAYOUT_DEBTOR_BIC` | Compte débité, repris dans le fichier pain.001. Facultatifs : `PAYOUT_DEBTOR_STREET`, `_POSTCODE`, `_CITY`, `_COUNTRY`. |

Prérequis : migration `20261211000000_partner_payouts` appliquée, module Entrepôt actif, partenaire dans `WAREHOUSE_PARTNER_ALLOWLIST`.

## Faire un versement

1. Menu Entrepôt, **Trésorerie**, onglet *Prochain passage* : aperçu (qui est payé, qui est écarté et pourquoi). *Créer les brouillons*.
2. Onglet *Versements* : cocher, *Approuver*, puis *Exporter pain.001* (télécharge XML et CSV).
3. Charger le XML dans l'e-banking.
4. Une fois débité : *Payé* + référence bancaire. Si la banque refuse : *Échec* + motif.

Premières coordonnées d'un déposant : à **valider** par une personne (onglet *Soldes*, fiche du partenaire). Un IBAN modifié par le déposant attend 48 h, prévient l'équipe (ntfy) et le déposant (e-mail), puis se valide ou se refuse. Ajustement manuel : onglet *Ajustements*, motif obligatoire, auteur enregistré. Ventes sans prix ou sans accord : onglet *Ventes à régler*.

## Périmètre

- Seules les **paires physiques déposées** (`WarehouseUnit`, propriétaire = partenaire) génèrent des écritures. Le flux **dropshipping NER** (`PartnerUpload`, ancien tableau de bord) reste hors de ce système.
- Prix de la vente = prix du déposant figé à la réservation, **pas** le prix réel payé sur Shopify ou Galaxus. Une paire avec seulement un net vendeur est payée à ce net, sans commission.
- Pages réservées à l'admin côté équipe. Côté partenaire, chaque requête est filtrée par l'identifiant de la session.

## Décisions du propriétaire encore ouvertes

Valeurs par défaut posées le 10.12 (modifiables par accord) : commission **10 %**, versement **toutes les 2 semaines**, délai de retour **14 j**, minimum **CHF 50**.

- **TVA** : sur quelle base le prix du déposant est-il exprimé ? Aujourd'hui `priceBasis = INC_VAT` (simple mention, aucun calcul). `commissionVatRateBp` (0 par défaut) ajoute la TVA sur commission et frais : à fixer avec la fiduciaire.
- **Commission** : pourcentage par accord (10 % si l'accord n'en dit rien), plus fixe par paire et **minimum par paire** (0 par défaut, en discussion).
- **Frais** de traitement par paire (0 par défaut) et leur remboursement en cas de retour (non par défaut).
- **Fréquence** (hebdomadaire, toutes les 2 semaines, mensuelle), **minimum**, **délai de retour** : par accord.
- Prix réel de canal contre prix du déposant comme base de calcul.
- Date d'activation (`PARTNER_PAYOUTS_SINCE`) et reprise éventuelle des ventes déjà parties.

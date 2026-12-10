# Inventaire : appli `/warehouse` (branche `feat/warehouse-rack-types`, PR #585)

Source de travail pour le plan de fusion logistique. Lecture seule du code, 7 déc. 2026.

## Périmètre

- Lot 1 = stock physique interne à la paire. Migration `20261128040000_warehouse_lot1` (32 tables `Warehouse*`) **non appliquée en prod**.
- Aucun lien avec Shopify, Galaxus ou StockX (test d'isolation `lib/warehouse/config.ts`). Pas d'allocation commande, pas de fulfillment.
- Flags : `WAREHOUSE_MODULE_ENABLED`, `WAREHOUSE_WRITES_ENABLED`, `WAREHOUSE_PARTNER_ALLOWLIST`, `WAREHOUSE_PILOT_SITES`.

## Accès

- Équipe : session staff existante. Opérateur : Google OAuth `/warehouse/login` (ou PIN).
- Poste d'impression : appairage `x-warehouse-station`, agent qui récupère les jobs (QZ Tray, CUPS local, PDF).
- Partenaire : cookie `partner_auth`, `partnerId` jamais pris du client.

## Scan unique

`GET /api/warehouse/scan` reconnaît : étiquette paire (`uuid-site`), référence externe, GTIN (8 à 14, checksum), emplacement (`CH01-…`, inversion Y/Z clavier), notation scientifique abîmée. Barre de scan globale dans le shell : paire → fiche, emplacement → emplacements, GTIN → recherche stock. Aucune mutation au scan.

## Pages équipe

| Page | Rôle |
|---|---|
| `/warehouse` | KPI présent / rangé / temporaire / quarantaine / manquant / transit, capacité, lots ouverts, exceptions, file d'impression |
| `/warehouse/receiving` (+ `[batchId]`) | Lots `STOCK_TAKE` ou `RECEIVING`, flux CONSIGNMENT / OWN_STOCK / SUPPLIER, envois annoncés par partenaire, scan GTIN → identification → étiquette |
| `/warehouse/putaway` | File de rangement : proposition = réservation de place, confirmation au scan, « pas de place », réaffectation |
| `/warehouse/stock` (+ `[unitId]`) | Liste par paire ou par article, filtres, CSV, réconciliation ; fiche paire avec actions QC, vente, état, propriétaire, manquant, sortie, déplacement, réimpression |
| `/warehouse/locations` (+ `rules`) | Plan des racks : génération, zones spéciales, niveaux, capacité, famille produit (chaussures, vêtements, Pokémon, objets), étiquettes ; règles de format de boîte |
| `/warehouse/exceptions` | 19 types d'écart (GTIN inconnu, surplus, manquant, mauvais emplacement, étiquette perdue, niveau plein…) |
| `/warehouse/stations` | Postes, imprimantes, jobs, opérateurs, journal d'étiquettes |
| `/warehouse/partners` (+ `[partnerId]`) | Contrats de dépôt, prix à la paire, proposition StockX manuelle, demandes |

## Portail partenaire (stock)

`/partners/stock`, `shipments` (annoncer un envoi), `requests` (retrait désactivé), `prices` (canaux désactivés), `sales` (vide).

## Cycle de vie d'une paire

Réception (étiquette) → rangement (réservation puis scan) → QC (validé / quarantaine) → droit de vente (stockage seul / autorisée / bloquée) → présence (présente / transit / manquante / sortie avec motif). Allocation à une vente prévue au lot 2, sans interface.

## Recouvrements avec `main`

- `/scan` : sortant (AWB, commandes, étiquettes Poste, fulfillment). Aucun recouvrement fonctionnel, mêmes briques d'impression.
- `/restock` : recherche GTIN et emplacement « ancien modèle » + mise à jour Shopify. `/warehouse` remplace le choix d'emplacement par les racks et l'étiquette paire, sans pousser vers les canaux.
- `/galaxus/warehouse*` : parallèle jusqu'au lot 2.

## Pas fait

- Flux réception `ORDER_TRANSIT` et `CUSTOMER_RETURN` : enum seulement. Retours clients prévus au lot 3 (décision W-46), zone `RETURNS` existe.
- Lot 2 : quantités canaux, picking, allocation, prix StockX en direct.
- Partenaire : retrait, ventes, canaux.

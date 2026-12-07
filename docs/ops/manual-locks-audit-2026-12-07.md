# Verrous `manualLock` : état au 2026-12-07 (lecture seule)

Script : `scripts/audit-manual-locks.ts` (aucune écriture). Détail ligne par ligne : `.data/manual-locks-audit.csv` sur le VPS (1 640 lignes, noms de produits, hors dépôt).

Contexte (audit pricing §4.2) : le balayage automatique (`shopify/inventory/staleLiquidationLocks.ts`) ne relâche que `restock:liquidation` et `phase4:liquidation` quand le miroir physique (Bussigny, Antica, THE LAB, COLD BIEN) ne tient plus la paire. Toute autre famille garde son verrou, donc son prix et son stock manuels, tant qu'un humain n'y touche pas.

## Classes

| Classe | Sens | Lignes |
| --- | --- | --- |
| `shelf` | le miroir physique tient encore la paire : verrou légitime | 143 |
| `sold_out_locked` | `manualStock > 0` publié alors que le miroir physique n'a plus rien | 104 (741 unités publiées) |
| `zero_locked` | gelé à `manualStock = 0` | 1 276 |
| `no_stock_claim` | `manualStock` vide : le verrou ne fige que le prix | 117 |

1 632 des 1 640 lignes ont des données StockX gelées depuis plus de 48 h (le bulk sync saute `manualLock`).

## Par famille de note

| Famille | Total | shelf | sold_out_locked | zero_locked | no_stock_claim | Σ manualStock | Lecture |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `galaxus-delist:2026-11-02` | 1 268 | 0 | 0 | 1 268 | 0 | 0 | Délistage volontaire du 02/11, stock 0 figé : pas un résidu, mais ces produits ne sont plus relus (sweep pckt) ; à convertir en règle `never-buy`/exclusion plutôt qu'en 1 268 verrous si le délistage est définitif |
| `in-stock:fixed-price` | 132 | 17 | 7 | 2 | 106 | 90 | Prix fixe boutique : 7 lignes publient encore du stock sans paire au miroir |
| `restock:liquidation` | 101 | 101 | 0 | 0 | 0 | 0 | Sain (balayage automatique) |
| `jmoney-kicks:price-lock` | 96 | 1 | 86 | 1 | 8 | 375 | Stock partenaire JMoney, **pas dans le miroir physique** : `physicalQty = 0` ne veut pas dire vendu. À rapprocher du stock JMoney réel, pas du miroir |
| `restock:fixed-price` | 20 | 18 | 0 | 0 | 2 | 0 | Sain |
| `phase4:liquidation` | 5 | 5 | 0 | 0 | 0 | 0 | Sain |
| `fog-fleece:galaxus100-shopify129` | 4 | 0 | 4 | 0 | 0 | 20 | Opération manuelle, 20 unités publiées sans paire au miroir |
| `jmoney-kicks:price-lock;` | 4 | 0 | 0 | 4 | 0 | 0 | Variante de note (point-virgule) : à normaliser |
| `(empty)` | 3 | 0 | 2 | 1 | 0 | 20 | Verrou sans note : 2 lignes publient 20 unités |
| `gld-source` | 2 | 0 | 2 | 0 | 0 | 253 | 253 unités publiées sur 2 lignes, source externe : à confirmer |
| `lego.com`, `manual-ps5-slim-*`, `essentials` | 4 | 0 | 3 | 0 | 1 | 3 | Cas unitaires |

## Décisions à prendre (Théo)

1. **JMoney (86 lignes, 375 u)** et **gld-source (2 lignes, 253 u)** : le stock vient d'un partenaire, pas du miroir. Soit une source de vérité (feed/CSV partenaire) pour relâcher automatiquement, soit un contrôle manuel périodique. Rien à relâcher d'office.
2. **`in-stock:fixed-price` (7 lignes) + `fog-fleece` (4) + sans note (2)** : 13 lignes publient 50 unités sans paire au miroir. Candidates à relâcher après contrôle visuel (CSV, filtre `class = sold_out_locked`).
3. **`galaxus-delist:2026-11-02` (1 268 lignes)** : si définitif, remplacer par une exclusion de catalogue (une règle) et lever les verrous pour que les produits sortent proprement ; sinon laisser.
4. Pour que ça ne revienne pas : le `soldCheckCron` doit lever le verrou quand il met `manualStock = 0` (audit pricing §1.2), et le balayage doit couvrir `in-stock:fixed-price` quand `manualStock > 0` et miroir à 0.

Relâcher = `buildLiquidationReleaseData` + `reingestStoredStxProductForSupplierVariant` (même chemin que le balayage), puis convergence Shopify et push Galaxus (`scripts/release-stale-liquidation-locks.ts` montre la séquence). Aucun relâchement n'a été fait.

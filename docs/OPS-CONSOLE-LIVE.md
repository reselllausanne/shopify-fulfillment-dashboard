# Console ops « À traiter » sur données réelles (lot G2)

Suite de `docs/OPS-CONSOLE-SPEC.md` §0.10 (G1 = `BuyerLineVerdict`, PR #652). Ce lot branche la page
`/ops/a-traiter` du prototype (PR #648) sur la base, sans nouvelle logique d'achat.

## Ce que la page lit

`GET /api/ops/tasks` (staff connecté) → `lib/ops/opsTasks.ts` → une passe de `decideLine()`
(`lib/ops/lineTaskState.ts`, pur, testé) sur chaque unité ouverte :

| Canal | Unités examinées | Faits utilisés |
| --- | --- | --- |
| Shopify | lignes avec un verdict buyer (45 j), liens `OrderMatch` (achats annulés, sans suivi, en retard), commandes payées sans aucun lien ni verdict | dernier verdict par `lineKey`, verdict de rachat `…:rebuy:<id>`, statut / AWB / ETA StockX, étiquette Poste (`ShopifyFulfillmentRecord` = expédié) |
| Galaxus DD / entrepôt | chaque unité des lignes STX non expédiées (couverture DELR), 60 j | dernier verdict par `galaxus:<lineId>:<unit>`, `GalaxusStockxMatch` par unité, achats externes, stock possédé (`ownedStock`), lignes hors STX = servies ailleurs |

Pas d'appel Shopify ni StockX : la page se calcule en 3 à 4 s sur la base de prod (mesuré le
2026-12-07, 60 j d'historique). Rafraîchie toutes les 60 s et au focus de la fenêtre.

## Catalogue produit (spec §0.10 C) et seuils (§F)

| Dernier verdict / état | Tâche | Équipe | Seuil |
| --- | --- | --- | --- |
| `too_expensive`, achat live > vente | `underwater` | SAV, urgent | immédiat |
| `too_expensive`, encore en marge | `buyer_refused` | SAV (admin si perte > 10 % acceptée) | immédiat |
| `no_sellers` | `buyer_refused` puis `unbuyable` | SAV | 48 h |
| `not_stockx` | `unbuyable` | SAV | immédiat |
| `needs_review` (`no_slug`, `no_size`, `inflight_possible_buy`, `paid_no_number`, `max_attempts`…) | `buyer_refused` | SAV ; admin si achat possible non lié | immédiat ; `retry`/`parked` après 3 h |
| lien StockX annulé, rachat en attente / refusé / hors fenêtre | `buy_cancelled` | SAV | immédiat |
| `held` (hold manuel) | `held` | admin | immédiat |
| acheté sans AWB | `missing_tracking` | Logistique | 72 h, < 30 j |
| ETA dépassée (≤ 21 j) ou express promis > 5 j ouvrés | `delayed` | SAV | immédiat |
| aucun verdict, aucun lien | `to_buy` = **alerte système** (onglet « Système », admin) | admin | 2 h express, 24 h sinon ; regroupée par commande |

Expédié ⇒ clos, servi par le stock ou un autre fournisseur ⇒ clos, `bought` / `done` ⇒ clos.
Ordre de la file (§D) : Shopify express et rachats, Shopify standard, Galaxus DD, Galaxus entrepôt,
puis suivi / retard / attente ; dans chaque groupe urgent d'abord, puis le plus ancien.

## Actions branchées (§E)

`POST /api/ops/tasks/action` → `lib/ops/opsActions.ts` :

| Bouton | Fait | Rôle |
| --- | --- | --- |
| Relancer l'achat | `release <lineKey>` (ledger + état nuit Galaxus) + verdict `released/manual_release` | staff |
| Accepter un plafond | Shopify : `line-caps.json` (clé = n° de commande) ; Galaxus : `line-overrides.json` (`lineId`, `capChf`, `maxUnits` 1) ; puis `release` | staff ; **admin si perte > 10 %** |
| Mettre en attente | `hold <lineKey> "motif (qui)"` + verdict `held` | staff |
| Passer à la SAV | change l'équipe de la tâche (local, voir limites) | staff |
| Lier un achat manuel / Mail client | ouvre la page existante (accueil, assistant SAV) | staff |

Les fichiers `.data/stockx-buyer/*` sont partagés par le conteneur `web` et le worker buyer (même
volume) : une action faite depuis la console est vue au prochain passage du buyer.

## Limites connues (à lever au lot suivant)

- **État humain local** : assigner, reporter, résoudre à la main, passer à la SAV vivent dans le
  `localStorage` du navigateur (`ops.taskOverlay.v1`), pas en base. Une résolution manuelle revient
  après 7 jours si la ligne est toujours ouverte. Table `OpsTask` prévue (spec §5).
- **Shopify au niveau commande** pour « jamais tenté » et « expédié » : les lignes Shopify ne sont
  pas en base, seul le buyer les voit (cache). Dès qu'un verdict existe, la tâche est par ligne.
- Tant que la migration `BuyerLineVerdict` n'est pas appliquée (PR #652), la page affiche un
  avertissement et ne montre que les liens (annulés, suivi, retard) : aucune raison chiffrée.
- Commentaires du tiroir : locaux à la session.
- Pas encore : « jamais acheter » par ligne (liste par tokens), Decathlon.

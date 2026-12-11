# Mode à blanc de l'entrepôt

But : allumer le module entrepôt et la synchro du carnet de commandes en production, sur les vraies commandes,
pour avoir de vraies données, **sans que rien de réel ne parte depuis les écrans entrepôt** (Emballage,
Prélèvement) tant que `WAREHOUSE_SHIP_LIVE` n'est pas posé.

Les écrans `/scan` (expédition réelle d'aujourd'hui) ne sont **pas** touchés : ils appellent les mêmes routes, mais
sans le marqueur entrepôt, et les routes se comportent exactement comme avant.

## Comment ça bloque

Chaque appel d'expédition des écrans entrepôt (`app/warehouse/emballage/ship.ts`) porte un marqueur :
en-tête `x-resell-origin: warehouse` **et** champ JSON `origin: "warehouse"` (l'un des deux suffit à bloquer).

Tant que `WAREHOUSE_SHIP_LIVE` est absent, chaque route ci-dessous, si elle voit le marqueur, répond **avant tout
appel externe et toute écriture en base** (`lib/warehouseShipGate.ts`) :

```json
{ "ok": true, "shadow": true, "status": "SHADOW", "message": "Mode à blanc : rien n'a été expédié ni facturé.", "wouldDo": { … } }
```

| Route | Ce qui serait parti |
|---|---|
| `POST /api/fulfill-from-awb` | étiquette Swiss Post, fulfillment Shopify, e-mail client |
| `POST /api/scan-galaxus-direct-label` | étiquette Swiss Post, avis d'expédition Galaxus (DELR), impression |
| `POST /api/decathlon/orders/{id}/ship` | étiquette Swiss Post, expédition Mirakl, déduction de stock, push flux |
| `POST /api/decathlon/orders/{id}/documents/label` | impression de l'étiquette |
| `GET/POST /api/decathlon/orders/{id}/documents/packing-slip` | bon de livraison Mirakl |
| `POST /api/scan-awb/packing-session/finalize` | envoi Galaxus entrepôt : SSCC, bon de livraison, étiquette, DELR |

Non bloquée volontairement : `POST /api/scan-awb/packing-session` (choix du carton) ne fait que lire, elle reste
active pour que le carton se remplisse à blanc.

Chaque blocage est écrit dans les logs (`[warehouse-shadow] blocked …`) et dans la table `WarehouseOperation`
(`kind = 'SHADOW_SHIP'`, `status = 'SHADOW'`, `result` = ce qui aurait été fait) :

```sql
SELECT "createdAt", "result" FROM "WarehouseOperation" WHERE "kind" = 'SHADOW_SHIP' ORDER BY "createdAt" DESC LIMIT 50;
```

À l'écran : badge permanent « Mode à blanc » en tête d'Emballage et de Prélèvement ; un colis fermé à blanc garde
le bandeau « À blanc — rien n'est parti », reste ouvert sur le poste et n'est **pas** noté « étiqueté » dans le carnet
(aucun suivi sortant, rien vers les canaux ni le SAV). Pour le vider : « Retirer » les paires.

Autres verrous :

- Miroir stock entrepôt → Galaxus : `WAREHOUSE_GALAXUS_MIRROR=live` ne publie que si `WAREHOUSE_SHIP_LIVE=1`
  aussi ; sinon il tourne comme « shadow » (table écrite, rien publié, l'acheteur n'en tient pas compte).
- Commandes (`/warehouse/orders`) : « Relancer l'achat », « Accepter un prix », « Mettre en attente » réservés à
  l'admin (boutons cachés et route `/api/ops/tasks/action` en 403 pour un autre rôle depuis l'entrepôt).

## Réglages pour le mode à blanc

| Variable | Valeur | Défaut dans le code | Effet |
|---|---|---|---|
| `WAREHOUSE_MODULE_ENABLED` | `1` | off | écrans et routes `/api/warehouse/**` visibles |
| `WAREHOUSE_WRITES_ENABLED` | `1` | on (si module on) | gestes entrepôt acceptés (internes au module) |
| `WAREHOUSE_SALES_LINK_ENABLED` | `1` | off | tableau des ventes, réservation des paires |
| `ORDERBOOK_SYNC` | `1` (exactement) | off | le worker tient le carnet à jour (lecture Shopify seule) |
| `WAREHOUSE_SHIP_LIVE` | **absent** | off | mode à blanc |
| `WAREHOUSE_GALAXUS_MIRROR` | **absent** (ou `0`) | off | aucun miroir de stock |
| `ORDERBOOK_STOCKX_SYNC` | **absent** | off | pas de lecture du compte StockX |
| `ORDERBOOK_RESTOCK_NTFY` | absent | off | pas de notification de réassort |

Le tableau d'expédition relit aussi le carnet à la demande quand il a plus de 90 s (lecture seule).

## Passage en réel : `WAREHOUSE_SHIP_LIVE=1`

- Les routes ci-dessus ne bloquent plus : un colis fermé à l'Emballage crée la vraie étiquette Swiss Post (payante),
  le fulfillment Shopify avec e-mail client, le DELR Galaxus, l'expédition Mirakl.
- Le carnet note le colis « étiqueté » avec son suivi.
- Le badge « Mode à blanc » disparaît.
- `WAREHOUSE_GALAXUS_MIRROR=live` peut alors publier le stock entrepôt vers Galaxus.

Retour à blanc : retirer `WAREHOUSE_SHIP_LIVE` et redéployer/relancer.

## Migrations

Le déploiement **n'applique pas** les migrations par défaut : il faut lancer le workflow « Deploy VPS » avec
`migrate=true` (`scripts/vps-deploy-from-github.sh --migrate`). Tables nécessaires au mode à blanc, toutes présentes
dans `prisma/migrations` :

- `20261128040000_warehouse_lot1` et suivantes `warehouse_*` jusqu'à `20261207010000` (tables `Warehouse*`) ;
- `20261208010000_warehouse_sale_lines` (`WarehouseSaleLine`, pour `WAREHOUSE_SALES_LINK_ENABLED`) ;
- `20261209020000_orderbook_units` (`OrderBook*`, pour `ORDERBOOK_SYNC`) ;
- `20261210210000_packing_cartons` (session de colisage partagée entre postes) ;
- `20261210200000_warehouse_channel_stock` (seulement pour le miroir, inutile à blanc).

Aucune nouvelle migration dans ce changement (l'audit utilise `WarehouseOperation`, déjà dans `warehouse_lot1`).
Vérifier sur la base de prod avant d'allumer :

```sql
SELECT migration_name, finished_at FROM _prisma_migrations
WHERE migration_name ~ '(warehouse|orderbook|packing_cartons)' ORDER BY 1;
```

Si une ligne manque : déploiement avec `migrate=true` d'abord (voir `docs/warehouse/MIGRATION.md`).

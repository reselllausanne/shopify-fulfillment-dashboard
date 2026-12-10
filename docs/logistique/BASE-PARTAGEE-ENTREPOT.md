# Entrepôt : mettre le stock d'un Mac dans la base partagée

Marche à suivre du 10 décembre 2026. Script : `scripts/warehouse/load-to-shared-db.ts` (branche
`feat/warehouse-shared-db-loader`). Il copie `Warehouse*`, `OrderBook*`, `Sav*` et les partenaires cités, d'une base
locale vers la base partagée. Il n'ajoute que des lignes (jamais de modification ni de suppression), dans une seule
transaction, relit tout avant de valider, et n'écrit rien sans `--apply`.

## Avant de commencer

1. Les migrations de l'entrepôt, du carnet et du SAV sont passées sur la base partagée (sinon l'essai le dit).
2. **Le carnet de commandes de la base partagée doit être vide.** Dès que le worker de la branche `feat/une-seule-app`
   tourne sur le VPS, il le remplit en 2 minutes et le carnet du Mac ne peut plus entrer. Donc : charger **avant** ce
   déploiement, ou poser `ORDERBOOK_SYNC=0` sur le VPS d'ici là. À défaut : `--skip 'OrderBook*'` (le carnet du Mac
   est alors perdu : achats saisis à la main, états posés par scan).
3. Sur l'autre Mac, fermer l'application locale : plus personne ne scanne pendant le chargement.

## Sur l'autre Mac (base `warehouse_test`, la plus à jour)

```bash
cd ~/Projects/shopify-fulfillment-dashboard && git fetch origin
git worktree add ~/Projects/wt-load origin/feat/warehouse-shared-db-loader
ln -s ~/Projects/shopify-fulfillment-dashboard/node_modules ~/Projects/wt-load/node_modules
cd ~/Projects/wt-load && mkdir -p ~/resell-warehouse-backups
```

(Chemins de ce Mac-ci : à adapter si le dépôt est ailleurs.)

**1. Copie de sécurité datée.** `pg_dump` n'est pas livré avec le Postgres local (serveur seul). Avec Homebrew
(`brew install libpq`, version 17 ou plus) :

```bash
"$(brew --prefix libpq)/bin/pg_dump" "postgresql://warehouse:warehouse@127.0.0.1:54329/warehouse_test" -Fc \
  -f ~/resell-warehouse-backups/warehouse_test-$(date +%Y%m%d-%H%M).dump
```

Sinon, copie complète du serveur local (coupe la base une minute, rien à installer) :

```bash
B=~/resell-warehouse-backups/pg-$(date +%Y%m%d-%H%M)
scripts/warehouse/dev-db.sh clone 54399 "$B" && scripts/warehouse/dev-db.sh stop-clone "$B"
```

Dans les deux cas, garder aussi le journal des étiquettes : `cp -R ~/.cache/resell-warehouse-journal* ~/resell-warehouse-backups/`.

**2. Essai à blanc** (la cible est ouverte en lecture seule) :

```bash
export SOURCE_URL=postgresql://warehouse:warehouse@127.0.0.1:54329/warehouse_test
export TARGET_ENV_FILE="$HOME/Projects/shopify-fulfillment-dashboard/.env"   # son DIRECT_URL est lu, jamais affiché
npx tsx scripts/warehouse/load-to-shared-db.ts | tee ~/resell-warehouse-backups/essai-$(date +%Y%m%d-%H%M).txt
```

À lire : « Stock de la source » (759 paires attendues) ; « Partenaires » (MLO, NVR, TONY créés avec le même
identifiant, XNT réécrit vers celui de la base partagée) ; **aucune section BLOQUANT** ; « Total à insérer ».

**3. Chargement**, puis contrôle :

```bash
npx tsx scripts/warehouse/load-to-shared-db.ts --apply | tee ~/resell-warehouse-backups/chargement-$(date +%Y%m%d-%H%M).txt
npx tsx scripts/warehouse/load-to-shared-db.ts --quick     # doit finir par « Rien à insérer : la cible contient déjà tout »
```

Le chargement finit par « Chargé et validé » avec, par table, le nombre de lignes des deux côtés et une somme de
contrôle identique. Une seule différence annule tout.

**4. Ce Mac-ci (`warehouse_live`, 718 paires) : ne pas le charger par-dessus.** Seulement comparer, pour voir ce
qu'il a en propre : `SOURCE_URL=…/warehouse_live` et le même essai à blanc avec `--allow-nonempty`, sans `--apply`.

## Brancher l'application sur la base partagée

Il n'existe **aucune variable propre à l'entrepôt** : l'application lit `DATABASE_URL` (toutes les requêtes) et
`DIRECT_URL` (migrations, longues lectures), définies dans `prisma/schema.prisma` et `prisma.config.ts`. Aujourd'hui,
`scripts/warehouse/live-server.sh` et `dev-server.sh` les **écrasent** par la base locale (`WAREHOUSE_PG_DB`,
`WAREHOUSE_PG_PORT` via `dev-db.sh url`) et refusent toute base non locale.

| Où | Ce qui change |
|---|---|
| VPS | `DATABASE_URL` / `DIRECT_URL` : rien (c'est déjà la base partagée). Poser `WAREHOUSE_MODULE_ENABLED=true`, `WAREHOUSE_WRITES_ENABLED=true`, `WAREHOUSE_PARTNER_ALLOWLIST=…`, `WAREHOUSE_LABEL_JOURNAL_DIR=<dossier monté>`. Ne jamais y poser `LOCAL_STATION`, `LOCAL_OPEN_ACCESS_ROLE`, `WAREHOUSE_CHANNEL_MIRROR_URL`, `WAREHOUSE_MARKET_DATABASE_URL`. Retirer `ORDERBOOK_SYNC=0` après le chargement. |
| Les deux Macs | Ne plus lancer `live-server.sh` / `dev-server.sh` (base locale). L'app du Mac doit recevoir `DATABASE_URL` et `DIRECT_URL` du `.env` principal, plus `LOCAL_STATION=1` (l'imprimante d'étiquettes est une file CUPS **du serveur** : sans serveur sur le Mac, pas d'impression), `WAREHOUSE_MODULE_ENABLED=true`, `WAREHOUSE_WRITES_ENABLED=true`, `SCRAPER_RECOVER_ORPHANS_ON_STARTUP=0` (sinon le Mac reprend les relevés du VPS au démarrage). `WAREHOUSE_CHANNEL_MIRROR_URL` et `WAREHOUSE_MARKET_DATABASE_URL` : à retirer (même base). |
| Connexion | `LOCAL_OPEN_ACCESS_ROLE` est ignoré dès que la base n'est pas locale : mot de passe à nouveau demandé sur les Macs. |
| Postes | Un poste appairé le reste si le navigateur garde la même adresse (`hôte:port`) ; les postes de ce Mac-ci (non chargés) sont à ré-appairer. |

Pas fait : un lanceur « Mac sur la base partagée » (`live-server.sh` refuse une base distante). À décider avec lui :
`SHOPIFY_READ_ONLY=1` reste-t-il sur les Macs (aujourd'hui oui : aucune écriture boutique depuis un Mac).

## Lien avec le catalogue

Une paire n'est jamais reliée au catalogue par un identifiant. `WarehouseItem.supplierVariantId` est vide sur les 485
fiches de ce Mac et `kickdbVariantId` (210 fiches) n'est qu'une indication : ces lignes du catalogue sont purgées par
les flux. Le lien, c'est le **code-barres** (`WarehouseItem.gtin` et ses alias `GTIN`, présents sur toutes les fiches) :
offres du marché (`SupplierVariant.gtin`), tailles (`KickDBVariant.gtin`/`ean`), écarts avec la boutique
(`ShopifyVariantLocationStock.gtin`), lignes de commande servies par le stock (`OrderBookUnit.gtin`,
`WarehouseSaleLine.gtin`). Le script ne remplit donc aucun identifiant ; il imprime combien de fiches la base partagée
retrouve par code-barres, et lesquelles elle ne connaît pas.

## Ce que le script ne fait pas

- Il ne charge pas les copies des tables des canaux présentes sur le Mac (commandes Galaxus et Decathlon, achats
  StockX, expéditions). Il liste celles que la base partagée n'a pas ou a en plus ancien : à regarder une à une.
- Les identifiants de partenaire écrits **à l'intérieur** d'un JSON (journal des étiquettes, résultats d'opérations)
  ne sont pas réécrits : le journal est signé. Signalé dans « À savoir ».
- Une règle de carton de départ modifiée sur le Mac bloque ; `--keep-target-seeds` garde celle de la base partagée.
- Retour arrière : aucun `DELETE` possible sur les paires (triggers). Si le chargement est faux, restaurer la base
  partagée (point de restauration Supabase) ; d'où l'essai à blanc et la relecture avant validation.

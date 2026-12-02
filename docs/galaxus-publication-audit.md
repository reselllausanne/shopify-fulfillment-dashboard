# Galaxus publication audit (phase 1)

Question: « mes produits sont-ils VRAIMENT en ligne sur Galaxus? ». `Uploadé` = SFTP OK, rien de plus. Phase 1 = lire le retour du portail partenaire (export Excel « Assortment errors ») et le comparer à ce qu'on envoie.

Rien ici n'écrit vers un canal. Tables nouvelles seulement (`GalaxusPortalReport`, `GalaxusPortalError`), lecture seule sur tout le reste.

## Ce qui existe

| Pièce | Fichier |
|---|---|
| Tables + migration additive | `prisma/schema.prisma`, `prisma/migrations/20261202120000_galaxus_portal_report` |
| Parser xlsx en streaming (0 dépendance) | `galaxus/portalReport/xlsxStream.ts`, `parseAssortmentErrors.ts` |
| Taxonomie d'erreurs | `galaxus/portalReport/errorTaxonomy.ts` |
| Stats / delta | `galaxus/portalReport/reportStats.ts` |
| Envoyé vs rapporté | `galaxus/portalReport/sentCrossCheck.ts` |
| Détecteur GTIN « préfixe GS1 non-produit » (pur, **non branché au feed**) | `galaxus/portalReport/gs1Restricted.ts` |
| Import | `scripts/galaxus-portal-report-import.ts` |
| Téléchargeur portail (optionnel, fragile) | `scripts/galaxus-portal-download.ts` |
| Page + API (lecture seule, admin) | `app/galaxus/publication/page.tsx`, `app/api/galaxus/publication/route.ts` |

## Importer un rapport

1. Portail → export Excel « Assortment errors » (bouton Download). Le fichier tombe dans `~/Downloads/<AAAA.MM.JJ.HHMMSS>_AssortmentErrors.xlsx` (l'horodatage du nom est en **UTC**).
2. Base: **jamais la prod par accident.** Le script lit `GALAXUS_AUDIT_DATABASE_URL` (sinon `DATABASE_URL`), n'ouvre aucun `.env`, affiche la base utilisée et **refuse un hôte non local** sauf `--allow-remote`.

```bash
export GALAXUS_AUDIT_DATABASE_URL='postgresql://…@127.0.0.1:54329/galaxus_audit_dev?schema=public'
npx tsx scripts/galaxus-portal-report-import.ts                    # défaut: ~/Downloads/*_AssortmentErrors.xlsx
npx tsx scripts/galaxus-portal-report-import.ts ~/Downloads/2026.11.26.191437_AssortmentErrors.xlsx
npx tsx scripts/galaxus-portal-report-import.ts --only-latest --rows=all --keep=3
```

Options: `--rows=latest|all|none` (défaut: `all` pour 1 fichier, `latest` pour un dossier), `--only-latest`, `--keep=N` (rétention, défaut 3: les lignes des rapports plus vieux sont supprimées, le résumé reste), `--sent=auto|files|db|none`, `--sent-price=… --sent-stock=…`, `--json=out.json`.

Idempotent: `sha256` unique. Réimporter le même fichier = « already imported ».

Sortie: tableau fournisseur × code, top 20 titres, delta vs rapport précédent (nouveaux / résolus), cross-check envoyé vs rapporté, historique.

### Base locale jetable (celle de l'entrepôt)

```bash
# cluster: scripts/warehouse/dev-db.sh (worktree warehouse), port 54329, user/pass warehouse
# créer galaxus_audit_dev puis: schéma de base (db push) + migrations déjà appliquées marquées + migrate deploy
# (les migrations historiques ne se rejouent pas depuis zéro, même méthode que scripts/warehouse/setup-test-db.mjs)
```

### Taille

Un rapport complet ≈ 46 000 lignes ≈ **17 Mo** (3 index inclus). Avec `--keep=3`: ≈ 50 Mo de lignes + résumés (~220 ko pour 18 rapports). Les 18 rapports historiques (≈ 1,7 M lignes au total, jusqu'à 458 k lignes pour un seul) seraient ≈ 600 Mo en lignes: donc **non stockés** (`--rows=latest`), seulement leurs résumés + delta (calculés en mémoire pendant l'import, clés non persistées). Conséquence: le delta n'existe que si le rapport précédent a encore ses lignes ou est dans le même run. Importer chaque semaine, `--keep=3` suffit.

Pas de colonne description par ligne: seule la description différant de celle du titre est stockée, la description canonique est dans `summaryJson.titleDescriptions`.

## Taxonomie (`errorCode`)

Titres EN réels vus du 21 août au 26 novembre 2026, normalisés (DE/FR tolérés, repli sur la description puis le champ feed, sinon `OTHER`):

| errorCode | Titre portail | Lignes 26 nov |
|---|---|---|
| `SPEC_MISSING` | Property value missing | 29 294 |
| `IMAGE_MISSING` | Image is missing | 6 773 |
| `CATEGORY` | Product Type assignment is missing | 3 804 |
| `GTIN_INVALID` | GTIN not globally valid / contains only zeros / is wrong | 3 629 |
| `IMAGE_PLACEHOLDER` | The image is a logo or a placeholder | 1 084 |
| `BRAND` | Brand name is formally incorrect / Brand is missing | 729 |
| `PRICE_RANGE` | Purchase price is outside the valid range | 376 |
| `GTIN_MISSING` | GTIN is missing | 298 |
| `COMPLIANCE` | Product is (not) compliant… / missing compliance information / blocked… country-specific | 80 |
| `TITLE_LEN` | Maximum length of product name exceeded | 48 |
| `IMAGE_LOWRES` | Display resolution is too low after cropping | 43 |
| `IMAGE_DOWNLOAD` | Image download error | 9 |
| `PARTNER_CANCEL` | Partner-side product cancellation | 8 |
| `OTHER` | Blocked for sale, Minimum order quantity/value… | 2 |
| `OUT_OF_STOCK` (ajouté) | Out of stock at the partner | 0 (160 251 sur tout l'historique) |
| `TITLE_MISSING` (ajouté) | Product name is missing | 0 |

`OUT_OF_STOCK` et `TITLE_MISSING` ne figuraient pas dans la liste demandée: ajoutés car `OUT_OF_STOCK` pèse 117 k lignes le 8 oct.

## Chiffres (18 fichiers réels, importés dans une base locale)

Dernier rapport `2026.11.26.191437`: **46 177 lignes, 38 795 ProviderKeys en erreur** (38 267 GTIN), 2 fournisseurs:

| Fournisseur | Produits | Lignes | SPEC | IMAGE_MISSING | CATEGORY | GTIN_INVALID | PLACEHOLDER | BRAND | PRICE | GTIN_MISSING |
|---|---|---|---|---|---|---|---|---|---|---|
| STX | 35 020 | 41 705 | 28 002 | 6 327 | 3 525 | 1 986 | 1 084 | 346 | 239 | 52 |
| NER | 3 775 | 4 472 | 1 292 | 446 | 279 | 1 643 | . | 383 | 137 | 246 |

Évolution (lignes): `SPEC_MISSING` 13,9 k (22 août) → 54 k (8 oct) → 29 k; `CATEGORY` 395 k (22 août) → 3,8 k; `GTIN_INVALID` 37 k → 3,6 k; `OUT_OF_STOCK` 117 k (8 oct) → 0 depuis le 19 oct. Le plafond d'export de 150 k lignes **n'est pas confirmé par nos fichiers**: ceux du 22 août (458 k lignes, 37 Mo) et du 8 oct (317 k) ont bien été exportés.

### Envoyé vs rapporté (fichiers archivés du portail `Processed_On_2026.11.24`, 2 jours avant le rapport)

- Price feed 1 772 973 lignes, stock 1 803 066 lignes (stock > 0: 1 773 565 → le stock fournisseur est « virtuel », `stock > 0` **ne prouve rien** sur la mise en ligne).
- ProviderKeys rapportés: 38 795. **38 035 sont dans le price feed** (donc envoyés) dont **38 033 avec stock > 0**: ce sont les vrais bloqueurs. **760 ne sont plus dans nos feeds** (erreurs périmées).
- Envoyés avec stock > 0 et priced, **absents du rapport**: 1 734 336. Inconnu: soit en ligne, soit pas encore importés (3-5 jours ouvrés), soit jamais créés. Le rapport ne liste que les produits **hors ligne en erreur**. Absent ≠ en ligne.
- Stock > 0 **sans** ligne de prix (hors assortiment, Galaxus l'ignore): 1 194.

### GTIN restreints GS1 dans le price feed (même source)

11 407 clés ont un GTIN valide en mod-10 mais un préfixe GS1 non-produit; **3 579 sont déjà rapportées**, **7 828 pas encore**: risque d'erreurs à venir (ou acceptées par exception). Taux de rapport par préfixe: RCN 2xx (13 chiffres) 2 508/6 147, UPC-A 2/3/4/5 1 027/1 477, EAN-8 27/29, `000000…` 2/8, **`98x/99x` 15/3 746** (0 sur NER: règle à faible confiance, ne pas bloquer dessus sans preuve).

## Le mystère « 3 627 GTIN not globally valid alors que feedValidation les bloque »

**Cause: feedValidation ne bloque pas ces GTIN. Il ne contrôle que longueur (8/12/13/14) + clé de contrôle mod-10.** Les 3 627 lignes sont structurellement valides:

- Preuve données: sur les 3 627 clés `GTIN not globally valid` du 26 nov, **3 627 passent `isValidGtin`** (`galaxus/exports/feedValidation.ts:53`, copie identique dans `app/api/galaxus/export/check-all/route.ts:207`). Elles sont dans le price feed (3 571), le stock feed (3 577) et le master (3 511) archivés le 24 nov, donc envoyées sur les 3 flux.
- Ce qu'elles ont de commun: préfixe GS1 **non-produit**. EAN-13 en `2…` (2 519 au total: NER 1 634, STX 885; « restricted circulation », numéros internes magasin, ex. `NER_2000005397011`). NER aussi:, `NER_000000001007`/`NER_000002588728` (`000000…`, non alloué), `NER_444444440198` (UPC-A système 4 = usage magasin). STX: 1 027 UPC-A système 2/3/4/5 (`STX_500064981609`, `STX_401008031117`), EAN-13 `20x/21x/25x` (`STX_2000000318363`), EAN-8 `0…` (`STX_00000024`), GTIN-14 dont le GTIN-13 interne est `05…`/`99…`/`2…`. Ce sont des GTIN synthétiques de StockX/NER, pas des codes-barres produit.
- Chemins d'envoi (aucun ne filtre ce cas):
  1. `partnerSync` / `buildProviderKey` n'utilisent que `validateGtin` (`app/lib/normalize.ts:47`: longueur seulement) → la clé `NER_000000001007` est créée.
  2. `check-all` (master) → `isValidGtin` mod-10 → passe → rien dans `blockedProviderKeys` (`galaxus/ops/runFeedUpload.ts:495-497`, seule source d'omission GTIN).
  3. Pushes qty/prix (`shopify-post-sale`, `inventory-sync`, `stx-refresh`) et exports depuis snapshot **sautent `check-all`** (`galaxus/feedExecutor.ts:34-61`, « validated at rebuild time »): même sans ça, la règle manquerait.
- Pourquoi on croyait que c'était bloqué: `app/galaxus/page.tsx:737` affiche le message local « Gtin is invalid » (erreur de **clé de contrôle**) sous le libellé Galaxus « GTIN not globally valid ». Deux contrôles différents, même libellé.
- 89 de ces lignes n'ont **pas** de GTIN dans le rapport (colonne vide) mais une clé de 12 à 14 chiffres.

Correctif (hors PR, comportement du feed): brancher `gs1RestrictedReason()` (pur, testé, `galaxus/portalReport/gs1Restricted.ts`) dans `collectCriticalGtinProviderKeys` / sélection de candidats et dans `partnerSync`, avec validation du taux de faux positifs (voir ci-dessus, `98x/99x` exclu tant que non prouvé). **Suivi**, pas fait ici.

## Portail partenaire: ce qui a été relevé (lecture seule, onglets déjà ouverts, 2 déc. 2026)

- `…/en/ui/ProviderOfferIntegration/MyCatalogueFeeds/ShowMyFeedsOverview`: 4 sources, chacune avec lien **Details** `…/MyCatalogueFeeds/ShowMyFeedDetails?DataSourceGuid=<guid>`. Statut du jour: Stock `StockData_resell_lausanne.csv` 1 824 149 entrées; Pricing `PriceData_resell_lausanne_assortment.csv` **« Assortment defining »** 1 811 057 entrées; Master/Media `ProductData_resell_lausanne.csv` 2 184 430; Specification `SpecificationData_resell_lausanne.csv` 2 369 741. Le portail confirme que le price feed définit l'assortiment; le master (plus gros que le price feed) n'est qu'un enrichissement.
- `…/AssortmentOverview` (recherche **GET**): formulaire vers `/ui/ProviderOfferIntegration/AssortmentOverview/ShowAssortmentOverview` avec champs `ProviderProductKey` et `Gtin` (lus dans les DevTools); table: Partner Product Id, GTIN, Manufacturer Key, Product Name, Brand, Category, Price, Stock, Assortment Error; pagination (~95 000 pages). **Oui, on peut vérifier un GTIN ou une ProviderKey** (`?Gtin=…&ProviderProductKey=…`). Beaucoup de lignes en stock 0 sans nom/marque/catégorie = présentes dans l'assortiment mais non appariées à un produit.
- `ShowMyFeedDetails` (historique d'import, boutons Download) et l'**endpoint d'export Excel « Assortment errors »**: pas d'onglet ouvert pendant le relevé, **non vérifiés par moi**. L'endpoint `DownloadArchivedFile?dataSourceGuid=…&filePath=…&versionId=…&containerName=provider-files&timestampCet=…` vient de la description de l'utilisateur. Aucun lien d'export Excel trouvé: à relever dans l'onglet de la page « Assortment errors » (DevTools → Network au clic Download).

## Téléchargeur (optionnel): `scripts/galaxus-portal-download.ts`

GET uniquement, hôte figé `partner.galaxus.ch`, cookie lu dans l'env, jamais écrit ni loggué. **Non exécuté contre le portail dans cette PR** (parseurs testés sur HTML synthétique).

```bash
export GALAXUS_PORTAL_COOKIE='<valeur de l’en-tête Cookie>'   # session shell seulement
npx tsx scripts/galaxus-portal-download.ts feeds
npx tsx scripts/galaxus-portal-download.ts list --guid=<DataSourceGuid>
npx tsx scripts/galaxus-portal-download.ts get  --guid=<DataSourceGuid> --latest=1 --out=~/Downloads
npx tsx scripts/galaxus-portal-download.ts lookup --gtin=198480965312
```

Récupérer le cookie: Chrome connecté au portail → DevTools → Network → cliquer une requête vers `partner.galaxus.ch/ui/…` → Headers → *Request Headers* → copier la valeur complète de `Cookie`. Ne jamais la committer ni la coller dans un chat. Elle expire avec la session (quelques heures): le script s'arrête avec « cookie expired » sur une redirection login.

Verdict fragilité: moyen à fragile (session courte, balisage Razor non documenté, redirections SSO). **Upload manuel du Excel = chemin principal.** Le téléchargeur sert surtout aux fichiers archivés CSV (assortiment, stock, master) pour le cross-check.

## Export automatique « Assortment errors » (daily)

Flux capturé par l'utilisateur dans les DevTools (2 déc. 2026, tout en 200, même origine):

1. `POST /ui/providerofferintegration/_framework/stateless/v1/render/Dg.ProviderOfferIntegration.Website/Dg.ProviderOfferIntegration.Website.PartnerPortal.CatalogueItem.IssuesOverview.ReportDownload.DownloadButtonInteractive`: déclenche la génération après le clic, puis se répète (rendu/polling de l'état du bouton) jusqu'à ce que le fichier existe.
2. `GET /ui/ProviderOfferIntegration/IssuesOverview/DownloadDeferredReport?filePath=CatalogueItemIssues%2F<providerId>%2F<AAAA.MM.JJ.HHMMSS>_AssortmentErrors.xlsx`: le xlsx (nom en UTC; l'en-tête du fichier dit « Created: 26.11.2026 20:14 » heure de Zurich pour un fichier `…191437`, ce qui le confirme).
3. `POST /_internal/v1/ui-metrics/receive`: télémétrie, ignorée.

**Pagination: non.** L'export est un fichier complet, pas une page. Preuve: la feuille « Error summary » de nos fichiers donne exactement les comptes des lignes (26 nov: `Property value missing` 29 294 = 29 294 lignes) et les exports de 458 k et 317 k lignes existent. Une pagination éventuelle de l'écran n'affecte pas le xlsx.

### Ce qui est implémenté (`scripts/galaxus-portal-download.ts errors`)

Échelle de repli:

| Mode | Commande | Besoin |
|---|---|---|
| Fichier connu | `errors --file-path=CatalogueItemIssues/<id>/<nom>.xlsx` | cookie |
| Déjà listé par la page | `errors --use-listed` (fichier le plus récent lié dans la page, **pas** généré à neuf) | cookie + `--page-url` correct |
| Déclenchement complet | `errors --post-body-file=capture.json` : GET page → jetons → POST → re-POST toutes les 3 s jusqu'à un `filePath` frais (`--poll-seconds`, défaut 180) → GET `DownloadDeferredReport` → xlsx vérifié (magic zip) → `.data/galaxus-portal/` | cookie + capture |
| Diagnostic | `errors-discover [--debug-dir=…]` : jetons de la page (noms et longueurs seulement), extraits mentionnant `DownloadButtonInteractive`, fichiers listés | cookie |

Le `filePath` est cherché dans **toute** réponse (HTML, JSON échappé `\/`, URL-encodé), donc on n'a pas besoin de connaître le format exact de la réponse du framework « stateless render ».

**Ce qui n'a pas pu être déterminé sans session** (aucun `GALAXUS_PORTAL_COOKIE` dans l'environnement, aucun onglet Chrome touché): le format du corps du POST du framework (non public), la présence de jetons antiforgery dans le HTML de la page, l'URL exacte de la page qui héberge le bouton (défaut deviné: `/en/ui/ProviderOfferIntegration/IssuesOverview`, surcharge `--page-url=` ou `GALAXUS_PORTAL_ERRORS_PAGE`), et si la réponse du POST contient le `filePath`. Aucune de ces étapes n'a été exécutée contre le portail: les parseurs sont testés sur fixtures, le flux réseau est **non testé en réel**.

### Fichier de capture (une fois)

Dans Chrome connecté au portail, page « Assortment errors » (noter l'URL de la barre d'adresse → `--page-url`):

1. DevTools → Network, vider, **cliquer le bouton Download**.
2. Requête `…DownloadButtonInteractive` (la première POST) → onglet **Payload** → *view source* → copier le texte entier.
3. Onglet **Headers** → *Request Headers*: relever les **noms** des en-têtes hors habituels (`content-type`, tout en-tête `x-…` / antiforgery / `…token…`) et leurs valeurs **sauf cookie**. Ne jamais copier la valeur de `cookie`.
4. Si une valeur change à chaque chargement de page (jeton), la chercher dans l'onglet Elements (Cmd+F): si elle y figure en `<input type="hidden" name="X" value="…">` ou `<meta name="X" content="…">`, la remplacer dans le corps/les en-têtes par `{{hidden:X}}` ou `{{meta:X}}` (le script la relit sur la page fraîche).

`~/.galaxus-portal-trigger.json` (hors repo, contient des jetons de session):

```json
{
  "contentType": "application/json",
  "headers": { "x-example-header": "{{hidden:__RequestVerificationToken}}" },
  "body": "<le Payload copié tel quel>"
}
```

Un corps lié à un état de composant éphémère peut expirer: si le déclenchement échoue (« no report file path… »), relancer avec `--debug-dir=/tmp/gx` et regarder `trigger-1.txt` (réponse brute, jetons éventuels, jamais le cookie).

### Run quotidien (local)

```bash
export GALAXUS_PORTAL_COOKIE='<en-tête Cookie du navigateur>'          # expire, jamais committé
export GALAXUS_PORTAL_TRIGGER_FILE=~/.galaxus-portal-trigger.json
export GALAXUS_AUDIT_DATABASE_URL='postgresql://warehouse:warehouse@127.0.0.1:54329/galaxus_audit_dev?schema=public'
# optionnel (côté « envoyé »): GALAXUS_PORTAL_PRICE_GUID / GALAXUS_PORTAL_STOCK_GUID (voir `feeds`)
npm run galaxus:audit:daily
```

Enchaîne: téléchargement → import (`--rows=all --keep=3`, idempotent par sha256) → tableau fournisseur × erreur, delta, cross-check envoyé vs rapporté. Si le téléchargement échoue (code 2): `npm run galaxus:audit:daily -- --file-path=…`, `-- --use-listed`, ou déposer l'Excel à la main dans `.data/galaxus-portal/` puis `-- --import-only`. Autres options passées à l'importeur (`--json=…`, `--sent=none`). Cron macOS possible, mais le cookie expire: tant qu'il n'y a pas de session durable, le run reste manuel (une commande par jour).

## Limites

- Le rapport liste **uniquement** les produits en erreur/hors ligne. Absent du rapport ≠ en ligne. Pas de preuve positive de mise en ligne en phase 1.
- Le rapport est un instantané (« Last updated » parfois vieux de 25 h dans le fichier du 29 oct. 14:11).
- Plafond d'export: le fournisseur parle de 150 000 lignes d'erreur. On est à ~46 000: marge ~100 000. Si les erreurs triplent, on perd l'export direct: filtrer par fournisseur dans le portail ou demander l'export au contact Galaxus. Nos fichiers de 458 k et 317 k lignes montrent que le plafond n'a pas toujours existé: à confirmer.
- Le cross-check « envoyé » utilise des fichiers CSV archivés ou nos snapshots DB (`GalaxusFeed{Offer,Stock}Snapshot`, `SELECT` seulement). Sur une base locale vide, les snapshots sont vides (testé sur données synthétiques).
- La porte locale affichée par la page ne couvre que le GTIN. Catégorie, stock/MOQ, blocklists, gate STX: « à brancher ».

## Feuille de route

1. **1 semaine**: job d'import planifié (export manuel hebdo ou téléchargeur), alertes (rapport périmé > 8 j, hausse de lignes, gros delta « nouveaux »), re-push ciblé des corrections.
2. Livraison planifiée du rapport par Galaxus (à demander au contact), plus d'export à la main.
3. Preuve positive de mise en ligne: commandes ORDP reçues, page publique du produit, recherche `AssortmentOverview` par GTIN.
4. Pont avec le module entrepôt: un fournisseur par propriétaire; les paires scannées dans le stock des partenaires passent par envoyé → accepté → en ligne.
5. **Ne rien pousser plutôt que stock 0** (décision utilisateur, **pas implémenté ici**): pour les produits sans réassort prévu à court terme, omettre la clé du feed offre/stock au lieu d'envoyer `QuantityOnStock=0`. Aujourd'hui `isGalaxusStockZeroPushEnabled` / `shouldForceGalaxusStockZero` (`galaxus/exports/feedEligibility.ts`) poussent des 0. À étudier: effet sur l'import portail (`Out of stock at the partner`: 160 k lignes cumulées).
6. Brancher `gs1RestrictedReason` dans la porte feed (voir plus haut).

## Déploiement (AGENTS.md)

La PR touche du code et une migration: un merge sur `main` déclenche **Deploy VPS** et recrée tous les workers (tue le run feed en cours, drain jusqu'à ~25 min). Regrouper avec d'autres changements. Les migrations ne tournent pas sur un push: lancer le workflow avec `migrate=true` (ou `prisma migrate deploy`) avant d'utiliser `/galaxus/publication`; sans migration la nouvelle route répond 500, le reste de l'app n'est pas touché. Cette PR ne doit pas être mergée sans l'accord de l'utilisateur.

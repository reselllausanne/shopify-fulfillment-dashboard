# Architecture cible : une seule app

Statut : **proposition** (aucun code changé). Date : 2026-12-07. Branche : `docs/architecture-cible`.
Source des chiffres : `git`/`gh` en lecture seule le 2026-12-07. Ce qui n'a **pas** été vérifié est marqué **[à vérifier]**.

## 1. Constat

Il y a déjà un seul produit en production : ce repo (Next.js + 12 workers + `sav-agent` sur le VPS, déploiement auto sur `main`). Le désordre vient de ce qui l'entoure.

| Fait | Mesure |
|---|---|
| Branches distantes | 651, dont 478 non fusionnées par ancêtre |
| Dont squash-mergées (code déjà dans `main`) | 387 |
| Dont PR ouverte | 41 |
| Dont sans PR | 42 (travail possiblement unique, voir l'inventaire) |
| Dossiers de travail dans `~/Projects` | environ 86 (dossiers git), 21 Go |
| `schema.prisma` sur `main` | 3 630 lignes, 127 modèles |
| `scripts/` | 259 fichiers versionnés, dont des scripts jetables par commande (`reship-…`, `gen-credit-note-…`) |

Les trois pièces de ta vision existent, mais **aucune n'est livrée** :

| Pièce | Où elle est | État |
|---|---|---|
| **Entrepôt / consignation / logistique** | PR #585 `feat/warehouse-partners-lot1` : 46 530 lignes, 222 fichiers, 32 tables `Warehouse*`, portail `/partners`, 12 fichiers de migration | **Pas sur `main`.** 61 commits, 42 de retard sur `main`. Le lot 1 est « inerte pour les canaux » : rien appliqué en prod, matériel (imprimantes, scanettes) pas testé. |
| **SAV** | `/sav` (chat agent), `/returns` (portail client), `sav-agent/` | Le chat marche. **Il manque la page « créer un retour » liée à la paire** : la SAV crée le label à la main, sans lien avec la paire. C'est le plus gros point de friction relevé par Théo. |
| **Admin / console** | PR #648 (prototype sur données fictives), #651 (spec), #652 (verdicts buyer en base), #653 (« À traiter » sur données réelles) | Empilé, partiellement branché. La spec `docs/OPS-CONSOLE-SPEC.md` (branche `docs/ops-console-spec`) décrit déjà la cible. |

Le reste de la prod (Galaxus, Shopify, StockX buyer, pricing, workers) fonctionne et doit rester intact pendant la fusion.

## 2. Architecture cible

**Un seul repo, un seul déploiement, une seule base, trois espaces par rôle.**

```
                       Login Google (liste blanche + rôle + journal d'audit)
                                       │
        ┌──────────────────────────────┼──────────────────────────────┐
   /warehouse + /partners            /sav                           /admin
   Entrepôt, consignation,           Chat SAV, retours liés         Console de Théo : À traiter,
   réception, rangement, scan,       à la paire, remboursements     achats, canaux, santé,
   étiquettes, expéditions,          (playbook SAV)                 finance, règles
   portail partenaire
        └──────────────────────────────┼──────────────────────────────┘
                                       │
              Noyau métier unique (lib/)  : une seule fonction « état d'une ligne »
              (acheté, en transit, reçu, expédié, stock entrepôt, à traiter + raison)
                                       │
                          PostgreSQL (Prisma) — source de vérité
                                       │
        Workers (Docker, inchangés) : Galaxus feed/EDI, Shopify, StockX buyer, pricing, KickDB
```

Règles de conception, reprises des décisions déjà écrites par Théo (spec §0) :

1. **Une définition de « lié / acheté / expédié »**, utilisée par les trois espaces. Règle : **expédié ⇒ clos**.
2. **Pas d'app séparée.** Les espaces partagent session, base et noyau. La séparation se fait par route + rôle, pas par déploiement.
3. **L'entrepôt n'écrit vers aucun canal au départ.** Il lit et enregistre ; l'activation des écritures (stock Galaxus/Shopify depuis le miroir physique) est une phase à part, canal par canal.
4. **Les workers ne bougent pas** pendant la fusion. Chaque déploiement recrée tous les workers et tue le run de feed Galaxus en cours : on regroupe les merges.
5. **Hors périmètre produit** (voir §5) : sortir du repo ce qui n'est pas de l'ops resell.

## 3. Plan par phases

Chaque phase se termine par un état stable en prod. On ne démarre pas la suivante avant la fin de la précédente. **Aucun nouveau chantier tant que la phase 1 n'est pas faite.**

### Phase 0 : geler (aucun risque)

- Plus de nouvelle branche de fonctionnalité. Une seule file : correctifs urgents + ce plan.
- Chaque agent (Cursor/Claude) doit dire « sujet + branche » (déjà dans `AGENTS.md`).
- Mettre à l'abri le travail non poussé des dossiers sales (11 sur 86 ont des fichiers modifiés ; les plus gros : `sfd-warehouse-lot1` 52 fichiers, `cvr-live-edit` 290, `resell-lausanne.ch` 99). Ces deux derniers sont le thème Shopify, pas cette app.

### Phase 1 : vider la file des correctifs (prod)

Merger, dans cet ordre, **par lots** (un lot = un déploiement) :

1. **Lot A, buyer** : #654, #655, #659 (+ #652 si validé), #649.
2. **Lot B, Galaxus/ops** : #658, #660, #662, #657, #656, #663, #602, #608, #505, #575.
3. **Lot C, docs** (sans déploiement) : #651, #661, #625.

Théo a déjà la liste #649…#662 à merger (rapports REPRISE). Les #661 (audit des verrous `manualLock`) et la question du budget pckt (~14 k requêtes/jour observées contre 6 k prévues) restent des **décisions**, pas des merges automatiques.

### Phase 2 : entrepôt sur `main`

1. Rebaser `feat/warehouse-partners-lot1` sur `main` (42 commits de retard : conflits attendus dans `schema.prisma`, `lib/`, `app/scan`).
2. Revue ciblée **de la migration** (12 fichiers, 975 lignes de schéma) : `docs/warehouse/MIGRATION.md` a la liste de contrôle.
3. Merger avec les écrans **derrière un drapeau** (`WAREHOUSE_ENABLED`), migration appliquée sans activer les canaux.
4. Recette sur le matériel réel (Bixolon/QZ, scanettes) : c'est la partie jamais testée.
5. Reprise du stock déjà à Etoy (le « catch-up » est déjà décrit dans la branche `docs/warehouse-catchup-runbook` (sans PR) et la PR #649).

Point d'attention : `/warehouse` côté équipe et `/scan` existant se recouvrent. Décision à prendre : `/scan` devient une page de `/warehouse` (recommandé) ou reste séparé.

### Phase 3 : console admin + SAV

1. #648 → #653 : brancher « À traiter » sur la fonction d'état unique, retirer les données fictives (`app/ops/_lib/mock.ts`).
2. **Login Google** (remplace les mots de passe partagés), rôles `admin` / `sav` / `warehouse` / `partner`.
3. **Page SAV « Créer un retour »** : label créé par le même code que `/returns`, retour enregistré en base lié à la paire ; le scan à la réception reconnaît la paire.
4. Corriger **avant** l'UI les anomalies de données listées dans la spec §0.2.
5. Reprendre `feat/returns-customer-exchange` (22 commits, sans PR, dernier commit 2026-10-26) : c'est le portail d'échange client, à intégrer à `/returns` ou à abandonner explicitement.

### Phase 4 : nettoyer (après accord, par lots, reversible)

1. Supprimer les **387 branches squash-mergées** (le code est dans `main`). Un `git push origin --delete` par lot ; les SHA sont dans le journal Git du remote pendant la rétention GitHub.
2. Trier les **42 branches sans PR** (tableau dans l'inventaire) : reprendre, ou archiver en tag `archive/<nom>` puis supprimer.
3. Retirer les **~85 dossiers de travail** de `~/Projects` : `git worktree remove` après vérification qu'ils n'ont rien de non poussé.
4. Déplacer les scripts jetables (`reship-*`, `gen-credit-note-*`, `_tmp-*`) hors de `scripts/` (dossier `scripts/oneshot/` ignoré, ou supprimés).
5. Nettoyer la racine : `dev.db.backup.20260104_140246`, `override.crt`, `express-ship.html`, `normal-ship.html`, `Current`, `stockx-full-product-sample.json` **[à vérifier : usage]**.

## 4. Où va chaque PR ouverte

| Destination | PR |
|---|---|
| **Phase 1, correctifs prod** | #649, #654, #655, #656, #657, #658, #659, #660, #662, #663, #602, #608, #505, #575, #589, #556, #614, #411, #83 |
| **Phase 1, docs** | #651, #661, #625 |
| **Phase 2, entrepôt** | #585 (+ la branche de sauvegarde `wip/warehouse-lot1-snapshot-2026-12-04`, à supprimer une fois #585 rebasée) |
| **Phase 3, console / SAV** | #648, #652, #653, #644 (alerte colis bloqués) |
| **Decathlon** (pausé sans accord explicite, voir la mémoire) | #595 |
| **Hors périmètre, à sortir du repo** | #617, #584, #580, #578, #577, #564 (Jarvis, maquette BİLOO, veille prix) |
| **À fermer ou décider** | #546 (CI poll 5 s), #361, #155, #10, #9, #8, #3 (anciennes, **[à vérifier]** si encore pertinentes) |

## 5. À sortir du repo (pas de l'ops resell)

Contenu qui n'a rien à faire dans l'app produit. Proposition : un repo séparé `resell-labs` (ou archivage), **sans suppression d'historique** :

- `docs/jarvis/` et les PR Jarvis (veille prix, Instagram, YouTube).
- Maquette BİLOO, recherche commerces locaux, outils sites vitrine.
- `healthdata/`, `app/health` : santé personnelle, **[décision à prendre : garder dans l'admin ou sortir]**.
- `supplier-viability-poc/`, `matching-review-lab/`, `portable_product_upsert/` : POC **[à vérifier : encore utilisés]**.
- **Google Ads : hors périmètre (décision de Théo, 2026-12-07).** `adsanalytics/`, `bfcm/`, le tracking `sgtm-*` et les PR de tracking ne sont pas nécessaires. sGTM est arrêté sur le VPS et `COMPOSE_PROFILES=sgtm` est commenté dans `.env` (sauvegarde `.env.bak-20261207-sgtm`). **On garde** la saisie des dépenses pub (`app/api/ads-spend`, `AdsSpendManager`) : `metricsDaily`, `tvMonthTotals`, `/financial` et la TV s'en servent pour la marge.

Hors de ce repo déjà : le thème Shopify (`resell-lausanne.ch`) et l'app Shopify `allin-one-app` (cart transform). Ils restent séparés, car ils se déploient sur Shopify, pas sur le VPS.

## 6. Décisions à prendre par Théo

1. **Gel** : tu acceptes qu'aucune nouvelle fonctionnalité ne démarre avant la fin de la phase 1 ?
2. **`/scan` vs `/warehouse`** : fusion (recommandé) ou deux pages.
3. **Santé / Jarvis / POC** : sortir du repo (recommandé) ou garder.
4. **Suppression des 387 branches squash-mergées** : OK pour lancer (réversible tant que GitHub garde les objets).
5. **Activation des écritures de l'entrepôt vers les canaux** : à décider **canal par canal** après la recette matériel, pas dans la fusion.

## 7. Risques

- **#585 est grosse** (46 k lignes) et a 42 commits de retard : le rebase peut produire des conflits dans le schéma Prisma. Mitigation : rebase en une seule passe, tests, migration relue **avant** merge.
- **Chaque merge sur `main` redéploie tous les workers** et interrompt le feed Galaxus en cours. Mitigation : lots A/B/C, hors des fenêtres de feed.
- **Migrations Prisma en prod** : jamais appliquées sans relecture ; `workflow_dispatch` avec `migrate=true` explicite.
- **Dossiers sales** : supprimer un dossier de travail avant de l'avoir poussé perd du travail. Mitigation : vérification `git status` + `git log @{u}..` avant chaque suppression.

# Ops Console — spec de refonte du dashboard

Statut : **proposition** (aucun code). Branche : `docs/ops-console-spec`.
Auteur : audit du 2026-12-06. Les éléments marqués **[à valider]** dépendent de la journée réelle de Théo ou d'un usage non mesuré.

## 1. Objectif

Un employé arrive, se connecte, et fait ~99 % du travail opérationnel de Théo sans connaître le système, sans demander, sans passer par une URL tapée à la main.

Théo sort de l'opérationnel. Il ne reçoit plus que les décisions qui lui appartiennent (argent au-dessus d'un seuil, exceptions hors règles, pannes techniques).

Non-objectifs :
- Réécrire workers, feeds, buyer StockX, DB, scrapers. Ils marchent.
- Toucher au portail partenaires (`/partners/*`), au portail retours client (`/returns`) et à `/track/[token]`.
- Refaire la finance, le pricing et le catalogue. Ils restent côté admin.

## 2. Principes

1. **L'employé résout des exceptions, il ne vérifie pas.** Chaque « contrôle » (commande payée mais pas achetée, mail de suivi pas parti, feed en retard, colis sans AWB) devient un watchdog automatique. Un échec crée une tâche. S'il n'y a pas de tâche, il n'y a rien à faire.
2. **Organisé par tâche, pas par canal ni par outil.** Aujourd'hui : Galaxus / Decathlon / Partners / View DB. Cible : À traiter / Commandes / Achats / Logistique / Retours / Messages / Santé.
3. **Chaque problème a un propriétaire, un statut, une résolution.** Fini les mails digest sans état.
4. **Chaque tâche propose l'action.** Boutons qui appellent les API existantes, pas des instructions à retenir.
5. **Chaque tâche non résoluble s'escalade en un clic**, avec le contexte déjà joint.
6. **Le langage est celui de l'employé** (voir §9), pas celui des tables.
7. **Les règles métier sont visibles** dans l'UI (voir §10), pas dans `.cursor/rules`.
8. **Tout est atteignable par clic.** Aucune page n'existe sans entrée de navigation (ou sans lien depuis une page parente).
9. **Tout est tracé.** Comptes individuels, audit log, plafonds d'action.

## 3. État actuel (constaté dans le code)

Taille : 49 pages, 347 routes API, 127 modèles Prisma, 13 services Docker, 246 scripts.

Problèmes pour un employé :

| Constat | Détail |
| --- | --- |
| Home = outil de dev | `app/page.tsx` (1844 lignes) s'appelle « Supplier Pro GraphQL Playground » : token StockX, persisted query hash, cookie GOAT, test fetch Shopify. Nav en double de `AppNav`. |
| Nav par canal/outil | `AppNav.tsx` : 8 groupes, ~45 liens. `Health` (WHOOP, Garmin) mélangé au business. Badges « new » persistants. |
| Pages sans lien | `/sav`, `/admin/stockx-checkout`, `/admin/stockx-login`, `/admin/awb-backfill`, `/admin/ads-analytics`, `/matching-review-lab`, `/tv`, `/partners/galaxus-direct-delivery`, `/partners/galaxus-shipments`. |
| Auth minimale | 3 mots de passe partagés (`admin`, `logistics`, `sav`) dans `app/api/auth/login/route.ts`. Pas de compte individuel, pas d'audit. Le rôle `logistics` est limité par une liste de chemins dans `proxy.ts`. |
| Alertes sans état | `lib/stockxOpsAlerts.ts` envoie un digest à `STOCKX_ALERT_EMAIL`. `StockxOrderAlert` n'a que `sentAt` : ni responsable, ni statut, ni résolu. Push ntfy et récap 18 h via `sav-notify`. Tout arrive à Théo. |
| SAV = chat IA « Théo » | `app/sav/page.tsx` → `sav-agent` avec accès complet DB, Shopify, mails, écriture. Inadapté à un employé : pas de périmètre, pas d'audit. |
| Règles métier dispersées | `.cursor/rules/*.mdc`, `sav-agent/workspace/SAV.md`, `docs/jarvis/memory/decisions.md`. Illisibles depuis l'UI. |
| Cas particuliers en CLI | `scripts/reship-galaxus-dd-207075591.ts`, `scripts/gen-credit-note-205673067.ts`, `scripts/remint-galaxus-dd-label-201475265.ts`. Un dev doit les lancer. |
| Retours éparpillés | `/decathlon/returns` (staff), `/returns` (portail client public). Pas trouvé de vue staff unifiée Shopify + Galaxus + Decathlon **[à confirmer]**. |
| Jargon | `STX`, `AWB`, `OrderMatch`, `SSCC`, `GTIN`, `PHYSICAL_STOCK`, lanes Express/Standard. |

Atouts à réutiliser :
- `PrecheckResult` stocke déjà pourquoi le buyer refuse (`oos_no_ask`, `too_expensive`, `stale_data`, `no_variant_match`, avec `reason`, marge).
- `StockxOrderAlert` a déjà les types `CANCELLED`, `REFUNDED`, `DELAYED`, `NOT_PURCHASED`, `UNLINKED`, `MISSING_AWB`.
- `OrderRoutingIssue`, `InventoryReconcileDrift`, `WarehouseScanMiss`, `SupplierStockReviewItem`, `MarketplaceReturn`, `DecathlonReturn`, `GalaxusFeedRun`, `GalaxusEdiFile` existent.
- `/api/orders/unmatched`, `/api/notifications/*`, `/api/galaxus/ops/status` existent.
- `/scan` (4187 lignes) est l'outil logistique réel. Il reste, simplifié.

## 4. Rôles et accès

| Rôle | Qui | Accès |
| --- | --- | --- |
| `owner` | Théo | Tout. Approbations. Pricing, finance, catalogue, secrets. |
| `ops` | Employé | À traiter, Commandes, Achats, Logistique, Retours, Messages, Santé (lecture), Règles (lecture). Pas de finance, pricing, catalogue, scraper, ads, secrets. |
| `logistics` | Entrepôt | Logistique seule (scan, restock, retours physiques). |
| `sav` | SAV | Messages, Commandes (lecture + actions limitées). |

Règles :
- **Comptes individuels** (email + mot de passe ou magic link), remplacent les 3 mots de passe partagés. Les anciens restent derrière un flag pendant la migration puis sont supprimés.
- `proxy.ts` applique les rôles par préfixe de route, pas par liste d'exceptions.
- **Audit log** : toute action qui écrit (remboursement, rachat, annulation, mail, étiquette, lien d'achat) est enregistrée avec acteur, cible, payload, horodatage.
- **Plafonds** (valeurs initiales **[à valider]**) : remboursement ≤ 100 CHF par `ops`, au-delà validation `owner`. Rachat avec perte > 10 % (règle D-002) = validation `owner`. Liste never-buy non contournable. Aucune action de masse pour `ops`.
- **Le secret n'apparaît jamais dans l'UI.** Pas de champ token ni cookie. La connexion StockX est gérée par l'agent (voir `.cursor/rules/stockx-self-login.mdc`). En cas de rouge, la tâche part vers `owner` (escalade), jamais « logge-toi » à l'employé.

## 5. Modèle de données (proposition)

```prisma
model OpsUser {
  id           String   @id @default(cuid())
  email        String   @unique
  name         String
  role         String   // owner | ops | logistics | sav
  passwordHash String?
  active       Boolean  @default(true)
  createdAt    DateTime @default(now())
  lastLoginAt  DateTime?
}

model OpsTask {
  id             String    @id @default(cuid())
  type           String    // voir §6
  channel        String    // shopify | galaxus | decathlon | system
  refKey         String    // clé de dédoublonnage (match id, order id, feed run id, ...)
  orderRef       String?   // numéro humain affiché
  title          String
  detail         String?
  severity       String    @default("normal") // urgent | normal | low
  status         String    @default("open")   // open | in_progress | snoozed | resolved | wontfix
  ownerRole      String    @default("ops")    // ops | owner (escaladé)
  assigneeId     String?
  dueAt          DateTime?
  snoozedUntil   DateTime?
  sourceTable    String?   // StockxOrderAlert | PrecheckResult | OrderRoutingIssue | ...
  sourceId       String?
  resolution     String?   // code : BOUGHT | CANCELLED_REFUNDED | MARKED_UNBUYABLE | NOT_AN_ISSUE | ...
  resolutionNote String?
  autoResolved   Boolean   @default(false)
  createdAt      DateTime  @default(now())
  updatedAt      DateTime  @updatedAt
  resolvedAt     DateTime?
  resolvedById   String?

  events OpsTaskEvent[]

  @@unique([type, refKey])
  @@index([status, ownerRole, severity])
  @@index([orderRef])
}

model OpsTaskEvent {
  id        String   @id @default(cuid())
  taskId    String
  actorId   String?   // null = watchdog
  kind      String    // created | comment | assigned | action | escalated | snoozed | resolved | reopened | auto_resolved
  payload   Json?
  at        DateTime @default(now())
  task      OpsTask  @relation(fields: [taskId], references: [id], onDelete: Cascade)
}

model AuditLog {
  id         String   @id @default(cuid())
  actorId    String?
  action     String   // refund | rebuy | cancel | send_mail | create_label | link_buy | ...
  targetType String   // order | order_line | return | task | ...
  targetId   String
  payload    Json?
  at         DateTime @default(now())

  @@index([targetType, targetId])
  @@index([actorId, at])
}
```

Les tables existantes ne sont pas modifiées. `OpsTask` est une couche par-dessus : un watchdog lit les sources, crée la tâche, et **la résout automatiquement quand la condition disparaît** (ex. achat lié entre-temps). Une tâche ne se ferme donc jamais à la main si la donnée a déjà changé.

## 6. Catalogue des tâches

Chaque type : **source** (existe déjà) → **déclencheur** → **action de l'employé** → **escalade**. Les seuils de délai sont des propositions **[à valider]**.

### Achats et commandes

| Type | Source | Déclencheur | Actions |
| --- | --- | --- | --- |
| `PAID_NOT_BOUGHT` | `ShopifyOrder` + `OrderMatch`/`StxPurchaseUnit`, `StockxOrderAlert NOT_PURCHASED` | Ligne payée sans achat lié ni stock entrepôt après N h | Relancer l'achat, lier un achat manuel, marquer inachetable → annuler + rembourser |
| `BUYER_REFUSED` | `PrecheckResult` (status ≠ `buyable`) | Le buyer refuse : introuvable, trop cher, données périmées, variante inconnue | Attendre, accepter la perte (validation `owner` si > 10 %), annuler + rembourser, proposer alternative |
| `BUY_CANCELLED` / `BUY_REFUNDED` | `StockxOrderAlert` | Achat annulé ou remboursé côté fournisseur | Racheter si achetable (règle perte), sinon annuler + rembourser, prévenir le client |
| `BUY_DELAYED` | `StockxOrderAlert DELAYED`, ETA | ETA dépassée ou promesse > 5 jours ouvrés | Prévenir le client, proposer annulation si échéance client |
| `MISSING_AWB` | `StockxOrderAlert` | > 48 h sans AWB | Vérifier statut, relancer sync, escalader |
| `UNLINKED_BUY` | `StockxOrderAlert UNLINKED`, `/api/orders/unmatched` | Achat sans commande ou commande sans achat | Lier à la bonne ligne ou marquer stock |
| `GALAXUS_ROUTING` | `OrderRoutingIssue` | Statut ouvert | Choisir la route, corriger le mapping, escalader |
| `DECATHLON_ORDER` | poll Mirakl (`/api/decathlon/orders/poll`) | Échec poll ou commande bloquée | Relancer, escalader |

### Logistique

| Type | Source | Déclencheur | Actions |
| --- | --- | --- | --- |
| `LABEL_FAILED` | `lib/swissPost*`, direct delivery | Étiquette non générée | Corriger adresse, regénérer, escalader |
| `SCAN_MISS` | `WarehouseScanMiss` | Scan sans correspondance | Identifier la paire, lier, mettre en stock |
| `STOCK_DRIFT` | `InventoryReconcileDrift` | Écart stock physique / Shopify | Compter, corriger |

### Retours

| Type | Source | Déclencheur | Actions |
| --- | --- | --- | --- |
| `RETURN_TO_PROCESS` | `MarketplaceReturn`, `DecathlonReturn`, portail Shopify | Retour demandé, reçu, ou remboursement manquant | Accepter, réceptionner, remettre en stock, rembourser |

### Messages

| Type | Source | Déclencheur | Actions |
| --- | --- | --- | --- |
| `MAIL_UNANSWERED` | boîte mail (IMAP déjà utilisé pour OTP) | Client sans réponse > 24 h | Valider/éditer le brouillon IA, envoyer |
| `CUSTOMER_MAIL_FAILED` | état des milestones (`lastMilestoneKey`) | Mail de suivi attendu non parti | Renvoyer |
| `GALAXUS_SAV` | **[source à définir]** | Ticket Galaxus ouvert | Répondre depuis la page commande |

### Système

| Type | Source | Déclencheur | Actions |
| --- | --- | --- | --- |
| `FEED_LATE` | `GalaxusFeedRun`, `GalaxusEdiFile` | Feed non exécuté ou en échec à l'heure attendue | Relancer si bouton autorisé, sinon escalader |
| `WORKER_DOWN` | santé des workers/crons | Dernier passage trop vieux | Escalader (`owner`) |
| `STOCKX_SESSION` | session StockX (Shopify/Galaxus) | Session invalide | Escalader (`owner`/agent). Jamais « logge-toi ». |
| `SUPPLIER_STOCK_REVIEW` | `SupplierStockReviewItem` | Élément à revoir | Valider / rejeter |

## 7. Carte des pages (cible)

Nav principale, 7 entrées. Plus de dropdown à 45 liens.

1. **À traiter** (home de `ops`) : file `OpsTask`
2. **Commandes**
3. **Achats**
4. **Logistique**
5. **Retours**
6. **Messages**
7. **Santé**

Pied de nav : **Règles**, **Mon compte**, **Admin** (visible `owner` seulement).

Recherche globale en haut de chaque page : numéro de commande, email client, n° de suivi, n° d'achat fournisseur, EAN/GTIN, produit. C'est la fonction n°1 d'un employé qui reçoit un mail client.

### 7.1 À traiter

- Liste filtrable : urgent / normal, canal, type, mes tâches, toutes.
- Ligne : type, commande, produit, âge, cause en une phrase, action suggérée, bouton.
- Actions en place : ouvrir la commande, lancer l'action, commenter, assigner, snooze (avec date), résoudre (code + note), **escalader** (crée tâche `owner` + push ntfy).
- Compteurs : ouvertes, hors SLA, résolues aujourd'hui.
- Vue « Fin de journée » : tâches restantes + note de passation.

### 7.2 Commande 360

Une page par commande, quel que soit le canal.

- En-tête : numéro, canal, client, montant, statuts.
- **Timeline** : payée → acheté → AWB reçu → arrivé en Suisse → réceptionné → étiquette → expédié → mail de suivi → livré. Chaque étape : date, source, anomalie surlignée.
- Lignes de commande avec achat lié (statut, ETA, AWB, coût, marge).
- Actions : racheter, lier un achat, annuler + rembourser, renvoyer, regénérer l'étiquette, envoyer un mail, ouvrir un retour.
- Historique : tâches liées, audit log, mails.
- Remplace la navigation actuelle entre `/`, `/galaxus`, `/decathlon/orders`, `/scan`.

### 7.3 Achats

- Vue des achats du jour/nuit : acheté, refusé, en échec, en attente (file nuit incluse).
- Pour chaque refus : raison en français, marge, action.
- Panneau « Règles d'achat » (perte max, liste never-buy, plafond Galaxus).
- Remplace le playground de `/` pour la partie matching et achats manuels (`ManualEntryModal`, `OrderMatchingSection`).

### 7.4 Logistique

- Entrée vers `/scan` (réception, expédition), `/scan/direct-delivery`, `/restock`.
- Simplifier `/scan` : l'écran réel de l'entrepôt reste, le jargon et les panneaux de debug en sortent.
- Étiquettes en échec, scans sans correspondance, écarts de stock.

### 7.5 Retours

- Une liste unique : Shopify (portail `/returns`), Decathlon, Galaxus.
- États : demandé → en route → reçu → contrôlé → remboursé / remis en stock.
- Réception physique côté `logistics`, décision et remboursement côté `ops`.
- Remplace le détour par `/decathlon/returns` puis Shopify.

### 7.6 Messages

- Boîte unique des mails clients + Galaxus. Non répondus > 24 h en tête.
- Contexte commande à côté du mail (timeline, statut réel d'après Shopify, pas le miroir DB).
- Brouillon IA à valider ou éditer, jamais envoyé seul pour les cas à risque.
- Règle dure : **jamais de mention de StockX/GOAT/fournisseur dans un message client ou Galaxus** (voir `SAV.md`). Vérification automatique avant envoi.
- Remplace `/sav` (chat). L'agent IA devient un moteur de brouillon avec périmètre limité, pas un chat avec accès total.

### 7.7 Santé

- Tableau vert / orange / rouge : feeds Galaxus (heure attendue vs réelle), EDI, poll Decathlon, sync StockX (AWB, statuts), session StockX Shopify et Galaxus, API Shopify, workers, crons, stock/prix.
- Chaque ligne : dernier passage, prochain passage, ce que ça casse si rouge, **quoi faire** (runbook) ou **Escalader**.
- Alimente `OpsTask` (`FEED_LATE`, `WORKER_DOWN`, `STOCKX_SESSION`).

### 7.8 Règles

- Page lecture seule, générée depuis `docs/jarvis/memory/decisions.md` (entrées `status: active`).
- Ajouter un format affichable : titre FR, explication, exemple. Les règles ID `D-xxx` restent la source.
- Inclut : perte max 10 %, plafond Galaxus 400, achats uniquement StockX, jamais de double achat, never-buy (`HM9965-010`), jamais nommer StockX au client.

### 7.9 Admin (owner)

Réorganisé en sections, pas supprimé :
- **Finance** : `/dashboard`, `/financial`, `/finance/admin`, `/cash-flow`, `/expenses`
- **Catalogue & prix** : `/galaxus/pricing`, `/galaxus/management`, `/scraper`, `/supplier-stock`, `/galaxus/db`
- **Marketing** : `/admin/ads-analytics`
- **Outils techniques** : `/admin/awb-backfill`, `/admin/stockx-checkout`, `/admin/stockx-login`, `/matching-review-lab`
- **Partenaires** : `/partners/*` (portail externe, inchangé)

## 8. Mapping ancien → nouveau (proposition, **[à confirmer]** page par page)

| Page actuelle | Décision |
| --- | --- |
| `/` (playground) | **Scinder.** Matching et achats manuels → Achats. Reste → `Admin > Outils techniques`. Remplacée par À traiter. |
| `/dashboard`, `/financial`, `/finance/admin`, `/cash-flow`, `/expenses` | Admin > Finance |
| `/galaxus` (orders) | Fusion dans Commandes (filtre canal) |
| `/galaxus/direct-delivery`, `/galaxus/warehouse-shipments`, `/galaxus/warehouse` | Logistique / Commande 360 |
| `/galaxus/invoices` | Commande 360 + Admin |
| `/galaxus/routing-issues` | Source de tâches `GALAXUS_ROUTING` |
| `/galaxus/dashboard`, `/galaxus/management` | Santé + Admin **[à lire]** |
| `/galaxus/pricing`, `/galaxus/db` | Admin > Catalogue & prix |
| `/decathlon`, `/decathlon/orders` | Commandes (filtre canal) |
| `/decathlon/returns` | Retours |
| `/scan`, `/scan/direct-delivery`, `/scan/stats`, `/restock` | Logistique |
| `/sav` | Messages |
| `/returns` (public), `/track/[token]`, `/partners/*`, `/login` | Inchangés |
| `/scraper`, `/supplier-stock` | Admin > Catalogue & prix |
| `/health/*` (5 pages) | **Hors dashboard business** (WHOOP/Garmin perso) |
| `/admin/*`, `/matching-review-lab` | Admin > Outils techniques |
| `/tv` | **[à décider]** garder ou couper |

Candidats à couper après mesure d'usage (§12) : `/galaxus/db`, `/matching-review-lab`, `/scraper`, `/supplier-stock`, `/tv`, GOAT (cookie/CSRF en home, `app/api/goat`), `DebugPanel`.

## 9. Vocabulaire (UI employé)

| Technique | Affiché |
| --- | --- |
| `OrderMatch` | Achat lié |
| `AWB` | N° de suivi |
| `STX` / StockX | Achat fournisseur (interne : StockX permis) |
| `PHYSICAL_STOCK` | Stock entrepôt |
| `GTIN` | EAN |
| `SSCC` | Étiquette colis Galaxus |
| lane Express/Standard | Livraison express / standard |
| `NOT_PURCHASED`, `UNLINKED`, `MISSING_AWB` | Pas acheté, Achat non lié, Suivi manquant |
| `oos_no_ask`, `too_expensive`, `stale_data`, `no_variant_match` | Plus en stock, Trop cher, Données périmées, Taille introuvable |

Les écrans qui produisent du texte client n'affichent et n'envoient jamais StockX/GOAT/fournisseur.

## 10. Règles métier à exposer

Source : `docs/jarvis/memory/decisions.md` (actives au 2026-12-06).

- Perte max d'achat : 10 % pour tous, plafond Galaxus 400 (D-002).
- Achats uniquement sur StockX, jamais de double achat (D-003).
- Never-buy : Nike Varsity Elite Backpack `HM9965-010` (stock entrepôt). Source code : `NEVER_BUY_STOCKX`.
- Un seul Chrome StockX, sur le VPS (D-004) : pas visible employé, concerne l'agent.
- Jamais de mention StockX/GOAT/fournisseur côté client ou Galaxus (`SAV.md`).
- Annulation / remboursement / expédition : vérité = `sav-shopify-order` (Shopify), jamais le miroir DB (`SAV.md`).
- Paire `PHYSICAL_STOCK` non expédiée = annulation possible (`SAV.md`).
- Client avec échéance et article en retard : proposer annulation + remboursement (`SAV.md`).

Les règles de pricing et de feed (D-005 à D-010 etc.) restent `owner` seulement.

## 11. Plan de livraison

Chaque lot = une PR sur sa branche. Les lots qui touchent `app/`, `lib/`, `prisma/` déclenchent **Deploy VPS** (recrée tous les workers, tue le run feed en cours). **Regrouper les merges** et éviter les fenêtres de feed (voir `AGENTS.md`).

| Lot | Contenu | Prérequis |
| --- | --- | --- |
| **0** | Cette spec. Logging d'usage par route (§12). | — |
| **1 — Socle** | `OpsUser`, login individuel, rôles par préfixe dans `proxy.ts`, `AuditLog`, layout `(ops)` + nouvelle nav, `/` redirige vers À traiter pour `ops`. Anciens mots de passe derrière flag. | Valider rôles et plafonds |
| **2 — Tâches** | `OpsTask`/`OpsTaskEvent`, watchdogs (dans `opsBackgroundWorker` ou worker dédié), 5 premiers producteurs : `PAID_NOT_BOUGHT`, `BUYER_REFUSED`, `BUY_CANCELLED/REFUNDED`, `BUY_DELAYED`, `MISSING_AWB`. Page À traiter. Escalade + ntfy. | Lot 1 |
| **3 — Commande 360** | Page commande unifiée, recherche globale, actions de base. | Lot 2 |
| **4 — Achats** | Vue Achats, raisons FR, panneau règles. Extraction depuis `/`. | Lot 2 |
| **5 — Retours** | Liste unique multi-canal. | Lot 3 |
| **6 — Messages** | Boîte unifiée, brouillons IA bornés, garde-fou StockX. Remplace `/sav`. | Lot 3 |
| **7 — Santé** | Tableau + runbooks, tâches système. | Lot 2 |
| **8 — Nettoyage** | Couper selon l'usage, sortir `Health`, renommer le jargon, retirer le legacy. | Lots 1–7 + mesure |

Chaque lot est livré derrière un flag par rôle pour que l'actuel dashboard reste utilisable en parallèle.

## 12. Mesure d'usage (lot 0)

Objectif : décider quoi couper avec des données, pas au feeling.

- Logger chaque hit de route authentifiée (chemin, rôle, date) : table légère ou log structuré, sans corps de requête, sans secret.
- Fenêtre : 2 semaines minimum.
- Sortie : liste des pages à 0 hit, pages à < N hits, et API sans appelant.

## 13. Critères de succès

- Un nouvel employé traite sa première tâche sans formation orale (runbook + règles dans l'UI).
- Théo reçoit ≤ 1 sollicitation opérationnelle par jour (hors décisions de seuil).
- 0 problème « perdu » : toute alerte a un état et un propriétaire.
- Temps médian de résolution par type et % de tâches hors SLA visibles dans À traiter.
- 0 page accessible uniquement par URL.

## 14. Risques

- **Droits trop larges** : un employé avec accès admin peut rembourser ou racheter sans limite. Plafonds + audit (lot 1) avant l'arrivée de la personne.
- **Tâches en doublon ou obsolètes** : sans auto-résolution, la file devient du bruit. Les watchdogs doivent refermer quand la condition disparaît.
- **Dette de jargon** : renommer l'UI sans toucher aux noms de colonnes (§9).
- **Deploy** : chaque merge recrée les workers. Lots regroupés.
- **Miroir DB périmé** : annulations/remboursements Shopify absents de `ShopifyOrder` (`SAV.md`). Toute décision d'annulation/remboursement doit lire Shopify en direct.
- **Données de tâche sensibles** : ne jamais stocker secrets ni cookies dans `payload`.

## 15. Questions ouvertes **[à remplir avec la journée réelle de Théo]**

1. Ordre et horaires des contrôles quotidiens aujourd'hui (matin, midi, soir, nuit) ?
2. Comment vérifies-tu aujourd'hui qu'une commande est bien achetée ? Quels écrans ?
3. Quelles anomalies reviennent le plus ? Rang par fréquence.
4. Quels cas te réveillent ou t'interrompent à coup sûr ?
5. Vérification des feeds : à quelle heure, comment, quel seuil de « en retard » ?
6. Où vivent les tickets SAV Galaxus (mail, portail) ? Qui répond aujourd'hui ?
7. Retours Shopify : où est le flux staff actuel ? Qui rembourse ?
8. Plafonds de remboursement et de rachat acceptables pour un employé ?
9. Qui d'autre aura un compte (SAV actuelle, entrepôt) ?
10. Quelles pages utilises-tu vraiment ? Lesquelles n'ont jamais servi depuis la mise à l'échelle ?
11. Langue de l'UI employé : FR seul ?
12. Garde-t-on le chat SAV IA pour toi seul ?

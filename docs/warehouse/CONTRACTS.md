# Module Entrepôt et Partenaires — contrats du lot 1

Contrat gelé pour le pilote (un partenaire, un site suisse, un site de test étranger, deux postes).
Toute modification passe par le coordinateur et met à jour ce fichier dans le même commit.

## 1. Frontières

| Zone | Chemin | Règle |
|---|---|---|
| Domaine | `lib/warehouse/*.ts` | Aucune importation de connecteur (Shopify, Galaxus, Decathlon, StockX, transporteur, EDI, e-mail). Test : `lib/warehouse/__tests__/isolation.test.ts`. |
| API interne | `app/api/warehouse/[...path]/route.ts` → `lib/warehouse/api/staff.ts` | Une ligne par route. Cookie staff vérifié par `proxy.ts` puis par le handler. |
| API partenaire | `app/api/partners/warehouse/[...path]/route.ts` → `lib/warehouse/api/partner.ts` | L'identifiant partenaire vient uniquement de la session signée. |
| Écrans internes | `app/warehouse/**` | Navigation « Entrepôt ». |
| Écrans partenaire | `app/partners/**` | Français, sans vocabulaire d'entrepôt. |
| Schéma | `prisma/schema.prisma` (modèles `Warehouse*`) + `prisma/migrations/20261128040000_warehouse_lot1` | Additif uniquement. Un seul auteur de migrations. |

Le module n'écrit dans aucune table existante (lecture seule de `Partner`, `KickDBVariant`,
`KickDBProduct`, `SupplierVariant`). Aucune publication sur un canal, aucune facture, aucun suivi.

## 2. Indicateurs de configuration

| Variable | Défaut | Effet |
|---|---|---|
| `WAREHOUSE_MODULE_ENABLED` | `false` | `false` : toutes les routes répondent 404 `MODULE_DISABLED`, la navigation est masquée. |
| `WAREHOUSE_WRITES_ENABLED` | `true` | `false` : lecture seule (`WRITES_DISABLED`, 503). Les données restent consultables. |
| `WAREHOUSE_PARTNER_ALLOWLIST` | vide = aucun | Clés partenaires autorisées à voir leur stock en dépôt, séparées par des virgules. `*` = tous. Un partenaire hors liste reçoit 404 `MODULE_DISABLED` et garde son portail actuel. |
| `WAREHOUSE_PILOT_SITES` | vide = tous | Codes des sites où du stock peut entrer. Hors liste : ouverture de lot et création de paire refusées (403 `SITE_NOT_IN_PILOT`) ; la consultation et la configuration restent possibles. |
| `WAREHOUSE_RESERVATION_TTL_MINUTES` | `480` | Durée de réservation d'une place proposée. |
| `WAREHOUSE_PRINT_CLAIM_TIMEOUT_SECONDS` | `90` | Délai avant qu'une impression prise sans réponse devienne « incertaine ». |
| `WAREHOUSE_LABEL_JOURNAL_DIR` | vide | Dossier du journal d'émission des QR, hors disque de la base. |
| `WAREHOUSE_LABEL_JOURNAL_ENFORCE` | `false` | `true` : une étiquette de paire ne sort (file du poste, PDF de secours, impression manuelle) qu'après export de son entrée de journal ; sinon 409 `JOURNAL_NOT_EXPORTED`. |
| `WAREHOUSE_STALE_TASK_HOURS` | `24` | Seuil d'alerte des rangements en attente. |
| `WAREHOUSE_COUNT_SESSION_IDLE_MINUTES` | `30` | Durée sans scan après laquelle un comptage de niveau doit être repris en rescannant le niveau (409 `SESSION_STALE`). |

## 3. Identité et codes

- **Paire** : `WarehouseUnit.id` = UUID v4 opaque, permanent. Jamais réutilisé, jamais supprimé (déclencheur SQL).
- **QR de paire** : `<uuid>-<site d'émission>` (ex. `2f6c…-CH01`), 41 caractères, format `UUID_SITE_V1`.
  Le suffixe est le site d'émission, immuable ; il ne dit rien du site courant.
  Résolution par index unique `WarehouseLabelCode.code` (registre en ajout seul).
- **Code déposant** (W-52) : 3 lettres A-Z par propriétaire (`WarehouseDepositorCode`, unique), imprimé petit sur l'étiquette de paire, hors QR. Stock propre : `WAREHOUSE_OWN_CODE` (défaut `STX`). Résolu à chaque rendu (réimpression comprise).
- **Référence courte** affichée : 8 premiers caractères du UUID (`XXXX-XXXX`), pour l'œil et la recherche ; jamais une identité.
- **Emplacement** : `CH01-A-R03-T02-N04` (site, secteur, rangée, travée, niveau) ; court : `A-03-02-4`.
  Spéciaux : `CH01-REC-01`, `CH01-CART-01`, `CH01-PACK-01`, `CH01-RET-01`, `CH01-QUA-01`.
  Un code renommé reste résoluble (alias).
- **GTIN** : identifie une variante, jamais une paire. Texte, zéros de tête conservés ; une valeur abîmée
  par un tableur (`1.98481E+11`) est refusée.
- **Référence externe** (ancienne étiquette, réf. partenaire) : alias de recherche uniquement. Un scan qui n'est ni un QR de paire, ni un emplacement, ni un GTIN est cherché parmi ces références : une seule paire = `UNIT` (`via: "EXTERNAL_REF"`), plusieurs = `EXTERNAL_REF_AMBIGUOUS` et choix explicite.

## 4. États d'une paire (dimensions séparées)

| Dimension | Valeurs |
|---|---|
| Présence | `PRESENT` · `IN_TRANSIT` · `THIRD_PARTY` · `MISSING` · `OUT` |
| Contrôle | `PENDING` · `PASSED` · `QUARANTINE` |
| Droit de vente | `STORAGE_ONLY` · `SALE_AUTHORIZED` · `BLOCKED` |
| Propriétaire | `OWN` · `PARTNER` (+ `ownerPartnerId`) · `UNKNOWN` |
| État physique | `NEW` · `USED` · `DAMAGED` · `UNKNOWN` ; boîte `GOOD` · `DAMAGED` · `MISSING` · `UNKNOWN` |

Vendable = `PRESENT` + `PASSED` + `SALE_AUTHORIZED` + variante active + accord actif autorisant la vente.
Aucune de ces conditions ne se déduit d'un QR, d'un GTIN ou d'un prix.

## 5. Règles d'écriture

1. Tout geste physique porte une **clé d'action** `opKey` générée par le client **une fois par action réelle**
   (8 à 120 caractères `[A-Za-z0-9:_.-]`). Renvoi de la même clé = même résultat (`replayed: true`),
   aucune seconde paire, aucun second mouvement, aucune seconde impression. Même clé avec un autre contenu = `OPKEY_REUSED`.
2. État courant et mouvement sont écrits dans la même transaction ; `version + 1` à chaque geste.
3. Capacité = occupé + réservé, contrôlée par mise à jour conditionnelle atomique. Jamais de surréservation.
4. Une erreur métier (`ok: false`) signifie que **rien n'a été écrit**.
5. Verrous : la paire d'abord, puis les emplacements par identifiant croissant.
6. L'historique (`WarehouseMovement`) est en ajout seul (déclencheur SQL) ; l'archivage passe par une routine dédiée.
7. Interrupteurs vérifiés dans le service, pas seulement dans la route : `WRITES_DISABLED` (503) pour toute écriture, `SITE_NOT_IN_PILOT` (403) pour toute entrée de stock.

## 6. API interne — `/api/warehouse/…`

Enveloppe : `{ ok: true, data }` ou `{ ok: false, error: { code, message, details } }`.
`message` est en français, affichable tel quel. En-têtes : `x-warehouse-operator: <jeton>` (opérateur identifié),
`x-warehouse-station: <id>.<secret>` (poste appairé).

Colonnes : **A** = réservé à l'administration ; **O** = geste physique (opérateur requis dès qu'un opérateur existe) ; **P** = poste appairé requis.

| Méthode | Route | | Corps / paramètres | Réponse (`data`) |
|---|---|---|---|---|
| GET | `config` | | | `{ role, flags, sites[], operators[], operatorId, station, labelProfiles }` |
| GET | `overview?site=CH01` | | | `Overview` (`lib/warehouse/overview.ts`) |
| GET | `reconciliation?siteId=` | | | stock reconstruit par site, propriétaire, état |
| GET | `shipping/board?fresh=1` | | | tout ce qui reste à expédier sur les trois canaux, une ligne par paire avec son prochain geste et, le cas échéant, pourquoi elle est bloquée (source : le carnet de commandes, `lib/warehouseShipping/source.ts` ; `fresh=1` relit les canaux ; voir `docs/logistique/CARNET.md`) |
| GET | `shipping/scan?code=` | | | étiquette de paire, numéro de colis, code-barres, numéro de commande ou référence d'achat → les lignes concernées ; un code qui ne nomme que des paires parties ou annulées le dit (registre du carnet) |
| GET | `shipping/search?q=` | | | recherche libre (deux caractères ou plus) : numéro de commande, numéro propre au canal, client, début du nom du modèle, taille, SKU, fin d'un code-barres, référence d'achat, numéro de colis ; chaque mot doit correspondre ; au plus 30 lignes, les ouvertes d'abord, avec l'état de chaque paire (`SearchHit`) |
| GET | `shipping/surplus?code=&sku=&size=` | | | côté carnet du verdict « paire en trop » (`lib/warehouse/surplus.ts`, `judgeSurplus` ; source branchée par l'application : `lib/warehouseShipping/surplusSource.ts`) : toutes les unités que le code a nommées (ouvertes ou closes, avec GTIN, modèle, taille, référence d'achat, colis) et, pour un SKU StockX + taille sans code-barres, le GTIN du catalogue s'il est unique |
| GET | `reception/today?siteId=` | | | paires entrées aujourd'hui (jour du site) par le poste Réception (origines RECOVERED, CONSIGNMENT, OWN_STOCK, CUSTOMER_RETURN), avec la place de rack réservée |
| POST | `reception/receive` | O | `opKey`, `siteId`, `itemId`, `ownerKind` (OWN \| PARTNER), `ownerPartnerId`, `grade` (A \| B \| C), `boxCondition`, `note`, `boxProfile`, `print` | une paire neuve au comptoir : lot « Réception du jour » du propriétaire (un par jour et par déposant, créé à la première paire), étiquette, place réservée ; A = neuf + boîte bonne, B = neuf + boîte abîmée ou absente, C = portée ou abîmée (la lettre reste dans la note) ; B et C sont mis de côté comme toute réception (`batches/:id/receive`) |
| POST | `shipping/reserve` | O | `opKey`, `unitId`, `channel`, `lineRef` | réserve la paire pour la ligne (même modèle et taille ; exactement la paire que le choix désigne, la moins chère vendable, jamais une autre même au même prix ; une paire de déposant sans prix, sans accord actif ou de partenaire désactivé est refusée) ; annulée par `sales/allocations/:id/release` ; demande `WAREHOUSE_SALES_LINK_ENABLED` |
| GET | `shop-stock/gaps?scope=ALL\|OWN\|AUTHORIZED&location=` | | | lecture seule : paires sur place comparées au stock physique affiché par la boutique (source fournie par l'application, `lib/warehouseShopStockSource.ts`) |
| GET | `scan?code=` | | | `ScanResolution` (`UNIT.via` : `LABEL` · `ALIAS` · `EXTERNAL_REF` · `PREFIX`, W-50 : 8 premiers caractères, code court `800F-1A00`, code retapé avec des espaces ; plusieurs paires = `EXTERNAL_REF_AMBIGUOUS`, jamais un choix au hasard ; `CASE` : étiquette d'une boîte qui a des pièces dedans, la paire rendue la représente et `case` dit combien elle en contient, W-55) : `UNIT` · `CASE` (boîte vide ou retirée : la boîte elle-même, `case` + `hint`) · `LOCATION` · `GTIN` · `UNIT_CODE_UNKNOWN` · `LOCATION_UNKNOWN` · `EXTERNAL_REF_AMBIGUOUS` · `MANGLED_NUMBER` · `UNKNOWN` · `EMPTY` |
| GET | `operations/:opKey` | | | résultat enregistré d'une clé d'action (reprise après coupure) |
| GET/POST | `sites` · `sites/:id/status` | A (POST) | `{ code, name, countryCode, timezone?, isTest? }` | `SiteRow` |
| GET | `locations?siteId=&kinds=&status=&sector=&search=&onlyFree=&cursor=` | | | `{ items: LocationSummary[], nextCursor }` |
| GET | `locations/structure?siteId=` | | | `SiteStructure` |
| GET | `locations/:id` | | | `{ location, units[], hasMore }` |
| GET | `locations/labels?ids=a,b&format=pdf\|svg` | | | fichier PDF (une page par étiquette) |
| POST | `locations/generate` | A | `{ siteId, sector, rowFrom, rowTo, racksPerRow, levelsPerRack, capacityPerLevel, sizeProfile?, serpentine? }` | `{ created, skipped, levelCodes }` |
| POST | `locations/level` · `locations/special` | A | `{ siteId, sector, rowNo, rackNo, levelNo, capacity }` · `{ siteId, kind, number?, capacity?, label? }` | |
| PATCH | `locations/:id` | A | `{ capacity?, sizeProfile?, walkSequence?, shortCode? }` | `LocationSummary` |
| POST | `locations/:id/rename` | A | `{ newCode, newShortCode? }` | ancien code conservé en alias |
| POST | `locations/:id/status` | O (`RETIRED` : A) | `{ status: ACTIVE\|BLOCKED\|RETIRED, reason? }` | libère les réservations ; `RETIRED` est définitif, 403 hors administration |
| POST | `locations/print-labels` | | `{ opKey, locationIds[], stationId? }` | `{ queued, notQueued, jobs }` ; le poste est celui du navigateur, `stationId` n'est lu que pour un administrateur |
| POST | `locations/full` | O | `{ opKey, ids[], full?: true, reason? }` | `{ locationCodes[], manuallyFull, releasedReservations }` ; « Marquer plein » / « Libérer » (W-49), `full: false` libère ; rejouable par `opKey` ; niveau seulement (`WRONG_CODE_TYPE`) |
| POST | `locations/capacity` | A | `{ ids[], capacity: int\|null }` | `{ updated }` ; capacité en masse (≤ 500 niveaux), tout ou rien |
| POST | `locations/reconcile` | A | `{ siteId, fix? }` | `{ checked, drifts[], fixed, taskIssues[], taskIssuesByType, tasksFixed }` : écarts compteur / réalité **et** rangements incohérents (W-50) ; `fix` répare, sans proposer de places |
| POST | `locations/format` | A | `{ ids[], sizeProfile: STANDARD\|LARGE\|SMALL\|OTHER\|ANY }` | `{ updated, releasedReservations }` — format de boîte accepté de plusieurs niveaux (W-50, comme `locations/capacity`) ; rend les places réservées à des boîtes d'un autre format |
| GET | `items/search?q=` · `items/catalog?q=` · `items/gtin?gtin=` · `items/:id` | | | variantes internes · candidats catalogue · `GtinResolution` |
| POST | `items` · `items/from-candidate` | O | `CreateItemInput` · `{ candidate }` | `{ item, created }` |
| GET | `units?siteId=&ownerKind=&ownerPartnerId=&presence=&qcState=&saleState=&itemId=&locationId=&batchId=&search=&cursor=&group=item` | | | `{ items: UnitSummary[], nextCursor }` ou agrégat par variante |
| GET | `units/export?…` | | | CSV complet des paires filtrées, avec les mêmes filtres que `units` (propriétaire, présence, qualité, vente, article, lot, emplacement, recherche). Au-delà de 250 000 lignes : 400 `INVALID_INPUT` avec `details.maxRows`, jamais un fichier tronqué |
| GET | `units/:id` | | | `UnitDetail` (codes, mouvements, tâche, prix, écarts, impressions) |
| GET | `units/:id/label?format=pdf\|svg` | | | étiquette 50 × 30 mm |
| POST | `units/:id/qc` · `sale` · `condition` · `owner` · `item` · `missing` · `out` · `relocate` · `reprint` · `confirm-label` · `external-ref` | O | `{ opKey, expectedVersion?, reason?, note?, … }` | `{ unit, opKey, replayed }` |
| GET/POST | `batches` | O (POST) | `CreateBatchInput` | `BatchRow` |
| GET | `batches/:id` | | | `BatchDetail` (`totals`, `lines`, `sessions`, `openSession`) |
| POST | `batches/:id/lines` · `status` · `close` | O | `{ lines[] }` · `{ action: PAUSE\|RESUME\|CANCEL }` · `{ reason? }` | `CANCEL` ignore les scans annulés (W-54) |
| POST | `units/:id/void-scan` | O | `{ opKey, reason? }` | annule un scan de réception tant que le lot est ouvert ou en pause. `{ unit, alreadyVoided }` |
| POST | `batches/:id/receive` | O | `{ opKey, itemId, lineId?, locationId?, condition?, boxCondition?, hold?, print? }` | `{ unit, print, taskId, line, exception }` |
| POST | `batches/:id/sessions` | O | `{ locationId, takeOver? }` | `{ session, resumed }` ; 409 `SESSION_CONFLICT` avec `details.takeOver` si le comptage est tenu par un autre poste ; après reprise, les scans de l'ancien poste reçoivent 409 `details.takenOver` |
| GET | `sessions/:id` | | | `CountSessionView` |
| POST | `sessions/:id/create-unit` | O | `{ opKey, itemId, condition?, boxCondition?, ownerUncertain?, print? }` | `{ unit, print, countedInSession, exceptions }` |
| POST | `sessions/:id/scan-unit` | O | `{ opKey, unitId, confirmMove?, acknowledgeOwner? }` | `{ result, unit, countedInSession, message }` ; `CONFIRMATION_REQUIRED` + `details.confirm` |
| POST | `sessions/:id/close` | O | | `CloseSessionResult` |
| GET | `putaway?siteId=&batchId=&cartLocationId=` | | | `{ tasks: PutawayTaskView[], counts }` (ordre de marche) |
| POST | `putaway/propose` | O | `{ siteId, batchId?, cartLocationId?, unitIds? }` | `{ reserved, noSlot, remainingPending }` |
| POST | `putaway/confirm` | O | `{ opKey, unitId, locationId, acceptMismatch? }` | `{ result: MOVED\|ALREADY_THERE, unit, locationCode, deviated, remainingInScope }` ; `DESTINATION_MISMATCH`, `LEVEL_FULL` |
| POST | `putaway/no-room` | O | `{ opKey, unitId, locationId?, reason?, sizeProfile? }` | `{ unitId, fullLocationCode, proposedLocationId, proposedLocationCode, proposedLocationShortCode, noSlot }` ; « Pas de place ici » (W-49) : marque plein le niveau proposé (ou `locationId`) et propose le suivant, une seule opération, rejouable par `opKey` |
| POST | `putaway/reassign` · `cancel` · `level-full` | O | `{ opKey, unitId, reason }` · `{ opKey, locationId, note? }` | |
| GET/POST | `exceptions` · `exceptions/:id/resolve` | O (POST) | `{ status: RESOLVED\|DISMISSED, resolution, reason, proofRef? }` | `{ items, nextCursor, openByType }` |
| GET | `stations?siteId=` | | | `{ stations[], printers[], journal }` |
| POST/PATCH | `stations` · `stations/:id` · `stations/:id/pair` · `unpair` · `route` | A | `{ siteId, name }` · `{ labelKind, printerId, fallbackPrinterId? }` | `pair` renvoie `credential` une seule fois |
| POST | `stations/quick-setup` · `stations/:id/delete` · `printers/:id/delete` | A | `{ siteId, stationName, pair?, printer:{…} }` | quick-setup crée poste + imprimante + routes (+ appairage, `credential` une fois), défait tout si une étape échoue. `delete` : `DELETED` si jamais imprimé, `RETIRED` sinon (masqué, code/nom libérés, jamais réutilisé) ; refus `CONFLICT` s'il reste des étiquettes en attente/incertaines |
| POST | `stations/:id/test-print` | | `{ opKey, printerId }` | `PrintOutcome` |
| GET/POST/PATCH | `printers` · `printers/:id` · `printers/:id/verified` | A | `PrinterInput` | `PrinterRow` |
| GET | `print-jobs?siteId=&stationId=&status=&objectId=` · `print-jobs/:id/label` | | | `PrintJobRow[]` · PDF |
| POST | `print-jobs/:id/action` | O | `{ action: RETRY\|CANCEL\|REROUTE\|CONFIRM\|NOT_PRINTED\|MANUAL_SENT, printerId?, stationId? }` | `PrintJobRow` |
| GET/POST | `agent/me` · `agent/claim` · `agent/report` | P | `{ jobId, claimToken, outcome: SENT\|FAILED, error? }` | `claim` → `{ job \| null }` avec `pdfBase64` et `printer` |
| GET/POST/PATCH | `operators` · `operators/:id` · `operators/login` | A (écriture) | `{ operatorId, pin? }` | `login` → `{ operator, token }` ; 401 si PIN faux, 429 `details.pinLocked` après 5 essais erronés (5 min) |
| GET | `partners` · `partners/:id/agreements` | | | partenaires + compteurs + accord actif + `depositorCode` (W-52, `null` = pas encore attribué) |
| POST | `partners/:id/agreements` | A | `AgreementInput` | nouvelle version, l'ancienne est close |
| GET | `prices?partnerId=&itemId=&only=UNPRICED\|PROPOSED\|PRICED` | | | `{ items: PartnerPriceRow[], nextCursor }` |
| POST | `prices/unit` | A | `{ opKey, unitId, publicPrice, sellerNet?, currency? }` | prix validé + décomposition |
| POST | `prices/stockx-proposal` | A | `{ opKey, partnerId, itemId, basisAmount, basisCurrency, basisRef, basisIncludesFees, basisObservedAt, factor? }` | propositions à valider, jamais appliquées seules |
| POST | `prices/:id/decide` | A | `{ decision: VALIDATE\|REJECT, note? }` | |
| GET/POST | `requests?partnerId=&status=` · `requests/:id/answer` | A (POST) | `{ response, status? }` | |
| GET/POST | `transfers` · `transfers/:id` · `transfers/:id/ship` · `transfers/receive` · `transfers/missing` | A / O | `{ fromSiteId, toSiteId }` · `{ opKey, unitId }` · `{ opKey, unitId, toLocationId }` | la paire garde son UUID et son QR ; `receive` accepte aussi une paire déclarée manquante sur son transfert (arrivée tardive) |
| POST/GET | `imports/preview` · `imports/:id` · `imports/:id/apply` | | `{ kind: LOCATIONS\|BATCH_LINES, targetId, filename, csv }` | `ImportView` ; reprise sans doublon ; `LOCATIONS` : aperçu et application réservés à l'administration |
| GET/POST | `journal` · `journal/export` · `journal/reconcile` | A (reconcile) | `{ dryRun? }` | état du journal d'émission. L'export part tout seul après chaque émission et avant chaque prise de job ; `journal/export` reste disponible à la main. |

### Ajouts issus de la revue M2

| Méthode | Route | | Corps / paramètres | Réponse (`data`) |
|---|---|---|---|---|
| POST | `items/:id/confirm` | A | `{ opKey, note, gtin?, brand?, name?, styleCode?, colorway?, sizeLabel?, sizeEu?, sizeUs? }` | `{ item, confirmed, pairs, note }` — article provisoire → confirmé (A10) |
| POST | `units/:id/duplicate-label` | O | `{ opKey, note?, seenAtLocationId?, expectedVersion? }` | `{ unit, exceptionId }` — vente bloquée, écart `DUPLICATE_LABEL` (A28) |
| POST | `batches/:id/receive` · `sessions/:id/create-unit` · `units/:id/condition` | O | champ `boxProfile?` : `STANDARD` · `LARGE` · `SMALL` · `OTHER` (noms français acceptés) ; **absent, vide ou `AUTO` = la table de règles propose** (W-50) ; une valeur explicite gagne toujours (source `MANUAL`) ; autre valeur : 400 | `unit.boxProfile` (A37, W-50) |
| GET | `box-rules?siteId=` | | | `BoxRuleRow[]` (règles globales + celles du site, priorité croissante, `summary` = critères en clair) |
| GET | `box-rules/resolve?itemId=&siteId=` ou `?brand=&name=&sizeLabel=&sizeEu=&sizeUs=&sizeSystem=` | | | `{ profile, source: RULE\|DEFAULT, ruleId, reason }` — ce que l'écran de réception pré-remplit (« Format : Grande boîte (règle : Pointure ≥ 46) ») ; lecture seule |
| POST | `box-rules` · PATCH `box-rules/:id` · POST `box-rules/:id/delete` | A | `{ priority?, label?, brandContains?, nameContains?, sizeEuMin?, sizeEuMax?, sizeTokens?, profile, active?, siteId? }` | `BoxRuleRow` ; au moins un critère (400 sinon) ; virgule = « ou » dans un champ ; pointures EU 15 à 60 |
| POST | `box-rules/defaults` · `box-rules/reapply` | A | `{}` · `{ siteId }` | `{ added }` (règles livrées manquantes, idempotent) · `{ checked, changed, samples }` (boîtes en attente de rangement dont le format vient d'une règle, jamais celles réglées à la main) |
| GET | `putaway/backlog?siteId=` | | | `{ rows: [{ profile, label, waiting, placed, levels, freePlaces, noRoom, otherFormatFree, message }], noRoomTotal }` — boîtes en attente par format, comptées sur les places libres de tout le site (W-53 : le format ne filtre plus ; `noRoom` > 0 = plus aucune place libre) ; le même objet est dans `putaway` (`backlog`) et `overview` (`putaway.byFormat`) |
| POST | `putaway/heal` | O | `{ siteId }` | `{ issues[], byType, fixed, counters, proposed }` — répare les rangements incohérents puis propose des places ; lancé à l'ouverture d'un chariot / lot / « Tout le site » |
| POST | `putaway/confirm` · `units/:id/relocate` | O | champ ajouté `acceptManualFull?` (W-49) | niveau marqué plein à la main : 409 `LEVEL_FULL`, `details = { confirm: "acceptManualFull", manual: true }` ; une paire qui sort d'un niveau plein à la main le libère (`levelFullReleased` dans les `changes` du mouvement) |
| POST | `putaway/confirm` · `units/:id/relocate` | O | `acceptProfileMismatch?` ignoré | W-53 : le format de boîte ne bloque plus aucun rangement ; le champ reste accepté pour les écrans déjà déployés et ne fait rien |
| GET | `items/gtin?gtin=` · `scan?code=` | | | `GtinResolution.status` peut valoir `PACKAGING` (`containedGtin`, `message`) : code de carton, jamais une boîte (A15) |
| GET | `items/gtin?gtin=` · `scan?code=` | | | code inconnu des tables : recherche en ligne (W-37) ; candidats `source: "ONLINE"` possibles ; `UNKNOWN` porte `liveLookup` : `OFF` (non branchée) · `MISS` (cherché, rien) · `ERROR` (indisponible : clé ou réseau) |
| POST | `items/from-candidate` | O | champ ajouté `scannedGtin?` | le code lu sur la boîte devient alias GTIN de la variante (sauf s'il appartient déjà à une autre) |
| GET | `batches/:id` | | | `pace` : `{ pairs, firstPairAt, lastPairAt, elapsedMinutes, activeMinutes, pairsPerActiveHour, reprints, levelsCounted, recounts, exceptionsByType }` ; repris dans le résumé de clôture (C49) |
| GET | `overview?site=` | | | champs ajoutés `today { day, timezone, pairsEntered, pairsShelved }`, `health { databaseReadOnly, journalSinkFreeMb, journalSinkWritable }` ; alertes `DATABASE_READ_ONLY`, `JOURNAL_SINK_UNWRITABLE`, `JOURNAL_SINK_LOW_SPACE`, `COUNTERS_INCONSISTENT` (C29, C34, C44) |
| GET | `units/:id/label` · `print-jobs/:id/label` | | | 409 `JOURNAL_NOT_EXPORTED` si le journal est imposé et l'entrée pas encore exportée (C01) |

Codes d'erreur ajoutés : `SESSION_STALE` (409, `details { sessionId, locationId, locationCode, idleMinutes }` — rescanner le niveau), `SIZE_PROFILE_MISMATCH` (409), `STORAGE_UNAVAILABLE` (503, `details { reason: READ_ONLY | DISK_FULL | OVERLOADED | UNREACHABLE, nothingWritten: true }`). `CONFIRMATION_REQUIRED` en reprise peut porter `details.countedElsewhereCode` (paire déjà comptée sur un autre niveau du même lot). `REROUTE` répond 409 `PRINT_ROUTE_MISSING` si l'imprimante n'est pas déclarée pour ce type d'étiquette.

Lecture des codes : un tiret remplacé partout par le même caractère (douchette en mode clavier sur une autre disposition) est rétabli ; un code d'étiquette ou d'emplacement inconnu est réessayé avec Y et Z échangés (QWERTZ / QWERTY).

### Boîtes de pièces identiques (« Boîtes », W-55)

Une boîte = une place, toujours le même article dedans, une seule étiquette `BOX-<site>-<8 hex>`. Les pièces restent des `WarehouseUnit` sans étiquette propre ; une pièce est **dans** la boîte quand elle est `PRESENT` à la place de la boîte. Les gestes sur la boîte elle-même sont écrits dans `WarehouseCaseEvent` (ajout seul).

| Méthode | Route | | Corps / paramètres | Réponse (`data`) |
|---|---|---|---|---|
| GET | `cases?siteId=&search=&status=ACTIVE\|RETIRED\|ALL&limit=` | | | `{ rows: CaseListRow[], totals: { boxes, pieces, empty } }` ; `search` : code, article, marque, référence, place ou code-barres exact |
| GET | `cases/:code` | | | `CaseDetail` : `inBox` (dans la boîte), `reserved`, `free`, `elsewhere`, `missing`, `out`, `gtins[]`, `piecesElsewhere[]`, `putaway`, `history[]` (gestes de la boîte + mouvements de ses pièces faits par d'autres gestes) |
| GET | `cases/:code/label?format=pdf\|svg` | | | étiquette de la boîte (50 × 30, sans quantité) ; pas de règle de journal (C01 ne vise que les identités de paire) |
| POST | `cases` | O | `{ opKey, siteId, itemId, locationId, quantity 0..200, ownerKind? OWN\|PARTNER\|UNKNOWN, ownerPartnerId?, condition?, note?, print? (vrai), acceptManualFull? }` | `{ case: { id, code, inBox, locationShortCode }, print, overCapacity, taskId }` ; place : niveau, zone de stockage, réception ou chariot (`WRONG_CODE_TYPE` sinon ; `FAMILY_MISMATCH` sur un niveau d'un autre type de produit) ; posée en réception / sur un chariot, une tâche de rangement pour toute la boîte |
| POST | `cases/:code/add` | O | `{ opKey, quantity 1..200, condition?, note? }` | `{ case, added }` ; pièces créées dans la boîte, sur sa place : même propriétaire, état et contrôle que les pièces déjà dedans, prix validé recopié ; rien à imprimer ni à ranger |
| POST | `cases/:code/remove` | O | `{ opKey, quantity 1..200, outReason: SOLD\|WITHDRAWN\|RETURNED_TO_SUPPLIER\|DISPOSED\|OTHER, reason, note? }` | `{ case, removed, unitIds }` ; pièces libres seulement, les plus anciennes d'abord ; pas assez : 409 `UNIT_STATE_CONFLICT`, `details { free, reserved }`, rien n'est retiré |
| POST | `cases/:code/count` | O | `{ opKey, counted 0..5000, reason?, note? }` | `{ case, before, counted, found, created, missing, exceptionId }` ; plus : les introuvables de la boîte reviennent d'abord, puis des pièces sont créées ; moins : pièces libres déclarées introuvables + un écart `COUNT_MISMATCH` ; jamais sous les réservées (409) |
| POST | `cases/:code/move` | O | `{ opKey, toLocationId, reason?, acceptManualFull?, force? }` | `{ case, result: MOVED\|ALREADY_THERE, overCapacity, taskId }` ; une place change, toutes les pièces dans la boîte suivent ; `force` passe le type de produit du niveau |
| POST | `cases/:code/print` | O | `{ opKey, reason }` | `{ case, print }` ; même code réimprimé |
| POST | `cases/:code/retire` | O | `{ opKey, reason }` | `{ case }` ; boîte vide seulement (409 sinon) ; la place est rendue, le code reste connu |
| POST | `batches/:id/receive` · `sessions/:id/create-unit` | O | `caseCode?` | les pièces vont **dans** la boîte, sur sa place (plus de tâche de rangement pour un réassort) ; pièces à contrôler + `caseCode` : 409 `UNIT_STATE_CONFLICT` ; `case.total` = pièces dans la boîte, `case.locationShortCode` ajouté |
| POST | `units/:id/relocate` | O | `pieceOnly?` | la pièce scannée dans sa boîte déplace toute la boîte ; `pieceOnly: true` ne déplace que cette pièce ; une pièce remise à la place de sa boîte y rentre |

Compteurs de place : une boîte en service compte **une** place à sa place, vide ou pleine ; ses pièces dedans n'en comptent aucune ; une pièce de la boîte posée ailleurs compte normalement. `locations/reconcile` suit la même règle.

## 7. API partenaire — `/api/partners/warehouse/…`

| Méthode | Route | Réponse (`data`) |
|---|---|---|
| GET | `summary` | `PartnerStockSummary` (dont `depositorCode`, lecture seule) — pas de montant « à recevoir » : aucun versement n'existe au lot 1 |
| GET | `units?search=&status=&itemId=&cursor=&group=item` | `{ items: PartnerUnitRow[], nextCursor }` ou groupé par modèle |
| GET | `units/export` | CSV du stock du partenaire. Au-delà de 50 000 lignes : 400 `INVALID_INPUT` avec `details.maxRows`, jamais un fichier tronqué |
| GET | `units/:id` | `PartnerUnitDetail` ; paire d'un autre partenaire ou inconnue = même `NOT_FOUND` |
| GET | `requests` | demandes du partenaire |
| POST | `requests` | `{ unitId?, type: PRICE_CHANGE\|DISCREPANCY\|OTHER, message, requestedPublicPrice? }` |

Champs jamais exposés au partenaire : code d'emplacement, opérateurs, postes, lots internes, marge,
autres partenaires, propriété d'autres paires. Statuts partenaire : `IN_TRANSIT` (En route),
`STORED` (Prix à saisir : déposant accepté, contrôle validé, pas de prix), `SALE_AUTHORIZED` (En vente :
déposant accepté, contrôle validé, prix saisi), `BLOCKED` (Retenue : contrôle en cours ou refusé, vente bloquée,
accord de dépôt non actif), `CHECKING` (Vérification en cours), `OUT` (Sorti). « En contrôle » (`IN_CONTROL`) et
« Stockage seul » n'existent plus côté déposant.

## 8. Impression

`QUEUED → CLAIMED → SENT → CONFIRMED` ; `FAILED` (rien envoyé, relançable) ; `UNCERTAIN` (prise sans réponse :
jamais renvoyée ni reroutée automatiquement) ; `CANCELLED`.

- Une tâche appartient à un poste ; le poste ne reçoit que ses tâches (`agent/claim` atomique).
- `SENT` = le spouleur local a accepté. La preuve physique est le **scan de l'étiquette** (`confirm-label` ou tout geste suivant sur la paire).
- Réimpression = nouvelle tâche avec motif, **même code**, jamais une nouvelle paire.
- Pas de route configurée = la paire existe, l'étiquette reste « à imprimer » (`NOT_QUEUED`) avec le message à afficher ; le PDF est disponible en repli.
- Adaptateurs : `CUPS_LOCAL` (le serveur imprime lui-même dans une file CUPS : `agent/claim` traite ces jobs sans navigateur QZ ; sur un serveur sans `LOCAL_STATION=1` le job passe en échec avec la raison), `QZ_TRAY` (impression silencieuse via le pont QZ Tray existant ; l'agent ne contacte QZ que si un job QZ attend, `agent/claim { qz }`) et `PDF_MANUAL` (PDF ouvert par l'opérateur).

## 9. Prix (lot 1)

- Prix **par paire**, versionnés : `PROPOSED → VALIDATED | REJECTED`, l'ancien devient `SUPERSEDED`.
- Le partenaire consulte ; l'administration saisit et valide.
- Deux montants distincts, toujours nommés : **Prix public** et **Net pour vous**.
  `net = prix public − commission (taux × prix public) − frais fixes`, arrondi au centime, selon l'accord en vigueur.
- Mode « StockX × coefficient » : `montant StockX observé × coefficient` produit une **proposition**.
  Tant que l'accord indique `pricingBasisIs = UNCONFIRMED`, le résultat est proposé comme prix public
  et signalé « base à confirmer ». Jamais appliqué à une autre pointure, jamais sans date et référence de l'observation.

| GET/POST | `/api/partners/warehouse/shipments` · `shipments/:id/cancel` · `shipments/find?q=` | P | `{ carrier?, trackingNumber?, shipDate?, note?, lines:[{gtin?,itemId?,description,sizeLabel?,qty}] }` | envois annoncés par le déposant ; `find` identifie un modèle (GTIN ou mots) |
| GET/POST | `shipments` · `shipments/:id/open` | O | — | staff : envois annoncés ; `open` crée le lot de réception attendu |

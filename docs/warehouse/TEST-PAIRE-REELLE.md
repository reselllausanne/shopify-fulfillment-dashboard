# Test avec une vraie paire (Jordan déjà en rayon)

Objectif : une paire physique, déjà sur une étagère, apparaît au bon niveau dans l'entrepôt, et son QR imprimé la retrouve à chaque scan.

Tout se passe sur une base **locale et vide** (`warehouse_live`, port 54329). Rien n'est lu ni écrit en production, rien n'est déployé. Aucune paire fictive : seulement la structure.

## 1. Préparer (une fois)

```bash
# base vide + schéma
WAREHOUSE_PG_DB=warehouse_live scripts/warehouse/dev-db.sh start
node scripts/warehouse/setup-test-db.mjs --url "$(WAREHOUSE_PG_DB=warehouse_live scripts/warehouse/dev-db.sh url)"
# site CH01 (Etoy), niveaux A / B / C, poste « Poste Mac », imprimante « Inateck PR40 » 50 × 30
WAREHOUSE_TEST_DATABASE_URL="$(WAREHOUSE_PG_DB=warehouse_live scripts/warehouse/dev-db.sh url)" \
  npx tsx scripts/warehouse/setup-live-test.ts --labels-out ~/Downloads/niveaux-CH01-50x30.pdf
# serveur (build une fois, puis start)
scripts/warehouse/live-server.sh build
scripts/warehouse/live-server.sh start 3112
```

Ouvrir `http://localhost:3112`, se connecter avec le mot de passe administrateur local (`admin-local`).

Niveaux créés (un par secteur A, B, C, deux hauteurs chacun) : `CH01-A-R01-T01-N01`, `CH01-B-R01-T01-N01`, `CH01-C-R01-T01-N01` (et `…-N02`). Le PDF `niveaux-CH01-50x30.pdf` porte leurs étiquettes en 50 × 30 : à imprimer et coller sur le niveau réel choisi. Sans étiquette, le code du niveau se tape (bouton « Clavier »).

## 2. Brancher l'impression (une fois)

Impression **directe, sans QZ Tray** : le serveur (lancé sur ce Mac avec `LOCAL_STATION=1`, ce que fait `live-server.sh`) envoie le PDF de l'étiquette à la file CUPS `Inateck_PR40`, par le même `lp` que l'impression automatique de `/scan`. Format `Custom.50x30mm`, aucune échelle ni décalage (ceux de la Brother ne s'appliquent pas ici).

1. **Entrepôt → Postes et imprimantes** → poste « Poste Mac » → **Appairer ce navigateur**. L'indicateur « Agent d'impression » doit passer à « prêt » : l'onglet doit rester ouvert, c'est lui qui relance le serveur toutes les 2 secondes.
2. Imprimante « Inateck PR40 » : mode « Impression directe depuis ce serveur », file `Inateck_PR40`, 50 × 30 mm. Le nom de la file : `lpstat -p`.
3. Bouton « Test » de l'imprimante : une étiquette de test avec un cadre au bord. Le cadre doit être visible des quatre côtés.

QZ Tray n'est plus nécessaire. Il reste disponible (mode « QZ Tray ») pour un poste sans serveur local : l'agent ne le contacte alors que lorsqu'une étiquette l'attend, jamais sinon, donc plus de fenêtre d'autorisation tant qu'aucune imprimante QZ n'est utilisée.

## 3. Le parcours

1. **Réception et reprise → Nouveau lot → Reprise de stock existant**.
2. Origine : **Stock Resell** (ou **Dépôt partenaire** puis le partenaire : choisir le vrai propriétaire). **Créer le lot**. Choisir « Test entrepôt » à la question « Qui scanne ? ».
3. Scanner (ou taper) le code du **niveau** réel. Le bandeau dit « Niveau … ouvert ».
4. Scanner le **code-barres fabricant** de la Jordan. S'il n'est pas au catalogue : « Créer une variante provisoire » (modèle, pointure, marque, référence). L'écran « Variante choisie : vérifiez, puis confirmez » est le moment de vérifier. Choisir état et boîte.
5. **Créer la paire et imprimer** (Entrée). La paire est créée sur le niveau ouvert, l'étiquette part sur l'Inateck.
6. Coller l'étiquette sur la boîte, **rescanner le QR** : l'écran « Scanner » doit montrer une seule paire, la bonne pointure, le bon propriétaire, le bon niveau.
7. Fiche de la paire → **Réimprimer** (motif obligatoire) : la même étiquette, le même QR, toujours une seule paire.

Si l'impression ne sort pas ou sort mal : sur la ligne « Étiquette non envoyée », **Ouvrir le PDF** donne l'étiquette 50 × 30 de cette paire. Le chemin d'impression qui fonctionne reste utilisable.

## 4. Ce qui a été vérifié sans le matériel

`scripts/warehouse/prove-pair-qr.ts` (base locale) : décode le QR du PDF envoyé à l'imprimante, retrouve **une** paire par scan de ce texte (variante, pointure, propriétaire, niveau), réimprime et compare : PDF identique octet pour octet, aucune paire ni aucun code en plus.

```bash
WAREHOUSE_TEST_DATABASE_URL="$(WAREHOUSE_PG_DB=warehouse_live scripts/warehouse/dev-db.sh url)" npx tsx scripts/warehouse/prove-pair-qr.ts
```

## 5. Impression par QZ Tray : ce que son journal montre (si ce mode est utilisé)

Le journal de QZ Tray (`~/Library/Application Support/qz/debug.log`) garde les options reçues et la zone de papier retenue pour chaque envoi vers l'Inateck PR40 :

| Envoi | Taille | Orientation | Zone de papier retenue |
|---|---|---|---|
| Entrepôt, ancien réglage | 50 × 30 | paysage | `-56,0:141,85` : décalée, mal cadrée |
| Entrepôt, papier du pilote | aucune | paysage ou portrait | `842×595` ou `8,8:577,824` : l'A4 de la file |
| Entrepôt, corrigé | 50 × 30 | portrait | `0,0:141,85` : 50 × 30 mm |

Cause : l'étiquette est générée à la taille exacte du support (50 × 30, page déjà en paysage), et l'agent demandait en plus à QZ de la pivoter. Les deux chemins (agent de l'entrepôt et impression automatique de `/scan`) construisent leurs options avec les mêmes fonctions (`buildQzPixelConfigOptions`, `buildQzPdfDataOptions`), chargent le certificat par `/api/qz/certificate` et signent par `/api/qz/sign` (même module `printStationClient`). Seuls les réglages passés à ces fonctions différaient. Ils viennent maintenant de `lib/warehouse/qzPrintConfig.ts`, testé : taille explicite, jamais pivotée.

Le serveur local n'a pas `QZ_PUBLIC_CERT` / `QZ_PRIVATE_KEY` : QZ voit une demande anonyme (déjà autorisée sur ce Mac). Le survol de l'indicateur « Agent d'impression » dit « QZ signé » ou « QZ anonyme ». Le certificat installé sur le Mac (`override.crt`, CN `resell-scan`) correspond à la clé du serveur de production, qui n'est pas copiée ici.

## 6. Ce qui demande un geste sur place

- Appairer le navigateur et garder l'onglet ouvert.
- Coller l'étiquette de niveau, poser la Jordan, scanner avec la douchette ou la caméra.
- Regarder l'étiquette imprimée : cadrage, QR lisible.
- Rescanner le QR collé sur la boîte.

## 7. Retirer un rack fait par erreur

**Entrepôt → Emplacements** → ouvrir la rangée → cocher le rack (case de son en-tête) ou des niveaux → **Retirer (N)** → motif. Réservé à l'administration. Tout ou rien : si un seul niveau contient encore des paires ou est en cours de comptage, rien n'est retiré et la réponse le nomme.

Un code retiré ne disparaît pas et ne se réutilise jamais (un déclencheur de la base l'interdit : l'étiquette collée désigne toujours le même endroit). Il reste lisible à la douchette, qui répond « retiré », et n'est plus proposé. Régénérer le même rack ne le recrée pas et le dit ; utiliser un autre numéro de rack. La case « Afficher les niveaux retirés » les montre.

## 8. Zone de stockage (sans rack)

**Emplacements → Ajouter une zone → Zone de stockage** (type par défaut). Une palette, un coin de sol, une cage : un code `CH01-STO-01`, un libellé libre (ex. `PALETTE-1`), une capacité facultative (vide = sans limite). Pas de secteur, de rack ni de niveau.

On y met des paires en scannant son code : à la reprise de stock existant (comme un niveau), au Rangement, ou par « Déplacer ». Ses paires comptent « en rayon » ; en sortir demande un motif, comme pour un niveau. Le système ne la propose jamais tout seul au rangement automatique : seuls les niveaux de rack le sont.

## 9. Retrouver la paire à l'instant (code-barres inconnu de la base)

Ordre à chaque scan : variantes déjà connues de l'entrepôt (instantané) → catalogue (KickDB, fournisseurs) → **recherche en ligne** seulement si rien : tables élargies, code-barres de la boutique, KickDB, puis Google → référence du modèle → KickDB (ou la page Nike, une pointure par code). Seule une fiche dont la pointure est liée à ce code exact est proposée : tu vérifies et confirmes. À la confirmation le code scanné est retenu : le scan suivant du même code-barres est une lecture de table.

La base de test locale a un catalogue **vide** : sans recherche en ligne, tout code y est inconnu (c'est ce que montrait « Code-barres inconnu »). La recherche en ligne, dans l'ordre : code-barres des variantes de la boutique, KickDB, puis **Barcodes.gg** (catalogue de codes-barres de sneakers : modèle, coloris et pointure de CE code en un appel ; consomme le forfait, donc seulement si les précédents n'ont rien), puis Google → référence → KickDB / page Nike.

`scripts/warehouse/live-server.sh` lit, **par leur nom**, les abonnements dont ces appels ont besoin (`BARCODES_GG_API_KEY`, `KICKDB_*`, `SERPAPI_KEY`, accès Shopify en lecture) dans le `.env` du dépôt principal ; `WAREHOUSE_CATALOG_ENV_FILE=<fichier>` change de fichier, `=none` coupe tout. Rien d'autre de ce fichier n'atteint le serveur (ni base, ni mots de passe, ni e-mail, transporteur, SFTP, places de marché) et rien n'est copié dans le dépôt. Le serveur affiche au démarrage lesquelles sont présentes. Un appel en échec (jeton épuisé, limite) est ignoré et le suivant prend le relais ; la raison est dans le journal du serveur. Sans aucune source : « la recherche en ligne n'a pas pu aboutir » et la recherche manuelle reste possible.

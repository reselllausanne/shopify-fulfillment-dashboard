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

1. QZ Tray ouvert sur le Mac. La première fois, QZ demande d'autoriser le site : cocher « Remember » puis Allow.
2. **Entrepôt → Postes et imprimantes** → poste « Poste Mac » → **Appairer ce navigateur**. L'indicateur « Agent d'impression » doit passer à « connecté ».
3. Imprimante « Inateck PR40 » : 50 × 30 mm, 203 dpi, marge 0, « papier du pilote » décoché. Ne rien changer.
4. Bouton « Test » de l'imprimante : une étiquette de test avec un cadre au bord. Le cadre doit être visible des quatre côtés.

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

## 5. Impression : ce que le journal de QZ Tray montre

Le journal de QZ Tray (`~/Library/Application Support/qz/debug.log`) garde les options reçues et la zone de papier retenue pour chaque envoi vers l'Inateck PR40 :

| Envoi | Taille | Orientation | Zone de papier retenue |
|---|---|---|---|
| Entrepôt, ancien réglage | 50 × 30 | paysage | `-56,0:141,85` : décalée, mal cadrée |
| Entrepôt, papier du pilote | aucune | paysage ou portrait | `842×595` ou `8,8:577,824` : l'A4 de la file |
| Entrepôt, corrigé | 50 × 30 | portrait | `0,0:141,85` : 50 × 30 mm |

Cause : l'étiquette est générée à la taille exacte du support (50 × 30, page déjà en paysage), et l'agent demandait en plus à QZ de la pivoter. Les deux chemins (agent de l'entrepôt et impression automatique de `/scan`) construisent leurs options avec les mêmes fonctions (`buildQzPixelConfigOptions`, `buildQzPdfDataOptions`), chargent le certificat par `/api/qz/certificate` et signent par `/api/qz/sign` (même module `printStationClient`). Seuls les réglages passés à ces fonctions différaient. Ils viennent maintenant de `lib/warehouse/qzPrintConfig.ts`, testé : taille explicite, jamais pivotée.

Le serveur local n'a pas `QZ_PUBLIC_CERT` / `QZ_PRIVATE_KEY` : QZ voit une demande anonyme (déjà autorisée sur ce Mac). Le survol de l'indicateur « Agent d'impression » dit « QZ signé » ou « QZ anonyme ». Le certificat installé sur le Mac (`override.crt`, CN `resell-scan`) correspond à la clé du serveur de production, qui n'est pas copiée ici.

## 6. Ce qui demande un geste sur place

- Autoriser QZ Tray la première fois, appairer le navigateur.
- Coller l'étiquette de niveau, poser la Jordan, scanner avec la douchette ou la caméra.
- Regarder l'étiquette imprimée : cadrage, QR lisible.
- Rescanner le QR collé sur la boîte.

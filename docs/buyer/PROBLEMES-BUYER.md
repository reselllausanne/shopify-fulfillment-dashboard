# Buyer StockX : problèmes connus, questions ouvertes, décisions

État au 14.12.2026, 23:50. Mise à jour 15.12 : section A0 (ce qui a été corrigé de la liste A). Source : ledger du buyer (7 derniers jours), logs VPS, base de données.
Chaque point a un numéro. Pour en faire corriger un, il suffit de donner le numéro.

## A0. Corrigé le 15.12 (une PR)

| # | Correction |
|---|---|
| A1 | Payé sans numéro : le buyer cherche d'abord dans l'historique StockX (même produit, même taille, acheté après le clic, pas encore relié). Un seul résultat = relié et compté acheté. Sinon il cherche le mail de confirmation. Pas trouvé : seule la ligne est bloquée et tu reçois « Achat à vérifier #… ». Halt global seulement si la liste StockX est illisible. Toutes les 15 min, une ligne bloquée est revérifiée : 1 achat trouvé = relié, 0 achat après 20 min = relâchée. |
| A2 | Déjà corrigé depuis le 10.12 (un numéro Express sur un choix Standard est relié comme acheté). Reste de l'incident du 10–11.12 : 5 paires Saucony ProGrid Omni 9 pour #8099 (`01-8MH8H6QFGV`, `01-0BP8X0VZ9B`, `01-V94L5LRC5X`, `01-GAXZKZ4R7P` livrées, `01-BH1978TUKR` en route), #8099 reliée à aucune ; 4 Sprayground Drip Check Shark pour #8108 (reliée à `01-MDK99C3FC8`, `01-Y8TENGS4BN`, `01-SK79DZY0BK`, `01-J781DTKHX9` livrées en plus). |
| A3 | Contrôle anti double achat impossible (token expiré, Gmail en panne) : la ligne réessaie au lieu de partir en revue. Notif « Tokens StockX expirés » si aucun token valide. |
| A4 | #8045 achetée le 09.12 (`01-DYAVVHL2AH`). Pas de fix : une Express bloquée alerte maintenant après 3 h (A10). |
| A5 | Chrome fermé en plein lot : le lot rouvre Chrome et continue. Avant le clic, la ligne réessaie dans 30 s au lieu de 15 min de pause. |
| A6 | Commande sans ligne ouverte (#8091) : ligne marquée faite. Si la ligne demandée n'est plus ouverte, le checkout ne prend plus la première ligne de la commande (risque d'acheter un autre produit). |
| A7 | #8175 : grille KickDB en tailles US, « 8.5 » traité comme US 8.5. #7979 : « 7Y » passe tel quel comme taille StockX. |
| A8 | Règle « page stable » appliquée même après un release. |
| A9 | Une ligne Galaxus refusée dans les dernières 24 h ne retient plus les Shopify standard. |
| A10 | Notif « En revue #… » dès qu'une ligne passe en revue, avec la raison. Express non achetée : notif après 3 h (avant 12 h). |
| E1 | (Remplacé le 30.12.2026 par la liste du matin, `troubleWatch.ts`.) Rapport du matin à 08:00 (achetées 24 h, Express en attente, lignes en revue par raison, échecs). |

## A. Bugs à corriger (liste du 14.12)

### A1. Un mail « Commande en livraison Xpress confirmée » arrête tout le buyer
- **Ce qui se passe :** après « Passer commande », le buyer cherche le numéro StockX dans Gmail. Le mail Xpress a un autre format, il ne trouve pas le numéro, donc il croit à un paiement sans numéro et arrête tout le buyer, pas seulement la ligne.
- **Combien :** 7 lignes en 7 jours, plusieurs halts complets.
- **Fix proposé :** lire aussi le format Xpress. Sinon, retrouver la commande dans la liste StockX (produit, taille, heure). Si c'est toujours flou, bloquer uniquement cette ligne et envoyer une notif, pas arrêter le buyer.

### A2. Commande Express obtenue alors que le buyer avait choisi Standard
- **Ce qui se passe :** StockX passe parfois la commande en Express. Le buyer considère ça comme un échec (`wrong_lane_only`) : l'achat est bien fait et payé, mais il n'est pas relié à la commande client.
- **Conséquence :** la page ops montre la ligne comme « pas achetée », et il y a un risque d'achat en double. Cas : #8099 (`01-BH1978TUKR`, bloquée à la main) et #8108 (`01-SK79DZY0BK`).
- **Fix proposé (tu as dit OK) :** accepter l'achat Express comme acheté si le total reste sous le prix max, et le relier.

### A3. Ligne bloquée « faute de token StockX » au contrôle anti double achat
- **Ce qui se passe :** avant chaque achat, le buyer vérifie sur StockX qu'on n'a pas déjà acheté la paire. Il lui faut un token de connexion StockX valide. À ce moment-là, tous les tokens étaient expirés, donc le contrôle était impossible. Par sécurité le buyer n'achète pas (correct), mais il met la ligne « en revue » et ne la reprend jamais tout seul (faux).
- **Cas :** Shopify #8063, plus 3 lignes Galaxus.
- **Fix proposé :** rafraîchir le token automatiquement avant le contrôle. S'il n'y en a toujours pas, réessayer 15 min plus tard, sans revue. Notif si ça dure plus d'une heure.

### A4. #8045 Express : la page de paiement StockX ne charge jamais
- **Ce qui se passe :** la page `/buy` reste vide (« checkout hydrate timeout »). Le buyer réessaie en boucle depuis 9 jours, sans résultat et sans alerte claire.
- **Fix proposé :** analyser la page sauvegardée. Après 3 échecs, essayer une autre URL ou une autre option de livraison, puis envoyer une notif « Express bloquée, raison X ».

### A5. « Navigateur fermé » en plein lot
- **Ce qui se passe :** 43 lignes en 7 jours ont échoué avec « Target page, context or browser has been closed ». Causes : les déploiements qui recréent le conteneur, les nettoyages de Chrome que j'ai lancés à la main, parfois un crash. Tout le lot est mis en pause 15 min.
- **Fix proposé :** si Chrome se ferme, le relancer et continuer le lot au lieu de tout mettre en pause.

### A6. Commande déjà achetée qui revient en boucle (#8091)
- **Ce qui se passe :** #8091 est déjà achetée. Le buyer a quand même essayé 20 fois avec « commande introuvable ou vide », puis l'a mise en revue.
- **Fix proposé :** si Shopify n'a plus aucune ligne ouverte, ou si un achat est déjà relié, marquer la ligne comme faite, sans erreur.

### A7. Tailles
- **#8175 :** Shopify contient « 8.5 » comme taille EU, alors que c'est une taille US. Fix : si la valeur n'existe pas sur la grille EU du produit mais existe en US, utiliser la taille US.
- **#7979 :** taille enfant (GS) sans équivalent dans la table. Fix : lire la grille de tailles GS de la page StockX.

### A8. Règle « page stable » après un release manuel
- **Ce qui se passe :** après un release, il faut un refus de prix de plus avant que la règle joue. Ça coûte un passage navigateur pour rien.
- **Fix proposé :** appliquer la règle dès qu'il y a 3 lectures de page identiques, même après un release.

### A9. Les vieilles lignes Galaxus trop chères freinent les Shopify standard
- **Ce qui se passe :** l'ordre est « la commande la plus ancienne d'abord, tous canaux confondus ». Toutes les 3 h, les lignes Galaxus refusées (trop chères, sans vendeur) reviennent dans la file. La « plus ancienne » redevient alors une commande d'octobre, et les Shopify standard récentes attendent que Galaxus ait fini de revérifier.
- **Fix proposé :** calculer la date « la plus ancienne » seulement sur les lignes réellement achetables. Celles refusées dans les dernières 24 h ne comptent pas.

### A10. Alertes trop tardives
- **Ce qui se passe :** une ligne bloquée ne déclenche une notif qu'après le nombre max d'essais, et une Express qu'après 12 h.
- **Fix proposé :** notif Express après 3 h sans achat, notif dès qu'une ligne passe « en revue », avec la raison en clair.

## B. Déjà corrigé (14.12)

| # | Problème | Correction |
|---|---|---|
| B1 | Notifs du buyer envoyées sur un autre topic ntfy (tu ne recevais rien) | `buyer.env` corrigé, tout part sur `resell-lausanne-ntfy-123` |
| B2 | Achats Shopify coupés 3 jours (7–10.12) sans que personne le sache | Notif « Achats Shopify coupés » (PR #787) |
| B3 | #8048 bloquée par le contrôle de prix (page 230.70 vs cotation 201.67) | Règle « page stable » (PR #787). #8048 achetée `03-68PBSDLPWG` |
| B4 | Essentials jamais achetées (même les modèles qu'on n'a pas) | Exclues seulement pour les SKU qu'on stocke (PR #788) |
| B5 | Page ops : « drapeau entrepôt éteint » alors que le buyer l'avait allumé | Allumé par défaut partout (PR #788) |
| B6 | Page vide prise pour un problème de taille (blocage 3 h) | Réessayée tout de suite (PR #788) |
| B7 | Commandes du jour pas chargées (#8188 pas vue 9 h après paiement) | Commandes jamais vues chargées en premier (PR #789) |

## C. Ce que je ne sais pas ou ne comprends pas

- **C1. Liste old-dd :** 91 commandes exclues depuis le 10.12, sans trace de qui l'a créée ni pourquoi. Détail : [old-dd-skip-20261210.md](old-dd-skip-20261210.md). Presque tout est du `NER_` (pas StockX), donc l'enlever ne changerait presque rien.
- **C2. Lignes fournisseur `NER_` :** 353 lignes Galaxus sur 45 jours (333 en directe, 20 en entrepôt) sans achat StockX. Ce n'est pas le travail du buyer. Je ne peux pas confirmer que quelqu'un, ou le partenaire, les traite toutes.
- **C3. Lignes `REI_` / `WEL_` :** 9 lignes. Même question : qui les achète ?
- **C4. Deux chemins de rachat après une annulation StockX :** le rachat automatique côté web est allumé (`STOCKX_AUTO_REBUY_ON_CANCEL=1`), celui du buyer est coupé (`STOCKX_BUYER_REBUY=0`). Je ne sais pas lequel tu veux garder. Les deux en même temps risquent de se marcher dessus. Il existe un verrou entre eux, mais je ne l'ai pas encore vérifié de bout en bout.
- **C5. Fenêtre Shopify :** le buyer ne regarde que les commandes Shopify depuis le 01.12 (`STOCKX_BUYER_SHOPIFY_SINCE`). Les plus anciennes encore ouvertes ne sont plus dans la file.
- **C6. `galaxus-skip-orders.txt` :** 272 commandes exclues (annulations, achats ailleurs, cas réglés à la main). Jamais revue en entier.

## D. Décisions à prendre (toi ou le SAV)

- **D1. Trop cher :** 51 lignes Galaxus et 5 Shopify sont refusées parce que StockX coûte plus de 10 % au-dessus du prix de vente. Règle à fixer : acheter à perte jusqu'à X CHF ou X %, ou annuler après N jours ?
- **D2. Aucun vendeur :** 20 lignes. Annuler après combien de jours ?
- **D3. #8013 et #7921 (Express) :** pas achetables (aucun vendeur ; 399 vs 336). Le SAV décide.

## E. Ce que la boucle fait seule, et ce qu'elle ne peut pas faire

**Elle fait seule :** réessayer, changer d'IP/proxy, recharger la page, attendre, classer chaque erreur, appliquer les remèdes déjà connus (`lib/stockxBuyer/learnings.ts`), et compter les erreurs inconnues.

**Elle ne peut pas :** modifier son propre code. C'est voulu : aucun changement de code directement sur le VPS, tout passe par une PR (règle du repo). Une nouvelle sorte d'erreur demande donc un correctif écrit, testé et déployé.

**Proposition E1 :** un rapport chaque matin à 08:00 sur ton téléphone, avec :
- les nouvelles erreurs de la nuit ;
- les lignes bloquées depuis plus de 24 h ;
- les Express pas achetées depuis plus de 3 h ;
- le fix proposé pour chacune.

Tu réponds avec les numéros à corriger.

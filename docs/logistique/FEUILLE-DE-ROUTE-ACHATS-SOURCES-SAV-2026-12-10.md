# Feuille de route : achats, sources d'approvisionnement, SAV (2026-12-10)

Demande de Théo du 2026-12-10 au soir. Complète `DEMANDES-2026-12-09.md` (PR #679).
Constat fait sur `main` @ 21f2aa76 et sur le VPS.

## Ce qui existe déjà

- **Carnet de commandes unique** (`lib/orderbook`, page `/warehouse/orders`). Ses tables viennent des
  22 migrations entrepôt, en cours d'application en prod le 2026-12-10.
- **« Où acheter »** (`/api/orderbook/where-to-buy`, `lib/orderbook/buyElsewhere.ts`). Il cherche sur Google Shopping
  (SerpApi, clé présente sur le VPS), lit les pages des boutiques, garde celles qui ont le même code-barres ou la même
  taille en stock, et donne le lien d'achat. C'est une proposition : une personne vérifie et achète. Le cache
  (1 h par article et taille) vit en mémoire, il est donc perdu à chaque déploiement.
- **Fournisseurs partenaires par CSV** (NER, THE, GLD…) dans `SupplierVariant`. Ils sont déjà comparés par GTIN pour choisir
  l'offre Galaxus (`galaxus/exports/gtinElection.ts`), mais pas au moment d'une vente Shopify.
- **Scrapers de sites** (`scripts/run-*-detached.sh` : exlibris, fantasywelt, baby-walz, reichelt). La plupart ne sont
  planifiés nulle part.

## Ce qui manque, par ordre de valeur

1. **Comparateur au moment de la vente.** À chaque commande payée, comparer le coût StockX à la meilleure offre
   connue : tous les fournisseurs de `SupplierVariant` avec du stock, et « Où acheter » en option. Afficher l'économie
   et la marge nette, avec le port, les frais de douane et TVA, et le délai. Réutiliser `findBuyableOffers` et
   `gtinElection`, et lire seulement dans la base. Pour limiter les recherches Google (SerpApi est payant à la
   recherche), ne chercher que si la marge est faible ou le coût StockX élevé.
2. **Commandes au fournisseur WhatsApp (Chine)** dans le carnet (section C de la PR #679) :
   - une commande fournisseur : lignes GTIN, taille, quantité, prix ; statut commandé → payé → expédié → reçu ;
     numéro de suivi ;
   - un bouton « Copier le message WhatsApp » qui produit le texte prêt à coller (modèle, taille, quantité) et un lien
     `wa.me` ;
   - la réception au scan entrepôt clôt la ligne et met la paire en stock (prix verrouillé, section F).
   On ne passe pas tout de suite par l'API WhatsApp Business (compte Meta, coût par message) : le copier-coller suffit.
3. **Nouveaux fournisseurs et sources.** Une fiche fournisseur (canal, délai, frais, fiabilité) et un import générique
   CSV / Google Sheet qui réutilise le pipeline CSV des partenaires. Ajouter aussi une liste de boutiques connues pour
   « Où acheter ».
4. **Base de prix Google.** Indexer tout le catalogue coûterait trop cher en recherches. On garde plutôt chaque
   recherche faite dans une table (au lieu du cache en mémoire), et on rafraîchit la nuit, avec une limite, les
   modèles les plus vendus.
5. **Magasins physiques.** Une page mobile : scanner le code-barres, saisir le prix et le magasin. Le relevé va dans la
   même table d'offres, marqué « relevé manuel » et daté. On ne peut pas scraper un magasin physique : le relevé sur
   place est la seule source fiable.
6. **Rentabilité.** Une seule formule, affichée partout : prix de vente net des frais du canal − coût d'achat − port
   − douane et TVA.

## SAV : pas fini

- Les actions (remboursement, annulation, geste, adresse) ne font qu'un aperçu : `SAV_ACTIONS_ENABLED` n'est pas
  défini sur le VPS. C'est voulu (règle du 2026-12-08 : jamais pour de vrai sans accord).
- Gorgias n'est pas connecté : aucune variable `GORGIAS_*` sur le VPS.
- L'alerte des colis bloqués depuis 3 jours ouvrés est dans la PR #644, encore en brouillon.
- L'agent SAV peut écrire dans la base et lit tout le `.env`. Il faut le limiter avant de l'ouvrir à plus de monde.
- Frais de retour (14 jours, −5 % remboursement sur carte, +5 % en avoir) : les textes du site sont faits. Il reste à
  vérifier que le calcul de l'outil applique les mêmes règles.

## Ordre proposé pour la prochaine session

1. Vérifier en prod que les migrations sont passées et que « Où acheter » répond sur `/warehouse/orders`.
2. Le comparateur au moment de la vente (point 1). Il ne fait que lire, donc pas de risque.
3. Les commandes au fournisseur WhatsApp (point 2).
4. Le SAV : finir la PR #644, limiter l'agent, puis décider avec Théo si on active les actions.

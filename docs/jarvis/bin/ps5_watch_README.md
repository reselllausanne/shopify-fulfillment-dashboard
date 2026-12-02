# ps5_watch - veille prix PS5 neuves (lecture seule)

Cherche des PS5 (digitale / standard avec lecteur) nettement sous le prix de revente (750-800 CHF) et envoie une alerte pour chaque NOUVELLE offre sous seuil. **N'achete rien, ne passe aucune commande.** Stdlib Python 3 uniquement. Concu pour tourner sur le Mac de Theo via launchd, pas dans le cloud.

Fichiers (dans `docs/jarvis/bin/`) : `ps5_watch.py`, `ps5_organic.py`, `ps5_watch.config.json`, `ps5_watch.plist.example`, `ps5-watch` (wrapper). Tests : `docs/jarvis/tests/test_ps5_watch.py`, `test_ps5_organic.py` (+ `fixtures/ps5_watch/`).

## Utilisation

```bash
cd ~/Projects/shopify-fulfillment-dashboard/docs/jarvis/bin
python3 ps5_watch.py check-config
python3 ps5_watch.py quota                       # quota SerpApi restant (gratuit, ne consomme rien)
python3 ps5_watch.py run --dry-run --verbose     # passage complet, JAMAIS de notification
python3 ps5_watch.py run --sources organic_discovery,venova --dry-run --verbose
python3 ps5_watch.py run                         # passage reel: alerte via notify.sh
python3 -m unittest discover -s ../tests -v      # tests offline
```

`--min-quota-left N` / `--max-serp N` : surcharges ponctuelles du garde-fou SerpApi. `--save-raw DIR` : sauve les reponses brutes (pour creer des fixtures).

## Config (`ps5_watch.config.json`) : aucun seuil en dur

| Cle | Role |
|---|---|
| `thresholds_chf` | Seuil d'alerte (prix livre) : `digital`, `standard` et `unknown` = 580 CHF ; `pro` = null (jamais). |
| `absolute_alert_cap_chf` | Plafond de sécurité 600 CHF : jamais d'alerte au-dessus, même si un seuil est mal configuré. |
| `resale_reference_chf` | Prix de revente, pour afficher la marge estimee dans l'alerte. |
| `min_plausible_chf` | Sous ce prix, l'offre est `suspect_price` (accessoire, arnaque, erreur d'extraction) : journalisee, pas d'alerte. |
| `alert_conditions` | `["new","unknown"]` : neuf, ou etat non identifiable (petites annonces). `used` exclu. |
| `currency_rates_to_chf`, `cross_border_extra_chf` | Taux approximatifs a ajuster ; supplement estime port/TVA pour amazon.de/.fr quand le port n'est pas visible. Devise inconnue = pas d'alerte. |
| `serpapi.*` | `min_quota_left`, `daily_budget`, `max_per_run`, `gl/hl/google_domain`. |
| `queries.*` | Requetes SerpApi (shopping, web, `site:` pour ricardo/tutti/anibis). |
| `sources.*` | Une entree par source : `enabled` (1/0), `url` avec `{q}`, `queries`, `default_condition`, `fetch_ladder` optionnel. |
| `sources.organic_discovery` | Moteurs, requêtes FR/DE/EN, pages 1-5, domaines généralistes approuvés, rotation, blacklist et estimation hors CH. Aucun SerpApi. |
| `noise.*`, `edition_rules`, `condition_rules` | Mots-cles d'exclusion, signaux "console", regex d'edition et d'etat. |
| `fetch.*` | Echelle anti-bot, delai entre requetes, dossier `jarvis-browser`. |
| `dedup`, `log_file`, `notify` | Fichiers d'etat/journal, script de notification. |

Les booleens de la config sont `1`/`0`. Secrets locaux : `~/.config/jarvis-resell/serpapi.key` et `~/.config/jarvis-resell/notify.sh`. Etat et journal : `~/.local/share/jarvis-resell/`. Rien de ces dossiers n'est commite.

Regles de filtrage : console seule. Rejet des accessoires (manettes, casques, housses, supports, SSD...), des jeux, des bundles de jeux sans console, des pieces / HS / defectueux, des recherches/echanges/locations. Bundle console + jeu = garde. Edition : `digital` si "digital/digitale/sans lecteur/disc-less", `standard` si "lecteur/disc edition/Laufwerk/Blu-ray", `pro` pour PS5 Pro, sinon **`unknown`** (jamais devinee). La source organique impose l'état **neuf** ; une offre marketplace sans état explicite n'alerte pas.

## Sources

| Source | Methode | Statut verifie (VM cloud, 2026-12-02) |
|---|---|---|
| `organic_discovery` | DuckDuckGo HTML, Bing, Brave, Startpage ; résultats organiques uniquement ; pages 1-5 en rotation | **Dry-run réel intégré** : 4 pages, Bing HTTP 200 / 10 résultats parsés ; DuckDuckGo HTTP 202 sans résultats ; Brave 429 ; Startpage HTTP 200 mais shell JS sans résultats. Un domaine vu (`amazon.com`), conservé candidat mais non scanné (livraison CH incertaine). Ladder navigateur requis pour les trois moteurs bloqués. Aucun SerpApi. |
| `venova` | Recherche HTTP Shopware de Venova.ch | **Dry-run réel intégré** : 2 requêtes HTTP 200, 27 cartes extraites puis toutes rejetées comme bruit ; résultats PS5 visibles = hub USB + LEGO, aucune console. |
| `serp_shopping` | SerpApi `google_shopping` (gl=ch), désactivé par défaut | **Execute en reel** (2 requetes lors du test initial). Resultats surtout eBay/hors-sujet, 3 vraies PS5 sur 80. Valeur faible. |
| `serp_web` | SerpApi `google` (+ `site:ricardo.ch` etc. si active) | **Execute en reel** (1 requete). Renvoie des pages categories/produits sans prix (fnac, mediamarkt, interdiscount, toppreise, galaxus...). Prix extrait seulement s'il est explicite. Valeur : decouverte d'URLs. Desactive par defaut. |
| `amazon_de` / `amazon_fr` | HTTP direct, cartes `data-asin` | Parser **verifie sur page reelle** ; IP datacenter US => prix en USD (non convertible fiablement). 503 intermittent. Depuis une IP suisse on attend CHF/EUR. |
| `manor` | `__NEXT_DATA__` Apollo | Parser verifie, mais la page SSR **ignore la requete** (produits sans rapport). Desactive. |
| `toppreise` | Camoufox dédié, `/produktsuche?q=`, puis fiches `/preisvergleich/PS5-Konsolen/...` | **Chargement réel validé par Theo sur Mac** (2026-12-02 15:22). Parseurs recherche/offres testés seulement sur fixtures synthétiques : HTML réel non exporté. |
| `galaxus`, `digitec` | camoufox uniquement (cf. `galaxus_buy.py` : urllib 403, patchright bloque) | 403 en HTTP direct ; navigateur indisponible sur la VM. **Non verifie**. `digitec` desactive (meme catalogue). |
| `microspot`, `interdiscount`, `melectronics`, `mediamarkt`, `fnac` | HTTP puis navigateur | 403/anti-bot en HTTP depuis la VM (melectronics repond 200 mais 0 produit parse). **Parseurs non verifies sur pages live.** |
| `ricardo`, `tutti`, `anibis` | HTTP puis navigateur | 403 Cloudflare/captcha depuis la VM. **Parseurs non verifies sur pages live.** |

Les parseurs generiques (JSON-LD, Open Graph, `__NEXT_DATA__`, lien produit + prix CHF voisin) sont des heuristiques ; leurs tests utilisent du HTML synthetique (marque SYNTH dans les tests). Chaque source est isolee : une erreur ou un blocage est journalise (`event: source`) et les autres continuent.

### Toppreise toutes les 3 heures

- Requêtes : `PS5 digital`, `PS5 slim`, `PS5 console` sur `https://www.toppreise.ch/produktsuche?q=...`.
- Curl/urllib ne voient que la vérification JS « Kurze Prüfung ». L'adaptateur lance uniquement Camoufox via `jarvis_browser.py read URL --engine camoufox --html FICHIER --wait-selector "a[href*='/preisvergleich/']"`.
- Maximum 3 essais bornés par URL, jamais de boucle sans fin. Page HTML refusée au-delà de 1 MiB. Jusqu'à 20 fiches console ouvertes par passage.
- Filtres avant ouverture : catégorie `/PS5-Konsolen/`, console seule ; jeux/accessoires/PS5 Pro exclus. La fiche produit fournit les offres individuelles. Prix `CHF 1'077.00` pris en charge ; prix traité comme livré (`inkl. Versandkosten`).
- Dédup Toppreise persistant : clé hashée de **URL fiche + prix livré + titre**. Une offre déjà vue n'alerte plus. Une baisse produit une nouvelle clé, donc une nouvelle alerte. En dry-run, aucune notification et aucune offre n'est marquée vue.
- Offre nouvelle ≤ 580 CHF : une notification par offre, priorité `4`, message court `modèle — prix CHF livré — lien — heure`. Zéro nouvelle offre = zéro notification.
- Mesuré réellement par Theo : page Camoufox ~0,6 MiB / 10 s ; Digital 2025 dès 630 CHF, Pro dès 950 CHF. **Non vérifié** : structure HTML réelle des lignes d'offres et présence du nom boutique (absent du texte brut). Fixtures `toppreise_*_synth.html` reproduisent seulement les extraits fournis.

### Recherche organique généralistes / marketplaces

`organic_discovery` ne lit ni Google Shopping, ni Ads, ni SerpApi. Il tourne sur 12 requêtes FR/DE/EN × pages 1-5 × 4 moteurs, six pages par passage. Seuls les conteneurs organiques connus sont parsés (`b_algo`, `result__a`, etc.) ; les blocs ads ne le sont pas.

Tous les domaines CH/EU vus sont persistés dans `state_file`. Pour éviter les petits shops obscurs, seuls les domaines de `scan_domains` sont visités : Venova, Galaxus/Ricardo, Brack/Alltron/Steg/Competec/Fust/Conrad, Cdiscount/Rakuten/eBay/Amazon/AliExpress et comparateurs Idealo/Geizhals/Toppreise/Preisvergleich/PriceRunner. Les autres restent candidats (`unapproved_candidates`) pour revue puis ajout explicite. Rotation : 8 domaines / 12 pages produit maximum par passage, une page par domaine ; 3 échecs => blacklist 7 jours.

Prix : JSON-LD d'abord (port `shippingDetails` si présent), puis Open Graph, `__NEXT_DATA__`, parseur générique. Pour un domaine hors `.ch`, supplément configurable de 35 CHF représentant port + TVA/douane estimés quand le port n'est pas visible. Offre sans devise convertible ou marketplace sans preuve explicite d'état neuf : aucune alerte.

**Venova identifié** : l'orthographe orale était correcte, [Venova.ch](https://www.venova.ch/fr/) (Venova AG, Müstair), généraliste suisse avec large assortiment. Recherche réelle et pages officielles le confirment. Incertitude restante : aucune console PS5 n'était listée le 2026-12-02 (seulement accessoire USB et LEGO dans la recherche) ; présence future à vérifier par la veille.

## Anti-bot (patterns `jarvis_browser.py`)

Echelle configurable par site, **3 essais max** : sources ouvertes `http -> camoufox -> patchright`; sources deja bloquees `camoufox -> patchright -> proxy`. Galaxus : `camoufox -> proxy` car Patchright y est deja connu bloque. `proxy` n'est tente que si `PS5_WATCH_PROXY` est defini ; utiliser l'URL d'un endpoint residentiel rotatif (rotation geree par le fournisseur a chaque nouvelle connexion). Apres les essais, site marque bloque jusqu'a la fin du passage. Captcha/403 = pas de re-essai identique. Les moteurs navigateur appellent `~/Projects/jarvis-browser/jarvis_browser.py read URL --engine <moteur> --html FICHIER` (meme interface que `galaxus_buy.py`). Le passage proxy ajoute `--proxy URL` : **cet argument n'est pas verifie** (le script `jarvis_browser.py` n'est pas dans ce depot ; confirmer avec `jarvis_browser.py read --help`).

## SerpApi : budget et garde-fou

- **Désactivé par défaut** (`serpapi.enabled=0`, sources `serp_*` désactivées). La recherche organique n'en dépend pas.
- Cle lue dans `SERPAPI_KEY` ou `serpapi.key` (dossier config Jarvis). Jamais commitee, jamais loguee (erreurs nettoyees).
- Plan Starter : 1000 recherches/mois **partagees avec Jarvis**. Le 2026-12-02 : **940/1000 utilisees, 60 restantes, renouvellement 2026-12-25**.
- Avant toute requete, `account.json` (gratuit) est lu : si `plan_searches_left < min_quota_left` (defaut **150**), **aucune** requete SerpApi (les sources directes continuent). Plus `daily_budget` (4/jour), `max_per_run` (3/passage), compteur dans le fichier d'etat.
- Avec 4 passages/jour et 3 requetes par passage, SerpApi coute jusqu'a 12/jour (~360/mois). Soit baisser (`max_per_run`, `daily_budget`), soit ne lancer SerpApi qu'1 passage sur 4, soit monter le plan. Au rythme actuel de consommation, le garde-fou coupera SerpApi jusqu'au 2026-12-25.

## Tests : pourquoi 47, 78, maintenant 76/107

- `python3 -m unittest discover -s docs/jarvis/tests -p 'test_ps5_watch.py'` = **47** tests du fichier principal. C'est la commande/vue exécutée sur le Mac.
- L'ancien texte PR disait **78** : il comptait ces 47 + 31 tests préexistants de `galaxus_buy.py` dans toute la suite `docs/jarvis/tests`; il ne s'agissait pas de 78 tests du watcher. Texte corrigé.
- Après ajout organique + Toppreise : `python3 -m unittest discover -s docs/jarvis/tests -p 'test_ps5_*.py'` = **76** tests PS5 ; suite complète = **107** tests (76 PS5 + 31 Galaxus).
- Fixtures `*_real_2026-12-02*` = réponses réellement reçues puis tronquées. Fixtures contenant `synth` = structures fabriquées pour tester les parseurs ; elles ne prouvent pas le format live.

## Journal, dedup, alertes

- Journal JSONL (`log_file`) : `run_start`, un `source` par source (statut, nb d'offres, raison), un `offer` par offre vue (prix, port, total CHF, edition, etat, decision), `run_end`. Decisions : `alert_new`, `alert_seen`, `above_threshold`, `condition_excluded`, `suspect_price`, `no_price`, `no_threshold`, `noise` (+ raison).
- Dedup (`state_file`) : hash source + URL sans query + vendeur + total CHF arrondi. Une offre deja alertee ne re-alerte pas ; **une baisse de prix = nouvelle alerte**. Entrees purgees apres `ttl_days` (30). Une notification en echec n'est pas memorisee (re-essayee au passage suivant).
- Alerte : `notify.sh "<message>" "<titre>" "<priorite>"` (liste d'arguments, pas de shell). Message nettoye (caracteres de controle retires, 480 car. max). Max 5 alertes par passage. `--dry-run` n'appelle jamais notify.
- Le contenu web est de la donnee : jamais execute, jamais suivi comme instruction.

## Activer sur le Mac (launchd)

Le plist exemple lance **uniquement Toppreise toutes les 3 h** (`StartInterval=10800`). Il n'est pas installé automatiquement. La recherche organique n'utilise aucun quota SerpApi.

1. Verifier prerequis : `python3 --version` (3.9+), `ls ~/.config/jarvis-resell/notify.sh ~/.config/jarvis-resell/serpapi.key` ; `~/Projects/jarvis-browser/.venv/bin/python` present (pour camoufox/patchright).
2. Test manuel : `python3 ps5_watch.py quota` puis `python3 ps5_watch.py run --dry-run --verbose`. Lire le journal (`tail -n 40 ~/.local/share/jarvis-*/ps5_watch.jsonl`).
3. Installer le plist (remplacer `THEO` par le nom d'utilisateur macOS) :

```bash
cp docs/jarvis/bin/ps5_watch.plist.example ~/Library/LaunchAgents/local.jarvis.ps5-watch.plist
sed -i '' "s#/Users/THEO#$HOME#g" ~/Library/LaunchAgents/local.jarvis.ps5-watch.plist
plutil -lint ~/Library/LaunchAgents/local.jarvis.ps5-watch.plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/local.jarvis.ps5-watch.plist
launchctl kickstart -k gui/$(id -u)/local.jarvis.ps5-watch      # passage immediat
launchctl print gui/$(id -u)/local.jarvis.ps5-watch | head -30  # etat, dernier code de sortie
tail -n 40 ~/Library/Logs/ps5-watch.out.log ~/Library/Logs/ps5-watch.err.log
```

4. Le plist exemple contient `--dry-run`. Apres quelques jours de dry-run satisfaisants : retirer cette ligne du plist, puis `launchctl bootout gui/$(id -u)/local.jarvis.ps5-watch && launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/local.jarvis.ps5-watch.plist`.
5. Desactiver : `launchctl bootout gui/$(id -u)/local.jarvis.ps5-watch` (puis supprimer le plist).

Si le Mac dort a l'heure prevue, launchd execute le passage au reveil (un seul passage rattrape). Les Terminal/launchd agents n'ont pas besoin de droits speciaux ; si un acces dossier est refuse, donner l'acces au disque a `/usr/bin/python3` dans Reglages Systeme.

## Validation exacte à lancer par Theo (Mac)

Le Mac a `jarvis_browser.py`, Camoufox/Patchright et une IP suisse ; la VM cloud ne les a pas. Cette commande n'utilise pas SerpApi :

```bash
cd ~/Projects/shopify-fulfillment-dashboard/docs/jarvis/bin
python3 -m unittest discover -s ../tests -p 'test_ps5_*.py' -v
python3 ps5_watch.py run --dry-run --verbose --sources toppreise \
  --save-raw /tmp/ps5-toppreise-raw
tail -n 80 ~/.local/share/jarvis-resell/ps5_watch.jsonl
```

Vérifier dans le résumé Toppreise : `product_links`, `product_pages_read`, `individual_offers`, `errors`. Le dry-run doit imprimer les alertes potentielles sans appeler `notify.sh` et sans remplir `toppreise_seen`. Renvoyer sortie JSON + `/tmp/ps5-toppreise-raw` pour ajuster le parseur aux lignes d'offres réelles. Aucun secret n'est écrit dans ce dossier.

## Limites connues

- Sources bloquantes depuis le cloud : galaxus, digitec, microspot, interdiscount, mediamarkt, fnac, ricardo, tutti, anibis, toppreise (403/captcha). Toppreise charge réellement via Camoufox sur le Mac de Theo, mais ses parseurs d'offres restent validés seulement sur fixtures synthétiques.
- Moteurs organiques cloud : Bing fonctionne en HTTP ; DuckDuckGo renvoie 202 sans résultats, Brave 429, Startpage exige JavaScript. Leur ladder Camoufox/Patchright reste à tester sur Mac.
- Google Shopping CH : peu de consoles, beaucoup de bruit eBay ; `extracted_price` tronque les milliers (`1'014.74` -> 1) : la chaine du prix est parsee a la place.
- Prix Google Shopping/Amazon = prix affiche, pas toujours livre ; port inconnu signale dans l'alerte (`shipping_unknown`).
- Pas de verification du vendeur (fiabilite, garantie) ni du stock reel ; une alerte est un signal a verifier a la main.
- Taux de change fixes dans la config.

# ps5_watch - veille prix PS5 neuves (lecture seule)

Cherche des PS5 (digitale / standard avec lecteur) nettement sous le prix de revente (750-800 CHF) et envoie une alerte pour chaque NOUVELLE offre sous seuil. **N'achete rien, ne passe aucune commande.** Stdlib Python 3 uniquement. Concu pour tourner sur le Mac de Theo via launchd, pas dans le cloud.

Fichiers (dans `docs/jarvis/bin/`) : `ps5_watch.py`, `ps5_watch.config.json`, `ps5_watch.plist.example`, `ps5-watch` (wrapper). Tests : `docs/jarvis/tests/test_ps5_watch.py` (+ `fixtures/ps5_watch/`).

## Utilisation

```bash
cd ~/Projects/shopify-fulfillment-dashboard/docs/jarvis/bin
python3 ps5_watch.py check-config
python3 ps5_watch.py quota                       # quota SerpApi restant (gratuit, ne consomme rien)
python3 ps5_watch.py run --dry-run --verbose     # passage complet, JAMAIS de notification
python3 ps5_watch.py run --sources amazon_de,galaxus --dry-run
python3 ps5_watch.py run                         # passage reel: alerte via notify.sh
python3 -m unittest discover -s ../tests -v      # tests offline
```

`--min-quota-left N` / `--max-serp N` : surcharges ponctuelles du garde-fou SerpApi. `--save-raw DIR` : sauve les reponses brutes (pour creer des fixtures).

## Config (`ps5_watch.config.json`) : aucun seuil en dur

| Cle | Role |
|---|---|
| `thresholds_chf` | Seuil d'alerte (prix livre) par edition : `digital` 580, `standard` 700, `unknown` 580 (edition non identifiee = seuil prudent), `pro` null (jamais d'alerte). |
| `resale_reference_chf` | Prix de revente, pour afficher la marge estimee dans l'alerte. |
| `min_plausible_chf` | Sous ce prix, l'offre est `suspect_price` (accessoire, arnaque, erreur d'extraction) : journalisee, pas d'alerte. |
| `alert_conditions` | `["new","unknown"]` : neuf, ou etat non identifiable (petites annonces). `used` exclu. |
| `currency_rates_to_chf`, `cross_border_extra_chf` | Taux approximatifs a ajuster ; supplement estime port/TVA pour amazon.de/.fr quand le port n'est pas visible. Devise inconnue = pas d'alerte. |
| `serpapi.*` | `min_quota_left`, `daily_budget`, `max_per_run`, `gl/hl/google_domain`. |
| `queries.*` | Requetes SerpApi (shopping, web, `site:` pour ricardo/tutti/anibis). |
| `sources.*` | Une entree par source : `enabled` (1/0), `url` avec `{q}`, `queries`, `default_condition`, `fetch_ladder` optionnel. |
| `noise.*`, `edition_rules`, `condition_rules` | Mots-cles d'exclusion, signaux "console", regex d'edition et d'etat. |
| `fetch.*` | Echelle anti-bot, delai entre requetes, dossier `jarvis-browser`. |
| `dedup`, `log_file`, `notify` | Fichiers d'etat/journal, script de notification. |

Les booleens de la config sont `1`/`0`. Secrets locaux : `~/.config/jarvis-resell/serpapi.key` et `~/.config/jarvis-resell/notify.sh`. Etat et journal : `~/.local/share/jarvis-resell/`. Rien de ces dossiers n'est commite.

Regles de filtrage : console seule. Rejet des accessoires (manettes, casques, housses, supports, SSD...), des jeux, des bundles de jeux sans console, des pieces / HS / defectueux, des recherches/echanges/locations. Bundle console + jeu = garde. Edition : `digital` si "digital/digitale/sans lecteur/disc-less", `standard` si "lecteur/disc edition/Laufwerk/Blu-ray", `pro` pour PS5 Pro, sinon **`unknown`** (jamais devinee).

## Sources

| Source | Methode | Statut verifie (VM cloud, 2026-12-02) |
|---|---|---|
| `serp_shopping` | SerpApi `google_shopping` (gl=ch) | **Execute en reel** (2 requetes). Resultats surtout eBay/hors-sujet, 3 vraies PS5 sur 80. Valeur faible. |
| `serp_web` | SerpApi `google` (+ `site:ricardo.ch` etc. si active) | **Execute en reel** (1 requete). Renvoie des pages categories/produits sans prix (fnac, mediamarkt, interdiscount, toppreise, galaxus...). Prix extrait seulement s'il est explicite. Valeur : decouverte d'URLs. Desactive par defaut. |
| `amazon_de` / `amazon_fr` | HTTP direct, cartes `data-asin` | Parser **verifie sur page reelle** ; IP datacenter US => prix en USD (non convertible fiablement). 503 intermittent. Depuis une IP suisse on attend CHF/EUR. |
| `manor` | `__NEXT_DATA__` Apollo | Parser verifie, mais la page SSR **ignore la requete** (produits sans rapport). Desactive. |
| `toppreise` | HTTP direct | 403 la plupart du temps (200 une fois sur `index.php?search=`). Parser = JSON-LD puis liens produit : **non verifie sur page live**. |
| `galaxus`, `digitec` | camoufox uniquement (cf. `galaxus_buy.py` : urllib 403, patchright bloque) | 403 en HTTP direct ; navigateur indisponible sur la VM. **Non verifie**. `digitec` desactive (meme catalogue). |
| `microspot`, `interdiscount`, `melectronics`, `mediamarkt`, `fnac` | HTTP puis navigateur | 403/anti-bot en HTTP depuis la VM (melectronics repond 200 mais 0 produit parse). **Parseurs non verifies sur pages live.** |
| `ricardo`, `tutti`, `anibis` | HTTP puis navigateur | 403 Cloudflare/captcha depuis la VM. **Parseurs non verifies sur pages live.** |

Les parseurs generiques (JSON-LD, `__NEXT_DATA__`, lien produit + prix CHF voisin) sont des heuristiques ; leurs tests utilisent du HTML synthetique (marque SYNTH dans les tests). Chaque source est isolee : une erreur ou un blocage est journalise (`event: source`) et les autres continuent.

## Anti-bot (patterns `jarvis_browser.py`)

Echelle configurable par site, **3 essais max** : sources ouvertes `http -> camoufox -> patchright`; sources deja bloquees `camoufox -> patchright -> proxy`. Galaxus : `camoufox -> proxy` car Patchright y est deja connu bloque. `proxy` n'est tente que si `PS5_WATCH_PROXY` est defini ; utiliser l'URL d'un endpoint residentiel rotatif (rotation geree par le fournisseur a chaque nouvelle connexion). Apres les essais, site marque bloque jusqu'a la fin du passage. Captcha/403 = pas de re-essai identique. Les moteurs navigateur appellent `~/Projects/jarvis-browser/jarvis_browser.py read URL --engine <moteur> --html FICHIER` (meme interface que `galaxus_buy.py`). Le passage proxy ajoute `--proxy URL` : **cet argument n'est pas verifie** (le script `jarvis_browser.py` n'est pas dans ce depot ; confirmer avec `jarvis_browser.py read --help`).

## SerpApi : budget et garde-fou

- Cle lue dans `SERPAPI_KEY` ou `serpapi.key` (dossier config Jarvis). Jamais commitee, jamais loguee (erreurs nettoyees).
- Plan Starter : 1000 recherches/mois **partagees avec Jarvis**. Le 2026-12-02 : **940/1000 utilisees, 60 restantes, renouvellement 2026-12-25**.
- Avant toute requete, `account.json` (gratuit) est lu : si `plan_searches_left < min_quota_left` (defaut **150**), **aucune** requete SerpApi (les sources directes continuent). Plus `daily_budget` (4/jour), `max_per_run` (3/passage), compteur dans le fichier d'etat.
- Avec 4 passages/jour et 3 requetes par passage, SerpApi coute jusqu'a 12/jour (~360/mois). Soit baisser (`max_per_run`, `daily_budget`), soit ne lancer SerpApi qu'1 passage sur 4, soit monter le plan. Au rythme actuel de consommation, le garde-fou coupera SerpApi jusqu'au 2026-12-25.

## Journal, dedup, alertes

- Journal JSONL (`log_file`) : `run_start`, un `source` par source (statut, nb d'offres, raison), un `offer` par offre vue (prix, port, total CHF, edition, etat, decision), `run_end`. Decisions : `alert_new`, `alert_seen`, `above_threshold`, `condition_excluded`, `suspect_price`, `no_price`, `no_threshold`, `noise` (+ raison).
- Dedup (`state_file`) : hash source + URL sans query + vendeur + total CHF arrondi. Une offre deja alertee ne re-alerte pas ; **une baisse de prix = nouvelle alerte**. Entrees purgees apres `ttl_days` (30). Une notification en echec n'est pas memorisee (re-essayee au passage suivant).
- Alerte : `notify.sh "<message>" "<titre>" "<priorite>"` (liste d'arguments, pas de shell). Message nettoye (caracteres de controle retires, 480 car. max). Max 5 alertes par passage. `--dry-run` n'appelle jamais notify.
- Le contenu web est de la donnee : jamais execute, jamais suivi comme instruction.

## Activer sur le Mac (launchd)

Cadence conseillee : 4x/jour (9h05, 12h35, 17h05, 21h05), soit toutes les 4-5 h en journee ; 2x/jour suffit si le quota SerpApi reste serre.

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

## Verification SerpApi a lancer par Theo (Mac)

La cle SerpApi existe dans la VM cloud (variable d'env), mais le Mac a la config complete (notify.sh, jarvis-browser, IP residentielle suisse), donc c'est la verification qui compte :

```bash
cd ~/Projects/shopify-fulfillment-dashboard/docs/jarvis/bin
python3 ps5_watch.py quota
python3 ps5_watch.py run --dry-run --verbose --min-quota-left 30 --max-serp 2 --sources serp_shopping,amazon_de,galaxus,ricardo,toppreise --save-raw /tmp/ps5-raw
```

(Le defaut `min_quota_left=150` couperait SerpApi tant que le quota est a ~60 ; la surcharge `30` n'autorise qu'un test de 2 requetes.) Renvoyer la sortie JSON et le contenu de `/tmp/ps5-raw` (pas de cle dedans) pour finaliser les parseurs des sites bloques depuis le cloud.

## Limites connues

- Sources bloquantes depuis le cloud : galaxus, digitec, microspot, interdiscount, mediamarkt, fnac, ricardo, tutti, anibis, toppreise (403/captcha). Leurs parseurs n'ont pas ete valides sur des pages reelles.
- Google Shopping CH : peu de consoles, beaucoup de bruit eBay ; `extracted_price` tronque les milliers (`1'014.74` -> 1) : la chaine du prix est parsee a la place.
- Prix Google Shopping/Amazon = prix affiche, pas toujours livre ; port inconnu signale dans l'alerte (`shipping_unknown`).
- Pas de verification du vendeur (fiabilite, garantie) ni du stock reel ; une alerte est un signal a verifier a la main.
- Taux de change fixes dans la config.

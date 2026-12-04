# Claude Code — contexte partagé avec Cursor

Même repo, mêmes règles que Cursor. Source unique = fichiers git (GitHub). Ne pas dupliquer ici : ce fichier **importe** les règles existantes.

@AGENTS.md
@.cursor/rules/git-github-vps.mdc
@.cursor/rules/stockx-one-chrome.mdc
@.cursor/rules/stockx-self-login.mdc
@.cursor/rules/stockx-never-buy.mdc
@.cursor/rules/jarvis-context.mdc

## Différences Claude Code vs Cursor

- Les fichiers `.cursor/rules/*.mdc` sont lus ici via les imports ci-dessus. Nouvelle règle `alwaysApply: true` dans `.cursor/rules/` : ajouter sa ligne `@…` dans ce fichier.
- Règle `alwaysApply: false` (ex. `jarvis-context.mdc`) : importée quand même ici, appliquer seulement si le sujet colle.
- Le Chrome du Mac n'est jamais le buyer (voir `stockx-one-chrome`). Ne pas lancer Playwright dedans.

## Mémoire partagée (Cursor + Claude Code + Jarvis)

- Mémoire durable = `docs/jarvis/memory/decisions.md` (blocs `### D-xxx`, datés, sourcés). Lire avant de répondre sur une règle métier.
- Données vivantes : `docs/jarvis/SOURCES.md` puis `docs/jarvis/bin/jarvis`. Aucun secret ni export de prod dans git.
- Auto-memory de Claude Code (`~/.claude/projects/...`) = locale à ce Mac, **invisible** pour Cursor et l'autre Mac. Tout fait durable → `decisions.md`, commit, push.
- Handoff entre agents : branche GitHub + message de commit clair. Pas de WIP non pushé.

Détails : `docs/CLAUDE-CODE-CURSOR.md`.

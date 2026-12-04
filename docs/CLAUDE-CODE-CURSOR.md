# Claude Code + Cursor ensemble

Cursor = éditeur. Claude Code = agent dans un panneau Cursor (abo Anthropic). Même repo, même contexte via git.

## Setup (par Mac)

1. CLI : `npm i -g @anthropic-ai/claude-code` puis `claude --version`.
2. Extension Cursor : `anthropic.claude-code` (⌘⇧X) ou
   `/Applications/Cursor.app/Contents/Resources/app/bin/cursor --install-extension anthropic.claude-code`.
3. Login : ⌘⇧P → `Claude Code: Open in New Tab` → compte Claude Pro/Max. Ou `claude auth login`.
4. Retirer `ANTHROPIC_API_KEY` de l'env (shell, `.env.local`) : la clé API prime sur l'abo et facture à l'usage. Vérifier : `claude auth status` doit dire `claude.ai`, pas `api key`.
5. Dans le terminal intégré de Cursor : `claude` puis `/ide` pour lier au workspace (diffs dans l'éditeur, sélection partagée).

## Contexte partagé

| Quoi | Où | Lu par |
|------|----|--------|
| Règles agents | `AGENTS.md` | Cursor, Claude Code (via `CLAUDE.md`) |
| Règles Cursor | `.cursor/rules/*.mdc` | Cursor natif ; Claude Code via imports `@` dans `CLAUDE.md` |
| Mémoire métier | `docs/jarvis/memory/decisions.md` | les deux + Jarvis |
| Sources données | `docs/jarvis/SOURCES.md`, `docs/jarvis/bin/jarvis` | les deux |
| Handoff / WIP | branche GitHub | les deux, tous les Macs |

Pas locaux-seulement : mémoire auto Claude (`~/.claude/projects/`), chats Cursor, `.cursor/mcp.json` (gitignored, tokens).

## Règles d'usage

- Un sujet = une branche. Claude Code et Cursor sur la même branche : jamais en même temps sur les mêmes fichiers. Commit + push avant de changer d'agent.
- Nouvelle règle alwaysApply dans `.cursor/rules/` → ajouter `@.cursor/rules/<nom>.mdc` dans `CLAUDE.md`.
- Fait durable appris par un agent → `decisions.md` (`### D-xxx`), puis `python3 docs/jarvis/optimize/audit.py`.
- Secrets : jamais dans git. MCP avec tokens = config locale par Mac.
- Pas de `.claude/` tracké pour l'instant : un push touchant `.claude/**` déclenche Deploy VPS (hors `paths-ignore`). Si besoin (`settings.json`, commandes), ajouter `.claude/**` à `paths-ignore` dans le même PR.

## Facturation

Panneau Claude Code = quota Anthropic. Panneau Agent Cursor avec modèle Claude = quota Cursor. Le panneau choisi décide.

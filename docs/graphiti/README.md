# Graphiti : mémoire graphe partagée

Mémoire graphe pour Cursor et Claude Code (et Jarvis plus tard). Un seul graphe sur le VPS, accessible depuis les deux Macs.

Complément, pas remplacement : `docs/jarvis/memory/decisions.md` reste la source de vérité versionnée (git). Graphiti sert à la recherche de liens et de faits entre décisions, sources et chats.

## Architecture

- VPS `/opt/graphiti` : Neo4j 5.26 + serveur MCP Graphiti (profil `llm`).
- Tout est bindé sur `127.0.0.1`. Les Macs se connectent par tunnel SSH.
- Dépôt de référence : `docs/graphiti/` (ce dossier). Le VPS reçoit une copie de `docker-compose.yml`, jamais de `.env`.

## Déploiement VPS (une fois)

```bash
# depuis un Mac, copier le compose versionné sur origin/main :
git fetch -q origin
git show origin/main:docs/graphiti/docker-compose.yml | ssh resell-vps 'mkdir -p /opt/graphiti && cat > /opt/graphiti/docker-compose.yml'

# sur le VPS : .env avec mot de passe généré (jamais dans git)
ssh resell-vps 'cd /opt/graphiti && umask 077 && cat > .env <<EOF
NEO4J_USER=neo4j
NEO4J_PASSWORD=$(openssl rand -hex 24)
GRAPHITI_GROUP_ID=resell-lausanne
SEMAPHORE_LIMIT=5
EOF
docker compose up -d neo4j && docker compose ps'
```

Mettre `OPENAI_API_KEY=…` dans `.env` puis `docker compose --profile llm up -d` pour le serveur MCP.

## Accès depuis un Mac (tunnel)

```bash
ssh -N -L 8000:127.0.0.1:8000 -L 7687:127.0.0.1:7687 resell-vps
```

MCP Cursor (`~/.cursor/mcp.json`) : `"graphiti": { "url": "http://127.0.0.1:8000/mcp" }`.
Claude Code : `claude mcp add --transport http --scope user graphiti http://127.0.0.1:8000/mcp`.

Endpoint vérifié : `/mcp` (sans slash : `/mcp/` renvoie 307). Tunnel persistant sur le Mac : LaunchAgent `com.resell.graphiti-tunnel` (`ssh -N -L 8000:127.0.0.1:8000 resell-vps`, KeepAlive).

## Fournisseurs (vérifié)

- Base : Neo4j. L'image `zepai/knowledge-graph-mcp:standalone` démarre sur FalkorDB par défaut : la commande force `--database-provider neo4j`.
- LLM + embeddings : OpenAI (`OPENAI_API_KEY`, `MODEL_NAME=gpt-4.1-mini`). Anthropic n'a pas d'API d'embeddings, donc pas de clé Claude seule.
- Lancement : `docker compose --profile llm up -d`. Les `already exists` au démarrage sur les index fulltext sont normaux.
- Test d'écriture + recherche OK (2026-12-04). Les épisodes sont en file d'attente : compter ~30 s avant recherche.

## Règles

- Pas de données de prod (commandes, stock, clients) dans le graphe. Décisions, sources et faits métier uniquement.
- Pas d'auth sur le serveur MCP : jamais exposé hors tunnel.
- Mettre à jour l'image : `docker compose pull && docker compose --profile llm up -d` (pas de deploy `/opt/resell`).
- Sauvegarde : volume `neo4j_data` (à inclure dans le backup VPS).

## Installation et hooks

- Sur chaque Mac : `python3 docs/graphiti/install.py` (tunnel, MCP, hooks Claude Code et Cursor, mode concis).
- Cursor Cloud : secrets `GRAPHITI_SSH_KEY` (clé limitée au tunnel) et `SSH_HOST`. Hooks du dépôt : `.cursor/hooks.json`.

- Filet Cloud : `docs/graphiti/cloud_sync.py` (cron VPS, /opt/graphiti) écrit une note `REPRISE (auto)` par run Cloud terminé, même sans note de l'agent.

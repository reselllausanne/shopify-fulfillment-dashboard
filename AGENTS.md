# Agent instructions

## Définition de « terminé » (obligatoire, tous les agents)

Une tâche qui a modifié un fichier n'est PAS terminée tant que la note de reprise n'est pas écrite : `python3 docs/graphiti/memory.py add "REPRISE <sujet>" "<branche, fait, reste, blocage>"` (ou `add_memory` si le MCP existe). À faire avant ta réponse finale, même pour une petite tâche. Détails : section « Mémoire partagée ».

## Parallel agents & Macs (read first)

Several Cursor chats (Cloud + local) may edit this repo at once. **Coordinate only via GitHub**, not local disk.

1. **Start:** `git fetch origin` → work on the **feature branch for this task** (user or chat must name it). Example: customer `/returns` exchange → `feat/returns-customer-exchange`. If none exists: `git switch -c feat/<topic> origin/main`.
2. **During:** One topic per branch. Do not mix unrelated files. Untracked files need `git add` + commit (or `git stash push -u`); plain stash drops untracked.
3. **Before switching branch or ending:** commit on that branch → `git push -u origin HEAD`. Unpushed work is invisible to other agents/Macs.
4. **Never** `git switch` with tracked dirty files on the wrong topic; never `switch -C` a feature branch onto `main` without explicit user OK.
5. **Helpers:** `./scripts/safe-sync.sh`, `./scripts/safe-push.sh`; returns WIP → `./scripts/returns-exchange-guard.sh` and `.cursor/rules/returns-customer-exchange.mdc`.
6. Full playbook: [`docs/PARALLEL-AGENTS.md`](docs/PARALLEL-AGENTS.md).

**Default user prompt for parallel work:** state **topic + branch**; ask agents to stay on that branch and push before stopping.

## Mémoire partagée (tous les agents, tous les chats)

Graphiti (MCP `graphiti`, group_id `resell-lausanne`) relie les chats. Setup : [`docs/graphiti/README.md`](docs/graphiti/README.md).

1. **Début de tâche :** `search_memory_facts` ciblé sur le sujet (max 5 faits) + chercher `REPRISE <sujet>`. Ne pas charger tout le graphe ni relire d'anciens chats.
2. **Pendant :** fait durable appris (cause d'un bug, piège, décision) → `add_memory` court, un fait par épisode, nom `<sujet>: <fait>`, avec date et source (commit, PR, fichier, chat).
3. **Fin ou pause :** `add_memory` nommé `REPRISE <sujet>` : branche, fait, reste à faire, blocage (10 lignes max).
4. **Décision confirmée par l'utilisateur :** aussi dans `docs/jarvis/memory/decisions.md`. En cas de conflit, git gagne ; le signaler.
5. **Jamais :** secrets, données clients, commandes, stock, logs bruts.
6. **Sans MCP (Cursor Cloud) :** `python3 docs/graphiti/memory.py search "<sujet>"`, `notes`, `add "REPRISE <sujet>" "<texte>"` (secrets Cloud : `GRAPHITI_SSH_KEY`, `SSH_HOST`).
7. **Graphiti injoignable :** le dire et continuer avec git.

## GitHub source of truth (mandatory)

- **GitHub `main`** is the only shared source of truth for both Macs and the VPS.
- Every change: feature branch → commit → push → PR/merge to `main` → **auto deploy** (Actions).
- When the user asks to **change and merge** (or ship / put on prod): merge to `main`, then **verify Deploy VPS succeeded** and report VPS SHA. Do not wait for a separate “deploy VPS” ask.
- Exception: merges touching **only** `docs/**`, `*.md`, `.cursor/**`, or `*.test.ts(x)` / `__tests__/**` do **not** trigger Deploy VPS (nothing runs on the VPS). Say so instead of waiting for a deploy.
- Every deploy recreates all workers (kills the in-flight Galaxus feed run; the feed worker drains up to ~25 min, now recreated last). Batch changes into fewer merges; avoid merging while a feed run/snapshot rebuild matters.
- **Never** hotfix on the VPS (`/opt/resell` is deploy-only).
- **Never** `git pull` over tracked dirty files; use `scripts/safe-sync.sh` / `scripts/safe-push.sh`.
- **Never** force-push, `reset --hard`, or `clean` unless the user explicitly orders it.
- Sync/deploy docs: [`docs/GITHUB-VPS-SYNC.md`](docs/GITHUB-VPS-SYNC.md).
- VPS deploy on push to `main`: [`.github/workflows/deploy-vps.yml`](.github/workflows/deploy-vps.yml).

## Warehouse module (Entrepôt)

- Code: `lib/warehouse/**` (domain + API), `app/warehouse/**`, `app/partners/**`. Contract and invariants: [`docs/warehouse/CONTRACTS.md`](docs/warehouse/CONTRACTS.md); entry point: [`docs/warehouse/README.md`](docs/warehouse/README.md).
- `lib/warehouse/**` imports **no** connector (Shopify, Galaxus, Decathlon, StockX, carrier, EDI, mail) and writes only `Warehouse*` tables. `lib/warehouse/__tests__/isolation.test.ts` enforces it.
- A printed pair QR (`<uuid>-<issuing site>`) is permanent: never change the format, the registry (`WarehouseLabelCode`) or the identity triggers; add a new format beside the old one and a fixture in `lib/warehouse/__tests__/fixtures/reference-qr.json`.
- Tests and recette run on the local isolated Postgres only (`scripts/warehouse/dev-db.sh`), never on production.

## StockX login (mandatory)

- Never ask the user to log in to StockX (Shopify or Galaxus). Find an autonomous way and prove it: [`.cursor/rules/stockx-self-login.mdc`](.cursor/rules/stockx-self-login.mdc).

## Cursor Cloud specific instructions

Cloud Agents run on a remote VM, not your Mac. They do **not** inherit Mac MCP OAuth or local `.env`.

### Before investigating production issues

1. Confirm secrets exist: `npx tsx scripts/cloud-agent-preflight.ts`
2. Use Supabase MCP (`execute_sql`) or Prisma with `DATABASE_URL` for DB queries
3. Timezone for "last night" business logic: **Europe/Zurich** (`TZ` is set in `.cursor/environment.json`)

### Database access

- Primary: `DATABASE_URL` / `DIRECT_URL` (Postgres via Prisma)
- Supabase MCP: OAuth must be connected at [cursor.com/agents](https://cursor.com/agents) → MCP → Supabase
- Useful tables for pricing/stock incidents:
  - `ChannelListingState` — last pushed price/stock per channel
  - `SupplierVariant` — DB source of truth for price/stock
  - `InventorySyncRun` — nightly job summaries
  - `GalaxusFeedRun` — feed export runs
  - `ShopifyOrder` — sales counts by day

### VPS (optional)

If `SSH_PRIVATE_KEY`, `SSH_HOST`, `SSH_USER` secrets are set:

```bash
mkdir -p ~/.ssh && chmod 700 ~/.ssh
printf '%s\n' "$SSH_PRIVATE_KEY" > ~/.ssh/hetzner && chmod 600 ~/.ssh/hetzner
ssh -i ~/.ssh/hetzner -o StrictHostKeyChecking=accept-new "$SSH_USER@$SSH_HOST"
```

VPS repo path: `/opt/resell`. Logs: `docker compose logs --since 24h`.

### Full setup checklist

See `.cursor/CLOUD_AGENT_SETUP.md` in this repo.

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

<!-- BEGIN:nextjs-agent-upgrade -->

## Next.js upgrade reminders

Upgrade reminders emitted by this project's installed Next.js CLI during `next dev` or `next build` are part of the `experimental.agentUpgrade` workflow. Follow these reminders' instructions while respecting user instructions declining upgrades.

<!-- END:nextjs-agent-upgrade -->

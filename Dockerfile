# syntax=docker/dockerfile:1
# Faster rebuilds: DOCKER_BUILDKIT=1 docker compose build
# Cache mounts reuse apt/npm/playwright downloads across builds (even when layers rerun).
FROM node:20-bookworm-slim

ENV NEXT_TELEMETRY_DISABLED=1
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

WORKDIR /app

# apt first: prisma/package changes must not re-run apt (cache order = least → most volatile)
# Install runtime deps for Playwright + remote desktop (noVNC)
RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,target=/var/lib/apt/lists,sharing=locked \
    apt-get update \
    && apt-get install -y --no-install-recommends \
        curl ca-certificates \
        xvfb fluxbox x11vnc novnc websockify \
        python3 python3-pip \
    && rm -rf /var/lib/apt/lists/*

COPY package*.json ./
COPY prisma ./prisma

# Install dev deps for build (Tailwind/PostCSS live in devDependencies)
RUN --mount=type=cache,target=/root/.npm,sharing=locked \
    npm install --include=dev

# Install browser binaries inside image (runtime can launch without reinstall).
# - Playwright chromium: Firefox/legacy paths + non-StockX scrapers.
# - Patchright chromium: stealth engine for StockX login/remint (CDP leaks patched).
# - Real Google Chrome: strongest Turnstile stealth, enabled via STOCKX_CHROME_CHANNEL=chrome.
RUN mkdir -p /ms-playwright \
    && npx playwright install --with-deps chromium \
    && npx patchright install chromium \
    && (npx patchright install --with-deps chrome || echo "patchright chrome install skipped (channel opt-in via STOCKX_CHROME_CHANNEL)")

# Python deps only need requirements.txt: keep above COPY . . so source edits skip pip.
COPY portable_product_upsert/requirements.txt portable_product_upsert/requirements.txt
# Python deps for the product-upsert bridge (portable_product_upsert).
# bookworm is PEP 668 externally-managed -> --break-system-packages for system install.
RUN pip3 install --break-system-packages --no-cache-dir -r portable_product_upsert/requirements.txt

COPY . .

# .next/cache mount: incremental SWC/webpack cache across deploys (not baked into image).
# Explicit heap for the build only: since the repo went private (2026-12-10) GitHub builds on the
# smaller standard runner, where Node's default heap (~2 GB) runs out during `next build`.
# 4 GB is what the default gave on the previous 16 GB runner; runtime NODE_OPTIONS are unchanged.
RUN --mount=type=cache,target=/app/.next/cache,sharing=locked \
    NODE_OPTIONS=--max-old-space-size=4096 npm run build

ENV NODE_ENV=production

EXPOSE 3000 6080

COPY docker-entrypoint.sh /app/docker-entrypoint.sh
RUN chmod +x /app/docker-entrypoint.sh

ENTRYPOINT ["/app/docker-entrypoint.sh"]
CMD []

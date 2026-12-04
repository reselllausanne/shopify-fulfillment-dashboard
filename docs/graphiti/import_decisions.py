#!/usr/bin/env python3
"""Importe docs/jarvis/memory/decisions.md dans Graphiti (un épisode par bloc ### D-xxx).

Usage (depuis la racine du repo, tunnel SSH actif sur 127.0.0.1:8000) :
  python3 docs/graphiti/import_decisions.py            # dry-run, affiche ce qui serait envoyé
  python3 docs/graphiti/import_decisions.py --apply    # envoie au MCP

Non idempotent : chaque run crée de nouveaux épisodes. Lancer une seule fois, ou
re-importer seulement les blocs modifiés (--only D-002,D-007).
Source de vérité = decisions.md (git). Le graphe est dérivé et reconstructible.
"""
import argparse
import json
import re
import sys
import time
import urllib.request
from pathlib import Path

MCP_URL = "http://127.0.0.1:8000/mcp"
GROUP_ID = "resell-lausanne"
DECISIONS = Path(__file__).resolve().parents[1] / "jarvis" / "memory" / "decisions.md"


def parse_blocks(text):
    blocks = []
    for m in re.finditer(r"^### (D-\d+)\n(.*?)(?=^### D-|\Z)", text, re.S | re.M):
        did, body = m.group(1), m.group(2).strip()
        fields = dict(re.findall(r"^- (\w+): (.*)$", body, re.M))
        blocks.append((did, fields, body))
    return blocks


class Mcp:
    def __init__(self, url):
        self.url = url
        self.sid = None
        self.n = 0

    def _post(self, body):
        h = {"Content-Type": "application/json", "Accept": "application/json, text/event-stream"}
        if self.sid:
            h["mcp-session-id"] = self.sid
        req = urllib.request.Request(self.url, data=json.dumps(body).encode(), headers=h, method="POST")
        with urllib.request.urlopen(req, timeout=60) as r:
            self.sid = self.sid or r.headers.get("mcp-session-id")
            return r.read().decode()

    def init(self):
        self._post({"jsonrpc": "2.0", "id": 0, "method": "initialize",
                    "params": {"protocolVersion": "2025-03-26", "capabilities": {},
                               "clientInfo": {"name": "import-decisions", "version": "1"}}})
        self._post({"jsonrpc": "2.0", "method": "notifications/initialized"})

    def call(self, name, args):
        self.n += 1
        return self._post({"jsonrpc": "2.0", "id": self.n, "method": "tools/call",
                           "params": {"name": name, "arguments": args}})


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--apply", action="store_true")
    ap.add_argument("--only", default="", help="ids séparés par virgule, ex. D-002,D-007")
    ap.add_argument("--url", default=MCP_URL)
    args = ap.parse_args()

    blocks = parse_blocks(DECISIONS.read_text(encoding="utf-8"))
    only = {x.strip() for x in args.only.split(",") if x.strip()}
    if only:
        blocks = [b for b in blocks if b[0] in only]
    print(f"{len(blocks)} blocs")

    for did, fields, body in blocks:
        episode = f"Décision {did} ({fields.get('status', '?')}) — topic {fields.get('topic', '?')}, date {fields.get('date', '?')}.\n{body}"
        print(f"- {did} status={fields.get('status')} topic={fields.get('topic')}")
        if not args.apply:
            continue

    if not args.apply:
        print("dry-run : relancer avec --apply")
        return 0

    mcp = Mcp(args.url)
    mcp.init()
    for did, fields, body in blocks:
        episode = f"Décision {did} ({fields.get('status', '?')}) — topic {fields.get('topic', '?')}, date {fields.get('date', '?')}.\n{body}"
        out = mcp.call("add_memory", {
            "name": did,
            "episode_body": episode,
            "source": "text",
            "source_description": f"docs/jarvis/memory/decisions.md {did}",
            "group_id": GROUP_ID,
        })
        ok = '"isError":false' in out
        print(f"{'OK ' if ok else 'ERR'} {did}")
        if not ok:
            print(out[:300], file=sys.stderr)
        time.sleep(1)
    print("terminé. Les épisodes sont traités en file : attendre ~1 min avant recherche.")
    return 0


if __name__ == "__main__":
    sys.exit(main())

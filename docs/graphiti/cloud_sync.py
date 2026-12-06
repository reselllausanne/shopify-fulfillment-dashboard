#!/usr/bin/env python3
"""Filet de sécurité : écrit dans Graphiti une note automatique pour chaque run d'agent Cursor Cloud terminé,
même si l'agent a oublié sa note REPRISE. Tourne sur le VPS (cron, hors /opt/resell). Installation :
  scp docs/graphiti/cloud_sync.py resell-vps:/opt/graphiti/ ; crontab : */15 * * * * python3 /opt/graphiti/cloud_sync.py
Lit CURSOR_API_KEY dans /opt/resell/.env (lecture seule). Premier lancement : marque l'existant comme vu."""
import base64, json, os, pathlib, re, sys, urllib.request

GROUP, STATE = "resell-lausanne", pathlib.Path("/opt/graphiti/cloud_sync_state.json")
DONE = {"FINISHED", "ERROR", "CANCELLED", "EXPIRED"}


def key():
    for l in open("/opt/resell/.env"):
        if l.startswith("CURSOR_API_KEY="):
            return l.split("=", 1)[1].strip().strip("\"'")


def cursor(path):
    r = urllib.request.Request("https://api.cursor.com/v1/" + path, headers={
        "Authorization": "Basic " + base64.b64encode((key() + ":").encode()).decode(), "User-Agent": "cloud-sync"})
    with urllib.request.urlopen(r, timeout=30) as x:
        return json.load(x)


def clean(t):
    t = re.sub(r"\S+@\S+\.\S+", "[email]", t)
    t = re.sub(r"\b(crsr|grok|sk|ghp|shpat|key)[-_][A-Za-z0-9_-]{12,}", "[secret]", t)
    return re.sub(r"\b\d{6,}\b", "[n]", t)


def mcp(tool, args):
    sid = None

    def post(b):
        nonlocal sid
        h = {"Content-Type": "application/json", "Accept": "application/json, text/event-stream"}
        if sid: h["mcp-session-id"] = sid
        with urllib.request.urlopen(urllib.request.Request("http://127.0.0.1:8000/mcp", json.dumps(b).encode(), h), timeout=30) as r:
            sid = sid or r.headers.get("mcp-session-id"); return r.read().decode()
    post({"jsonrpc": "2.0", "id": 0, "method": "initialize", "params": {"protocolVersion": "2025-03-26", "capabilities": {}, "clientInfo": {"name": "cloud-sync", "version": "1"}}})
    post({"jsonrpc": "2.0", "method": "notifications/initialized"})
    return post({"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": tool, "arguments": args}})


def main():
    first = not STATE.exists()
    seen = set(json.loads(STATE.read_text())) if not first else set()
    for a in cursor("agents?limit=50")["items"]:
        rid = a.get("latestRunId")
        if not rid or rid in seen or a["name"].lower().startswith("test"):
            continue
        run = cursor(f"agents/{a['id']}/runs/{rid}")
        if run["status"] not in DONE:
            continue
        seen.add(rid)
        if first:
            continue
        branches = ", ".join(b.get("branch", "") for b in (run.get("git") or {}).get("branches", []))
        body = (f"(auto) Agent Cloud « {a['name']} », run terminé {run.get('updatedAt', '')[:10]}, statut {run['status']}. "
                f"Branche: {branches or 'n/a'}. Lien: {a.get('url', '')}\nRésumé de l'agent : {clean(run.get('result') or '')[:1500]}")
        out = mcp("add_memory", {"name": f"REPRISE (auto) {a['name'][:60]}", "episode_body": body, "group_id": GROUP,
                                 "source": "text", "source_description": "cloud_sync"})
        if '"isError":true' in out:
            seen.discard(rid); print("erreur", a["name"], file=sys.stderr)
    STATE.write_text(json.dumps(sorted(seen)))


main()

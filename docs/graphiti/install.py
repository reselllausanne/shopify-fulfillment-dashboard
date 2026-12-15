#!/usr/bin/env python3
"""Installe la mémoire partagée sur un Mac : python3 docs/graphiti/install.py (relançable).
Prérequis : alias SSH `resell-vps` fonctionnel."""
import json, os, pathlib, plistlib, shutil, subprocess

HOME = pathlib.Path.home()
SRC = pathlib.Path(__file__).resolve().parent / "memory.py"
DST = HOME / ".resell" / "memory.py"


def load(p):
    if not p.exists():
        return {}
    shutil.copy(p, f"{p}.bak")
    return json.loads(p.read_text() or "{}")


def save(p, data):
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(json.dumps(data, indent=2) + "\n")


DST.parent.mkdir(exist_ok=True)
shutil.copy(SRC, DST)

plist = HOME / "Library/LaunchAgents/com.resell.graphiti-tunnel.plist"
if not plist.exists():
    plist.write_bytes(plistlib.dumps({"Label": "com.resell.graphiti-tunnel", "RunAtLoad": True, "KeepAlive": True,
        "ProgramArguments": ["/usr/bin/ssh", "-N", "-o", "ExitOnForwardFailure=yes", "-o", "ServerAliveInterval=30",
                             "-o", "BatchMode=yes", "-L", "8000:127.0.0.1:8000", "resell-vps"]}))
    subprocess.run(["launchctl", "bootstrap", f"gui/{os.getuid()}", str(plist)])

p = HOME / ".cursor/mcp.json"
d = load(p)
d.setdefault("mcpServers", {})["graphiti"] = {"url": "http://127.0.0.1:8000/mcp"}
save(p, d)
if shutil.which("claude"):
    subprocess.run(["claude", "mcp", "add", "--transport", "http", "--scope", "user", "graphiti",
                    "http://127.0.0.1:8000/mcp"], capture_output=True)

run = f'python3 "{DST}" hook'
p = HOME / ".claude/settings.json"
d = load(p)
for event, kind in (("SessionStart", "claude-start"), ("Stop", "claude-stop")):
    keep = [h for h in d.setdefault("hooks", {}).get(event, []) if "graphiti.py" not in str(h) and "memory.py" not in str(h)]
    d["hooks"][event] = keep + [{"hooks": [{"type": "command", "command": f"{run} {kind}", "timeout": 30}]}]
save(p, d)

p = HOME / ".cursor/hooks.json"
d = load(p)
d["version"] = 1
for event, kind in (("sessionStart", "cursor-start"), ("afterFileEdit", "cursor-edit"),
                    ("afterMCPExecution", "cursor-mcp"), ("stop", "cursor-stop")):
    keep = [h for h in d.setdefault("hooks", {}).get(event, []) if "memory.py" not in h.get("command", "")]
    d["hooks"][event] = keep + [{"command": f"{run} {kind}", "timeout": 30}]
save(p, d)

skill = HOME / ".claude/skills/concis/SKILL.md"
if not skill.exists():
    skill.parent.mkdir(parents=True, exist_ok=True)
    skill.write_text("---\nname: concis\ndescription: Réponses courtes et directes.\n---\n\n# Concis\n\n"
                     "- Conclusion en premier, 5 lignes par défaut.\n- Pas d'intro, de récap ni d'options non demandées.\n"
                     "- Toujours signaler échec, risque, action non faite.\n")
    md = HOME / ".claude/CLAUDE.md"
    if not md.exists():
        md.write_text("Applique les règles de @~/.claude/skills/concis/SKILL.md à chaque réponse.\n")
print("installé")

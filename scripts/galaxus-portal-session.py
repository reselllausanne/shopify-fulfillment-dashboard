#!/usr/bin/env python3
"""
Copy the Galaxus supplier portal session from Chrome on this Mac to the server, for the daily download of the
open positions (lib/galaxus/portalDownload.ts).

    python3 scripts/galaxus-portal-session.py                 # writes .data/galaxus-portal/session.json here
    python3 scripts/galaxus-portal-session.py --push resell-vps   # writes it on the server (/opt/resell/.data/...)

Only the cookies of the Galaxus / Digitec Galaxus domains are taken. macOS may ask once to let "security" read
the "Chrome Safe Storage" key. Nothing is printed but cookie names and expiry dates.
"""
import glob, hashlib, json, os, shutil, sqlite3, subprocess, sys, tempfile, time

CHROME = os.path.expanduser("~/Library/Application Support/Google/Chrome")
DOMAINS = ("galaxus", "digitecgalaxus")


def profile_with_portal():
    for db in sorted(glob.glob(os.path.join(CHROME, "*", "Cookies"))):
        with tempfile.TemporaryDirectory() as tmp:
            copy = os.path.join(tmp, "c.db")
            shutil.copy(db, copy)
            n = sqlite3.connect(copy).execute("select count(*) from cookies where host_key like '%partner.galaxus.ch'").fetchone()[0]
        if n:
            return db
    sys.exit("Aucun profil Chrome connecté au portail partner.galaxus.ch : s'y connecter d'abord.")


def decrypt_all(db):
    secret = subprocess.run(["security", "find-generic-password", "-w", "-s", "Chrome Safe Storage"], capture_output=True, text=True, check=True).stdout.strip().encode()
    key = hashlib.pbkdf2_hmac("sha1", secret, b"saltysalt", 1003, 16)
    with tempfile.TemporaryDirectory() as tmp:
        copy = os.path.join(tmp, "c.db")
        shutil.copy(db, copy)
        con = sqlite3.connect(copy)
        version = int(con.execute("select value from meta where key='version'").fetchone()[0])
        rows = con.execute("select host_key, name, path, expires_utc, encrypted_value, value from cookies").fetchall()
    out = []
    for host, name, path, expires, enc, plain in rows:
        if not any(d in host for d in DOMAINS):
            continue
        value = plain
        if not value and enc[:3] == b"v10":
            p = subprocess.run(["openssl", "enc", "-d", "-aes-128-cbc", "-K", key.hex(), "-iv", "20" * 16], input=enc[3:], capture_output=True)
            if p.returncode:
                continue
            raw = p.stdout[32:] if version >= 24 else p.stdout
            value = raw.decode("utf8", "replace")
        if not value:
            continue
        out.append({"name": name, "value": value, "domain": host, "path": path or "/", "expires": (expires / 1e6 - 11644473600) if expires else -1})
    return out


def main():
    cookies = decrypt_all(profile_with_portal())
    data = json.dumps({"cookies": cookies, "savedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())})
    target = sys.argv[sys.argv.index("--push") + 1] if "--push" in sys.argv else None
    if target:
        cmd = "umask 077 && mkdir -p /opt/resell/.data/galaxus-portal && cat > /opt/resell/.data/galaxus-portal/session.json.tmp && mv /opt/resell/.data/galaxus-portal/session.json.tmp /opt/resell/.data/galaxus-portal/session.json"
        subprocess.run(["ssh", target, cmd], input=data.encode(), check=True)
        where = f"{target}:/opt/resell/.data/galaxus-portal/session.json"
    else:
        os.makedirs(".data/galaxus-portal", exist_ok=True)
        fd = os.open(".data/galaxus-portal/session.json", os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        os.write(fd, data.encode())
        os.close(fd)
        where = ".data/galaxus-portal/session.json"
    portal = [c for c in cookies if "partner.galaxus" in c["domain"] or "id.digitecgalaxus" in c["domain"]]
    print(f"{len(cookies)} cookies Galaxus copiés vers {where}")
    for c in portal:
        print(" ", c["domain"], c["name"], time.strftime("%Y-%m-%d", time.gmtime(c["expires"])) if c["expires"] > 0 else "session")


if __name__ == "__main__":
    main()

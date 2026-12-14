#!/usr/bin/env python3
"""
Copy the GOAT session from Chrome on this Mac into .data/goat-session.json (Playwright storageState).
Only goat.com cookies are taken. Nothing is printed but cookie names and expiry dates.

    python3 scripts/goat-chrome-session.py                     # here
    python3 scripts/goat-chrome-session.py --push resell-vps   # on the server, for the daily read (lib/goat/follow.ts)
"""
import glob, hashlib, json, os, shutil, sqlite3, subprocess, sys, tempfile, time

CHROME = os.path.expanduser("~/Library/Application Support/Google/Chrome")
OUT = ".data/goat-session.json"
WHERE = "host_key = 'goat.com' or host_key like '%.goat.com'"


def query(db, sql):
    with tempfile.TemporaryDirectory() as tmp:
        copy = os.path.join(tmp, "c.db")
        shutil.copy(db, copy)
        con = sqlite3.connect(copy)
        try:
            return con.execute(sql).fetchall()
        finally:
            con.close()


def logged_in_profile():
    best = None
    for db in glob.glob(os.path.join(CHROME, "*", "Cookies")):
        last = query(db, f"select max(last_access_utc) from cookies where ({WHERE}) and name in ('jwt','_sneakers_session')")[0][0]
        if last and (not best or last > best[0]):
            best = (last, db)
    if not best:
        sys.exit("Aucun profil Chrome connecté à goat.com.")
    return best[1]


def main():
    db = logged_in_profile()
    secret = subprocess.run(["security", "find-generic-password", "-w", "-s", "Chrome Safe Storage"], capture_output=True, text=True, check=True).stdout.strip().encode()
    key = hashlib.pbkdf2_hmac("sha1", secret, b"saltysalt", 1003, 16)
    version = int(query(db, "select value from meta where key='version'")[0][0])
    rows = query(db, f"select host_key, name, path, expires_utc, encrypted_value, value, is_secure, is_httponly, samesite from cookies where {WHERE}")
    cookies = []
    for host, name, path, expires, enc, plain, secure, httponly, samesite in rows:
        value = plain
        if not value and enc[:3] == b"v10":
            p = subprocess.run(["openssl", "enc", "-d", "-aes-128-cbc", "-K", key.hex(), "-iv", "20" * 16], input=enc[3:], capture_output=True)
            if p.returncode:
                continue
            value = (p.stdout[32:] if version >= 24 else p.stdout).decode("utf8", "replace")
        if not value:
            continue
        cookies.append({"name": name, "value": value, "domain": host, "path": path or "/",
                        "expires": (expires / 1e6 - 11644473600) if expires else -1,
                        "httpOnly": bool(httponly), "secure": bool(secure),
                        "sameSite": {0: "None", 2: "Strict"}.get(samesite, "Lax")})
    data = json.dumps({"cookies": cookies, "origins": []}).encode()
    if "--push" in sys.argv:
        cmd = "umask 077 && cat > /opt/resell/.data/goat-session.json.tmp && mv /opt/resell/.data/goat-session.json.tmp /opt/resell/.data/goat-session.json"
        subprocess.run(["ssh", sys.argv[sys.argv.index("--push") + 1], cmd], input=data, check=True)
    else:
        os.makedirs(".data", exist_ok=True)
        if os.path.exists(OUT):
            shutil.copy(OUT, OUT + ".bak")
        fd = os.open(OUT, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        os.write(fd, data)
        os.close(fd)
    print(f"{len(cookies)} cookies GOAT copiés")
    for c in cookies:
        if c["name"] in ("jwt", "_sneakers_session", "cf_clearance"):
            print(" ", c["name"], time.strftime("%Y-%m-%d", time.gmtime(c["expires"])) if c["expires"] > 0 else "session")


if __name__ == "__main__":
    main()

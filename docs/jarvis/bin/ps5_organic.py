#!/usr/bin/env python3
"""Découverte organique de gros généralistes/marketplaces PS5, sans SerpApi.

Ce module ne fait aucun achat et n'exécute jamais le contenu lu. Il transforme
des pages de résultats de moteurs en URL candidates et gère leur rotation dans
l'état persistant de ps5_watch.
"""
import base64
import html as htmllib
import re
import urllib.parse


SEARCH_URLS = {
    "duckduckgo": "https://html.duckduckgo.com/html/?q={q}&s={offset}",
    "bing": "https://www.bing.com/search?q={q}&first={first}",
    "brave": "https://search.brave.com/search?q={q}&offset={offset}&source=web",
    "startpage": "https://www.startpage.com/sp/search?query={q}&page={page}",
}


def search_url(engine, query, page):
    """URL page 1..N. Aucun paramètre sponsorisé/Shopping."""
    if engine not in SEARCH_URLS:
        raise ValueError(f"moteur inconnu: {engine}")
    page = max(1, int(page))
    return SEARCH_URLS[engine].format(
        q=urllib.parse.quote_plus(query),
        page=page,
        offset=(page - 1) * 10,
        first=(page - 1) * 10 + 1,
    )


def _text(s):
    return re.sub(r"\s+", " ", htmllib.unescape(re.sub(r"<[^>]+>", " ", s or ""))).strip()


def unwrap_search_url(url):
    """Déplie les redirects DuckDuckGo/Bing, sinon renvoie l'URL directe."""
    url = htmllib.unescape(url or "")
    if url.startswith("//"):
        url = "https:" + url
    p = urllib.parse.urlsplit(url)
    q = urllib.parse.parse_qs(p.query)
    if p.netloc.endswith("duckduckgo.com") and q.get("uddg"):
        return urllib.parse.unquote(q["uddg"][0])
    if p.netloc.endswith("bing.com") and q.get("u"):
        raw = q["u"][0]
        if raw.startswith("a1"):
            raw = raw[2:]
        try:
            raw += "=" * (-len(raw) % 4)
            decoded = base64.urlsafe_b64decode(raw).decode("utf-8", "replace")
            if decoded.startswith(("http://", "https://")):
                return decoded
        except (ValueError, UnicodeDecodeError):
            pass
    return url


def _dedupe(rows):
    out, seen = [], set()
    for row in rows:
        url = unwrap_search_url(row.get("url"))
        p = urllib.parse.urlsplit(url)
        if p.scheme not in ("http", "https") or not p.netloc:
            continue
        clean = urllib.parse.urlunsplit((p.scheme, p.netloc.lower(), p.path, p.query, ""))
        if clean in seen:
            continue
        seen.add(clean)
        out.append({"url": clean, "title": _text(row.get("title"))[:300]})
    return out


def parse_search_results(engine, body):
    """Extrait seulement les conteneurs organiques connus, jamais les blocs ads."""
    rows = []
    if engine == "duckduckgo":
        for m in re.finditer(
            r'<a[^>]*class="[^"]*\bresult__a\b[^"]*"[^>]*href="([^"]+)"[^>]*>(.*?)</a>',
            body,
            re.I | re.S,
        ):
            rows.append({"url": m.group(1), "title": m.group(2)})
    elif engine == "bing":
        # b_algo = résultats organiques. Les annonces sont dans b_ad, pas b_algo.
        for block in re.findall(r'<li[^>]*class="[^"]*\bb_algo\b[^"]*"[^>]*>(.*?)</li>', body, re.I | re.S):
            m = re.search(r"<h2[^>]*>\s*<a[^>]*href=\"([^\"]+)\"[^>]*>(.*?)</a>", block, re.I | re.S)
            if m:
                rows.append({"url": m.group(1), "title": m.group(2)})
    elif engine == "brave":
        for m in re.finditer(
            r'<a[^>]*(?:data-testid="result-header"|class="[^"]*\bresult-header\b[^"]*")[^>]*href="([^"]+)"[^>]*>(.*?)</a>',
            body,
            re.I | re.S,
        ):
            rows.append({"url": m.group(1), "title": m.group(2)})
    elif engine == "startpage":
        for m in re.finditer(
            r'<a[^>]*class="[^"]*(?:w-gl__result-title|result-link)[^"]*"[^>]*href="([^"]+)"[^>]*>(.*?)</a>',
            body,
            re.I | re.S,
        ):
            rows.append({"url": m.group(1), "title": m.group(2)})
    else:
        raise ValueError(f"moteur inconnu: {engine}")
    return _dedupe(rows)


def domain_of(url):
    host = urllib.parse.urlsplit(url).hostname or ""
    return host.lower().removeprefix("www.")


def _matches_domain(domain, blocked):
    return any(domain == x or domain.endswith("." + x) for x in blocked)


def allowed_result(row, cfg):
    """Garde seulement boutiques CH/Europe; retire moteurs, pubs et gros domaines."""
    domain = domain_of(row.get("url", ""))
    if not domain or _matches_domain(domain, set(cfg.get("exclude_domains", []))):
        return False
    if _matches_domain(domain, set(cfg.get("dead_domains", []))):
        return False
    allowed = set(cfg.get("allowed_tlds", []))
    tld = domain.rsplit(".", 1)[-1] if "." in domain else ""
    if allowed and tld not in allowed and not _matches_domain(domain, set(cfg.get("allow_domains", []))):
        return False
    title = _text(row.get("title")).lower()
    if re.search(r"\b(sponsored|sponsorisé|anzeige|ad:)\b", title):
        return False
    return True


def organic_state(state):
    root = state.setdefault("organic", {})
    root.setdefault("cursor", 0)
    root.setdefault("domains", {})
    return root


def rotation_plan(cfg, state):
    """Tourne dans moteur × requête × pages 1..N sans tout relire à chaque passage."""
    enabled = [name for name, ecfg in cfg.get("engines", {}).items() if ecfg.get("enabled")]
    pages = range(1, int(cfg.get("pages", 5)) + 1)
    combos = [(engine, query, page) for query in cfg.get("queries", []) for page in pages for engine in enabled]
    if not combos:
        return []
    root = organic_state(state)
    cursor = int(root.get("cursor", 0)) % len(combos)
    count = min(int(cfg.get("search_pages_per_run", 6)), len(combos))
    selected = [combos[(cursor + i) % len(combos)] for i in range(count)]
    root["cursor"] = (cursor + count) % len(combos)
    return selected


def record_discoveries(cfg, state, rows, seen_at):
    """Persiste domaines + URL candidates. Retourne le nombre de nouvelles URL."""
    root = organic_state(state)
    limit = int(cfg.get("max_urls_per_domain", 12))
    added = 0
    for row in rows:
        if not allowed_result(row, cfg):
            continue
        domain = domain_of(row["url"])
        entry = root["domains"].setdefault(
            domain,
            {"urls": [], "last_seen": seen_at, "last_scan": "", "failures": 0, "blacklisted_until": ""},
        )
        entry["last_seen"] = seen_at
        existing = {u["url"] for u in entry["urls"]}
        if row["url"] not in existing:
            entry["urls"].append({"url": row["url"], "title": _text(row.get("title"))[:300], "seen_at": seen_at, "scanned_at": ""})
            added += 1
        entry["urls"] = sorted(entry["urls"], key=lambda u: u.get("seen_at", ""), reverse=True)[:limit]
    return added


def select_targets(cfg, state, now_iso):
    """Domaines les moins récemment scannés, puis URL jamais/moins récemment scannées."""
    root = organic_state(state)
    blocked = set(cfg.get("exclude_domains", [])) | set(cfg.get("dead_domains", []))
    approved = set(cfg.get("scan_domains", []))
    candidates = []
    for domain, entry in root["domains"].items():
        if _matches_domain(domain, blocked) or entry.get("blacklisted_until", "") > now_iso:
            continue
        # Tous les domaines vus restent persistés, mais seuls les gros généralistes/
        # comparateurs explicitement approuvés sont visités: pas de petit shop obscur.
        if cfg.get("known_domains_only", 1) and not _matches_domain(domain, approved):
            continue
        urls = sorted(entry.get("urls", []), key=lambda u: (u.get("scanned_at", ""), u.get("seen_at", "")))
        if urls:
            candidates.append((entry.get("last_scan", ""), domain, urls))
    candidates.sort(key=lambda x: (x[0], x[1]))
    max_domains = int(cfg.get("domains_per_run", 8))
    per_domain = int(cfg.get("product_pages_per_domain", 1))
    max_pages = int(cfg.get("product_pages_per_run", 12))
    out = []
    for _, domain, urls in candidates[:max_domains]:
        for row in urls[:per_domain]:
            out.append((domain, row["url"]))
            if len(out) >= max_pages:
                return out
    return out


def mark_target(cfg, state, domain, url, now_iso, ok):
    entry = organic_state(state)["domains"][domain]
    entry["last_scan"] = now_iso
    for row in entry.get("urls", []):
        if row["url"] == url:
            row["scanned_at"] = now_iso
            break
    if ok:
        entry["failures"] = 0
        entry["blacklisted_until"] = ""
        return
    entry["failures"] = int(entry.get("failures", 0)) + 1
    if entry["failures"] >= int(cfg.get("blacklist_after_failures", 3)):
        # ISO lexical comparison works because both values are UTC offsets from caller.
        import datetime

        until = datetime.datetime.fromisoformat(now_iso) + datetime.timedelta(days=int(cfg.get("blacklist_days", 7)))
        entry["blacklisted_until"] = until.isoformat(timespec="seconds")


def cross_border_extra(domain, cfg):
    """Estimation port + TVA/douane. CH: None (port inconnu lu sur page si disponible)."""
    if domain.endswith(".ch"):
        return None
    return float(cfg.get("non_ch_extra_chf", 35))

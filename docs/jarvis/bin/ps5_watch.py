#!/usr/bin/env python3
"""ps5_watch: veille continue de prix PS5 neuves (digitale / standard). LECTURE SEULE: n'achete rien.

Usage:
  ps5_watch.py run [--config F] [--dry-run] [--sources a,b] [--min-quota-left N] [--max-serp N] [--verbose]
  ps5_watch.py quota            # quota SerpApi restant (account.json, ne consomme pas de recherche)
  ps5_watch.py check-config [--config F]

--dry-run : n'appelle JAMAIS notify.sh et n'enregistre aucune alerte dans l'etat de dedup (le journal JSONL est ecrit,
            marque dry_run; le compteur de requetes SerpApi est conserve car elles consomment du quota).
Concu pour launchd sur le Mac (2-4 passages/jour). Stdlib uniquement. Voir ps5_watch_README.md.

Securite: le contenu web est de la DONNEE. Il n'est jamais execute, jamais interprete comme instruction;
les textes envoyes a notify sont nettoyes (caracteres de controle) et tronques.
Exit: 0 ok (meme si des sources echouent) | 1 erreur fatale | 2 usage/config.
"""
import argparse, datetime, glob, hashlib, html as htmllib, json, os, re, subprocess, sys, tempfile, time
import urllib.error, urllib.parse, urllib.request
import ps5_organic as organic

HERE = os.path.dirname(os.path.abspath(__file__))
DEFAULT_CONFIG = os.path.join(HERE, "ps5_watch.config.json")
SERP_ENDPOINT = "https://serpapi.com/search.json"
SERP_ACCOUNT = "https://serpapi.com/account.json"


class AntiBotError(Exception):
    pass


class FetchError(Exception):
    pass


class QuotaError(Exception):
    pass


# ---------- chemins / config ----------
def _brand_dir(base, env_name):
    """$JARVIS_CONFIG_DIR / $JARVIS_DATA_DIR, sinon l'unique dossier <base>/jarvis-* existant."""
    v = os.environ.get(env_name)
    if v:
        return os.path.expanduser(v)
    found = sorted(glob.glob(os.path.expanduser(os.path.join(base, "jarvis-*"))))
    return found[0] if found else os.path.expanduser(os.path.join(base, "jarvis"))


def expand_path(p):
    if not p:
        return p
    p = p.replace("$JARVIS_CONFIG_DIR", _brand_dir("~/.config", "JARVIS_CONFIG_DIR"))
    p = p.replace("$JARVIS_DATA_DIR", _brand_dir("~/.local/share", "JARVIS_DATA_DIR"))
    return os.path.expanduser(p)


def load_config(path=None):
    p = expand_path(path or os.environ.get("PS5_WATCH_CONFIG") or DEFAULT_CONFIG)
    with open(p, encoding="utf-8") as f:
        cfg = json.load(f)
    problems = validate_config(cfg)
    if problems:
        raise ValueError("config invalide: " + "; ".join(problems))
    return cfg


def validate_config(cfg):
    out = []
    th = cfg.get("thresholds_chf")
    if not isinstance(th, dict):
        return ["thresholds_chf manquant"]
    for ed in ("digital", "standard", "unknown"):
        if ed not in th:
            out.append(f"thresholds_chf.{ed} manquant")
        elif th[ed] is not None and not isinstance(th[ed], (int, float)):
            out.append(f"thresholds_chf.{ed} doit etre un nombre ou null")
    for k in ("noise", "edition_rules", "condition_rules", "sources", "dedup", "log_file", "notify"):
        if k not in cfg:
            out.append(f"{k} manquant")
    for k in ("exclude_keywords", "console_signals"):
        if k in cfg.get("noise", {}) and not isinstance(cfg["noise"][k], list):
            out.append(f"noise.{k} doit etre une liste")
    return out


# ---------- parsing prix / texte ----------
def parse_price(v):
    """-> (montant float | None, devise | None). Gere "1'234.50", "549,00 €", "CHF 599.-", "Fr. 649", 549, "36,78 USD"."""
    if v is None:
        return None, None
    if isinstance(v, (int, float)):
        return float(v), None
    s = str(v)
    cur = None
    low = s.lower()
    if "chf" in low or "fr." in low or low.strip().startswith("sfr"):
        cur = "CHF"
    elif "eur" in low or "\u20ac" in s:
        cur = "EUR"
    elif "usd" in low or "$" in s:
        cur = "USD"
    elif "gbp" in low or "\u00a3" in s:
        cur = "GBP"
    m = re.search(r"\d[\d'\u2019\u202f\u00a0 .,]*", s)
    if not m:
        return None, cur
    t = re.sub(r"[ '\u2019\u202f\u00a0]", "", m.group(0)).rstrip(".,-")
    if "," in t and "." in t:
        t = t.replace(".", "").replace(",", ".") if t.rfind(",") > t.rfind(".") else t.replace(",", "")
    elif "," in t:
        head, _, tail = t.rpartition(",")
        t = head.replace(",", "") + "." + tail if len(tail) <= 2 else t.replace(",", "")
    try:
        return float(t), cur
    except ValueError:
        return None, cur


def clean_text(s, limit=300):
    s = htmllib.unescape(re.sub(r"<[^>]+>", " ", str(s or "")))
    s = re.sub(r"[\x00-\x1f\x7f]+", " ", s)
    return re.sub(r"\s+", " ", s).strip()[:limit]


def _norm(s):
    s = clean_text(s, 2000).lower()
    return s.replace("\u2019", "'").replace("\u00e9", "e").replace("\u00e8", "e").replace("\u00ea", "e").replace("\u00e0", "a")


# ---------- classification ----------
def _any(patterns, text):
    return any(re.search(p, text) for p in patterns)


def is_ps5_text(text):
    return bool(re.search(r"\bps\s?5\b|playstation\s?-?5|play station 5", text))


def noise_reason(title, cfg):
    """None si c'est une console PS5 plausible, sinon une raison courte (garde la console seule)."""
    t = _norm(title)
    n = cfg["noise"]
    if not t:
        return "no_title"
    if not is_ps5_text(t):
        return "not_ps5"
    for kw in n.get("exclude_keywords", []):
        if kw.lower() in t + " ":
            return "exclude:" + kw.strip()
    has_console_word = bool(re.search(r"\bconsole\b|\bkonsole\b|\bconsola\b", t))
    if not has_console_word:
        for kw in n.get("game_keywords", []):
            if kw.lower() in t + " ":
                return "game:" + kw.strip()
        if _any(n.get("game_title_patterns", []), t):
            return "game_title"
    if _any(n.get("bundle_game_only_patterns", []), t):
        return "bundle_game_only"
    if not _any(n.get("console_signals", []), t):
        return "no_console_signal"
    return None


def classify_edition(title, cfg):
    """pro > digital > standard > unknown. Jamais devine."""
    t = _norm(title)
    r = cfg["edition_rules"]
    for ed in ("pro", "digital", "standard"):
        if _any(r.get(ed, []), t):
            return ed
    return "unknown"


def classify_condition(text, cfg, default="unknown"):
    t = _norm(text)
    r = cfg["condition_rules"]
    if _any([re.escape(k) if not k.startswith("\\b") else k for k in r.get("used", [])], t):
        return "used"
    if _any(r.get("new", []), t):
        return "new"
    return default


# ---------- offre -> prix CHF -> decision ----------
def price_chf(offer, cfg):
    """(total_chf | None, note). total = prix + port si connu (+ extra transfrontalier estime sinon)."""
    amount, cur = offer.get("price"), offer.get("currency")
    if amount is None:
        return None, "no_price"
    rates = cfg.get("currency_rates_to_chf", {})
    rate = rates.get(cur or "CHF") if cur else None
    if cur is None:
        return None, "currency_unknown"
    if rate is None:
        return None, f"currency_unconvertible:{cur}"
    total = amount * rate
    ship = offer.get("shipping")
    note = ""
    if ship is not None:
        total += ship * rate
    elif offer.get("shipping_estimate_chf") is not None:
        total += float(offer["shipping_estimate_chf"])
        note = "est_cross_border_extra"
    else:
        extra = cfg.get("cross_border_extra_chf", {}).get(offer.get("source", ""))
        if extra:
            total += extra
            note = "est_cross_border_extra"
        else:
            note = "shipping_unknown"
    return round(total, 2), note


def decide(offer, cfg):
    """Remplit offer['edition','condition','total_chf','decision','reason']. N'alerte pas (dedup ailleurs)."""
    reason = noise_reason(offer.get("title"), cfg)
    if reason == "game_title" and offer.get("trusted_console_category"):
        reason = None
    if reason:
        offer["decision"], offer["reason"] = "noise", reason
        return offer
    ctx = " ".join(filter(None, [offer.get("title"), offer.get("condition_text")]))
    offer["edition"] = classify_edition(offer.get("title"), cfg)
    offer["condition"] = classify_condition(ctx, cfg, offer.get("default_condition") or "unknown")
    total, note = price_chf(offer, cfg)
    offer["total_chf"], offer["price_note"] = total, note
    if total is None:
        offer["decision"], offer["reason"] = "no_price", note
    elif offer.get("require_new") and offer["condition"] != "new":
        offer["decision"], offer["reason"] = "condition_excluded", f"new_required:{offer['condition']}"
    elif offer["condition"] not in cfg.get("alert_conditions", ["new"]):
        offer["decision"], offer["reason"] = "condition_excluded", offer["condition"]
    elif total < cfg.get("min_plausible_chf", 0):
        offer["decision"], offer["reason"] = "suspect_price", f"{total} < min_plausible"
    else:
        thr = cfg["thresholds_chf"].get(offer["edition"])
        cap = cfg.get("absolute_alert_cap_chf")
        if thr is not None and cap is not None:
            thr = min(float(thr), float(cap))
        if thr is None:
            offer["decision"], offer["reason"] = "no_threshold", offer["edition"]
        elif total <= thr:
            offer["decision"], offer["reason"] = "below_threshold", f"{total} <= {thr}"
        else:
            offer["decision"], offer["reason"] = "above_threshold", f"{total} > {thr}"
    return offer


# ---------- dedup ----------
def offer_key(offer):
    """Hash stable: source + url sans query/fragment + vendeur + prix arrondi. Un baisse de prix = nouvelle cle."""
    if offer.get("source") == "toppreise":
        raw = "|".join([
            offer.get("url") or "",
            f"{float(offer.get('total_chf') or offer.get('price') or 0):.2f}",
            _norm(offer.get("title") or ""),
        ])
        return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:20]
    url = offer.get("url") or ""
    pu = urllib.parse.urlsplit(url)
    if pu.netloc and "google." not in pu.netloc.lower():
        base = f"{pu.netloc.lower()}{pu.path.rstrip('/')}"
    else:
        base = offer.get("id") or (offer.get("title") or "").lower()
    raw = "|".join([offer.get("source", ""), base, _norm(offer.get("seller") or ""), str(int(round(offer.get("total_chf") or 0)))])
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:20]


def load_state(path):
    try:
        with open(path, encoding="utf-8") as f:
            st = json.load(f)
    except (OSError, ValueError):
        st = {}
    st.setdefault("alerted", {})
    st.setdefault("toppreise_seen", {})
    st.setdefault("serp_usage", {})
    return st


def save_state(path, st):
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(st, f, indent=1, sort_keys=True)
    os.replace(tmp, path)


def prune_state(st, now, ttl_days):
    cutoff = (now - datetime.timedelta(days=ttl_days)).isoformat(timespec="seconds")
    st["alerted"] = {k: v for k, v in st["alerted"].items() if v.get("last_seen", "") >= cutoff}
    st["toppreise_seen"] = {k: v for k, v in st.get("toppreise_seen", {}).items() if v.get("last_seen", "") >= cutoff}
    days = sorted(st["serp_usage"])[-45:]
    st["serp_usage"] = {d: st["serp_usage"][d] for d in days}


def is_new_alert(offer, st):
    if offer.get("source") == "toppreise":
        return offer_key(offer) not in st["toppreise_seen"]
    return offer_key(offer) not in st["alerted"]


# ---------- journal ----------
def log_record(path, rec):
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    with open(path, "a", encoding="utf-8") as f:
        f.write(json.dumps(rec, ensure_ascii=False) + "\n")


def now_iso(now=None):
    return (now or datetime.datetime.now().astimezone()).isoformat(timespec="seconds")


# ---------- notification ----------
def format_alert(o, cfg):
    if o.get("source") == "toppreise":
        observed = o.get("observed_at") or now_iso()
        hour = observed[11:16] if len(observed) >= 16 else observed
        return clean_text(f"{o.get('title')} — {o['total_chf']:.2f} CHF livré — {o.get('url')} — {hour}", 360)
    ref = cfg.get("resale_reference_chf", {}).get(o.get("edition"))
    margin = f" (marge ~{int(ref - o['total_chf'])} CHF vs revente {int(ref)})" if isinstance(ref, (int, float)) else ""
    ship = "" if o.get("shipping") is not None else f" [{o.get('price_note') or 'port inconnu'}]"
    return clean_text(
        f"PS5 {o['edition']} {o['condition']} {o['total_chf']:.0f} CHF{ship}{margin} - {o.get('seller') or o['source']} - "
        f"{o.get('title')} - {o.get('url')}", 480)


def send_notify(cfg, message, runner=subprocess.run, title=None, priority=None):
    n = cfg["notify"]
    script = expand_path(n["script"])
    if not os.path.exists(script):
        raise FileNotFoundError(f"notify script absent: {script}")
    args = [script, message, title or n.get("title", "PS5"), str(priority if priority is not None else n.get("priority", "high"))]
    r = runner(args, capture_output=True, text=True, timeout=30)
    if r.returncode != 0:
        raise RuntimeError(f"notify exit {r.returncode}: {(r.stderr or '')[-200:]}")


# ---------- SerpApi ----------
def serp_key(cfg):
    k = os.environ.get("SERPAPI_KEY")
    if k:
        return k.strip()
    p = expand_path(cfg.get("serpapi", {}).get("key_file", ""))
    try:
        with open(p, encoding="utf-8") as f:
            return f.read().strip()
    except OSError:
        return None


def scrub(msg, key):
    return str(msg).replace(key, "***") if key else str(msg)


def serp_get(url, key, opener=urllib.request.urlopen, timeout=40):
    try:
        with opener(urllib.request.Request(url, headers={"User-Agent": "ps5-watch/1"}), timeout=timeout) as r:
            return json.loads(r.read().decode("utf-8", "replace"))
    except urllib.error.HTTPError as e:
        raise FetchError(scrub(f"serpapi HTTP {e.code}", key))
    except (urllib.error.URLError, TimeoutError, ValueError) as e:
        raise FetchError(scrub(f"serpapi error: {type(e).__name__}", key))


def serp_quota(key, opener=urllib.request.urlopen):
    """account.json: gratuit (ne consomme pas de recherche). -> dict(plan_searches_left, searches_per_month, this_month_usage...)."""
    d = serp_get(f"{SERP_ACCOUNT}?api_key={urllib.parse.quote(key)}", key, opener)
    return {k: d.get(k) for k in ("plan_searches_left", "total_searches_left", "searches_per_month", "this_month_usage",
                                   "plan_renewal_date", "account_rate_limit_per_hour") if k in d}


class SerpBudget:
    """Garde-fou: quota restant (account.json) >= min_quota_left, budget/jour, max/run. Compte dans l'etat."""

    def __init__(self, cfg, state, key, opener=urllib.request.urlopen, today=None, min_quota_left=None, max_per_run=None):
        s = cfg.get("serpapi", {})
        self.key, self.opener, self.state = key, opener, state
        self.today = today or datetime.date.today().isoformat()
        self.min_left = s.get("min_quota_left", 150) if min_quota_left is None else min_quota_left
        self.daily = s.get("daily_budget", 4)
        self.max_run = s.get("max_per_run", 3) if max_per_run is None else max_per_run
        self.used_run = 0
        self.left = None
        self.stopped = None
        self.cfg = cfg

    def start(self):
        if not self.key:
            self.stopped = "no_key"
            return False
        try:
            q = serp_quota(self.key, self.opener)
            self.left = q.get("plan_searches_left")
        except FetchError as e:
            self.stopped = f"quota_check_failed:{e}"
            return False
        if self.left is None or self.left < self.min_left:
            self.stopped = f"quota_low: left={self.left} < min_quota_left={self.min_left}"
            return False
        return True

    def allow(self):
        if self.stopped:
            return False
        if self.used_run >= self.max_run:
            self.stopped = "max_per_run"
            return False
        if self.state["serp_usage"].get(self.today, 0) >= self.daily:
            self.stopped = "daily_budget"
            return False
        if self.left is not None and self.left - self.used_run <= self.min_left:
            self.stopped = "quota_low_mid_run"
            return False
        return True

    def search(self, params):
        if not self.allow():
            raise QuotaError(self.stopped)
        self.used_run += 1
        self.state["serp_usage"][self.today] = self.state["serp_usage"].get(self.today, 0) + 1
        q = dict(params, api_key=self.key, output="json")
        return serp_get(SERP_ENDPOINT + "?" + urllib.parse.urlencode(q), self.key, self.opener)


def parse_serp_shopping(data, cfg=None):
    out = []
    for r in (data.get("shopping_results") or []) + (data.get("inline_shopping_results") or []):
        # extracted_price tronque "1'014.74" en 1 (constate 2026-12-02): on parse la chaine "price".
        amount, cur = parse_price(r.get("price"))
        if amount is None:
            amount, cur = parse_price(r.get("extracted_price"))
        cur = cur or "CHF"
        delivery = r.get("delivery") or ""
        ship = None
        if re.search(r"gratuit|free|kostenlos", delivery, re.I):
            ship = 0.0
        else:
            m = re.search(r"([\d'.,]+)\s*(?:chf|fr\.?|eur|\u20ac)|(?:chf|fr\.?)\s*([\d'.,]+)", delivery, re.I)
            if m:
                ship, _ = parse_price(m.group(1) or m.group(2))
        out.append({
            "source": "serp_shopping", "title": clean_text(r.get("title")), "price": amount, "currency": cur,
            "shipping": ship, "seller": clean_text(r.get("source")),
            "url": r.get("link") or r.get("product_link"), "id": str(r.get("product_id") or ""), "condition_text": clean_text(r.get("second_hand_condition") or r.get("tag") or ""),
            "default_condition": "unknown" if r.get("second_hand_condition") else "new",
        })
    return out


_PRICE_IN_TEXT = re.compile(r"(?:CHF|Fr\.|EUR|\u20ac)\s*\d[\d'\u2019., ]*\d|\d[\d'\u2019.,]*\s*(?:CHF|Fr\.|\u20ac|EUR)")


def parse_serp_web(data, source="serp_web"):
    """Resultats organiques: prix pris dans rich_snippet/snippet/titre SEULEMENT s'il est explicite (CHF/Fr./EUR)."""
    out = []
    for r in data.get("organic_results") or []:
        text = " ".join(filter(None, [r.get("title"), r.get("snippet"), json.dumps(r.get("rich_snippet") or {}, ensure_ascii=False)]))
        m = _PRICE_IN_TEXT.search(text)
        amount, cur = parse_price(m.group(0)) if m else (None, None)
        link = r.get("link") or ""
        out.append({"source": source, "title": clean_text(r.get("title")), "price": amount, "currency": cur,
                    "shipping": None, "seller": urllib.parse.urlsplit(link).netloc.replace("www.", ""), "url": link,
                    "condition_text": clean_text(r.get("snippet")), "default_condition": "unknown"})
    return out


# ---------- HTML helpers / extracteurs ----------
def _jsonld_blocks(html):
    for m in re.finditer(r'<script[^>]*type="application/ld\+json"[^>]*>(.*?)</script>', html, re.S | re.I):
        try:
            yield json.loads(htmllib.unescape(m.group(1)))
        except ValueError:
            continue


def _walk(o):
    if isinstance(o, dict):
        yield o
        for v in o.values():
            yield from _walk(v)
    elif isinstance(o, list):
        for v in o:
            yield from _walk(v)


def next_data(html):
    m = re.search(r'<script id="__NEXT_DATA__"[^>]*>(.*?)</script>', html, re.S)
    if not m:
        return None
    try:
        return json.loads(m.group(1))
    except ValueError:
        return None


def _shipping_from_offer(off):
    details = off.get("shippingDetails") if isinstance(off, dict) else None
    if isinstance(details, list):
        details = details[0] if details else None
    if not isinstance(details, dict):
        return None
    rate = details.get("shippingRate")
    if isinstance(rate, dict):
        rate = rate.get("value") if rate.get("value") is not None else rate.get("price")
    amount, _ = parse_price(rate)
    return amount


def extract_jsonld(html, base, source, default_condition):
    out, seen = [], set()
    for block in _jsonld_blocks(html):
        for o in _walk(block):
            t = o.get("@type")
            if not (t == "Product" or (isinstance(t, list) and "Product" in t)):
                continue
            off = o.get("offers")
            if isinstance(off, list):
                off = off[0] if off else {}
            off = off if isinstance(off, dict) else {}
            amount, _ = parse_price(off.get("price") if off else None)
            if amount is None:
                amount, _ = parse_price(off.get("lowPrice"))
            url = urllib.parse.urljoin(base, o.get("url") or off.get("url") or "")
            seller = off.get("seller", {}).get("name") if isinstance(off.get("seller"), dict) else None
            cond = str(off.get("itemCondition") or "")
            if url in seen:
                continue
            seen.add(url)
            out.append({"source": source, "title": clean_text(o.get("name")), "price": amount, "currency": off.get("priceCurrency") or "CHF",
                        "shipping": _shipping_from_offer(off), "seller": seller or source, "url": url, "condition_text": cond,
                        "default_condition": default_condition})
    return out


def extract_open_graph(html, base, source, default_condition):
    """Open Graph produit, fréquent sur généralistes sans JSON-LD."""
    props = {}
    for tag in re.findall(r"<meta\b[^>]*>", html, re.I):
        key = re.search(r'(?:property|name)=["\']([^"\']+)["\']', tag, re.I)
        val = re.search(r'content=["\']([^"\']*)["\']', tag, re.I)
        if key and val:
            props[key.group(1).lower()] = htmllib.unescape(val.group(1))
    title = props.get("og:title") or props.get("twitter:title")
    amount, parsed_cur = parse_price(props.get("product:price:amount") or props.get("og:price:amount"))
    if not title or amount is None:
        return []
    return [{
        "source": source, "title": clean_text(title), "price": amount,
        "currency": props.get("product:price:currency") or props.get("og:price:currency") or parsed_cur,
        "shipping": None, "seller": clean_text(props.get("og:site_name") or source),
        "url": urllib.parse.urljoin(base, props.get("og:url") or ""),
        "condition_text": clean_text(props.get("product:condition") or ""),
        "default_condition": default_condition,
    }]


def extract_anchor_price(html, base, source, default_condition, href_re=r"/(?:product|p|produit|artikel|detail|a|i|d|de|fr|it)/", window=900):
    """Dernier recours (non verifie sur pages live bloquees): lien produit + 1er prix CHF dans la fenetre suivante."""
    out, seen = [], set()
    for m in re.finditer(r'<a\b[^>]*href="([^"#]+)"[^>]*>(.*?)</a>', html, re.S | re.I):
        href, inner = m.group(1), m.group(2)
        title = clean_text(inner, 200)
        if len(title) < 8 or not re.search(href_re, href):
            continue
        tail = clean_text(html[m.end():m.end() + window], window)
        pm = re.search(r"(?:CHF|Fr\.)\s*(\d[\d'\u2019.,]*)|(\d[\d'\u2019.,]*)\s*(?:CHF|Fr\.)", title + " " + tail)
        if not pm:
            continue
        amount, _ = parse_price(pm.group(0))
        url = urllib.parse.urljoin(base, href)
        if url in seen:
            continue
        seen.add(url)
        out.append({"source": source, "title": title, "price": amount, "currency": "CHF", "shipping": None, "seller": source,
                    "url": url, "condition_text": "", "default_condition": default_condition})
    return out


def parse_generic(html, base, source, default_condition):
    res = extract_jsonld(html, base, source, default_condition)
    if res:
        return res
    res = extract_open_graph(html, base, source, default_condition)
    if res:
        return res
    nd = next_data(html)
    if nd:
        res = extract_next_data(nd, base, source, default_condition)
        if res:
            return res
    return extract_anchor_price(html, base, source, default_condition)


def extract_next_data(nd, base, source, default_condition):
    """Objets avec un titre et un prix numerique dans __NEXT_DATA__ (annonces ricardo/tutti-like). Heuristique."""
    out, seen = [], set()
    for o in _walk(nd):
        title = o.get("title") or o.get("name") or o.get("subject")
        if not isinstance(title, str) or len(title) < 6:
            continue
        pv = None
        for k in ("price", "currentPrice", "buyNowPrice", "startPrice", "priceValue", "amount"):
            if k in o and not isinstance(o[k], (dict, list)):
                pv = o[k]
                break
        if pv is None:
            continue
        amount, cur = parse_price(pv)
        url = o.get("url") or o.get("link") or o.get("href") or ""
        if not url and (o.get("id") is not None):
            url = f"{base}#{o['id']}"
        url = urllib.parse.urljoin(base, str(url))
        if url in seen or amount is None:
            continue
        seen.add(url)
        out.append({"source": source, "title": clean_text(title), "price": amount, "currency": cur or "CHF", "shipping": None,
                    "seller": source, "url": url, "condition_text": clean_text(o.get("condition") or ""), "default_condition": default_condition})
    return out


def parse_amazon(html, base, source, default_condition="new"):
    """Cartes data-asin (verifie sur amazon.de le 2026-12-02). Prix depuis a-offscreen; devise lue dans le texte."""
    out, seen = [], set()
    for b in re.split(r'(?=<div[^>]*\bdata-asin="[A-Z0-9]{10}")', html)[1:]:
        asin = re.search(r'data-asin="([A-Z0-9]{10})"', b).group(1)
        if asin in seen:
            continue
        t = re.search(r"<h2[^>]*>(.*?)</h2>", b, re.S)
        title = clean_text(t.group(1)) if t else ""
        pm = re.search(r'class="a-offscreen">([^<]+)<', b)
        if not title:
            continue
        seen.add(asin)
        amount, cur = parse_price(pm.group(1)) if pm else (None, None)
        sponsored = "sponsor" in b[:3000].lower()
        out.append({"source": source, "title": title, "price": amount, "currency": cur, "shipping": None,
                    "seller": "Amazon", "url": f"{base.rstrip('/')}/dp/{asin}", "condition_text": "sponsored" if sponsored else "",
                    "default_condition": default_condition})
    return out


def parse_manor(html, base, source, default_condition="new"):
    """__NEXT_DATA__ -> initialApolloState -> IndexedProduct (verifie 2026-12-02). Cles de prix lues sans supposer
    leur nom: dicts {__typename: Price, currency, amount}; on ignore original/uvp/unit."""
    nd = next_data(html)
    out = []
    try:
        state = nd["props"]["pageProps"]["initialApolloState"]
    except (TypeError, KeyError):
        return parse_generic(html, base, source, default_condition)
    for k, v in state.items():
        if not k.startswith("IndexedProduct") or not isinstance(v, dict):
            continue
        titles = v.get("titles") or {}
        title = clean_text(" ".join(str(titles.get(x) or "") for x in ("first", "second", "third")).replace("\\n", " "))
        price = None
        for pk, pv in v.items():
            if isinstance(pv, dict) and pv.get("__typename") == "Price" and "amount" in pv and not re.search(r"original|uvp|unit", pk, re.I):
                price = (pv.get("amount"), pv.get("currency") or "CHF")
                break
        if not title or not price:
            continue
        code = v.get("id", k).rsplit("/", 1)[-1]
        out.append({"source": source, "title": title, "price": float(price[0]), "currency": price[1], "shipping": None,
                    "seller": "Manor", "url": f"https://www.manor.ch/fr/p/{code}", "condition_text": "", "default_condition": default_condition})
    return out


def parse_toppreise_search(html, base="https://www.toppreise.ch"):
    """Fiches console depuis /produktsuche. HTML live inaccessible au cloud: parseur défensif."""
    out, seen = [], set()
    pattern = r'<a\b[^>]*href=["\']([^"\']*/preisvergleich/(?:PS5-Konsolen/)?[^"\']*-p\d+[^"\']*)["\'][^>]*>(.*?)</a>'
    for m in re.finditer(pattern, html, re.S | re.I):
        url = urllib.parse.urljoin(base, htmllib.unescape(m.group(1)))
        title = clean_text(m.group(2), 240)
        if not title:
            title = clean_text(html[max(0, m.start() - 500):m.end() + 500], 240)
        if url in seen or not is_ps5_text(_norm(title)):
            continue
        seen.add(url)
        out.append({"title": title, "url": url})
    return out


def _toppreise_jsonld_offers(html, product_url, model_title):
    out = []
    for block in _jsonld_blocks(html):
        for obj in _walk(block):
            kind = obj.get("@type") if isinstance(obj, dict) else None
            if not (kind == "Offer" or (isinstance(kind, list) and "Offer" in kind)):
                continue
            amount, _ = parse_price(obj.get("price") or obj.get("lowPrice"))
            currency = obj.get("priceCurrency") or "CHF"
            if amount is None or currency != "CHF":
                continue
            candidate = clean_text(obj.get("name") or "", 240)
            title = candidate if is_ps5_text(_norm(candidate)) else clean_text(model_title, 240)
            condition = clean_text(obj.get("itemCondition") or "new")
            out.append({
                "source": "toppreise", "title": title, "price": amount, "currency": "CHF",
                "shipping": 0.0, "seller": "Toppreise offre", "url": product_url,
                "offer_url": obj.get("url"), "condition_text": condition,
                "default_condition": "new", "require_new": True, "price_basis": "delivered",
                "trusted_console_category": True,
                "notify_priority": 4, "notify_title": "PS5 sous seuil",
            })
    return out


def parse_toppreise_product(html, product_url, model_title):
    """Offres individuelles d'une fiche Toppreise.

    Préfère JSON-LD. Fallback limité aux conteneurs explicitement nommés
    offer/shop/merchant/dealer/anbieter; jamais de balayage de tous les prix.
    Le prix Toppreise est traité comme livré, conformément au texte
    « inkl. Versandkosten » mesuré sur Mac.
    """
    out = _toppreise_jsonld_offers(html, product_url, model_title)
    blocks = re.findall(
        r'<(?:article|li|div|tr)\b[^>]*(?:class|data-testid)=["\'][^"\']*(?:offer|shop|merchant|dealer|anbieter)[^"\']*["\'][^>]*>(.*?)(?:</article>|</li>|</div>|</tr>)',
        html,
        re.S | re.I,
    )
    for block in blocks:
        text = clean_text(block, 1600)
        pm = re.search(r"CHF\s*(\d[\d'\u2019.,]*)", text, re.I)
        if not pm:
            continue
        amount, _ = parse_price(pm.group(1))
        if amount is None:
            continue
        anchor = re.search(r'<a\b[^>]*href=["\']([^"\']+)["\'][^>]*>(.*?)</a>', block, re.S | re.I)
        anchor_title = clean_text(anchor.group(2), 240) if anchor else ""
        title = anchor_title if is_ps5_text(_norm(anchor_title)) else clean_text(model_title, 240)
        offer_url = urllib.parse.urljoin(product_url, htmllib.unescape(anchor.group(1))) if anchor else None
        out.append({
            "source": "toppreise", "title": title, "price": amount, "currency": "CHF",
            "shipping": 0.0, "seller": "Toppreise offre", "url": product_url,
            "offer_url": offer_url, "condition_text": text, "default_condition": "new",
            "require_new": True, "price_basis": "delivered",
            "trusted_console_category": True,
            "notify_priority": 4, "notify_title": "PS5 sous seuil",
        })
    deduped = {}
    for row in out:
        key = (row["url"], round(row["price"], 2), _norm(row["title"]))
        deduped.setdefault(key, row)
    return list(deduped.values())


PARSERS = {"amazon_de": parse_amazon, "amazon_fr": parse_amazon, "manor": parse_manor}


# ---------- fetch (echelle anti-bot) ----------
def detect_antibot(status, body):
    low = (body or "")[:20000].lower()
    if status in (403, 429) or "access denied" in low or "px-captcha" in low or "datadome" in low \
            or "just a moment" in low or "verify you are human" in low or ("captcha" in low and "<a" not in low[:3000]):
        raise AntiBotError(f"anti-bot (HTTP {status})")


class Fetcher:
    """http -> camoufox -> patchright -> (proxy si PS5_WATCH_PROXY). Max N essais par site et par passage.
    Les moteurs navigateur passent par jarvis_browser.py (meme CLI que galaxus_buy.py). Un site bloque apres N essais est
    marque et saute pour le reste du passage."""

    def __init__(self, cfg, sleep=time.sleep, http=None, browser=None):
        self.f = cfg.get("fetch", {})
        self.sleep = sleep
        self.last = 0.0
        self.blocked = {}
        self._http = http or self._http_get
        self._browser = browser or self._browser_get

    def _wait(self):
        w = self.f.get("min_delay_seconds", 3) - (time.time() - self.last)
        if w > 0:
            self.sleep(w)
        self.last = time.time()

    def _http_get(self, url):
        self._wait()
        req = urllib.request.Request(url, headers={"User-Agent": self.f.get("user_agent", "Mozilla/5.0"), "Accept-Language": "fr-CH,fr;q=0.9,de;q=0.7"})
        try:
            with urllib.request.urlopen(req, timeout=self.f.get("timeout_seconds", 25)) as r:
                body = r.read().decode("utf-8", "replace")
                detect_antibot(r.status, body)
                return body
        except urllib.error.HTTPError as e:
            body = e.read().decode("utf-8", "replace") if hasattr(e, "read") else ""
            detect_antibot(e.code, body)
            raise FetchError(f"HTTP {e.code}")
        except (urllib.error.URLError, TimeoutError) as e:
            raise FetchError(f"network: {type(e).__name__}")

    def _browser_get(self, url, engine, proxy=None):
        self._wait()
        d = os.path.expanduser(self.f.get("browser_dir", "~/Projects/jarvis-browser"))
        py, script = f"{d}/.venv/bin/python", f"{d}/jarvis_browser.py"
        if not (os.path.exists(py) and os.path.exists(script)):
            raise FetchError(f"jarvis_browser indisponible ({d})")
        out = tempfile.mktemp(suffix=".html")
        cmd = [py, script, "read", url, "--engine", engine, "--html", out]
        if proxy:
            cmd += ["--proxy", proxy]
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=180)
        try:
            meta = json.loads((r.stdout.strip().splitlines() or ["{}"])[-1])
        except ValueError:
            raise FetchError(f"browser output illisible: {(r.stderr or '')[-120:]}")
        if meta.get("error"):
            raise FetchError(f"browser: {str(meta['error'])[:120]}")
        html = open(out, encoding="utf-8", errors="replace").read() if os.path.exists(out) else ""
        try:
            os.remove(out)
        except OSError:
            pass
        detect_antibot(meta.get("status") or 200, html[:4000])
        return html

    def fetch(self, url, ladder=None, validator=None):
        host = urllib.parse.urlsplit(url).netloc
        if host in self.blocked:
            raise AntiBotError(f"{host} deja bloque ce passage ({self.blocked[host]})")
        steps = list(ladder or self.f.get("ladder") or ["http"])
        proxy = os.environ.get(self.f.get("proxy_url_env", "PS5_WATCH_PROXY"))
        # "proxy" is a distinct final attempt, never a duplicate Camoufox call without a proxy.
        steps = [step for step in steps if step != "proxy" or proxy]
        maxn = self.f.get("max_attempts_per_site", 3)
        errs = []
        for step in steps[:maxn]:
            try:
                if step == "http":
                    body = self._http(url)
                elif step == "proxy":
                    body = self._browser(url, "camoufox", proxy)
                else:
                    body = self._browser(url, step)
                if validator and not validator(body):
                    raise FetchError("page sans résultats organiques exploitables")
                return body
            except (AntiBotError, FetchError) as e:
                errs.append(f"{step}:{e}")
        self.blocked[host] = errs[-1] if errs else "?"
        raise AntiBotError(f"{host} bloque apres {len(errs)} essai(s): " + " | ".join(errs))


def fetch_toppreise_camoufox(url, scfg, runner=subprocess.run, sleep=time.sleep):
    """Camoufox obligatoire. Trois essais bornés, fichier HTML <= 1 Mio."""
    browser_dir = os.path.expanduser(scfg.get("browser_dir") or "~/Projects/jarvis-browser")
    py = f"{browser_dir}/.venv/bin/python"
    script = f"{browser_dir}/jarvis_browser.py"
    if not (os.path.exists(py) and os.path.exists(script)):
        raise FetchError(f"jarvis_browser indisponible ({browser_dir})")
    attempts = min(3, max(1, int(scfg.get("max_attempts", 3))))
    max_bytes = min(1024 * 1024, int(scfg.get("max_page_bytes", 1024 * 1024)))
    selector = scfg.get("wait_selector") or "a[href*='/preisvergleich/']"
    errors = []
    for attempt in range(attempts):
        fd, output = tempfile.mkstemp(suffix=".html")
        os.close(fd)
        try:
            cmd = [
                py, script, "read", url, "--engine", "camoufox", "--html", output,
                "--wait-selector", selector,
            ]
            result = runner(cmd, capture_output=True, text=True, timeout=int(scfg.get("timeout_seconds", 180)))
            try:
                meta = json.loads((result.stdout.strip().splitlines() or ["{}"])[-1])
            except ValueError:
                raise FetchError(f"sortie navigateur illisible: {(result.stderr or '')[-120:]}")
            if result.returncode != 0 or meta.get("error") or meta.get("blocked"):
                raise AntiBotError(
                    f"camoufox status={meta.get('status')} blocked={bool(meta.get('blocked'))} "
                    f"error={str(meta.get('error') or '')[:100]}"
                )
            size = os.path.getsize(output)
            if size > max_bytes:
                raise FetchError(f"page {size} octets > plafond {max_bytes}")
            with open(output, encoding="utf-8", errors="replace") as f:
                body = f.read(max_bytes + 1)
            if len(body.encode("utf-8")) > max_bytes:
                raise FetchError(f"page decodee > plafond {max_bytes}")
            if "/preisvergleich/" not in body:
                raise FetchError("page sans lien /preisvergleich/ après attente JS")
            return body
        except (AntiBotError, FetchError, OSError, subprocess.SubprocessError) as exc:
            errors.append(f"essai {attempt + 1}:{type(exc).__name__}:{str(exc)[:140]}")
            if attempt + 1 < attempts:
                sleep(min(2 ** attempt, 2))
        finally:
            try:
                os.remove(output)
            except OSError:
                pass
    raise AntiBotError("Toppreise échec après 3 essais max: " + " | ".join(errors))


# ---------- adaptateurs (un par source, isoles) ----------
def run_serp_shopping(cfg, ctx):
    out = []
    s = cfg.get("serpapi", {})
    for q in cfg["queries"].get("shopping", []):
        data = ctx["serp"].search({"engine": "google_shopping", "q": q, "gl": s.get("gl", "ch"), "hl": s.get("hl", "fr"),
                                   "google_domain": s.get("google_domain", "google.ch")})
        ctx["raw"]("serp_shopping", q, data)
        out += parse_serp_shopping(data)
    return out


def run_serp_web(cfg, ctx):
    out = []
    s = cfg.get("serpapi", {})
    base = {"engine": "google", "gl": s.get("gl", "ch"), "hl": s.get("hl", "fr"), "google_domain": s.get("google_domain", "google.ch"), "num": 20}
    qs = list(cfg["queries"].get("web", []))
    ws = cfg["queries"].get("web_site_queries", {})
    if ws.get("enabled"):
        qs += [f"site:{site} {ws['query']}" for site in ws.get("sites", [])]
    for q in qs:
        data = ctx["serp"].search(dict(base, q=q))
        ctx["raw"]("serp_web", q, data)
        out += parse_serp_web(data)
    return out


def run_organic_discovery(name, scfg, cfg, ctx):
    """Moteurs classiques -> domaines persistés -> rotation des pages produit.

    Les résultats sponsorisés ne sont jamais parsés. Les domaines inconnus sont
    mémorisés comme candidats mais pas visités tant qu'ils ne sont pas ajoutés
    à scan_domains: ciblage gros généralistes, pas petits shops obscurs.
    """
    found, errors, search_ok, product_ok = [], [], 0, 0
    stamp = now_iso(ctx["now"])
    for engine, query, page in organic.rotation_plan(scfg, ctx["state"]):
        ecfg = scfg["engines"][engine]
        url = organic.search_url(engine, query, page)
        try:
            validator = lambda body, e=engine: bool(organic.parse_search_results(e, body))
            body = ctx["fetcher"].fetch(url, ecfg.get("fetch_ladder"), validator=validator)
            rows = organic.parse_search_results(engine, body)[:int(scfg.get("results_per_page", 10))]
            organic.record_discoveries(scfg, ctx["state"], rows, stamp)
            ctx["raw"](f"{name}_{engine}", f"{query}_p{page}", body)
            search_ok += 1
        except (AntiBotError, FetchError) as e:
            errors.append(f"{engine}:p{page}:{str(e)[:120]}")

    marketplace = set(scfg.get("marketplace_domains", []))
    for domain, url in organic.select_targets(scfg, ctx["state"], stamp):
        try:
            body = ctx["fetcher"].fetch(url, scfg.get("site_fetch_ladder"))
            base = f"{urllib.parse.urlsplit(url).scheme}://{urllib.parse.urlsplit(url).netloc}"
            is_marketplace = any(domain == d or domain.endswith("." + d) for d in marketplace)
            rows = parse_generic(body, base, f"organic:{domain}", "unknown" if is_marketplace else "new")
            extra = organic.cross_border_extra(domain, scfg)
            for row in rows:
                row["source"] = f"organic:{domain}"
                row["seller"] = row.get("seller") or domain
                row["require_new"] = True
                if row.get("shipping") is None:
                    row["shipping_estimate_chf"] = extra
            found += rows
            organic.mark_target(scfg, ctx["state"], domain, url, stamp, True)
            ctx["raw"](f"{name}_product", domain, body)
            product_ok += 1
        except (AntiBotError, FetchError, ValueError) as e:
            organic.mark_target(scfg, ctx["state"], domain, url, stamp, False)
            errors.append(f"{domain}:{str(e)[:120]}")

    root = organic.organic_state(ctx["state"])
    approved = set(scfg.get("scan_domains", []))
    candidate_count = sum(
        1 for domain in root["domains"]
        if not any(domain == d or domain.endswith("." + d) for d in approved)
    )
    ctx["source_detail"][name] = {
        "search_pages_ok": search_ok, "product_pages_ok": product_ok,
        "domains_seen": len(root["domains"]), "unapproved_candidates": candidate_count,
        "errors": errors[:8],
    }
    return found


def run_toppreise(scfg, cfg, ctx):
    products, errors, search_pages_read, product_pages_read = [], [], 0, 0
    fetch = ctx.get("toppreise_fetch") or fetch_toppreise_camoufox
    for query in scfg.get("queries", []):
        url = scfg["url"].replace("{q}", urllib.parse.quote_plus(query))
        try:
            body = fetch(url, scfg)
            ctx["raw"]("toppreise_search", query, body)
            products += parse_toppreise_search(body)
            search_pages_read += 1
        except (AntiBotError, FetchError) as exc:
            errors.append(f"recherche {query}:{str(exc)[:180]}")
    unique = {}
    for product in products:
        reason = noise_reason(product["title"], cfg)
        # Le chemin /PS5-Konsolen/ prouve la catégorie console. Toppreise
        # termine aussi les noms de consoles par "(PS5)", motif autrement
        # utilisé pour rejeter les jeux.
        if reason not in (None, "game_title"):
            continue
        if classify_edition(product["title"], cfg) == "pro":
            continue
        unique.setdefault(product["url"], product)
    max_pages = int(scfg.get("max_product_pages_per_run", 20))
    offers = []
    for product in list(unique.values())[:max_pages]:
        try:
            body = fetch(product["url"], scfg)
            ctx["raw"]("toppreise_product", product["url"], body)
            product_pages_read += 1
            for offer in parse_toppreise_product(body, product["url"], product["title"]):
                reason = noise_reason(offer["title"], cfg)
                if reason in (None, "game_title") and classify_edition(offer["title"], cfg) != "pro":
                    offer["observed_at"] = now_iso(ctx["now"])
                    offers.append(offer)
        except (AntiBotError, FetchError) as exc:
            errors.append(f"produit {product['url']}:{str(exc)[:180]}")
    ctx["source_detail"]["toppreise"] = {
        "search_pages_read": search_pages_read, "product_links": len(unique), "product_pages_read": product_pages_read,
        "individual_offers": len(offers), "errors": errors[:8],
    }
    return offers


def run_direct(name, scfg, cfg, ctx):
    out = []
    parser = PARSERS.get(name)
    ladder = scfg.get("fetch_ladder")
    for q in scfg.get("queries", []):
        url = scfg["url"].replace("{q}", urllib.parse.quote_plus(q))
        html = ctx["fetcher"].fetch(url, ladder)
        ctx["raw"](name, q, html)
        base = f"{urllib.parse.urlsplit(url).scheme}://{urllib.parse.urlsplit(url).netloc}"
        if parser:
            out += parser(html, base, name, scfg.get("default_condition", "unknown"))
        else:
            out += parse_generic(html, base, name, scfg.get("default_condition", "unknown"))
    return out


# ---------- passage ----------
def run_pass(cfg, *, dry_run=False, only=None, now=None, fetcher=None, serp=None, state=None, notifier=None,
             raw_hook=None, toppreise_fetch=None, verbose=False, out=sys.stdout):
    """Un passage complet. Retourne dict(summary). Dependances injectables pour les tests."""
    now = now or datetime.datetime.now().astimezone()
    log_path = expand_path(cfg["log_file"])
    state_path = expand_path(cfg["dedup"]["state_file"])
    st = state if state is not None else load_state(state_path)
    st.setdefault("alerted", {})
    st.setdefault("toppreise_seen", {})
    st.setdefault("serp_usage", {})
    prune_state(st, now, cfg["dedup"].get("ttl_days", 30))
    run_id = now.strftime("%Y%m%dT%H%M%S")
    ctx = {
        "fetcher": fetcher or Fetcher(cfg), "serp": serp, "raw": raw_hook or (lambda *a: None),
        "state": st, "now": now, "source_detail": {}, "toppreise_fetch": toppreise_fetch,
    }
    base_rec = {"run": run_id, "dry_run": bool(dry_run)}
    log_record(log_path, {**base_rec, "ts": now_iso(now), "event": "run_start"})
    stats, offers = {}, []
    names = [n for n, s in cfg["sources"].items() if s.get("enabled") and (not only or n in only)]
    for name in names:
        t0 = time.time()
        try:
            if name == "serp_shopping":
                res = run_serp_shopping(cfg, ctx) if ctx["serp"] else _skip("serp indisponible")
            elif name == "serp_web":
                res = run_serp_web(cfg, ctx) if ctx["serp"] else _skip("serp indisponible")
            elif name == "organic_discovery":
                res = run_organic_discovery(name, cfg["sources"][name], cfg, ctx)
            elif name == "toppreise":
                res = run_toppreise(cfg["sources"][name], cfg, ctx)
            else:
                res = run_direct(name, cfg["sources"][name], cfg, ctx)
            stats[name] = {"status": "ok", "offers": len(res), "seconds": round(time.time() - t0, 1)}
            stats[name].update(ctx["source_detail"].pop(name, {}))
        except _Skip as e:
            res, stats[name] = [], {"status": "skipped", "reason": str(e)}
        except QuotaError as e:
            res, stats[name] = [], {"status": "quota_stop", "reason": str(e)}
        except AntiBotError as e:
            res, stats[name] = [], {"status": "blocked", "reason": scrub(str(e), None)[:300]}
        except Exception as e:
            res, stats[name] = [], {"status": "error", "reason": f"{type(e).__name__}: {str(e)[:200]}"}
        offers += res
        log_record(log_path, {**base_rec, "ts": now_iso(), "event": "source", "source": name, **stats[name]})
        if verbose:
            print(f"[{name}] {stats[name]}", file=out)

    alerts = []
    for o in offers:
        decide(o, cfg)
        rec = {k: o.get(k) for k in ("source", "title", "seller", "url", "price", "currency", "shipping", "total_chf", "edition", "condition", "decision", "reason")}
        rec["title"] = clean_text(rec["title"], 160)
        if o["decision"] == "below_threshold":
            key = offer_key(o)
            if is_new_alert(o, st):
                o["decision"] = "alert_new"
                alerts.append(o)
            else:
                o["decision"] = "alert_seen"
            rec["key"] = key
            rec["decision"] = o["decision"]
        log_record(log_path, {**base_rec, "ts": now_iso(), "event": "offer", **rec})

    sent, notify_errors = 0, []
    cap = cfg["notify"].get("max_alerts_per_run", 5)
    for o in sorted(alerts, key=lambda x: x["total_chf"]):
        msg = format_alert(o, cfg)
        if dry_run:
            print(f"[dry-run] ALERTE (non envoyee): {msg}", file=out)
            continue
        if sent >= cap and o.get("source") != "toppreise":
            continue
        try:
            if notifier:
                notifier(cfg, msg)
            else:
                send_notify(cfg, msg, title=o.get("notify_title"), priority=o.get("notify_priority"))
            sent += 1
            o["_notified"] = True
            st["alerted"][offer_key(o)] = {"first_seen": now_iso(now), "last_seen": now_iso(now), "total_chf": o["total_chf"], "url": o.get("url")}
            if o.get("source") == "toppreise":
                st["toppreise_seen"][offer_key(o)] = {
                    "first_seen": now_iso(now), "last_seen": now_iso(now), "total_chf": o["total_chf"],
                    "url": o.get("url"), "title": clean_text(o.get("title"), 240),
                }
        except Exception as e:
            notify_errors.append(str(e)[:200])
    if not dry_run:
        for o in offers:
            if o.get("decision") == "alert_seen" and offer_key(o) in st["alerted"]:
                st["alerted"][offer_key(o)]["last_seen"] = now_iso(now)
            if o.get("source") == "toppreise" and (o.get("decision") != "alert_new" or o.get("_notified")):
                rec = st["toppreise_seen"].setdefault(offer_key(o), {
                    "first_seen": now_iso(now), "total_chf": o.get("total_chf"),
                    "url": o.get("url"), "title": clean_text(o.get("title"), 240),
                })
                rec["last_seen"] = now_iso(now)
    save_state(state_path, st)
    summary = {"run": run_id, "dry_run": bool(dry_run), "sources": stats, "offers": len(offers),
               "kept": sum(1 for o in offers if o.get("decision") not in ("noise",)),
               "alerts_new": len(alerts), "alerts_sent": sent, "notify_errors": notify_errors}
    log_record(log_path, {**base_rec, "ts": now_iso(), "event": "run_end", **{k: summary[k] for k in ("offers", "kept", "alerts_new", "alerts_sent")}})
    return summary


class _Skip(Exception):
    pass


def _skip(msg):
    raise _Skip(msg)


# ---------- CLI ----------
def main(argv=None):
    ap = argparse.ArgumentParser(prog="ps5_watch", description="Veille prix PS5 (lecture seule)")
    sub = ap.add_subparsers(dest="cmd", required=True)
    r = sub.add_parser("run")
    r.add_argument("--config")
    r.add_argument("--dry-run", action="store_true")
    r.add_argument("--sources")
    r.add_argument("--min-quota-left", type=int)
    r.add_argument("--max-serp", type=int)
    r.add_argument("--save-raw", help="dossier: sauve les reponses brutes (SerpApi JSON / HTML) pour fixtures")
    r.add_argument("--verbose", action="store_true")
    q = sub.add_parser("quota")
    q.add_argument("--config")
    c = sub.add_parser("check-config")
    c.add_argument("--config")
    a = ap.parse_args(argv)
    try:
        cfg = load_config(a.config)
    except (OSError, ValueError) as e:
        print(f"config: {e}", file=sys.stderr)
        return 2
    if a.cmd == "check-config":
        print("config ok")
        return 0
    key = serp_key(cfg)
    if a.cmd == "quota":
        if not key:
            print("pas de cle SerpApi (SERPAPI_KEY ou key_file)", file=sys.stderr)
            return 1
        try:
            print(json.dumps(serp_quota(key), indent=1))
        except FetchError as e:
            print(str(e), file=sys.stderr)
            return 1
        return 0
    state_path = expand_path(cfg["dedup"]["state_file"])
    st = load_state(state_path)
    serp = None
    if cfg.get("serpapi", {}).get("enabled"):
        serp = SerpBudget(cfg, st, key, min_quota_left=a.min_quota_left, max_per_run=a.max_serp)
        if not serp.start():
            print(f"SerpApi desactive ce passage: {serp.stopped}", file=sys.stderr)
            serp = None
    raw_hook = None
    if a.save_raw:
        os.makedirs(a.save_raw, exist_ok=True)

        def raw_hook(src, q, data):
            ext = "json" if isinstance(data, dict) else "html"
            fn = re.sub(r"[^a-z0-9]+", "_", f"{src}_{q}".lower())[:60] + "." + ext
            with open(os.path.join(a.save_raw, fn), "w", encoding="utf-8") as f:
                f.write(json.dumps(data, ensure_ascii=False, indent=1) if ext == "json" else data)
    only = set(a.sources.split(",")) if a.sources else None
    summary = run_pass(cfg, dry_run=a.dry_run, only=only, state=st, serp=serp, raw_hook=raw_hook, verbose=a.verbose)
    print(json.dumps(summary, ensure_ascii=False, indent=1))
    return 0


if __name__ == "__main__":
    sys.exit(main())

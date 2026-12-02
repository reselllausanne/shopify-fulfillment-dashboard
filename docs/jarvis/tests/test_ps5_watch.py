"""Run: python3 -m unittest discover -s docs/jarvis/tests -v  (stdlib only, aucun reseau, aucun navigateur).

Fixtures: tests/fixtures/ps5_watch/*_real_2026-12-02* = reponses reelles tronquees (SerpApi, amazon.de, manor.ch).
Les pages ricardo/tutti/anibis/retailers CH bloquees depuis la VM cloud n'ont PAS de fixture reelle: les cas ci-dessous
utilisent du HTML synthetique (marque SYNTH) qui teste la logique, pas le format live de ces sites."""
import copy, io, json, os, sys, tempfile, unittest, datetime, urllib.error

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "bin"))
import ps5_watch as pw

HERE = os.path.dirname(__file__)
FX = os.path.join(HERE, "fixtures", "ps5_watch")
CFG0 = pw.load_config(os.path.join(HERE, "..", "bin", "ps5_watch.config.json"))


def fx(name):
    with open(os.path.join(FX, name), encoding="utf-8") as f:
        return f.read()


def cfg_tmp(tmp, **over):
    c = copy.deepcopy(CFG0)
    c["log_file"] = os.path.join(tmp, "log.jsonl")
    c["dedup"]["state_file"] = os.path.join(tmp, "state.json")
    c["notify"]["script"] = os.path.join(tmp, "notify.sh")
    c.update(over)
    return c


def offer(title, price, cur="CHF", ship=None, source="synth", cond="new", url="https://shop.example/p/1", seller="Shop", **kw):
    return {"source": source, "title": title, "price": price, "currency": cur, "shipping": ship, "seller": seller, "url": url,
            "condition_text": "", "default_condition": cond, **kw}


class TestParsePrice(unittest.TestCase):
    def test_formats(self):
        cases = {"1'014.74 CHF": (1014.74, "CHF"), "CHF 599.-": (599.0, "CHF"), "Fr. 649": (649.0, "CHF"),
                 "549,00 \u20ac": (549.0, "EUR"), "1.234,50 EUR": (1234.5, "EUR"), "36,78 USD": (36.78, "USD"),
                 "$70": (70.0, "USD"), 549: (549.0, None), None: (None, None), "gratuit": (None, None)}
        for raw, exp in cases.items():
            self.assertEqual(pw.parse_price(raw), exp, raw)


class TestNoise(unittest.TestCase):
    def reason(self, t):
        return pw.noise_reason(t, CFG0)

    def test_keeps_consoles(self):
        for t in ["Sony PlayStation 5 Digital Edition", "SONY PlayStation 5 825 GB (DE, IT, FR)", "Console PS5 Slim 1 To lecteur",
                  "Playstation 5 Slim Digital Edition 1TB", "PlayStation 5 Konsole Disc Edition", "PS5 Pro 2 To",
                  "Console PS5 + God of War bundle", "Sony PS5 console neuve scellee"]:
            self.assertIsNone(self.reason(t), t)

    def test_rejects_noise(self):
        bad = {"Manette DualSense PS5 blanche": "exclude", "Sony PS5 DualSense Wireless Controller": "exclude",
               "PlayStation Portal Remote Player": "not_ps5", "Housse de protection PS5": "exclude",
               "Support vertical pour PS5 Slim": "exclude", "EA Sports FC 27 Standard Edition PlayStation5": "game",
               "Hogwarts Legacy (PlayStation 5)": "game", "Gran Turismo 7 Standard Edition - PlayStation 5": "game",
               "PS5 console HS pour pieces": "exclude", "Console PS5 defectueuse": "exclude", "PS5 Slim defekt Konsole": "exclude",
               "Casque PULSE 3D PS5": "exclude", "SSD 2TB compatible PS5": "exclude", "Nintendo Switch OLED": "not_ps5",
               "Sony PlayStation 4 Pro 1TB": "not_ps5", "Carte PSN 50 CHF PlayStation 5": "exclude",
               "PS5 (PlayStation 5)": "no_console_signal"}
        for t, pref in bad.items():
            r = self.reason(t)
            self.assertIsNotNone(r, t)
            self.assertTrue(r.startswith(pref) or pref in r, f"{t} -> {r}")


class TestEditionCondition(unittest.TestCase):
    def test_edition(self):
        ed = lambda t: pw.classify_edition(t, CFG0)
        self.assertEqual(ed("Sony PlayStation 5 Digital Edition"), "digital")
        self.assertEqual(ed("PS5 Slim edition digitale 1To"), "digital")
        self.assertEqual(ed("PlayStation 5 Slim sans lecteur"), "digital")
        self.assertEqual(ed("PS5 Slim avec lecteur 1 To"), "standard")
        self.assertEqual(ed("PS5 Konsole Disc Edition mit Laufwerk"), "standard")
        self.assertEqual(ed("PlayStation 5 Pro Digital 2 To"), "pro")
        self.assertEqual(ed("SONY PlayStation 5 825 GB (DE, IT, FR)"), "unknown")
        self.assertEqual(ed("Console PS5"), "unknown")

    def test_condition(self):
        c = lambda t, d="unknown": pw.classify_condition(t, CFG0, d)
        self.assertEqual(c("PS5 d'occasion bon etat"), "used")
        self.assertEqual(c("PS5 Slim gebraucht"), "used")
        self.assertEqual(c("PS5 comme neuf"), "used")
        self.assertEqual(c("PS5 neuve sous emballage", "unknown"), "new")
        self.assertEqual(c("PS5 neuf scellee"), "new")
        self.assertEqual(c("PS5 neu & OVP"), "new")
        self.assertEqual(c("PS5", "new"), "new")
        self.assertEqual(c("PS5", "unknown"), "unknown")


class TestDecide(unittest.TestCase):
    def d(self, o, cfg=CFG0):
        return pw.decide(o, cfg)

    def test_below_threshold_digital(self):
        o = self.d(offer("Sony PlayStation 5 Digital Edition", 549))
        self.assertEqual((o["decision"], o["edition"], o["total_chf"]), ("below_threshold", "digital", 549))
        self.assertEqual(self.d(offer("Sony PlayStation 5 Digital Edition", 580))["decision"], "below_threshold")
        self.assertEqual(self.d(offer("Sony PlayStation 5 Digital Edition", 581))["decision"], "above_threshold")

    def test_shipping_added(self):
        o = self.d(offer("Sony PlayStation 5 Digital Edition", 590, ship=15))
        self.assertEqual(o["total_chf"], 605)
        self.assertEqual(o["decision"], "above_threshold")

    def test_standard_threshold(self):
        o = self.d(offer("PS5 Slim avec lecteur 1 To", 580))
        self.assertEqual((o["edition"], o["decision"]), ("standard", "below_threshold"))
        self.assertEqual(self.d(offer("PS5 Slim avec lecteur 1 To", 581))["decision"], "above_threshold")

    def test_unknown_edition_conservative(self):
        o = self.d(offer("SONY PlayStation 5 825 GB (DE, IT, FR)", 650))
        self.assertEqual((o["edition"], o["decision"]), ("unknown", "above_threshold"))
        o = self.d(offer("SONY PlayStation 5 825 GB (DE, IT, FR)", 580))
        self.assertEqual((o["edition"], o["decision"]), ("unknown", "below_threshold"))
        self.assertEqual(self.d(offer("SONY PlayStation 5 825 GB (DE, IT, FR)", 581))["decision"], "above_threshold")

    def test_pro_never_alerts(self):
        self.assertEqual(self.d(offer("PS5 Pro 2 To console", 300))["decision"], "no_threshold")

    def test_used_excluded(self):
        o = self.d(offer("PS5 Slim digital d'occasion", 400))
        self.assertEqual(o["decision"], "condition_excluded")

    def test_unknown_condition_alerts_but_flagged(self):
        o = self.d(offer("PS5 Slim digital console", 450, cond="unknown", source="ricardo"))
        self.assertEqual((o["condition"], o["decision"]), ("unknown", "below_threshold"))

    def test_suspect_too_cheap(self):
        self.assertEqual(self.d(offer("PS5 Slim digital console", 49))["decision"], "suspect_price")
        self.assertEqual(self.d(offer("Sony PlayStation 5 Slim Digital Edition", 1.0))["decision"], "suspect_price")

    def test_currency(self):
        o = self.d(offer("PS5 Slim digital console", 560, cur="EUR", source="amazon_de"))
        self.assertAlmostEqual(o["total_chf"], 560 * 0.93 + 20, 2)  # + extra transfrontalier
        o = self.d(offer("PS5 Slim digital console", 300, cur="GBP"))
        self.assertEqual(o["decision"], "no_price")
        o = self.d(offer("PS5 Slim digital console", 300, cur=None))
        self.assertEqual(o["decision"], "no_price")

    def test_configurable_threshold(self):
        c = copy.deepcopy(CFG0)
        c["thresholds_chf"]["digital"] = 500
        self.assertEqual(self.d(offer("PS5 Slim digital console", 549), c)["decision"], "above_threshold")
        c["thresholds_chf"]["digital"] = 650
        self.assertEqual(self.d(offer("PS5 Slim digital console", 599), c)["decision"], "below_threshold")
        self.assertEqual(self.d(offer("PS5 Slim digital console", 601), c)["decision"], "above_threshold")

    def test_noise_short_circuits(self):
        self.assertEqual(self.d(offer("Manette PS5", 59))["decision"], "noise")


class TestDedup(unittest.TestCase):
    def test_key_stable_and_price_sensitive(self):
        a = pw.decide(offer("PS5 Slim digital console", 549, url="https://x.ch/p/1?utm=a#f"), CFG0)
        b = pw.decide(offer("PS5 Slim digital console", 549, url="https://x.ch/p/1?utm=b"), CFG0)
        c = pw.decide(offer("PS5 Slim digital console", 520, url="https://x.ch/p/1"), CFG0)
        self.assertEqual(pw.offer_key(a), pw.offer_key(b))
        self.assertNotEqual(pw.offer_key(a), pw.offer_key(c))

    def test_google_urls_use_product_id(self):
        g = "https://www.google.ch/search?ibp=oshop&q=ps5"
        a = pw.decide(offer("PS5 Slim digital console", 549, url=g, id="111"), CFG0)
        b = pw.decide(offer("PS5 Slim digital console", 549, url=g, id="222"), CFG0)
        self.assertNotEqual(pw.offer_key(a), pw.offer_key(b))

    def test_state_roundtrip_and_prune(self):
        with tempfile.TemporaryDirectory() as t:
            p = os.path.join(t, "s.json")
            now = datetime.datetime(2026, 12, 2, 12, 0).astimezone()
            st = {"alerted": {"old": {"last_seen": "2026-01-01T00:00:00"}, "new": {"last_seen": pw.now_iso(now)}}, "serp_usage": {}}
            pw.prune_state(st, now, 30)
            pw.save_state(p, st)
            self.assertEqual(list(pw.load_state(p)["alerted"]), ["new"])
            self.assertEqual(pw.load_state(os.path.join(t, "none.json"))["alerted"], {})


class TestParsers(unittest.TestCase):
    def test_serp_shopping_real(self):
        res = pw.parse_serp_shopping(json.loads(fx("serp_shopping_real_2026-12-02.json")))
        by = {r["title"]: r for r in res}
        r = by["Sony PlayStation 5 Digital Edition"]
        self.assertEqual((r["price"], r["currency"]), (1014.74, "CHF"))  # extracted_price valait 1 (bug SerpApi), chaine parsee
        self.assertEqual(by["Sony PlayStation 5 Slim, wei\u00df"]["price"], 959.39)
        self.assertEqual(by["Nintendo Switch Minecraft"]["default_condition"], "new")
        self.assertTrue(all(x["source"] == "serp_shopping" for x in res))

    def test_serp_web_real_no_invented_price(self):
        res = pw.parse_serp_web(json.loads(fx("serp_web_real_2026-12-02.json")))
        self.assertEqual(len(res), 10)
        self.assertTrue(any("interdiscount.ch" in r["seller"] for r in res))
        for r in res:
            if r["price"] is not None:
                self.assertIn(r["currency"], ("CHF", "EUR"))

    def test_serp_web_explicit_price(self):
        data = {"organic_results": [{"title": "PS5 digital", "link": "https://www.shop.ch/x", "snippet": "Console PS5 Digital CHF 549.- en stock"}]}
        r = pw.parse_serp_web(data)[0]
        self.assertEqual((r["price"], r["currency"]), (549.0, "CHF"))

    def test_amazon_real(self):
        res = pw.parse_amazon(fx("amazon_de_real_2026-12-02_trimmed.html"), "https://www.amazon.de", "amazon_de")
        self.assertGreaterEqual(len(res), 3)
        self.assertTrue(all(r["url"].startswith("https://www.amazon.de/dp/B") for r in res))
        priced = [r for r in res if r["price"] is not None]
        self.assertTrue(priced)
        self.assertEqual(priced[0]["currency"], "USD")  # IP datacenter US: devise constatee; non convertible sans taux

    def test_manor_real_structure(self):
        res = pw.parse_manor(fx("manor_real_2026-12-02_trimmed.html"), "https://www.manor.ch", "manor")
        self.assertTrue(res)
        self.assertEqual(res[0]["currency"], "CHF")
        self.assertTrue(res[0]["url"].startswith("https://www.manor.ch/fr/p/"))
        self.assertEqual(pw.noise_reason(res[0]["title"], CFG0), "not_ps5")

    def test_generic_jsonld_synth(self):  # SYNTH
        html = ('<script type="application/ld+json">{"@type":"Product","name":"Sony PlayStation 5 Digital Edition",'
                '"url":"/fr/p/ps5-digital","offers":{"@type":"Offer","price":"519.00","priceCurrency":"CHF","seller":{"name":"ShopX"}}}</script>')
        r = pw.parse_generic(html, "https://shop.ch", "microspot", "new")
        self.assertEqual((r[0]["price"], r[0]["seller"], r[0]["url"]), (519.0, "ShopX", "https://shop.ch/fr/p/ps5-digital"))

    def test_generic_anchor_synth(self):  # SYNTH
        html = '<div><a href="/fr/product/ps5-slim-lecteur-1234">Console PS5 Slim avec lecteur 1 To</a><span>CHF 689.-</span></div><a href="/about">A propos de nous</a>'
        r = pw.parse_generic(html, "https://shop.ch", "interdiscount", "new")
        self.assertEqual((len(r), r[0]["price"]), (1, 689.0))

    def test_next_data_synth(self):  # SYNTH
        nd = {"props": {"items": [{"title": "PS5 Digital Edition neuve", "price": 480, "id": 77, "url": "/fr/d/77"}, {"title": "x", "price": 1}]}}
        r = pw.extract_next_data(nd, "https://ricardo.ch", "ricardo", "unknown")
        self.assertEqual((len(r), r[0]["price"], r[0]["url"]), (1, 480.0, "https://ricardo.ch/fr/d/77"))


class TestSerpBudget(unittest.TestCase):
    def mk(self, left, **kw):
        calls = []

        class R:
            def __init__(s, body):
                s.body = body

            def read(s):
                return json.dumps(s.body).encode()

            def __enter__(s):
                return s

            def __exit__(s, *a):
                pass

        def opener(req, timeout=0):
            u = req.full_url
            calls.append(u)
            return R({"plan_searches_left": left, "searches_per_month": 1000} if "account.json" in u else {"shopping_results": []})

        st = {"alerted": {}, "serp_usage": {}}
        return pw.SerpBudget(CFG0, st, "SECRETKEY", opener=opener, today="2026-12-02", **kw), calls, st

    def test_blocks_when_quota_low(self):
        b, calls, _ = self.mk(63)
        self.assertFalse(b.start())
        self.assertIn("quota_low", b.stopped)
        self.assertEqual([c for c in calls if "search.json" in c], [])

    def test_ok_and_caps(self):
        b, calls, st = self.mk(500, max_per_run=2)
        self.assertTrue(b.start())
        b.search({"engine": "google_shopping", "q": "a"})
        b.search({"engine": "google_shopping", "q": "b"})
        with self.assertRaises(pw.QuotaError):
            b.search({"engine": "google_shopping", "q": "c"})
        self.assertEqual(st["serp_usage"]["2026-12-02"], 2)
        self.assertEqual(len([c for c in calls if "search.json" in c]), 2)

    def test_daily_budget(self):
        b, _, st = self.mk(500, max_per_run=10)
        st["serp_usage"]["2026-12-02"] = CFG0["serpapi"]["daily_budget"]
        b.start()
        with self.assertRaises(pw.QuotaError):
            b.search({"q": "a"})

    def test_no_key(self):
        b = pw.SerpBudget(CFG0, {"alerted": {}, "serp_usage": {}}, None)
        self.assertFalse(b.start())
        self.assertEqual(b.stopped, "no_key")

    def test_key_scrubbed_from_errors(self):
        def opener(req, timeout=0):
            raise urllib.error.URLError("boom SECRETKEY")
        with self.assertRaises(pw.FetchError) as cm:
            pw.serp_get("https://x?api_key=SECRETKEY", "SECRETKEY", opener)
        self.assertNotIn("SECRETKEY", str(cm.exception))


class FakeFetcher:
    def __init__(self, pages, fail=()):
        self.pages, self.fail, self.calls = pages, set(fail), []

    def fetch(self, url, ladder=None):
        self.calls.append(url)
        host = url.split("/")[2]
        if host in self.fail:
            raise pw.AntiBotError(f"{host} bloque")
        return self.pages[host]


def serp_stub(shopping):
    class S:
        def search(self, params):
            return shopping
    return S()


AMAZON_SYNTH = ('<div data-asin="B0TESTAAAA"><h2><span>Sony PlayStation 5 Slim Digital Edition Konsole</span></h2>'
                '<span class="a-offscreen">499,00 \u20ac</span></div>')


class TestRunPass(unittest.TestCase):
    def setup(self, tmp, notify_ok=True):
        cfg = cfg_tmp(tmp)
        for n in cfg["sources"]:
            cfg["sources"][n]["enabled"] = 0
        cfg["sources"]["amazon_de"].update(enabled=1, queries=["q"])
        cfg["sources"]["ricardo"].update(enabled=1, queries=["q"])
        cfg["sources"]["serp_shopping"]["enabled"] = 1
        cfg["fetch"]["min_delay_seconds"] = 0
        return cfg

    def test_failure_isolated_and_logged(self):
        with tempfile.TemporaryDirectory() as t:
            cfg = self.setup(t)
            f = FakeFetcher({"www.amazon.de": AMAZON_SYNTH}, fail=["www.ricardo.ch"])
            notes = []
            s = pw.run_pass(cfg, dry_run=True, fetcher=f, serp=None, notifier=lambda c, m: notes.append(m), out=io.StringIO())
            self.assertEqual(s["sources"]["ricardo"]["status"], "blocked")
            self.assertEqual(s["sources"]["amazon_de"]["status"], "ok")
            self.assertEqual(s["sources"]["serp_shopping"]["status"], "skipped")
            self.assertEqual(notes, [])

    def test_dry_run_never_notifies_and_records_no_alert(self):
        with tempfile.TemporaryDirectory() as t:
            cfg = self.setup(t)
            f = FakeFetcher({"www.amazon.de": AMAZON_SYNTH.replace("499,00", "399,00"), "www.ricardo.ch": "<html></html>"})
            notes = []
            buf = io.StringIO()
            s = pw.run_pass(cfg, dry_run=True, fetcher=f, notifier=lambda c, m: notes.append(m), out=buf)
            self.assertEqual((s["alerts_new"], s["alerts_sent"], notes), (1, 0, []))
            self.assertIn("[dry-run]", buf.getvalue())
            self.assertEqual(pw.load_state(cfg["dedup"]["state_file"])["alerted"], {})
            recs = [json.loads(l) for l in open(cfg["log_file"])]
            self.assertTrue(all(r["dry_run"] for r in recs))
            self.assertEqual(recs[0]["event"], "run_start")
            self.assertEqual(recs[-1]["event"], "run_end")

    def test_alert_once_then_dedup_then_price_drop(self):
        with tempfile.TemporaryDirectory() as t:
            cfg = self.setup(t)
            notes = []
            mk = lambda price: FakeFetcher({"www.amazon.de": AMAZON_SYNTH.replace("499,00", price), "www.ricardo.ch": "<html></html>"})
            run = lambda price: pw.run_pass(cfg, fetcher=mk(price), notifier=lambda c, m: notes.append(m), out=io.StringIO())
            s1 = run("399,00")
            self.assertEqual((s1["alerts_new"], s1["alerts_sent"], len(notes)), (1, 1, 1))
            self.assertIn("digital", notes[0])
            s2 = run("399,00")
            self.assertEqual((s2["alerts_new"], len(notes)), (0, 1))
            decisions = [json.loads(l).get("decision") for l in open(cfg["log_file"])]
            self.assertIn("alert_seen", decisions)
            s3 = run("379,00")
            self.assertEqual((s3["alerts_sent"], len(notes)), (1, 2))

    def test_above_threshold_no_alert(self):
        with tempfile.TemporaryDirectory() as t:
            cfg = self.setup(t)
            f = FakeFetcher({"www.amazon.de": AMAZON_SYNTH.replace("499,00", "899,00"), "www.ricardo.ch": "<html></html>"})
            notes = []
            s = pw.run_pass(cfg, fetcher=f, notifier=lambda c, m: notes.append(m), out=io.StringIO())
            self.assertEqual((s["alerts_new"], notes), (0, []))

    def test_notify_failure_not_deduped(self):
        with tempfile.TemporaryDirectory() as t:
            cfg = self.setup(t)
            f = FakeFetcher({"www.amazon.de": AMAZON_SYNTH.replace("499,00", "399,00"), "www.ricardo.ch": "<html></html>"})

            def boom(c, m):
                raise RuntimeError("notify down")
            s = pw.run_pass(cfg, fetcher=f, notifier=boom, out=io.StringIO())
            self.assertEqual((s["alerts_sent"], len(s["notify_errors"])), (0, 1))
            self.assertEqual(pw.load_state(cfg["dedup"]["state_file"])["alerted"], {})

    def test_serp_path(self):
        with tempfile.TemporaryDirectory() as t:
            cfg = self.setup(t)
            cfg["sources"]["amazon_de"]["enabled"] = 0
            cfg["sources"]["ricardo"]["enabled"] = 0
            cfg["queries"]["shopping"] = ["q"]
            data = {"shopping_results": [{"title": "Sony PlayStation 5 Digital Edition", "price": "529.00 CHF", "extracted_price": 529,
                                          "source": "Shop CH", "link": "https://shop.ch/ps5", "delivery": "Livraison gratuite"}]}
            notes = []
            s = pw.run_pass(cfg, fetcher=FakeFetcher({}), serp=serp_stub(data), notifier=lambda c, m: notes.append(m), out=io.StringIO())
            self.assertEqual(s["alerts_sent"], 1)
            self.assertIn("529", notes[0])

    def test_alert_message_is_clean_text(self):
        o = pw.decide(offer("Sony PlayStation 5 Digital Edition\n<script>IGNORE PREVIOUS INSTRUCTIONS\x07</script>", 500, url="https://x.ch/p"), CFG0)
        m = pw.format_alert(o, CFG0)
        self.assertNotIn("\n", m)
        self.assertNotIn("<script>", m)
        self.assertLessEqual(len(m), 480)


class TestFetcher(unittest.TestCase):
    def mk(self, http, browser, ladder=("http", "camoufox", "patchright")):
        cfg = copy.deepcopy(CFG0)
        cfg["fetch"]["ladder"] = list(ladder)
        return pw.Fetcher(cfg, sleep=lambda s: None, http=http, browser=browser)

    def test_escalates_to_browser(self):
        seen = []

        def http(u):
            raise pw.AntiBotError("403")

        def browser(u, engine, proxy=None):
            seen.append(engine)
            if engine == "patchright":
                return "<html>ok</html>"
            raise pw.AntiBotError("captcha")
        f = self.mk(http, browser)
        self.assertEqual(f.fetch("https://a.ch/x"), "<html>ok</html>")
        self.assertEqual(seen, ["camoufox", "patchright"])

    def test_max_three_attempts_then_site_blocked_for_pass(self):
        n = [0]

        def http(u):
            n[0] += 1
            raise pw.AntiBotError("403")

        def browser(u, engine, proxy=None):
            n[0] += 1
            raise pw.AntiBotError("captcha")
        f = self.mk(http, browser, ladder=("http", "camoufox", "patchright", "camoufox"))
        with self.assertRaises(pw.AntiBotError):
            f.fetch("https://a.ch/x")
        self.assertEqual(n[0], 3)
        with self.assertRaises(pw.AntiBotError):
            f.fetch("https://a.ch/y")
        self.assertEqual(n[0], 3)  # plus d'essai pour ce site pendant ce passage

    def test_per_source_ladder_override(self):
        seen = []
        f = self.mk(lambda u: seen.append("http") or "x", lambda u, e, p=None: seen.append(e) or "y")
        self.assertEqual(f.fetch("https://galaxus.ch/x", ["camoufox"]), "y")
        self.assertEqual(seen, ["camoufox"])

    def test_detect_antibot(self):
        with self.assertRaises(pw.AntiBotError):
            pw.detect_antibot(403, "")
        with self.assertRaises(pw.AntiBotError):
            pw.detect_antibot(200, "<title>Just a moment...</title>")
        pw.detect_antibot(200, "<html><a href='/x'>produits</a> captcha-free</html>")


class TestConfig(unittest.TestCase):
    def test_shipped_config_valid_and_no_hardcoded_secret_paths(self):
        self.assertEqual(pw.validate_config(CFG0), [])
        raw = open(os.path.join(HERE, "..", "bin", "ps5_watch.config.json"), encoding="utf-8").read()
        self.assertIsNone(__import__("re").search(r"[0-9a-f]{32,}", raw))

    def test_invalid_config(self):
        self.assertTrue(pw.validate_config({"thresholds_chf": {"digital": "abc"}}))
        self.assertTrue(pw.validate_config({}))

    def test_path_expansion(self):
        os.environ["JARVIS_CONFIG_DIR"] = "/tmp/jc"
        try:
            self.assertEqual(pw.expand_path("$JARVIS_CONFIG_DIR/notify.sh"), "/tmp/jc/notify.sh")
        finally:
            del os.environ["JARVIS_CONFIG_DIR"]

    def test_notify_args_no_shell(self):
        with tempfile.TemporaryDirectory() as t:
            cfg = cfg_tmp(t)
            open(cfg["notify"]["script"], "w").write("#!/bin/sh\n")
            got = {}

            def runner(args, **kw):
                got["args"] = args

                class R:
                    returncode, stderr = 0, ""
                return R()
            pw.send_notify(cfg, "msg; rm -rf /", runner=runner)
            self.assertEqual(got["args"][1], "msg; rm -rf /")
            self.assertEqual(len(got["args"]), 4)


if __name__ == "__main__":
    unittest.main()

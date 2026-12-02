"""Tests offline de la découverte organique. Aucun réseau, aucun navigateur."""
import copy
import datetime
import json
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "bin"))
import ps5_organic as po
import ps5_watch as pw

HERE = os.path.dirname(__file__)
FX = os.path.join(HERE, "fixtures", "ps5_watch")
CFG = pw.load_config(os.path.join(HERE, "..", "bin", "ps5_watch.config.json"))
OCFG = CFG["sources"]["organic_discovery"]


def fixture(name):
    with open(os.path.join(FX, name), encoding="utf-8") as f:
        return f.read()


class TestSearchParsers(unittest.TestCase):
    def test_search_urls_pages(self):
        self.assertIn("first=1", po.search_url("bing", "ps5 digital", 1))
        self.assertIn("first=41", po.search_url("bing", "ps5 digital", 5))
        self.assertIn("page=5", po.search_url("startpage", "ps5", 5))
        self.assertIn("s=40", po.search_url("duckduckgo", "ps5", 5))
        with self.assertRaises(ValueError):
            po.search_url("google", "ps5", 1)

    def test_real_bing_trimmed_and_redirect(self):
        rows = po.parse_search_results("bing", fixture("organic_bing_real_2026-12-02_trimmed.html"))
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["url"], "https://www.playstation.com/en-us/ps5/")
        self.assertIn("PlayStation", rows[0]["title"])

    def test_synthetic_all_engines_and_ads_excluded(self):
        data = json.loads(fixture("organic_search_synth.json"))
        expected = {
            "duckduckgo": "venova.ch",
            "bing": "brack.ch",
            "brave": "toppreise.ch",
            "startpage": "geizhals.eu",
        }
        for engine, domain in expected.items():
            rows = po.parse_search_results(engine, data[engine])
            self.assertEqual(len(rows), 1, engine)
            self.assertEqual(po.domain_of(rows[0]["url"]), domain)
            self.assertNotIn("ads.example", rows[0]["url"])

    def test_unknown_engine(self):
        with self.assertRaises(ValueError):
            po.parse_search_results("x", "<html/>")


class TestDomainPolicy(unittest.TestCase):
    def test_known_european_generalists_allowed(self):
        for url in (
            "https://www.venova.ch/de/ps5",
            "https://www.brack.ch/ps5",
            "https://www.idealo.de/preisvergleich/ps5",
            "https://www.cdiscount.com/ps5",
            "https://www.aliexpress.com/item/1.html",
        ):
            self.assertTrue(po.allowed_result({"url": url, "title": "PS5 console neuve"}, OCFG), url)

    def test_search_social_and_non_european_excluded(self):
        for url in (
            "https://www.google.ch/search?q=ps5",
            "https://www.playstation.com/fr-ch/ps5",
            "https://www.youtube.com/watch?v=x",
            "https://obscure-shop.xyz/ps5",
        ):
            self.assertFalse(po.allowed_result({"url": url, "title": "PS5"}, OCFG), url)

    def test_sponsored_title_excluded(self):
        self.assertFalse(po.allowed_result(
            {"url": "https://www.brack.ch/ps5", "title": "Sponsored PS5"},
            OCFG,
        ))

    def test_unknown_eu_domain_persisted_but_not_scanned(self):
        state = {}
        cfg = copy.deepcopy(OCFG)
        rows = [{"url": "https://unknown-generalist.de/ps5", "title": "PS5 marketplace"}]
        self.assertEqual(po.record_discoveries(cfg, state, rows, "2026-12-02T12:00:00+00:00"), 1)
        self.assertIn("unknown-generalist.de", state["organic"]["domains"])
        self.assertEqual(po.select_targets(cfg, state, "2026-12-02T12:00:00+00:00"), [])
        cfg["scan_domains"].append("unknown-generalist.de")
        self.assertEqual(po.select_targets(cfg, state, "2026-12-02T12:00:00+00:00")[0][0], "unknown-generalist.de")


class TestRotationState(unittest.TestCase):
    def test_rotation_covers_pages_one_to_five(self):
        cfg = copy.deepcopy(OCFG)
        cfg["queries"] = ["q"]
        cfg["engines"] = {"bing": {"enabled": 1}}
        cfg["pages"] = 5
        cfg["search_pages_per_run"] = 2
        state = {}
        got = po.rotation_plan(cfg, state) + po.rotation_plan(cfg, state) + po.rotation_plan(cfg, state)
        self.assertEqual([x[2] for x in got], [1, 2, 3, 4, 5, 1])

    def test_record_dedupes_urls(self):
        cfg = copy.deepcopy(OCFG)
        state = {}
        row = {"url": "https://www.venova.ch/de/ps5", "title": "PS5"}
        self.assertEqual(po.record_discoveries(cfg, state, [row, row], "2026-12-02T12:00:00+00:00"), 1)
        self.assertEqual(len(state["organic"]["domains"]["venova.ch"]["urls"]), 1)

    def test_least_recent_domain_first(self):
        cfg = copy.deepcopy(OCFG)
        cfg["domains_per_run"] = 2
        state = {}
        for domain in ("venova.ch", "brack.ch"):
            po.record_discoveries(cfg, state, [{"url": f"https://{domain}/ps5", "title": "PS5"}], "2026-12-02T12:00:00+00:00")
        state["organic"]["domains"]["venova.ch"]["last_scan"] = "2026-12-02T13:00:00+00:00"
        self.assertEqual(po.select_targets(cfg, state, "2026-12-02T14:00:00+00:00")[0][0], "brack.ch")

    def test_failure_blacklists_then_success_resets(self):
        cfg = copy.deepcopy(OCFG)
        cfg["blacklist_after_failures"] = 2
        state = {}
        url = "https://www.venova.ch/de/ps5"
        po.record_discoveries(cfg, state, [{"url": url, "title": "PS5"}], "2026-12-02T12:00:00+00:00")
        po.mark_target(cfg, state, "venova.ch", url, "2026-12-02T12:00:00+00:00", False)
        po.mark_target(cfg, state, "venova.ch", url, "2026-12-02T13:00:00+00:00", False)
        entry = state["organic"]["domains"]["venova.ch"]
        self.assertGreater(entry["blacklisted_until"], "2026-12-02T13:00:00+00:00")
        self.assertEqual(po.select_targets(cfg, state, "2026-12-02T14:00:00+00:00"), [])
        po.mark_target(cfg, state, "venova.ch", url, "2026-12-10T13:00:00+00:00", True)
        self.assertEqual((entry["failures"], entry["blacklisted_until"]), (0, ""))

    def test_cross_border_extra(self):
        self.assertIsNone(po.cross_border_extra("venova.ch", OCFG))
        self.assertEqual(po.cross_border_extra("amazon.de", OCFG), 35.0)


class TestProductExtractionPolicy(unittest.TestCase):
    def test_jsonld_shipping_and_new_condition(self):
        rows = pw.parse_generic(
            fixture("organic_product_synth.html"),
            "https://www.brack.ch",
            "organic:brack.ch",
            "new",
        )
        self.assertEqual(len(rows), 1)
        self.assertEqual((rows[0]["price"], rows[0]["shipping"]), (559.0, 9.9))
        rows[0]["require_new"] = True
        pw.decide(rows[0], CFG)
        self.assertEqual((rows[0]["condition"], rows[0]["total_chf"], rows[0]["decision"]), ("new", 568.9, "below_threshold"))
        rows[0]["default_condition"] = "unknown"
        self.assertEqual(pw.classify_condition(rows[0]["condition_text"], CFG, "unknown"), "new")

    def test_marketplace_unknown_never_alerts(self):
        row = {
            "source": "organic:ebay.de", "title": "Sony PS5 Slim Digital Edition Konsole",
            "price": 500, "currency": "EUR", "shipping": None, "shipping_estimate_chf": 35,
            "seller": "eBay", "url": "https://ebay.de/itm/1", "condition_text": "",
            "default_condition": "unknown", "require_new": True,
        }
        pw.decide(row, CFG)
        self.assertEqual((row["condition"], row["decision"]), ("unknown", "condition_excluded"))

    def test_open_graph_product(self):
        body = (
            '<meta property="og:title" content="Sony PS5 Slim Disc Edition Konsole neu">'
            '<meta property="og:url" content="/ps5">'
            '<meta property="og:site_name" content="Generalist">'
            '<meta property="product:price:amount" content="579.00">'
            '<meta property="product:price:currency" content="CHF">'
        )
        row = pw.parse_generic(body, "https://shop.ch", "organic:shop.ch", "new")[0]
        self.assertEqual((row["price"], row["currency"], row["url"]), (579.0, "CHF", "https://shop.ch/ps5"))

    def test_absolute_cap_applies_even_if_threshold_misconfigured(self):
        cfg = copy.deepcopy(CFG)
        cfg["thresholds_chf"]["standard"] = 700
        row = {
            "source": "test", "title": "PS5 Slim console avec lecteur", "price": 601, "currency": "CHF",
            "shipping": 0, "seller": "Shop", "url": "https://shop.ch/ps5", "condition_text": "neuf",
            "default_condition": "new",
        }
        pw.decide(row, cfg)
        self.assertEqual(row["decision"], "above_threshold")
        self.assertIn("> 600", row["reason"])


if __name__ == "__main__":
    unittest.main()

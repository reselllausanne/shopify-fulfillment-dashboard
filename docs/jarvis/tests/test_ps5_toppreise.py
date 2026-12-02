"""Tests offline Toppreise. Fixtures synthétiques: aucun accès réseau/navigateur."""
import copy
import datetime
import io
import json
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "bin"))
import ps5_watch as pw

HERE = os.path.dirname(__file__)
FX = os.path.join(HERE, "fixtures", "ps5_watch")
CFG0 = pw.load_config(os.path.join(HERE, "..", "bin", "ps5_watch.config.json"))


def fixture(name):
    with open(os.path.join(FX, name), encoding="utf-8") as f:
        return f.read()


def config_for(tmp):
    cfg = copy.deepcopy(CFG0)
    for source in cfg["sources"].values():
        source["enabled"] = 0
    cfg["sources"]["toppreise"]["enabled"] = 1
    cfg["sources"]["toppreise"]["max_product_pages_per_run"] = 1
    cfg["log_file"] = os.path.join(tmp, "watch.jsonl")
    cfg["dedup"]["state_file"] = os.path.join(tmp, "state.json")
    cfg["notify"]["script"] = os.path.join(tmp, "notify.sh")
    return cfg


class TestToppreiseParsing(unittest.TestCase):
    def test_search_links_and_apostrophe_prices(self):
        rows = pw.parse_toppreise_search(fixture("toppreise_search_synth.html"))
        self.assertEqual(len(rows), 4)
        self.assertTrue(rows[0]["url"].startswith("https://www.toppreise.ch/preisvergleich/PS5-Konsolen/"))
        self.assertIn("Digital Edition", rows[0]["title"])
        self.assertEqual(pw.parse_price("CHF 1'077.00"), (1077.0, "CHF"))

    def test_product_individual_offers_only(self):
        url = "https://www.toppreise.ch/preisvergleich/PS5-Konsolen/model-p700001"
        title = "SONY Playstation 5 Slim Digital Edition (2025), 825 GB (PS5)"
        rows = pw.parse_toppreise_product(fixture("toppreise_product_synth.html"), url, title)
        self.assertEqual(sorted(r["price"] for r in rows), [500.0, 579.0, 580.0, 601.0, 1077.0])
        self.assertTrue(all(r["shipping"] == 0 and r["price_basis"] == "delivered" for r in rows))
        self.assertTrue(all(r["url"] == url and r["require_new"] for r in rows))
        self.assertNotIn(399.0, [r["price"] for r in rows])  # historique hors conteneur offre ignoré

    def test_jsonld_multiple_offers(self):
        body = """<script type="application/ld+json">{"@type":"Product","name":"PS5 Slim Digital",
        "offers":[{"@type":"Offer","price":"579","priceCurrency":"CHF","itemCondition":"https://schema.org/NewCondition"},
        {"@type":"Offer","price":"1'077.00","priceCurrency":"CHF"}]}</script>"""
        rows = pw.parse_toppreise_product(body, "https://toppreise.ch/preisvergleich/x-p1", "PS5 Slim Digital console")
        self.assertEqual(sorted(r["price"] for r in rows), [579.0, 1077.0])

    def test_pro_and_accessory_filtered_by_adapter(self):
        cfg = copy.deepcopy(CFG0)
        scfg = copy.deepcopy(cfg["sources"]["toppreise"])
        scfg["max_product_pages_per_run"] = 10
        pages = []

        def fetch(url, _):
            pages.append(url)
            if "/produktsuche" in url:
                return fixture("toppreise_search_synth.html")
            return fixture("toppreise_product_synth.html")

        ctx = {
            "toppreise_fetch": fetch, "raw": lambda *a: None,
            "now": datetime.datetime(2026, 12, 2, 15, 22, tzinfo=datetime.timezone.utc),
            "source_detail": {},
        }
        rows = pw.run_toppreise(scfg, cfg, ctx)
        self.assertEqual(ctx["source_detail"]["toppreise"]["product_links"], 2)
        self.assertTrue(all("Pro" not in r["title"] and "Controller" not in r["title"] for r in rows))
        self.assertEqual(len([u for u in pages if "/produktsuche" in u]), 3)
        self.assertEqual(len([u for u in pages if "/preisvergleich/" in u]), 2)


class FakeResult:
    def __init__(self, stdout, returncode=0, stderr=""):
        self.stdout, self.returncode, self.stderr = stdout, returncode, stderr


class TestToppreiseCamoufox(unittest.TestCase):
    def browser_config(self, tmp):
        os.makedirs(os.path.join(tmp, ".venv", "bin"))
        with open(os.path.join(tmp, ".venv", "bin", "python"), "w") as f:
            f.write("")
        with open(os.path.join(tmp, "jarvis_browser.py"), "w") as f:
            f.write("")
        cfg = copy.deepcopy(CFG0["sources"]["toppreise"])
        cfg.update(browser_dir=tmp, max_attempts=3, max_page_bytes=1024 * 1024)
        return cfg

    def test_command_wait_selector_and_success(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = self.browser_config(tmp)
            calls = []

            def runner(args, **kwargs):
                calls.append((args, kwargs))
                output = args[args.index("--html") + 1]
                with open(output, "w") as f:
                    f.write('<a href="/preisvergleich/PS5-Konsolen/x-p1">PS5</a>')
                return FakeResult(json.dumps({"status": 200, "title": "Toppreise", "blocked": False, "error": None}))

            body = pw.fetch_toppreise_camoufox("https://www.toppreise.ch/produktsuche?q=PS5", cfg, runner=runner, sleep=lambda _: None)
            args = calls[0][0]
            self.assertIn("camoufox", args)
            self.assertEqual(args[args.index("--wait-selector") + 1], "a[href*='/preisvergleich/']")
            self.assertIn("/preisvergleich/", body)
            self.assertEqual(len(calls), 1)

    def test_exactly_three_attempts_then_stop(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = self.browser_config(tmp)
            calls = []

            def runner(args, **kwargs):
                calls.append(args)
                return FakeResult(json.dumps({"status": 403, "blocked": True, "error": "challenge"}), returncode=1)

            with self.assertRaises(pw.AntiBotError):
                pw.fetch_toppreise_camoufox("https://www.toppreise.ch/produktsuche?q=PS5", cfg, runner=runner, sleep=lambda _: None)
            self.assertEqual(len(calls), 3)

    def test_one_megabyte_cap(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = self.browser_config(tmp)
            cfg["max_attempts"] = 1

            def runner(args, **kwargs):
                output = args[args.index("--html") + 1]
                with open(output, "w") as f:
                    f.write("/preisvergleich/" + "x" * (1024 * 1024))
                return FakeResult(json.dumps({"status": 200, "blocked": False, "error": None}))

            with self.assertRaises(pw.AntiBotError) as cm:
                pw.fetch_toppreise_camoufox("https://www.toppreise.ch/produktsuche?q=PS5", cfg, runner=runner, sleep=lambda _: None)
            self.assertIn("plafond", str(cm.exception))


class TestToppreiseStateAndAlerts(unittest.TestCase):
    def fake_fetch(self, price="579.00"):
        search = fixture("toppreise_search_synth.html")
        product = fixture("toppreise_product_synth.html").replace("579.00", price)

        def fetch(url, _):
            return search if "/produktsuche" in url else product

        return fetch

    def test_dry_run_never_notifies_or_marks_seen(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = config_for(tmp)
            notes = []
            out = io.StringIO()
            summary = pw.run_pass(
                cfg, dry_run=True, toppreise_fetch=self.fake_fetch(),
                notifier=lambda c, m: notes.append(m), out=out,
            )
            self.assertEqual((summary["alerts_new"], summary["alerts_sent"], notes), (2, 0, []))
            self.assertIn("[dry-run]", out.getvalue())
            self.assertEqual(pw.load_state(cfg["dedup"]["state_file"])["toppreise_seen"], {})

    def test_first_run_alerts_once_second_run_silent_price_drop_new(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = config_for(tmp)
            notes = []

            def run(price):
                return pw.run_pass(
                    cfg, toppreise_fetch=self.fake_fetch(price),
                    notifier=lambda c, m: notes.append(m), out=io.StringIO(),
                    now=datetime.datetime(2026, 12, 2, 15, 22, tzinfo=datetime.timezone.utc),
                )

            first = run("579.00")
            self.assertEqual((first["alerts_new"], first["alerts_sent"], len(notes)), (2, 2, 2))
            self.assertTrue(all("15:22" in message and "CHF livré" in message for message in notes))
            second = run("579.00")
            self.assertEqual((second["alerts_new"], second["alerts_sent"], len(notes)), (0, 0, 2))
            lower = run("570.00")
            self.assertEqual((lower["alerts_new"], lower["alerts_sent"], len(notes)), (1, 1, 3))

    def test_notification_failure_remains_new(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = config_for(tmp)

            def fail(c, m):
                raise RuntimeError("notify down")

            first = pw.run_pass(cfg, toppreise_fetch=self.fake_fetch(), notifier=fail, out=io.StringIO())
            self.assertEqual((first["alerts_sent"], len(first["notify_errors"])), (0, 2))
            second = pw.run_pass(cfg, toppreise_fetch=self.fake_fetch(), notifier=fail, out=io.StringIO())
            self.assertEqual(second["alerts_new"], 2)

    def test_offer_key_exact_material(self):
        base = {"source": "toppreise", "url": "https://toppreise.ch/preisvergleich/x-p1", "title": "PS5 Digital", "total_chf": 579}
        self.assertEqual(pw.offer_key(base), pw.offer_key(dict(base)))
        self.assertNotEqual(pw.offer_key(base), pw.offer_key(dict(base, total_chf=570)))
        self.assertNotEqual(pw.offer_key(base), pw.offer_key(dict(base, title="PS5 Standard")))

    def test_notify_priority_four(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = config_for(tmp)
            with open(cfg["notify"]["script"], "w") as f:
                f.write("#!/bin/sh\n")
            got = {}

            def runner(args, **kwargs):
                got["args"] = args
                return FakeResult("", 0)

            pw.send_notify(cfg, "PS5 — 579 CHF livré", runner=runner, title="PS5 sous seuil", priority=4)
            self.assertEqual(got["args"][1:], ["PS5 — 579 CHF livré", "PS5 sous seuil", "4"])


if __name__ == "__main__":
    unittest.main()

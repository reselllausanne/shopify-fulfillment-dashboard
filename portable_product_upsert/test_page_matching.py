"""One StockX product = one page: the men's version must not land on the women's page (2026-12-28)."""
import unittest

import shopifyAPI_GQL as api


def page(pid, handle, title, style):
    return {"id": pid, "handle": handle, "title": title, "style": style}


class PageMatching(unittest.TestCase):
    def setUp(self):
        self._saved = (api.get_product_by_handle, api.search_products, api.get_page_style_code)

    def tearDown(self):
        api.get_product_by_handle, api.search_products, api.get_page_style_code = self._saved

    def _shop(self, pages):
        api.get_product_by_handle = lambda h: next((p for p in pages if p["handle"] == h), None)

        def search(query, limit=5):
            if query.startswith("handle:"):
                prefix = query[len("handle:"):].rstrip("*")
                return [p for p in pages if p["handle"].startswith(prefix)][:limit]
            wanted = query[len('title:"'):-1].lower()
            return [p for p in pages if wanted in p["title"].lower()][:limit]

        api.search_products = search
        api.get_page_style_code = lambda pid: next((p["style"] for p in pages if p["id"] == pid), None)

    def find(self, slug, title, style):
        found, _ = api.find_product_by_stockx_slug(slug, title=title, style_code=style)
        return found and found["id"]

    def test_men_do_not_take_the_womens_page(self):
        self._shop([page("w", "nike-skylon-11-black-womens", "Nike Skylon 11 Black (Women's)", "IU1870-002")])
        self.assertIsNone(self.find("nike-skylon-11-black", "Nike Skylon 11 Black", "IU1869-002"))

    def test_same_title_other_style_code_is_another_product(self):
        self._shop([page("a", "nike-af1-black-2", "Nike AF1 Black", "CJ0952-001")])
        self.assertIsNone(self.find("nike-af1-black", "Nike AF1 Black", "315122-001/CW2288-001"))

    def test_its_own_page_is_still_found(self):
        self._shop([page("a", "nike-af1-black", "Nike AF1 Black", "CW2288-001")])
        self.assertEqual(self.find("nike-af1-black", "Nike AF1 Black", "315122-001/CW2288-001"), "a")

    def test_old_address_with_the_same_title_is_still_found(self):
        self._shop([page("a", "af1-black-old", "Nike AF1 Black", "CW2288-001")])
        self.assertEqual(self.find("nike-af1-black", "Nike AF1 Black", "315122-001/CW2288-001"), "a")
        self._shop([page("a", "nike-af1-black-1", "Nike AF1 Black", None)])
        self.assertEqual(self.find("nike-af1-black", "Nike AF1 Black", "CW2288-001"), "a")


if __name__ == "__main__":
    unittest.main()

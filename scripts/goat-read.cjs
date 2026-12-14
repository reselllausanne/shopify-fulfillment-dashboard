// Read the GOAT buying history with the session in .data/goat-session.json; prints {orders:[…]} on stdout.
// GOAT blocks plain requests and headless browsers, so a real Chrome runs, its window off screen.
//   node scripts/goat-read.cjs
const { chromium } = require(require.resolve("playwright", { paths: [process.cwd()] }));
(async () => {
  const browser = await chromium.launch({ headless: false, channel: "chrome", args: ["--disable-blink-features=AutomationControlled", "--window-position=-2400,-2400", "--window-size=900,700"], ignoreDefaultArgs: ["--enable-automation"] });
  try {
    const context = await browser.newContext({ storageState: ".data/goat-session.json" });
    const page = await context.newPage();
    await page.goto("https://www.goat.com/account/orders", { waitUntil: "domcontentloaded", timeout: 60000 }).catch(() => {});
    await page.waitForTimeout(12000);
    const all = [];
    const seen = new Set();
    for (let n = 1; n <= 20; n++) {
      const r = await page.evaluate(async (i) => {
        const res = await fetch(`/web-api/v1/orders?filter=buy&page=${i}`, { headers: { accept: "application/json" }, credentials: "include" });
        return { status: res.status, text: await res.text() };
      }, n);
      if (r.status !== 200) throw new Error(`GOAT a répondu ${r.status} : se reconnecter à goat.com dans Chrome.`);
      const list = (JSON.parse(r.text).orders || []).filter((o) => !seen.has(o.id));
      if (!list.length) break;
      for (const o of list) seen.add(o.id);
      all.push(...list);
    }
    process.stdout.write(JSON.stringify({ orders: all }));
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(e.message.split("\n")[0].slice(0, 200));
  process.exit(1);
});

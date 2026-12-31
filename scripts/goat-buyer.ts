/**
 * GOAT buyer (lib/goat/buyer.ts). In the ops container of the server: it holds the GOAT session.
 *
 *   npx tsx scripts/goat-buyer.ts status
 *   npx tsx scripts/goat-buyer.ts list                          # the pairs it would look at
 *   npx tsx scripts/goat-buyer.ts quote <order> [--size=10]     # up to the payment page, nothing is paid
 *   npx tsx scripts/goat-buyer.ts buy <order> --max=<chf>       # ONE purchase: gives PayPal's link, a person confirms it
 *   npx tsx scripts/goat-buyer.ts check                         # reads GOAT: which links were confirmed
 *   npx tsx scripts/goat-buyer.ts on | off
 *   npx tsx scripts/goat-buyer.ts free <key>                    # a person checked: nothing was bought, the pair is free again
 */
import "dotenv/config";
import { buyOnGoat, settleWaiting } from "@/lib/goat/buyer";
import { findGoatJobs, liveBuyDeps } from "@/lib/goat/buyerDeps";
import { dropClaim, isGoatBuyerOn, listClaims, oneAtATime, spentToday, switchGoat } from "@/lib/goat/claims";

const [cmd = "status", what = ""] = process.argv.slice(2);
const opt = (n: string) => process.argv.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3);

async function main() {
  switch (cmd) {
    case "status":
      return console.log(JSON.stringify({ on: isGoatBuyerOn(), spentTodayChf: spentToday(listClaims(), new Date()), pairs: listClaims() }, null, 2));
    case "list":
      return console.log(JSON.stringify(await findGoatJobs(what || undefined), null, 2));
    case "on":
    case "off":
      switchGoat(cmd === "on");
      return console.log(`GOAT buyer ${cmd}`);
    case "check":
      return console.log(JSON.stringify((await oneAtATime(() => settleWaiting(liveBuyDeps()))) ?? "a purchase is running", null, 2));
    case "free":
      dropClaim(what);
      return console.log(`free: ${what}`);
    case "quote":
    case "buy": {
      const max = Number(opt("max"));
      if (cmd === "buy" && !(max > 0)) throw new Error("--max=<chf> is required");
      const jobs = (await findGoatJobs(what)).filter((j) => !opt("size") || j.sizeUs === opt("size"));
      if (!what || jobs.length !== 1) throw new Error(`${jobs.length} pair(s) at a GOAT price to buy on order « ${what} »${jobs.length ? `: ${jobs.map((j) => `${j.title} --size=${j.sizeUs}`).join(" / ")}` : ""}`);
      const deps = liveBuyDeps();
      const r = await oneAtATime(() => buyOnGoat(jobs[0], deps, { quoteOnly: cmd === "quote", maxChf: max > 0 ? max : null }));
      return console.log(JSON.stringify({ job: jobs[0], result: r ?? "another purchase is running" }, null, 2));
    }
    default:
      throw new Error(`unknown command ${cmd}`);
  }
}

main().then(
  () => process.exit(0),
  (err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  }
);

/**
 * The outbound parcel watch by hand (the background worker runs it every two hours: lib/outboundTracking/loop.ts).
 *
 *   npx tsx scripts/outbound-tracking.ts           dry run: lists our parcels, asks La Poste, writes nothing
 *   npx tsx scripts/outbound-tracking.ts --write   also keeps the statuses, opens the return files and SAV tasks
 *
 * On the VPS: docker compose exec -T worker-ops-background npx tsx scripts/outbound-tracking.ts
 * Never writes to a customer, a shop or the carrier.
 */
import { runOutboundTrackingPass } from "@/lib/outboundTracking/run";

async function main() {
  const write = process.argv.includes("--write");
  const s = await runOutboundTrackingPass({ dryRun: !write });
  console.log(JSON.stringify(s, null, 2));
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });

/** Write the GOAT history read on the Mac into the order book. Stdin: {orders:[…]}. See scripts/goat-follow.sh. */
import { PrismaClient } from "@prisma/client";
import { extractOrdersArray, normalizeGoatOrder, type NormalizedGoatOrder } from "../app/lib/goat/normalize";
import { applyGoatOrders } from "../lib/orderbook/goatSync";

async function main() {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  const orders = (extractOrdersArray(JSON.parse(Buffer.concat(chunks).toString("utf8"))) as Record<string, unknown>[])
    .map((raw) => normalizeGoatOrder(raw))
    .filter((o): o is NormalizedGoatOrder => Boolean(o));
  if (!orders.length) throw new Error("Aucune commande GOAT reçue.");
  const db = new PrismaClient();
  try {
    const r = await applyGoatOrders(db, orders);
    console.log(`GOAT : ${orders.length} commandes lues, ${r.matched} à nous en attente.`);
    for (const s of r.said) console.log(s);
  } finally {
    await db.$disconnect();
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(1);
});

import { sweepExchanges } from "./exchange";

/**
 * Size exchanges from inside the background worker (scripts/workers/opsBackgroundWorker.ts), every 15 minutes:
 * releases the exchanges checked ok whose release failed at the check, and hands the paid ones to the buyer
 * (lib/sav/exchange.ts). SAV_EXCHANGE_SWEEP=off stops it (the release at the check still runs).
 */
export function startExchangeLoop(): void {
  if (String(process.env.SAV_EXCHANGE_SWEEP ?? "").trim().toLowerCase() === "off") {
    console.info("[sav-exchange] sweep off (SAV_EXCHANGE_SWEEP=off)");
    return;
  }
  const tickMs = 15 * 60_000;
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const r = await sweepExchanges();
      if (r.released.length || r.paid.length || r.reminded.length || r.lifted.length || r.errors.length) console.info("[sav-exchange] sweep", { released: r.released, paid: r.paid, reminded: r.reminded, lifted: r.lifted, errors: r.errors.length });
      for (const e of r.errors) console.error("[sav-exchange] error", e.id, e.error);
    } catch (err) {
      console.error("[sav-exchange] sweep failed", err instanceof Error ? err.message : String(err));
    } finally {
      running = false;
      setTimeout(() => void tick(), tickMs).unref?.();
    }
  };
  console.info("[sav-exchange] loop start");
  setTimeout(() => void tick(), 180_000).unref?.();
}

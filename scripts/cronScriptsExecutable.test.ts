import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * cron execs the wrapper directly: a 644 file fails with "Permission denied" into a missing MTA,
 * i.e. silently. shopify-orders-paid-cron.sh never ran once for months that way (audit 2026-12-07).
 * Keep every scheduled wrapper executable in git (`git update-index --chmod=+x`).
 */
const DIR = join(__dirname);
/** Wrappers kept in the repo but not meant to be scheduled (redundant with worker-galaxus-feed). */
const NOT_SCHEDULED = new Set(["marketplace-price-queue-cron.sh"]);

describe("scripts/*-cron.sh", () => {
  it("are executable", () => {
    const notExec = readdirSync(DIR)
      .filter((f) => f.endsWith("-cron.sh") && !NOT_SCHEDULED.has(f))
      .filter((f) => (statSync(join(DIR, f)).mode & 0o111) === 0);
    expect(notExec).toEqual([]);
  });
});

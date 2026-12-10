import { describe, expect, it } from "vitest";
import {
  decidePartnerImportSnapshotRebuild,
  partnerImportRebuildMinChanged,
  partnerImportWriteBatches,
} from "@/galaxus/partners/partnerImportSnapshot";

const env = (o: Record<string, string>) => o as unknown as NodeJS.ProcessEnv;

describe("decidePartnerImportSnapshotRebuild", () => {
  it("rebuilds after a real import that changed many rows", () => {
    expect(
      decidePartnerImportSnapshotRebuild({ changed: 397000, dryRun: false, origin: "http://web:3000" })
    ).toEqual({ rebuild: true, reason: "changed" });
  });
  it("never rebuilds on dry run or without an origin", () => {
    expect(decidePartnerImportSnapshotRebuild({ changed: 5000, dryRun: true, origin: "x" }).reason).toBe("dry_run");
    expect(decidePartnerImportSnapshotRebuild({ changed: 5000, dryRun: false, origin: null }).reason).toBe("no_origin");
  });
  it("leaves small deltas to the nightly rebuild", () => {
    expect(
      decidePartnerImportSnapshotRebuild({ changed: 12, dryRun: false, origin: "x", minChanged: 1000 }).reason
    ).toBe("below_min_changed");
    expect(decidePartnerImportSnapshotRebuild({ changed: 1, dryRun: false, origin: "x", minChanged: 0 }).rebuild).toBe(true);
  });
  it("reads the threshold and batch sizes from env with safe defaults", () => {
    expect(partnerImportRebuildMinChanged(env({}))).toBe(1000);
    expect(partnerImportRebuildMinChanged(env({ GALAXUS_PARTNER_REBUILD_MIN_CHANGED: "50" }))).toBe(50);
    expect(partnerImportWriteBatches(env({}))).toEqual({ mapping: 1000, supplierUpdate: 500 });
    expect(partnerImportWriteBatches(env({ GALAXUS_PARTNER_MAPPING_BATCH: "9999", GALAXUS_PARTNER_SV_UPDATE_BATCH: "abc" }))).toEqual({ mapping: 2000, supplierUpdate: 500 });
  });
});

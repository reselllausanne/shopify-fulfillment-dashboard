import { describe, expect, it } from "vitest";
import { returnDeskSeen } from "../returnDesk";

describe("what the returns desk saw → the pair's control state", () => {
  it("a pair in good state is checked and new; a doubt goes to quarantine with its condition", () => {
    expect(returnDeskSeen("ok", null, true)).toEqual({ qcState: "PASSED", condition: "NEW", boxCondition: "GOOD", inspection: { condition: "ok", boxOk: true } });
    expect(returnDeskSeen("worn", null, false)).toEqual({ qcState: "QUARANTINE", condition: "USED", boxCondition: "DAMAGED", inspection: { condition: "worn", boxOk: false } });
    expect(returnDeskSeen("damaged", null, undefined)).toMatchObject({ qcState: "QUARANTINE", condition: "DAMAGED", boxCondition: undefined, inspection: { condition: "damaged", boxOk: null } });
    expect(returnDeskSeen("wrong_item", null, true)).toMatchObject({ qcState: "QUARANTINE", condition: "UNKNOWN" });
  });

  it("older callers still send a control state and no word", () => {
    expect(returnDeskSeen(null, "PASSED", undefined)).toEqual({ qcState: "PASSED", condition: undefined, boxCondition: undefined, inspection: null });
    expect(returnDeskSeen("USED", "QUARANTINE", undefined)).toMatchObject({ qcState: "QUARANTINE", condition: "USED", inspection: null });
    expect(returnDeskSeen(null, null, undefined).qcState).toBe("PENDING");
  });
});

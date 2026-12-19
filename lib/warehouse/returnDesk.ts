/**
 * What the returns desk saw, in the four words of the customer's return file, turned into the pair's control state and
 * condition. Older callers send a control state (PENDING / PASSED / QUARANTINE) and no word.
 */
export function returnDeskSeen(
  condition: string | null,
  qcState: string | null,
  boxOk: unknown
): { qcState: "PENDING" | "PASSED" | "QUARANTINE"; condition: "NEW" | "USED" | "DAMAGED" | "UNKNOWN" | undefined; boxCondition: "GOOD" | "DAMAGED" | undefined; inspection: { condition: "ok" | "worn" | "damaged" | "wrong_item"; boxOk: boolean | null } | null } {
  const box: "GOOD" | "DAMAGED" | undefined = boxOk === true ? "GOOD" : boxOk === false ? "DAMAGED" : undefined;
  const okBox = typeof boxOk === "boolean" ? boxOk : null;
  switch (condition) {
    case "ok":
      return { qcState: "PASSED", condition: "NEW", boxCondition: box ?? "GOOD", inspection: { condition: "ok", boxOk: okBox } };
    case "worn":
      return { qcState: "QUARANTINE", condition: "USED", boxCondition: box, inspection: { condition: "worn", boxOk: okBox } };
    case "damaged":
      return { qcState: "QUARANTINE", condition: "DAMAGED", boxCondition: box, inspection: { condition: "damaged", boxOk: okBox } };
    case "wrong_item":
      return { qcState: "QUARANTINE", condition: "UNKNOWN", boxCondition: box, inspection: { condition: "wrong_item", boxOk: okBox } };
    default: {
      const legacy = qcState === "PASSED" || qcState === "QUARANTINE" ? qcState : "PENDING";
      const legacyCondition = ["NEW", "USED", "DAMAGED", "UNKNOWN"].includes(String(condition)) ? (condition as "NEW" | "USED" | "DAMAGED" | "UNKNOWN") : undefined;
      return { qcState: legacy, condition: legacyCondition, boxCondition: box, inspection: null };
    }
  }
}

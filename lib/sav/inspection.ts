/**
 * The returns desk's control of a parcel, in words. Pure and without any database import, so screens running in
 * the browser (the SAV task card) can use it; lib/sav/tasks.ts re-exports it for the server side.
 */

/** What the returns desk saw when it opened the parcel (the same four words as the return file's control). */
export type ReturnInspectionCondition = "ok" | "worn" | "damaged" | "wrong_item";
export type ReturnInspection = {
  condition: ReturnInspectionCondition;
  /** Original box in good state; null when the desk did not say. */
  boxOk: boolean | null;
  note: string | null;
  by?: string | null;
  at?: string | null;
  /** Checked « ok »: the pair is back on the shelves (or about to be, label printed at the desk). */
  restocked?: boolean;
};

const INSPECTION_WORD: Record<ReturnInspectionCondition, string> = { ok: "bon état", worn: "portée", damaged: "abîmée", wrong_item: "mauvais article (pas la paire vendue)" };

/** Pure: the desk's control in one line, for the person who decides. */
export function inspectionWords(i: ReturnInspection): string {
  const parts = [INSPECTION_WORD[i.condition] ?? i.condition];
  if (i.boxOk === false) parts.push("boîte abîmée ou absente");
  else if (i.boxOk === true) parts.push("boîte d'origine ok");
  const head = parts.join(", ");
  return i.note ? `${head} : ${i.note}` : head;
}

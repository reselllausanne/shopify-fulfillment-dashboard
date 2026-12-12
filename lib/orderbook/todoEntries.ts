import type { TodoGroup, TodoUnit } from "./todo";

/** Where the owner's dashboard lists a unit: a problem (the buyer failed or something went wrong after the buy) or a plain pair still to buy. */
export type TodoSection = "PROBLEM" | "TO_BUY";

/**
 * Pure. A pair simply waiting for the buyer (ordered today, no verdict yet) is "to buy"; everything else needs
 * a person: the buyer judged it and stopped, the brand is excluded, nobody bought it for a day, the supplier
 * cancelled, the parcel has no number, the delivery is late, the order is too old.
 */
export function sectionOf(u: Pick<TodoUnit, "issue" | "task" | "excludedWord" | "ageDays">): TodoSection {
  if (u.issue.kind !== "TO_BUY") return "PROBLEM";
  if (u.task || u.excludedWord) return "PROBLEM";
  return u.ageDays >= 1 ? "PROBLEM" : "TO_BUY";
}

/** One line of the to-do as shown: a single unit, or the units to buy of one article and size folded together. */
export type TodoEntry = { group: null; u: TodoUnit } | { group: TodoGroup; units: TodoUnit[] };

/**
 * The to-do as shown. The units to buy of one article and size fold into one line, at the place of the first of
 * them, so the order manager reads "× 8" instead of eight lines. A fold of one unit stays a plain line unless it is
 * sold beyond the stock. Under "À acheter", the articles sold beyond the stock come first.
 */
export function entriesOf(rows: TodoUnit[], groups: TodoGroup[], restockFirst: boolean): TodoEntry[] {
  const known = new Map(groups.map((g) => [g.key, g]));
  const folded = new Map<string, { group: TodoGroup; units: TodoUnit[] }>();
  const out: TodoEntry[] = [];
  for (const u of rows) {
    const group = u.issue.kind === "TO_BUY" ? known.get(u.groupKey) : undefined;
    if (!group) {
      out.push({ group: null, u });
      continue;
    }
    let entry = folded.get(group.key);
    if (!entry) {
      entry = { group, units: [] };
      folded.set(group.key, entry);
      out.push(entry);
    }
    entry.units.push(u);
  }
  const flat = out.map((e): TodoEntry => (e.group && e.units.length === 1 && !e.units[0].oversold ? { group: null, u: e.units[0] } : e));
  if (!restockFirst) return flat;
  const short = (e: TodoEntry) => (e.group ? e.units.filter((u) => u.oversold).length : 0);
  return flat
    .map((e, i) => ({ e, i }))
    .sort((a, b) => short(b.e) - short(a.e) || a.i - b.i)
    .map((x) => x.e);
}

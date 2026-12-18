/**
 * Auto-heal for Swiss Post DCAPI recipient validation errors (HTTP 400).
 *
 * Swiss Post answers a 400 with an array like:
 *   [{ field: "item.recipient.street", error: "Pattern", rejectedValue: "Rue X 10, Code bâtiment 1910" }]
 * When every rejected field is a recipient field, we re-sanitize just those fields
 * and retry once. Non-recipient rejections are returned untouched (caller decides).
 */
import {
  sanitizeStreetForSwissPost,
  sanitizeSwissPostName,
  splitSwissPostStreetAccessNote,
  truncateSwissPostName,
} from "@/lib/swissPostRecipient";

export type SwissPostValidationError = {
  field: string;
  error: string;
  rejectedValue?: unknown;
};

const RECIPIENT_PREFIX = "item.recipient.";

/** Recipient fields that may be dropped entirely when they cannot be healed. */
const OPTIONAL_RECIPIENT_FIELDS = new Set(["firstName", "name2", "name3", "phone", "email"]);

const HEALABLE_RECIPIENT_FIELDS = new Set([
  "street",
  "name1",
  "firstName",
  "name2",
  "name3",
  "city",
  "zip",
  "phone",
  "email",
]);

export function parseSwissPostValidationErrors(data: unknown): SwissPostValidationError[] {
  const list: unknown[] = Array.isArray(data)
    ? data
    : Array.isArray((data as any)?.errors)
      ? (data as any).errors
      : [];
  return list
    .map((entry: any) => ({
      field: String(entry?.field ?? "").trim(),
      error: String(entry?.error ?? "").trim(),
      rejectedValue: entry?.rejectedValue,
    }))
    .filter((entry) => entry.field);
}

/** Returns the healed value, or null when the field should be dropped. */
function healRecipientValue(field: string, current: string): string | null {
  switch (field) {
    case "street": {
      const street = sanitizeStreetForSwissPost(current);
      return street || null;
    }
    case "name1":
    case "firstName":
    case "name2":
    case "name3":
      return truncateSwissPostName(current) || null;
    case "city":
      return sanitizeSwissPostName(current) || null;
    case "zip":
      return current.replace(/[^A-Za-z0-9 -]/g, "").trim() || null;
    default:
      return null;
  }
}

/** Comma tail of a street that the sanitizer drops (e.g. "Code bâtiment 1910"). */
function streetCommaTail(original: string, healed: string): string | null {
  const note = splitSwissPostStreetAccessNote(original).note;
  if (note && !healed.includes(note)) return note;
  if (!original.includes(",")) return null;
  const tail = original.split(",").slice(1).join(",").trim();
  if (!tail || healed.includes(tail)) return null;
  return tail;
}

export function healSwissPostPayloadRecipient(
  payload: Record<string, any>,
  errors: SwissPostValidationError[]
): { payload: Record<string, any>; changedFields: string[] } {
  const recipient = payload?.item?.recipient;
  if (!recipient || typeof recipient !== "object") {
    return { payload, changedFields: [] };
  }

  const next: Record<string, any> = { ...recipient };
  const changed = new Set<string>();

  for (const err of errors) {
    if (!err.field.startsWith(RECIPIENT_PREFIX)) continue;
    const field = err.field.slice(RECIPIENT_PREFIX.length);
    if (!HEALABLE_RECIPIENT_FIELDS.has(field)) continue;

    const current = next[field];
    if (typeof current !== "string" || current.trim() === "") continue;

    const healed = healRecipientValue(field, current);
    if (healed === current) continue;
    if (healed === null && !OPTIONAL_RECIPIENT_FIELDS.has(field)) continue;

    if (field === "street" && healed) {
      const tail = streetCommaTail(current, healed);
      if (tail && !next.name2) {
        next.name2 = truncateSwissPostName(tail);
        changed.add("name2");
      }
    }

    next[field] = healed;
    changed.add(field);
  }

  if (changed.size === 0) return { payload, changedFields: [] };

  return {
    payload: { ...payload, item: { ...payload.item, recipient: next } },
    changedFields: [...changed],
  };
}

/** Human message for ops UI when Swiss Post refuses the recipient. */
export function describeSwissPostValidationErrors(errors: SwissPostValidationError[]): string {
  if (errors.length === 0) return "Swiss Post a refusé la demande (400).";
  const parts = errors.map((e) => {
    const field = e.field.replace(/^item\.recipient\./, "destinataire.");
    return `${field} (${e.error || "invalide"})`;
  });
  return `Swiss Post a refusé l'étiquette: ${parts.join(", ")}.`;
}

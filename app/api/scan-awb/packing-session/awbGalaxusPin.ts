import { leavingOrder } from "@/lib/orderbook/rules";

/**
 * Pure: the unit of a line a scanned pair takes, or null when it may take none. The units that left are the ones the
 * desk sent (as the order book counts them), not the first of the line: with "1 of 3 sent" being the second pair, the
 * first one is still to pack and its label must be accepted.
 */
export function unitForScan(input: {
  ordered: number;
  shipped: number;
  reserved: number;
  /** Units the desk saw leaving, oldest first (listSeenLeaving). */
  seen?: readonly number[];
  inSession: ReadonlySet<number>;
  /** The unit the scanned StockX parcel was bought for. */
  awbUnit?: number | null;
  /** The unit the reservation of the scanned pair was made for. */
  unitPin?: number | null;
}): number | null {
  const { ordered, shipped, reserved, inSession, awbUnit = null, unitPin = null } = input;
  const leaving = leavingOrder(ordered, input.seen);
  const sent = new Set(leaving.slice(0, shipped));
  const gone = new Set(leaving.slice(0, shipped + reserved));
  if (awbUnit !== null && (awbUnit < 0 || awbUnit >= ordered || sent.has(awbUnit) || inSession.has(awbUnit))) return null;
  if (unitPin !== null) {
    if (unitPin < 0 || unitPin >= ordered || gone.has(unitPin) || inSession.has(unitPin)) return null;
    return awbUnit !== null && awbUnit !== unitPin ? null : unitPin;
  }
  if (awbUnit !== null) return awbUnit;
  const all = Array.from({ length: Math.max(0, ordered) }, (_, i) => i);
  return all.find((i) => !gone.has(i) && !inSession.has(i)) ?? all.reverse().find((i) => !sent.has(i) && !inSession.has(i)) ?? null;
}

export type AwbGalaxusPin = {
  galaxusOrderRef: string;
  galaxusOrderLineId?: string;
  unitIndex?: number;
  stockxOrderNumber?: string | null;
};

export type GalaxusPinLine = {
  id: string;
  order: { galaxusOrderId: string };
};

/** Restrict warehouse line candidates to the Galaxus order (and line) tied to this StockX buy. */
export function filterGalaxusLinesForAwbPin<T extends GalaxusPinLine>(
  lines: T[],
  pin: AwbGalaxusPin | null
): T[] {
  if (!pin?.galaxusOrderRef) return lines;
  let out = lines.filter((l) => l.order.galaxusOrderId === pin.galaxusOrderRef);
  if (pin.galaxusOrderLineId) {
    out = out.filter((l) => l.id === pin.galaxusOrderLineId);
  }
  return out;
}

export function awbAlreadyInPackingSession(params: {
  awbCandidates: string[];
  sessionScanCodes: string[];
  normalize: (raw: string) => string[];
}): boolean {
  const target = new Set(params.awbCandidates.map((c) => c.toUpperCase()).filter(Boolean));
  if (target.size === 0) return false;
  for (const raw of params.sessionScanCodes) {
    const prev = params.normalize(String(raw ?? "").trim());
    if (prev.some((c) => target.has(c.toUpperCase()))) return true;
  }
  return false;
}

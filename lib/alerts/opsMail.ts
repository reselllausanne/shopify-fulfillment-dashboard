/**
 * Operator emails (alerts, recaps, digests) are off: they flooded the inbox (Théo, 2026-12-13).
 * OPS_MAIL_ENABLED=1 turns them back on. Customer and partner emails never go through this switch.
 */
export function opsMailMuted(subject?: string): boolean {
  if (process.env.OPS_MAIL_ENABLED === "1") return false;
  return subject === undefined || subject.startsWith("[Resell");
}

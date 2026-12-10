import { notifyNtfy, type NtfyMessage, type NtfyPriority } from "@/lib/notify/ntfy";
import { sendStockxEmail } from "@/lib/stockxAuthAlert";
import type { AlertsConfig } from "./rules";
import { zurichParts } from "./time";
import type { Alert } from "./types";

/**
 * Pushing. ntfy goes through `notifyNtfy` WITHOUT its dedupeKey: that dedupe silences a key for 24 h and would
 * swallow every escalation. Our own dedupe is the alert state (see state.ts): an alert is pushed once per level.
 *
 *   - urgent (express or level 2) rings loud (ntfy priority "urgent"), the rest is a normal push
 *   - at most ALERTS_MAX_PUSH (6) individual pushes per pass, the remainder in ONE grouped push
 *   - quiet hours 22:00-07:00 Europe/Zurich: only urgent alerts go out; the others are held (not recorded as
 *     sent) and leave at the first pass after the quiet hours
 *   - the morning digest also goes by mail (sendStockxEmail)
 */

export type PushItem = { alert: Alert; escalated: boolean };
export type PushMessage = { title: string; message: string; priority: NtfyPriority; tags: string[]; /** Alert keys this message covers. */ keys: string[] };
export type PushPlan = { messages: PushMessage[]; /** Not pushed now (quiet hours): left unrecorded, tried again later. */ held: Alert[] };

export function isQuietHours(now: Date, cfg: Pick<AlertsConfig, "quietStartH" | "quietEndH">): boolean {
  const { quietStartH: start, quietEndH: end } = cfg;
  if (start === end) return false;
  const h = zurichParts(now).hour;
  return start < end ? h >= start && h < end : h >= start || h < end;
}

const isUrgent = (a: Alert) => a.express || a.level === 2;
const order = (x: PushItem, y: PushItem) =>
  Number(isUrgent(y.alert)) - Number(isUrgent(x.alert)) || Number(y.alert.express) - Number(x.alert.express) || y.alert.level - x.alert.level || x.alert.since.getTime() - y.alert.since.getTime() || x.alert.key.localeCompare(y.alert.key);

function single({ alert, escalated }: PushItem): PushMessage {
  const urgent = isUrgent(alert);
  return {
    title: `Resell · ${urgent ? "retard" : "à surveiller"}${escalated ? " (relance)" : ""}`,
    message: alert.text,
    priority: urgent ? "urgent" : "default",
    tags: [urgent ? "rotating_light" : "warning"],
    keys: [alert.key],
  };
}

function grouped(rest: PushItem[]): PushMessage {
  const urgent = rest.some((i) => isUrgent(i.alert));
  const shown = rest.slice(0, 12);
  const lines = shown.map((i) => `- ${i.alert.text}`);
  if (rest.length > shown.length) lines.push(`+${rest.length - shown.length} autres`);
  return { title: `Resell · ${rest.length} autre${rest.length > 1 ? "s" : ""} alerte${rest.length > 1 ? "s" : ""}`, message: lines.join("\n"), priority: urgent ? "urgent" : "default", tags: [urgent ? "rotating_light" : "warning"], keys: rest.map((i) => i.alert.key) };
}

/** Pure. Which pushes to make for these alerts at this hour. */
export function planPushes(items: PushItem[], now: Date, cfg: Pick<AlertsConfig, "quietStartH" | "quietEndH" | "maxPushPerTick">): PushPlan {
  const quiet = isQuietHours(now, cfg);
  const held = quiet ? items.filter((i) => !isUrgent(i.alert)).map((i) => i.alert) : [];
  const ready = (quiet ? items.filter((i) => isUrgent(i.alert)) : [...items]).sort(order);
  const cap = Math.max(1, cfg.maxPushPerTick);
  const messages = ready.slice(0, cap).map(single);
  const rest = ready.slice(cap);
  if (rest.length) messages.push(grouped(rest));
  return { messages, held };
}

export type SendDeps = {
  ntfy: (m: NtfyMessage) => Promise<boolean>;
  email: (subject: string, text: string) => Promise<boolean>;
};

export const realSendDeps: SendDeps = { ntfy: (m) => notifyNtfy(m), email: (s, t) => sendStockxEmail(s, t) };

/** Sends the plan; stops at the first failure (ntfy down or not configured). Returns the keys really pushed. */
export async function sendPushes(plan: PushPlan, deps: SendDeps = realSendDeps): Promise<{ sentKeys: string[]; failed: boolean }> {
  const sentKeys: string[] = [];
  for (const m of plan.messages) {
    const ok = await deps.ntfy({ title: m.title, message: m.message, priority: m.priority, tags: m.tags });
    if (!ok) return { sentKeys, failed: true };
    sentKeys.push(...m.keys);
  }
  return { sentKeys, failed: false };
}

/** The morning digest: one push (first line as title) and one mail. True when at least one got through. */
export async function sendDigest(text: string, deps: SendDeps = realSendDeps): Promise<boolean> {
  const [first, ...rest] = text.split("\n");
  const [pushed, mailed] = await Promise.all([deps.ntfy({ title: first, message: rest.join("\n") || "Rien à signaler.", priority: "default", tags: ["memo"] }), deps.email(`[Resell] ${first}`, text)]);
  return pushed || mailed;
}

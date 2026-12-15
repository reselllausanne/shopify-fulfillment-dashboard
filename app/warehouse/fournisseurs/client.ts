"use client";

import { usePathname } from "next/navigation";
import type { BookReport } from "@/lib/supplierOrders/book";
import type { Tone } from "../_lib/format";

/** Client of /api/supplier-orders: JSON in, JSON out, the server's refusal as the error message. */
export async function soFetch<T>(path: string, init: { method?: "GET" | "POST" | "PATCH" | "DELETE"; body?: unknown } = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`/api/supplier-orders${path}`, {
      method: init.method ?? "GET",
      headers: init.body === undefined ? undefined : { "content-type": "application/json" },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      cache: "no-store",
    });
  } catch {
    throw new Error("Connexion perdue : recharger la page pour voir ce qui a été enregistré.");
  }
  const json = ((await res.json().catch(() => ({}))) ?? {}) as { ok?: boolean; error?: string };
  if (!res.ok || json.ok === false) throw new Error(json.error || `Échec (${res.status}).`);
  return json as T;
}

/**
 * Where the supplier order pages live: /admin/fournisseurs (Admin view, works with the warehouse module off)
 * or /warehouse/fournisseurs (inside the warehouse module). Links stay on the side the person came from.
 */
export function useSupplierOrdersBase(): string {
  const pathname = usePathname() ?? "";
  return pathname.startsWith("/admin/") ? "/admin/fournisseurs" : "/warehouse/fournisseurs";
}

const n = (count: number, one: string, many: string) => `${count} ${count > 1 ? many : one}`;

/** What the order book (and the automatic buyer) did after a change, in one sentence; null when nothing to say. */
export function bookWords(book: BookReport | null | undefined): { tone: Tone; text: string } | null {
  if (!book) return null;
  if (!book.available) return { tone: "amber", text: "Carnet de commandes absent sur cette base : les commandes client ne sont pas mises à jour." };
  const done: string[] = [];
  if (book.written) done.push(`carnet mis à jour (${n(book.written, "paire", "paires")})`);
  if (book.cancelled) done.push(`${n(book.cancelled, "paire remise", "paires remises")} « à acheter »`);
  if (book.held) done.push(`acheteur automatique en attente sur ${n(book.held, "ligne", "lignes")}`);
  const problems = [
    ...book.skipped.map((s) => `ligne ${s.lineNo} : ${s.text}`),
    ...book.errors.map((e) => `carnet non mis à jour, ${e}`),
    ...book.holdErrors.map((e) => `acheteur automatique non prévenu, ${e}`),
  ];
  if (!done.length && !problems.length) return null;
  const text = [done.length ? `${done.join(", ")}.` : "", problems.join(" · ")].filter(Boolean).join(" ");
  return { tone: book.errors.length || book.holdErrors.length ? "red" : problems.length ? "amber" : "green", text: text.charAt(0).toUpperCase() + text.slice(1) };
}

/** The date of an ISO instant in Zurich, as a date input wants it (2026-12-24). */
export function dateInputValue(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleDateString("en-CA", { timeZone: "Europe/Zurich" });
}

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    window.prompt("Copier le message :", text);
    return false;
  }
}

const noteKey = (orderId: string) => `supplier-order-note:${orderId}`;

/** A sentence for the order page the screen is about to open (pairs left out of a new draft). */
export function leaveNote(orderId: string, text: string): void {
  try {
    window.sessionStorage.setItem(noteKey(orderId), text);
  } catch {
    // Private mode: the note is lost, the order itself is not.
  }
}

/** The sentence left for this order, read once. */
export function takeNote(orderId: string): string | null {
  try {
    const text = window.sessionStorage.getItem(noteKey(orderId));
    if (text !== null) window.sessionStorage.removeItem(noteKey(orderId));
    return text;
  } catch {
    return null;
  }
}

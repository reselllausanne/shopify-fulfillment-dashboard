"use client";

/**
 * Browser-side print-station preferences + QZ Tray bridge.
 * Falls back to { ok:false } so callers open the browser PDF popup.
 *
 * HONESTY CONTRACT — never claim silent print is ready unless BOTH:
 *   1. `window.qz` exists and its websocket is active on localhost.
 *   2. The operator confirmed a physical test (`silentPrintValidated`).
 *   3. The configured printer is present in the QZ printer list.
 *
 * Creating labels is backend-only. This module only prints an existing PDF.
 */

import {
  PRINT_STATION_PROFILES_STORAGE_KEY,
  PRINT_STATION_STORAGE_KEY,
  QZ_TRAY_DOWNLOAD_URL,
  parsePrintStationProfiles,
  upsertPrintStationProfile,
  type PrintStationProfiles,
  STATION_TEST_LABEL_PDF_BASE64,
  buildQzPdfDataOptions,
  buildQzPixelConfigOptions,
  defaultPrintStationConfig,
  decideStationAutoPrint,
  type ExistingLabelRef,
  type LabelPrintJob,
  type PrintFlowEvent,
  type PrintStationConfig,
} from "@/lib/printStation";
import { matchPrinterName } from "../warehouse/_lib/printerMatch";
import {
  planAfterLabelCreated,
  planAfterSilentFailure,
  planReprintExisting,
} from "@/lib/printLabelFlow";

type QzPromiseResolver = (resolve: (value: string) => void, reject: (reason?: unknown) => void) => void;

declare global {
  interface Window {
    qz?: {
      websocket: {
        connect: (opts?: Record<string, unknown>) => Promise<void>;
        disconnect?: () => Promise<void>;
        isActive: () => boolean;
        setClosedCallbacks?: (fn: () => void) => void;
      };
      printers: {
        find: (name?: string) => Promise<string | string[]>;
        getDefault?: () => Promise<string>;
      };
      configs: {
        create: (printer: string, options?: Record<string, unknown>) => unknown;
      };
      print: (config: unknown, data: unknown[]) => Promise<void>;
      security?: {
        setCertificatePromise: (
          fn: QzPromiseResolver | (() => Promise<string>),
          options?: { rejectOnFailure?: boolean }
        ) => void;
        setSignaturePromise: (
          fn:
            | ((toSign: string) => QzPromiseResolver)
            | ((toSign: string) => Promise<string>)
        ) => void;
        setSignatureAlgorithm?: (algorithm: "SHA1" | "SHA256" | "SHA512") => void;
      };
      api?: { version?: string };
    };
  }
}

const QZ_SCRIPT_URL = "https://cdn.jsdelivr.net/npm/qz-tray@2.2.5/qz-tray.min.js";

let qzScriptPromise: Promise<boolean> | null = null;
let qzSecurityWired = false;
let qzSigningConfigured = false;

export function loadPrintStationConfig(): PrintStationConfig {
  if (typeof window === "undefined") return defaultPrintStationConfig();
  try {
    const raw = window.localStorage.getItem(PRINT_STATION_STORAGE_KEY);
    if (!raw) return defaultPrintStationConfig();
    return defaultPrintStationConfig(JSON.parse(raw) as Partial<PrintStationConfig>);
  } catch {
    return defaultPrintStationConfig();
  }
}

export function savePrintStationConfig(config: PrintStationConfig): void {
  if (typeof window === "undefined") return;
  window.localStorage.setItem(PRINT_STATION_STORAGE_KEY, JSON.stringify(config));
  // Remember this printer's settings so it can be re-selected from the dropdown.
  if (String(config.printerName || "").trim()) {
    savePrinterProfiles(upsertPrintStationProfile(loadPrinterProfiles(), config));
  }
}

export function loadPrinterProfiles(): PrintStationProfiles {
  if (typeof window === "undefined") return {};
  return parsePrintStationProfiles(
    window.localStorage.getItem(PRINT_STATION_PROFILES_STORAGE_KEY)
  );
}

function savePrinterProfiles(profiles: PrintStationProfiles): void {
  if (typeof window === "undefined") return;
  window.localStorage.setItem(PRINT_STATION_PROFILES_STORAGE_KEY, JSON.stringify(profiles));
}

export function deletePrinterProfile(printerName: string): void {
  const profiles = { ...loadPrinterProfiles() };
  delete profiles[printerName];
  savePrinterProfiles(profiles);
}

/**
 * Make a saved printer profile the active one (keeps this station's id/name).
 * Returns the new active config, or null if no such profile.
 */
export function switchPrinterProfile(printerName: string): PrintStationConfig | null {
  const profile = loadPrinterProfiles()[printerName];
  if (!profile) return null;
  const current = loadPrintStationConfig();
  const next = defaultPrintStationConfig({
    ...profile,
    stationId: current.stationId,
    stationName: current.stationName || profile.stationName,
  });
  savePrintStationConfig(next);
  return next;
}

export function clearPrintStationConfig(): void {
  if (typeof window === "undefined") return;
  window.localStorage.removeItem(PRINT_STATION_STORAGE_KEY);
}

export function isPrintStationActivated(config?: PrintStationConfig): boolean {
  const cfg = config ?? loadPrintStationConfig();
  return Boolean(
    (cfg.autoPrintEnabled || cfg.autoPrintOnCertainMatch) && cfg.silentPrintValidated
  );
}

/** Alias used by main /scan Activate UI. */
export async function loadQzTrayScript(): Promise<boolean> {
  return ensureQzScriptLoaded();
}

export async function ensureQzScriptLoaded(): Promise<boolean> {
  if (typeof window === "undefined") return false;
  if (window.qz?.websocket) return true;
  if (qzScriptPromise) return qzScriptPromise;

  qzScriptPromise = new Promise<boolean>((resolve) => {
    const existing = document.querySelector<HTMLScriptElement>("script[data-qz-tray]");
    if (existing) {
      existing.addEventListener("load", () => resolve(Boolean(window.qz?.websocket)));
      existing.addEventListener("error", () => resolve(false));
      if (window.qz?.websocket) resolve(true);
      return;
    }
    const script = document.createElement("script");
    script.src = QZ_SCRIPT_URL;
    script.async = true;
    script.dataset.qzTray = "1";
    script.onload = () => resolve(Boolean(window.qz?.websocket));
    script.onerror = () => {
      script.remove();
      resolve(false);
    };
    document.head.appendChild(script);
  });

  // A failed load is tried again next time (network back), not remembered forever.
  const ok = await qzScriptPromise;
  if (!ok) qzScriptPromise = null;
  return ok;
}

/**
 * Wire QZ cert + per-call signature (official QZ pattern).
 * - Certificate: fetched from server on each connect attempt.
 * - Signature: fetched from server on EVERY privileged call (print, find, …).
 * Private key never leaves the server.
 *
 * Without server cert/key: returns signed:false → QZ prompts / browser fallback.
 */
async function wireQzSecurity(): Promise<{ signed: boolean; error?: string }> {
  if (typeof window === "undefined" || !window.qz?.security) {
    return { signed: false, error: "QZ security API missing" };
  }
  if (qzSecurityWired) {
    return qzSigningConfigured
      ? { signed: true }
      : { signed: false, error: "QZ signing not configured on server" };
  }

  try {
    const probe = await fetch("/api/qz/certificate", { cache: "no-store" });
    const data = await probe.json().catch(() => ({}));
    if (!probe.ok || !data?.certificate) {
      qzSecurityWired = true;
      qzSigningConfigured = false;
      return { signed: false, error: data?.error || "QZ certificate not configured" };
    }

    const certificate = String(data.certificate);

    // Called by QZ on websocket connect — always return the public cert.
    window.qz.security.setCertificatePromise((resolve, reject) => {
      fetch("/api/qz/certificate", { cache: "no-store" })
        .then(async (res) => {
          const body = await res.json().catch(() => ({}));
          if (!res.ok || !body?.certificate) {
            // Fall back to probed cert so connect still identifies the site.
            if (certificate) resolve(certificate);
            else reject(body?.error || "certificate unavailable");
            return;
          }
          resolve(String(body.certificate));
        })
        .catch((err) => {
          if (certificate) resolve(certificate);
          else reject(err);
        });
    });

    // SHA512 required for QZ Tray ≥ 2.1 (matches server createSign("SHA512")).
    window.qz.security.setSignatureAlgorithm?.("SHA512");

    // Called by QZ on EACH print / privileged API call — friend was right.
    window.qz.security.setSignaturePromise((toSign: string) => {
      return (resolve, reject) => {
        fetch("/api/qz/sign", {
          method: "POST",
          cache: "no-store",
          headers: { "content-type": "application/json", accept: "text/plain" },
          body: JSON.stringify({ request: toSign }),
        })
          .then(async (res) => {
            const contentType = res.headers.get("content-type") || "";
            if (contentType.includes("text/plain")) {
              const text = await res.text();
              if (!res.ok || !text) {
                reject(text || "Sign unavailable");
                return;
              }
              resolve(text.trim());
              return;
            }
            const signed = await res.json().catch(() => ({}));
            if (!res.ok || !signed?.signature) {
              reject(signed?.error || "Sign unavailable");
              return;
            }
            resolve(String(signed.signature));
          })
          .catch(reject);
      };
    });

    qzSecurityWired = true;
    qzSigningConfigured = true;
    return { signed: true };
  } catch (err: any) {
    qzSecurityWired = true;
    qzSigningConfigured = false;
    return { signed: false, error: err?.message || String(err) };
  }
}

export function isQzSigningWired(): boolean {
  return qzSigningConfigured;
}

let qzConnecting: Promise<boolean> | null = null;
let qzClosedHooked = false;
/** Why the last connection attempt failed (QZ's own words), for the set-up panel. */
let lastQzConnectError: string | null = null;

/** Connected already: no certificate fetch, no round trip. Several callers at once share one connection attempt. */
export async function ensureQzConnected(): Promise<boolean> {
  if (typeof window !== "undefined" && window.qz?.websocket?.isActive()) return true;
  if (qzConnecting) return qzConnecting;
  qzConnecting = (async () => {
    const loaded = await ensureQzScriptLoaded();
    if (!loaded) return false;
    const qz = window.qz;
    if (!qz?.websocket) return false;
    await wireQzSecurity();
    try {
      if (!qz.websocket.isActive()) {
        await qz.websocket.connect();
      }
      if (!qzClosedHooked) {
        qzClosedHooked = true;
        qz.websocket.setClosedCallbacks?.(() => {
          printerCache = null;
        });
      }
      lastQzConnectError = null;
      return qz.websocket.isActive();
    } catch (err: any) {
      lastQzConnectError = String(err?.message || err || "connexion refusée");
      return false;
    }
  })().finally(() => {
    qzConnecting = null;
  });
  return qzConnecting;
}

/**
 * The printers QZ reported, kept for a few minutes. Asking QZ costs a signed round trip to the server plus the
 * system's own printer scan, and it used to happen two or three times for each label.
 */
const PRINTER_LIST_TTL_MS = 10 * 60_000;
let printerCache: { at: number; list: string[] } | null = null;

async function fetchQzPrinters(): Promise<string[]> {
  const connected = await ensureQzConnected();
  if (!connected || !window.qz) return [];
  try {
    const found = await window.qz.printers.find();
    const list = Array.isArray(found) ? found.map(String) : found ? [String(found)] : [];
    if (list.length) printerCache = { at: Date.now(), list };
    return list;
  } catch {
    return [];
  }
}

export async function listQzPrinters(options?: { fresh?: boolean }): Promise<string[]> {
  if (!options?.fresh && printerCache && Date.now() - printerCache.at < PRINTER_LIST_TTL_MS && window.qz?.websocket?.isActive()) {
    return printerCache.list;
  }
  return fetchQzPrinters();
}

/**
 * Called when the packing desk opens: connects QZ and reads the printers now, so the first label does not pay for it.
 * Only on a computer already set up for printing (a station activated on /scan, or an A4 printer chosen), so a
 * computer without QZ is never asked to « Allow » for nothing.
 */
export async function warmQz(extra?: { a4Printer?: string }): Promise<void> {
  try {
    if (typeof window === "undefined") return;
    if (!isPrintStationActivated() && !extra?.a4Printer) return;
    if (await ensureQzConnected()) await listQzPrinters();
  } catch {
    // warming is only a head start
  }
}

export type QzCheck =
  | { state: "ok"; printers: string[]; defaultPrinter: string | null }
  /** The QZ page script could not load (no internet, or a blocker). */
  | { state: "script_blocked" }
  /** QZ Tray is not installed or not open on this computer, or « Block » was clicked. */
  | { state: "not_running"; error: string | null };

/** One honest look at QZ Tray on this computer: open or not, and its printers. Connects (may ask « Allow » once). */
export async function checkQz(): Promise<QzCheck> {
  if (typeof window === "undefined") return { state: "not_running", error: null };
  if (!(await ensureQzScriptLoaded())) return { state: "script_blocked" };
  if (!(await ensureQzConnected())) return { state: "not_running", error: lastQzConnectError };
  const printers = await listQzPrinters({ fresh: true });
  let defaultPrinter: string | null = null;
  try {
    defaultPrinter = (await window.qz?.printers.getDefault?.()) || null;
  } catch {
    defaultPrinter = null;
  }
  return { state: "ok", printers, defaultPrinter };
}

/** Names of label (thermal) printers: Zebra, Brother QL, Dymo, Rollo, Inateck, Xprinter, Munbyn, TSC, … */
const LABEL_PRINTER_RE = /label|[ée]tiquet|bixolon|zebra|zdesigner|\bzd\d|\bgk\d|\bgx\d|brother.?ql|\bql[-_ ]?\d|dymo|rollo|inateck|\bpr40\b|xprinter|munbyn|\btsc\b|godex|phomemo|hprt|thermal|4x6|idprt|polono|jadens|nelko|itari/i;

export function looksLikeLabelPrinter(name: string): boolean {
  return LABEL_PRINTER_RE.test(name);
}

/** The likely label printer and A4 printer among this computer's printers (null when there is no good guess). */
export function guessPrinters(printers: string[], defaultPrinter?: string | null): { label: string | null; a4: string | null } {
  const label = printers.find(looksLikeLabelPrinter) ?? null;
  const others = printers.filter((p) => !looksLikeLabelPrinter(p) && !/pdf|fax|onenote|xps|cloud|send to/i.test(p));
  // The A4 printer of the warehouse is the Canon (owner, 2026-12-28), whatever the computer's default is.
  const canons = others.filter((p) => /canon/i.test(p));
  const pool = canons.length ? canons : others;
  const a4 = defaultPrinter && pool.includes(defaultPrinter) ? defaultPrinter : pool[0] ?? null;
  return { label, a4 };
}

/** The A4 printer of this computer when nobody chose one (null: QZ closed, or no office printer here). */
export async function findA4Printer(): Promise<string | null> {
  const printers = await listQzPrinters();
  if (!printers.length) return null;
  let byDefault: string | null = null;
  try {
    byDefault = (await window.qz?.printers.getDefault?.()) || null;
  } catch {
    byDefault = null;
  }
  return guessPrinters(printers, byDefault).a4;
}

/** This computer prints labels silently on this printer (null: labels open a print window). */
export function setLabelPrinter(printerName: string | null): PrintStationConfig {
  const name = String(printerName || "").trim();
  const next = defaultPrintStationConfig({
    ...loadPrintStationConfig(),
    provider: "qz_tray",
    printerName: name,
    autoPrintEnabled: Boolean(name),
    autoPrintOnCertainMatch: Boolean(name),
    silentPrintValidated: Boolean(name),
    silentPrintValidatedAt: name ? new Date().toISOString() : null,
  });
  savePrintStationConfig(next);
  return next;
}

/**
 * The name this computer's QZ Tray gives the configured printer: exact name, else the one printer carrying the same
 * words (« Inateck PR40 » on the Mac, « Inateck PR40 Label Printer » on Windows). Null when none or several fit.
 */
export async function resolveQzPrinterName(printerName: string, printers?: string[]): Promise<string | null> {
  const name = String(printerName || "").trim();
  if (!name) return null;
  const pick = (list: string[]) => matchPrinterName(name, list).match;
  if (printers) return pick(printers);
  const kept = pick(await listQzPrinters());
  if (kept) return kept;
  // Not in the kept list: the printer may have been switched on since. Ask QZ once more.
  return pick(await listQzPrinters({ fresh: true })); // pragma: allowlist secret
}

export async function isConfiguredPrinterFound(
  printerName: string,
  printers?: string[]
): Promise<boolean> {
  return Boolean(await resolveQzPrinterName(printerName, printers));
}

/** Why a printer was not found: what this computer has, so the right one can be picked. */
async function printerNotFoundMessage(printerName: string): Promise<string> {
  const seen = await listQzPrinters();
  return matchPrinterName(printerName, seen).error ?? `Printer not found: ${printerName}`;
}

export type PrintStationProbeStatus = {
  activated: boolean;
  qzInstalled: boolean;
  qzConnected: boolean;
  qzSigningConfigured: boolean;
  printerConfigured: boolean;
  printerFound: boolean;
  silentPrintValidated: boolean;
  autoPrintOn: boolean;
  stationName: string;
  printerName: string;
  labelFormat: string;
  /** True iff we would silent-print right now. */
  readyForSilentPrint: boolean;
  reason:
    | "ready"
    | "off"
    | "qz_not_installed"
    | "qz_not_connected"
    | "no_printer"
    | "printer_not_found"
    | "silent_not_validated"
    | "auto_off";
};

/**
 * Probe station state.
 * Never connects while inactive (avoids Allow spam on page load).
 * Pass `connect: true` only after Activate / when already activated.
 */
export async function probePrintStationStatus(
  config?: PrintStationConfig,
  options?: { connect?: boolean }
): Promise<PrintStationProbeStatus> {
  const cfg = config ?? loadPrintStationConfig();
  const activated = isPrintStationActivated(cfg);
  const shouldConnect = Boolean(options?.connect) || activated;

  let qzInstalled = Boolean(typeof window !== "undefined" && window.qz?.websocket);
  if (shouldConnect && !qzInstalled) {
    try {
      qzInstalled = await ensureQzScriptLoaded();
    } catch {
      qzInstalled = false;
    }
  }

  let qzConnected = false;
  let printerFound = false;
  if (qzInstalled && typeof window !== "undefined" && window.qz?.websocket) {
    if (shouldConnect) {
      qzConnected = await ensureQzConnected();
      if (qzConnected && cfg.printerName) {
        printerFound = await isConfiguredPrinterFound(cfg.printerName);
      }
    } else {
      qzConnected = window.qz.websocket.isActive();
    }
  }

  const printerConfigured = Boolean(String(cfg.printerName || "").trim());
  const autoPrintOn = Boolean(cfg.autoPrintEnabled || cfg.autoPrintOnCertainMatch);

  let reason: PrintStationProbeStatus["reason"];
  if (!autoPrintOn) reason = "off";
  else if (!cfg.silentPrintValidated) reason = "silent_not_validated";
  else if (!qzInstalled) reason = "qz_not_installed";
  else if (shouldConnect && !qzConnected) reason = "qz_not_connected";
  else if (!printerConfigured) reason = "no_printer";
  else if (shouldConnect && qzConnected && !printerFound) reason = "printer_not_found";
  else reason = "ready";

  const format = cfg.continuousLabel
    ? `${cfg.labelWidthMm}mm continuous × ${cfg.labelHeightMm}mm cut`
    : `${cfg.labelWidthMm}×${cfg.labelHeightMm}mm`;

  return {
    activated,
    qzInstalled,
    qzConnected,
    qzSigningConfigured,
    printerConfigured,
    printerFound: shouldConnect ? printerFound : printerConfigured,
    silentPrintValidated: Boolean(cfg.silentPrintValidated),
    autoPrintOn,
    stationName: cfg.stationName || cfg.stationId,
    printerName: cfg.printerName,
    labelFormat: format,
    readyForSilentPrint: reason === "ready",
    reason,
  };
}

export type ActivatePrintStationResult = {
  ok: boolean;
  status: PrintStationProbeStatus;
  error?: string;
  printers?: string[];
};

/**
 * Operator clicked Activate: load QZ → sign → connect → pick printer → save on.
 * Keeps existing paper-size fields from localStorage (wizard).
 */
export async function activatePrintStation(options?: {
  printerName?: string;
}): Promise<ActivatePrintStationResult> {
  try {
    const loaded = await ensureQzScriptLoaded();
    if (!loaded || !window.qz?.websocket) {
      const status = await probePrintStationStatus(undefined, { connect: false });
      return {
        ok: false,
        status: { ...status, reason: "qz_not_installed" },
        error:
          "QZ Tray not found. Install and start the QZ Tray desktop app, then click Activate again.",
      };
    }

    const connected = await ensureQzConnected();
    if (!connected) {
      const status = await probePrintStationStatus(undefined, { connect: false });
      return {
        ok: false,
        status: { ...status, reason: "qz_not_connected", qzInstalled: true },
        error:
          "Could not connect to QZ Tray. Start the app and Accept / Allow this site when prompted.",
      };
    }

    const printers = await listQzPrinters();
    const preferred = String(options?.printerName || "").trim();

    if (!preferred && printers.length > 1) {
      const status = await probePrintStationStatus(undefined, { connect: true });
      return {
        ok: false,
        status: {
          ...status,
          qzInstalled: true,
          qzConnected: true,
          reason: "no_printer",
        },
        error: "Pick a printer",
        printers,
      };
    }

    const picked =
      (preferred && printers.includes(preferred) ? preferred : null) ||
      (preferred && printers.length === 0 ? preferred : null) ||
      printers.find((p) => /brother|ql|zebra|label/i.test(p)) ||
      printers[0] ||
      preferred ||
      "";

    if (!picked) {
      const status = await probePrintStationStatus(undefined, { connect: true });
      return {
        ok: false,
        status: { ...status, reason: "no_printer", qzInstalled: true, qzConnected: true },
        error: "No printers found in QZ Tray.",
        printers,
      };
    }

    const next = defaultPrintStationConfig({
      ...loadPrintStationConfig(),
      provider: "qz_tray",
      printerName: picked,
      autoPrintEnabled: true,
      autoPrintOnCertainMatch: true,
      silentPrintValidated: true,
      silentPrintValidatedAt: new Date().toISOString(),
    });
    savePrintStationConfig(next);
    const status = await probePrintStationStatus(next, { connect: true });
    return { ok: status.readyForSilentPrint, status, printers };
  } catch (err: any) {
    const status = await probePrintStationStatus(undefined, { connect: false });
    return {
      ok: false,
      status,
      error: err?.message || String(err),
    };
  }
}

/** Turn silent QZ off — browser print popup again. Does not kill QZ Tray app. */
export function deactivatePrintStation(): PrintStationConfig {
  const next = defaultPrintStationConfig({
    ...loadPrintStationConfig(),
    autoPrintEnabled: false,
    autoPrintOnCertainMatch: false,
    silentPrintValidated: false,
    silentPrintValidatedAt: null,
  });
  savePrintStationConfig(next);
  return next;
}

function buildQzConfigOptions(config: PrintStationConfig, copies: number) {
  return buildQzPixelConfigOptions(config, copies);
}

async function qzPrintPdf(
  config: PrintStationConfig,
  job: LabelPrintJob
): Promise<{ ok: boolean; error?: string }> {
  const ready = await ensureQzConnected();
  if (!ready || !window.qz) {
    return { ok: false, error: "QZ Tray unavailable" };
  }
  const printer = String(config.printerName || "").trim();
  if (!printer) return { ok: false, error: "No printer configured" };
  const resolved = await resolveQzPrinterName(printer);
  if (!resolved) return { ok: false, error: await printerNotFoundMessage(printer) }; // pragma: allowlist secret

  try {
    const qzConfig = window.qz.configs.create(
      resolved,
      buildQzConfigOptions(config, job.copies ?? 1)
    );
    const pdfOptions = buildQzPdfDataOptions(config);
    const data = [
      {
        type: "pixel",
        format: job.extension === "pdf" ? "pdf" : job.extension,
        flavor: "base64",
        data: job.base64,
        ...(pdfOptions ? { options: pdfOptions } : {}),
      },
    ];
    await window.qz.print(qzConfig, data);
    return { ok: true };
  } catch (err: any) {
    return { ok: false, error: err?.message || String(err) };
  }
}

/**
 * A whole document (A4 delivery note, packing slip) on a named printer, on the paper its driver holds.
 * No label sizing: the driver's own page (A4) is used. Never creates anything.
 */
export async function qzPrintPdfOnPrinter(printerName: string, base64: string): Promise<{ ok: boolean; error?: string }> {
  const printer = String(printerName || "").trim();
  if (!printer) return { ok: false, error: "no_printer" };
  const ready = await ensureQzConnected();
  if (!ready || !window.qz) return { ok: false, error: "qz_not_connected" };
  const resolved = await resolveQzPrinterName(printer);
  if (!resolved) return { ok: false, error: "printer_not_found" }; // pragma: allowlist secret
  try {
    const qzConfig = window.qz.configs.create(resolved, { copies: 1, colorType: "grayscale", scaleContent: true }); // pragma: allowlist secret
    await window.qz.print(qzConfig, [{ type: "pixel", format: "pdf", flavor: "base64", data: base64 }]);
    return { ok: true };
  } catch (err: any) {
    return { ok: false, error: err?.message || String(err) };
  }
}

/**
 * Attempt station auto-print for a certain match.
 * Uses per-station paper size. Never creates a label.
 */
export async function tryStationAutoPrint(params: {
  matchCertainty?: "certain" | "ambiguous" | "none";
  job: LabelPrintJob;
  config?: PrintStationConfig;
}): Promise<{ ok: boolean; skipped?: boolean; error?: string; reason?: string }> {
  const config = params.config ?? loadPrintStationConfig();
  const qzConnected = await ensureQzConnected();
  const printerFound = qzConnected
    ? await isConfiguredPrinterFound(config.printerName)
    : false;
  const decision = decideStationAutoPrint({
    config,
    matchCertainty: params.matchCertainty ?? "certain",
    qzConnected,
    printerFound,
  });
  if (!decision.shouldAutoPrint) {
    return { ok: false, skipped: true, reason: decision.reason };
  }

  if (config.provider !== "qz_tray") {
    return {
      ok: false,
      skipped: true,
      reason: `provider_${config.provider}_not_client_wired`,
    };
  }

  const printed = await qzPrintPdf(config, params.job);
  if (!printed.ok) {
    return { ok: false, error: printed.error, reason: "qz_error" };
  }
  return { ok: true, reason: "qz_tray" };
}

/**
 * Station test print — local PDF only. Never calls fulfill / Swiss Post / DELR.
 */
export async function printStationTestLabel(
  config?: PrintStationConfig
): Promise<{ ok: boolean; error?: string; event: PrintFlowEvent }> {
  const cfg = config ?? loadPrintStationConfig();
  const job: LabelPrintJob = {
    base64: STATION_TEST_LABEL_PDF_BASE64,
    extension: "pdf",
    jobName: `station-test-${cfg.stationId}`,
    copies: 1,
  };
  const printed = await qzPrintPdf(cfg, job);
  if (!printed.ok) {
    return { ok: false, error: printed.error, event: "TEST_PRINT_ONLY" };
  }
  return { ok: true, event: "TEST_PRINT_ONLY" };
}

export type PresentExistingLabelResult = {
  events: PrintFlowEvent[];
  usedSilent: boolean;
  usedBrowserFallback: boolean;
  printConfirmed: boolean;
  error?: string;
};

/**
 * After backend returns an existing label: silent print or browser fallback.
 * Never calls fulfill APIs.
 */
export async function presentExistingLabel(params: {
  label: ExistingLabelRef;
  config?: PrintStationConfig;
  cupsPrintedOk?: boolean;
  openBrowserPrint: (label: ExistingLabelRef) => boolean;
  onEvent?: (event: PrintFlowEvent, detail?: string) => void;
  /** When true, skip auto decision and treat as reprint of same bytes. */
  isReprint?: boolean;
}): Promise<PresentExistingLabelResult> {
  const config = params.config ?? loadPrintStationConfig();
  const events: PrintFlowEvent[] = [];
  const emit = (event: PrintFlowEvent, detail?: string) => {
    events.push(event);
    params.onEvent?.(event, detail);
  };

  if (!params.isReprint) {
    emit("LABEL_CREATED");
  }

  if (params.cupsPrintedOk) {
    return {
      events,
      usedSilent: false,
      usedBrowserFallback: false,
      printConfirmed: true,
    };
  }

  const qzConnected = await ensureQzConnected();
  const printerFound = qzConnected
    ? await isConfiguredPrinterFound(config.printerName)
    : false;

  const plan = params.isReprint
    ? planReprintExisting({
        label: params.label,
        config,
        qzConnected,
        printerFound,
      })
    : planAfterLabelCreated({
        label: params.label,
        config,
        qzConnected,
        printerFound,
        cupsPrintedOk: false,
      });

  if (plan.action === "silent" || (plan.action === "reprint_existing" && plan.preferSilent)) {
    const job: LabelPrintJob = {
      base64: params.label.base64,
      extension: params.label.extension === "png" ? "png" : "pdf",
      jobName: params.label.filename || params.label.awb || "label",
      copies: 1,
    };
    const printed = await qzPrintPdf(config, job);
    if (printed.ok) {
      emit(params.isReprint ? "REPRINT_EXISTING_LABEL" : "SILENT_PRINT_SUCCEEDED");
      return {
        events,
        usedSilent: true,
        usedBrowserFallback: false,
        printConfirmed: true,
      };
    }
    const failPlan = planAfterSilentFailure({
      label: params.label,
      error: printed.error || "qz_error",
    });
    emit(failPlan.event, failPlan.reason);
    const opened = params.openBrowserPrint(params.label);
    if (!opened) {
      return {
        events,
        usedSilent: false,
        usedBrowserFallback: false,
        printConfirmed: false,
        error: printed.error || "silent failed and browser popup blocked",
      };
    }
    return {
      events,
      usedSilent: false,
      usedBrowserFallback: true,
      printConfirmed: false,
      error: printed.error,
    };
  }

  if (params.isReprint) {
    emit("REPRINT_EXISTING_LABEL");
  } else if (plan.action === "browser_fallback") {
    emit(plan.event, plan.reason);
  }

  const opened = params.openBrowserPrint(params.label);
  if (!opened) {
    return {
      events,
      usedSilent: false,
      usedBrowserFallback: false,
      printConfirmed: false,
      error: "browser popup blocked",
    };
  }
  if (!params.isReprint && plan.action !== "browser_fallback") {
    emit("BROWSER_PRINT_OPENED");
  }
  return {
    events,
    usedSilent: false,
    usedBrowserFallback: true,
    printConfirmed: false,
  };
}

export { QZ_TRAY_DOWNLOAD_URL };

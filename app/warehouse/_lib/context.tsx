"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import type { SiteRow } from "@/lib/warehouse/locations";
import type { OperatorRow } from "@/lib/warehouse/operators";
import type { StaffRole } from "@/lib/warehouse/types";
import {
  MUTE_STORAGE_KEY,
  SITE_STORAGE_KEY,
  errorMessage,
  isWhError,
  loadOperator,
  loadStation,
  registerApiListeners,
  saveOperator,
  saveStation,
  whGet,
  whPost,
  type StoredOperator,
  type StoredStation,
} from "./api";
import { useLocalFlag } from "./hooks";
import { setDisplayTimeZone } from "./format";

export type WhFlags = {
  moduleEnabled: boolean;
  writesEnabled: boolean;
  reservationTtlMinutes: number;
  printClaimTimeoutSeconds: number;
  labelJournalEnforced: boolean;
  labelJournalDir: string | null;
  [key: string]: unknown;
};

export type WhConfig = {
  role: StaffRole;
  flags: WhFlags;
  sites: SiteRow[];
  operators: OperatorRow[];
  operatorId: string | null;
  station: { id: string; siteId: string; siteCode: string; code: string; name: string } | null;
  /** Kinds this station prints by itself (a route to an active printer): SHIPPING, DOCUMENT, PAIR… */
  stationPrintKinds?: string[];
  labelProfiles: Record<string, { widthMm: number; heightMm: number }>;
};

type Status = "loading" | "ready" | "disabled" | "error";

type WarehouseContextValue = {
  status: Status;
  error: unknown;
  config: WhConfig | null;
  role: StaffRole | null;
  isAdmin: boolean;
  sites: SiteRow[];
  site: SiteRow | null;
  siteId: string | null;
  setSiteId: (id: string) => void;
  operators: OperatorRow[];
  operator: StoredOperator | null;
  /** Opens the picker. Resolves true once someone is identified. */
  identifyOperator: () => Promise<boolean>;
  clearOperator: () => void;
  station: StoredStation | null;
  /** False when this browser holds a credential the server no longer accepts. */
  stationValid: boolean;
  setStation: (st: StoredStation | null) => void;
  /** Writes are stopped on the server: show the banner and disable write buttons. */
  readOnly: boolean;
  muted: boolean;
  setMuted: (v: boolean) => void;
  reloadConfig: () => Promise<void>;
};

const WarehouseContext = createContext<WarehouseContextValue | null>(null);

export function useWarehouse(): WarehouseContextValue {
  const ctx = useContext(WarehouseContext);
  if (!ctx) throw new Error("useWarehouse must be used inside the warehouse layout");
  return ctx;
}

export function WarehouseProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<Status>("loading");
  const [error, setError] = useState<unknown>(null);
  const [config, setConfig] = useState<WhConfig | null>(null);
  const [siteId, setSiteIdState] = useState<string | null>(null);
  const [operator, setOperatorState] = useState<StoredOperator | null>(null);
  const [station, setStationState] = useState<StoredStation | null>(null);
  const [stationValid, setStationValid] = useState(true);
  const [writesStopped, setWritesStopped] = useState(false);
  const [muted, setMuted] = useLocalFlag(MUTE_STORAGE_KEY, false);

  const reloadConfig = useCallback(async () => {
    try {
      const cfg = await whGet<WhConfig>("config", undefined, { silent: true });
      setConfig(cfg);
      setError(null);
      setStatus("ready");
      setWritesStopped(!cfg.flags.writesEnabled);

      const storedOp = loadOperator();
      // The server tells whether the token is still accepted (12 h, or operator deactivated).
      if (storedOp && cfg.operatorId !== storedOp.operatorId) {
        saveOperator(null);
        setOperatorState(null);
      } else setOperatorState(storedOp);

      const storedSt = loadStation();
      setStationState(storedSt);
      setStationValid(!storedSt || cfg.station?.id === storedSt.stationId);

      setSiteIdState((current) => {
        const known = (id: string | null) => (id && cfg.sites.some((s) => s.id === id) ? id : null);
        let stored: string | null = null;
        try {
          stored = window.localStorage.getItem(SITE_STORAGE_KEY);
        } catch {
          stored = null;
        }
        return known(current) ?? known(stored) ?? known(cfg.station?.siteId ?? null) ?? cfg.sites.find((s) => !s.isTest)?.id ?? cfg.sites[0]?.id ?? null;
      });
    } catch (err) {
      if (isWhError(err) && err.code === "MODULE_DISABLED") {
        setStatus("disabled");
        return;
      }
      setError(err);
      setStatus((prev) => (prev === "ready" ? "ready" : "error"));
    }
  }, []);

  useEffect(() => {
    void reloadConfig();
  }, [reloadConfig]);

  const identifyOperator = useCallback(() => {
    const next = window.location.pathname + window.location.search;
    window.location.assign(`/warehouse/login?next=${encodeURIComponent(next)}`);
    return new Promise<boolean>(() => {});
  }, []);

  useEffect(() => {
    return registerApiListeners({
      requestOperator: identifyOperator,
      onWritesDisabled: () => setWritesStopped(true),
      onModuleDisabled: () => setStatus("disabled"),
    });
  }, [identifyOperator]);

  const setSiteId = useCallback((id: string) => {
    setSiteIdState(id);
    try {
      window.localStorage.setItem(SITE_STORAGE_KEY, id);
    } catch {
      /* ignore */
    }
  }, []);

  const clearOperator = useCallback(() => {
    saveOperator(null);
    setOperatorState(null);
  }, []);

  const setStation = useCallback((st: StoredStation | null) => {
    saveStation(st);
    setStationState(st);
    setStationValid(true);
  }, []);

  const value = useMemo<WarehouseContextValue>(() => {
    const sites = config?.sites ?? [];
    // Before the children render: every date on screen is shown in the active site's time zone.
    setDisplayTimeZone(sites.find((s) => s.id === siteId)?.timezone);
    return {
      status,
      error,
      config,
      role: config?.role ?? null,
      // Logistics configures the warehouse too (racks, desks, printers, people): one staff level, no "admin only".
      isAdmin: config?.role === "admin" || config?.role === "logistics",
      sites,
      site: sites.find((s) => s.id === siteId) ?? null,
      siteId,
      setSiteId,
      operators: config?.operators ?? [],
      operator,
      identifyOperator,
      clearOperator,
      station,
      stationValid,
      setStation,
      readOnly: writesStopped,
      muted,
      setMuted,
      reloadConfig,
    };
  }, [status, error, config, siteId, setSiteId, operator, identifyOperator, clearOperator, station, stationValid, setStation, writesStopped, muted, setMuted, reloadConfig]);

  return (
    <WarehouseContext.Provider value={value}>{children}</WarehouseContext.Provider>
  );
}

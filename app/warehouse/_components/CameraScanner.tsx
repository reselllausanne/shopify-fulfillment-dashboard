"use client";

import { useEffect, useRef, useState } from "react";
import type { DecodeHintType } from "@zxing/library";
import { Btn } from "./ui";

/**
 * The phone's camera as a barcode reader (EAN-13, EAN-8, UPC-A: the codes on shoe boxes), with @zxing/library.
 * The back camera opens on mount and closes on unmount; the first code read is handed over once. Needs https
 * (or localhost) and the person's permission; when either is missing, says so — the code can always be typed.
 */
export function CameraScanner({ onCode, onClose }: { onCode: (code: string) => void; onClose: () => void }) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const onCodeRef = useRef(onCode);
  onCodeRef.current = onCode;
  const [status, setStatus] = useState<"starting" | "live" | "error">("starting");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    let done = false;
    let stream: MediaStream | null = null;
    let reader: { reset: () => void } | null = null;
    const stop = () => {
      try {
        reader?.reset();
      } catch {
        /* already stopped */
      }
      stream?.getTracks().forEach((t) => t.stop());
    };

    (async () => {
      if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
        setStatus("error");
        setError("Caméra indisponible ici : la page doit être ouverte en https, sur un navigateur récent. Taper le code à la place.");
        return;
      }
      try {
        const zxing = await import("@zxing/library");
        const hints = new Map<DecodeHintType, unknown>([
          [zxing.DecodeHintType.POSSIBLE_FORMATS, [zxing.BarcodeFormat.EAN_13, zxing.BarcodeFormat.EAN_8, zxing.BarcodeFormat.UPC_A]],
          [zxing.DecodeHintType.TRY_HARDER, true],
        ]);
        stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: "environment" }, width: { ideal: 1280 }, height: { ideal: 720 } } });
        if (cancelled || !videoRef.current) {
          stop();
          return;
        }
        const r = new zxing.BrowserMultiFormatReader(hints, 250);
        reader = r;
        await r.decodeFromStream(stream, videoRef.current, (result) => {
          if (!result || done || cancelled) return;
          const text = result.getText().trim();
          if (!text) return;
          done = true;
          onCodeRef.current(text);
        });
        if (cancelled) stop();
        else setStatus("live");
      } catch (err) {
        stop();
        if (cancelled) return;
        const name = (err as { name?: string } | null)?.name ?? "";
        setStatus("error");
        setError(
          name === "NotAllowedError" || name === "SecurityError"
            ? "Accès à la caméra refusé : l'autoriser dans les réglages du navigateur, ou taper le code."
            : name === "NotFoundError" || name === "OverconstrainedError"
              ? "Aucune caméra trouvée sur cet appareil. Taper le code."
              : name === "NotReadableError"
                ? "La caméra est utilisée par une autre application. La fermer, puis réessayer."
                : "La caméra n'a pas pu démarrer. Taper le code."
        );
      }
    })();

    return () => {
      cancelled = true;
      stop();
    };
  }, []);

  return (
    <div className="space-y-2">
      <div className="relative overflow-hidden rounded-lg bg-black">
        <video ref={videoRef} className="aspect-[4/3] w-full object-cover" muted playsInline autoPlay aria-label="Caméra" />
        {status === "live" ? (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center" aria-hidden>
            <div className="relative h-1/3 w-4/5 rounded-md border-2 border-white/80">
              <div className="absolute left-2 right-2 top-1/2 h-0.5 -translate-y-1/2 bg-red-500/80" />
            </div>
          </div>
        ) : null}
        {status === "starting" ? <div className="absolute inset-0 flex items-center justify-center text-sm text-white/80">Ouverture de la caméra…</div> : null}
      </div>
      {error ? (
        <p role="alert" className="text-sm text-red-700 dark:text-red-300">
          {error}
        </p>
      ) : (
        <p className="text-xs text-slate-500 dark:text-slate-400">Viser le code-barres de la boîte, bien à plat, à 15 cm environ.</p>
      )}
      <Btn className="w-full" onClick={onClose}>
        Fermer la caméra
      </Btn>
    </div>
  );
}

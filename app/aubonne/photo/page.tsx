"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { PhotoItem, PhotoSize } from "@/lib/aubonne/photoVerdict";
import type { ScanEntry } from "@/lib/aubonne/scanLog";

/** `items` null: being read. `blob` kept while the server has not received it. */
type Shot = { id: string; serverId?: string; thumb: string; items: PhotoItem[] | null; error: string | null; blob?: Blob };

/** Small print on the tags needs pixels: keep the photo this wide. */
const UPLOAD_WIDTH = 2000;

const BOX: Record<PhotoItem["code"], string> = {
  ACHETER: "bg-emerald-600 text-white",
  POTENTIEL: "bg-amber-400 text-black",
  PRIX: "bg-sky-700 text-white",
  NON: "bg-zinc-800 text-zinc-400",
  INCONNU: "bg-zinc-800 text-amber-300",
};

const sizes = (list: PhotoSize[]) => list.map((s) => s.sizeEu ?? "?").join(" · ");

function toJpeg(source: HTMLVideoElement | ImageBitmap, width: number, height: number): Promise<Blob> {
  const scale = Math.min(1, UPLOAD_WIDTH / Math.max(width, height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  canvas.getContext("2d")!.drawImage(source, 0, 0, canvas.width, canvas.height);
  return new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("Photo illisible"))), "image/jpeg", 0.8));
}

export default function AubonnePhotoPage() {
  const [shots, setShots] = useState<Shot[]>([]);
  const [cameraError, setCameraError] = useState("");
  const [onlyBuy, setOnlyBuy] = useState(false);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const sending = useRef(new Set<string>());

  useEffect(() => {
    let stream: MediaStream | null = null;
    let stopped = false;
    navigator.mediaDevices
      ?.getUserMedia({ video: { facingMode: "environment", width: { ideal: 3840 }, height: { ideal: 2160 } } })
      .then(async (s) => {
        stream = s;
        if (stopped || !videoRef.current) return s.getTracks().forEach((t) => t.stop());
        videoRef.current.srcObject = s;
        await videoRef.current.play();
      })
      .catch(() => setCameraError("Caméra indisponible : utilise « Choisir des photos »."));
    fetch("/api/aubonne/scan?warm=1", { cache: "no-store" }).catch(() => {});
    return () => {
      stopped = true;
      stream?.getTracks().forEach((t) => t.stop());
    };
  }, []);

  // What was already scanned stays on the server: show it again after a reload, and pick up later lookups.
  const reload = useCallback(() => {
    fetch("/api/aubonne/photo", { cache: "no-store" })
      .then((r) => r.json())
      .then((data) => {
        if (!data.ok) return;
        const kept = new Map<string, Shot>(
          (data.entries as ScanEntry[]).map((e) => [e.id, { id: e.id, thumb: `/api/aubonne/photo?photo=${e.id}`, items: e.items, error: e.error }])
        );
        setShots((prev) => {
          const updated = prev.map((p) => kept.get(p.serverId ?? p.id) ?? p);
          const shownIds = new Set(updated.map((p) => p.serverId ?? p.id));
          return [...updated, ...[...kept.values()].filter((k) => !shownIds.has(k.id))];
        });
      })
      .catch(() => {});
  }, []);

  useEffect(() => reload(), [reload]);

  const pending = shots.some((s) => s.items?.some((i) => (i as { pending?: boolean }).pending));
  useEffect(() => {
    if (!pending) return;
    const timer = window.setInterval(reload, 6_000);
    return () => window.clearInterval(timer);
  }, [pending, reload]);

  const upload = useCallback(async (id: string, blob: Blob) => {
    if (sending.current.has(id)) return;
    sending.current.add(id);
    const patch = (p: Partial<Shot>) => setShots((prev) => prev.map((s) => (s.id === id ? { ...s, ...p } : s)));
    patch({ items: null, error: null });
    try {
      const body = new FormData();
      body.append("photo", blob, "photo.jpg");
      const res = await fetch("/api/aubonne/photo", { method: "POST", body, signal: AbortSignal.timeout(60_000) });
      const data = await res.json();
      if (!data.ok) throw new Error(data.error);
      const entry = data.entry as ScanEntry;
      patch({ items: entry.items, error: entry.error, blob: undefined, serverId: entry.id });
      if (entry.items.some((i) => i.code === "ACHETER")) navigator.vibrate?.([80, 60, 80]);
    } catch {
      patch({ items: [], error: "Pas envoyée : nouvel essai tout seul, garde la page ouverte." });
    } finally {
      sending.current.delete(id);
    }
  }, []);

  const send = useCallback(
    (blob: Blob) => {
      const id = `local-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      setShots((prev) => [{ id, thumb: URL.createObjectURL(blob), items: null, error: null, blob }, ...prev]);
      void upload(id, blob);
    },
    [upload]
  );

  // Photos the network refused are sent again every 15 s.
  useEffect(() => {
    const timer = window.setInterval(() => {
      for (const s of shots) if (s.blob && s.error) void upload(s.id, s.blob);
    }, 15_000);
    return () => window.clearInterval(timer);
  }, [shots, upload]);

  const unsent = shots.filter((s) => s.blob).length;

  const shoot = async () => {
    const v = videoRef.current;
    if (!v?.videoWidth) return;
    navigator.vibrate?.(30);
    send(await toJpeg(v, v.videoWidth, v.videoHeight));
  };

  const pick = async (files: FileList | null) => {
    for (const file of Array.from(files ?? [])) {
      const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
      send(await toJpeg(bitmap, bitmap.width, bitmap.height));
    }
  };

  const shown = onlyBuy ? shots.filter((s) => !s.items || s.items.some((i) => i.code !== "NON")) : shots;

  return (
    <main className="min-h-screen bg-zinc-950 text-zinc-100 px-3 py-3">
      <div className="max-w-xl mx-auto space-y-3">
        <header className="flex items-center justify-between text-sm">
          <a href="/aubonne/scanner" className="text-zinc-400">← Code-barres</a>
          <label className="flex items-center gap-2 text-zinc-400">
            <input type="checkbox" checked={onlyBuy} onChange={(e) => setOnlyBuy(e.target.checked)} />
            Seulement à acheter
          </label>
        </header>

        <button type="button" onClick={shoot} className="sticky top-0 z-10 block w-full overflow-hidden rounded-lg border border-zinc-700 bg-black">
          <video ref={videoRef} className="h-[34vh] w-full object-cover" muted playsInline />
          <span className="block bg-emerald-600 py-4 text-lg font-bold">PHOTO</span>
        </button>
        {cameraError ? <p className="text-sm text-amber-300">{cameraError}</p> : null}
        <label className="block rounded-lg bg-zinc-800 py-2 text-center text-sm">
          Choisir des photos
          <input type="file" accept="image/*" multiple className="hidden" onChange={(e) => void pick(e.target.files)} />
        </label>

        <div className="flex justify-between text-sm text-zinc-400">
          <span>{unsent ? `${unsent} pas encore envoyée(s)` : "Tout est gardé sur le serveur"}</span>
          <a href="/api/aubonne/photo?csv=1" className="underline">Télécharger la liste</a>
        </div>

        {shown.map((shot) => (
          <section key={shot.id} className="space-y-1">
            {shot.items === null ? (
              <div className="flex items-center gap-2 rounded-lg bg-zinc-900 p-2 text-sm text-zinc-400">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={shot.thumb} alt="" className="h-10 w-14 rounded object-cover" />
                Lecture…
              </div>
            ) : shot.error || !shot.items.length ? (
              <div className="flex items-center gap-2 rounded-lg bg-zinc-900 p-2 text-sm text-amber-300">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={shot.thumb} alt="" className="h-10 w-14 rounded object-cover" />
                {shot.error ?? "Aucune étiquette lue : approche-toi."}
              </div>
            ) : (
              shot.items.map((i) => (
                <a key={i.styleColor} href={`/aubonne/scanner?code=${i.styleColor}`} target="_blank" rel="noreferrer" className={`block rounded-lg p-3 ${BOX[i.code]}`}>
                  <div className="flex items-baseline justify-between gap-2">
                    <span className="text-xl font-bold">{i.code === "PRIX" ? `≤ ${i.maxBuyChf} CHF` : i.code === "POTENTIEL" ? "PEUT-ÊTRE" : i.code === "INCONNU" ? "PAS DE DONNÉES" : i.code}</span>
                    <span className="text-lg">{i.priceChf != null ? `${i.priceChf} CHF` : "prix non lu"}</span>
                  </div>
                  <div className="text-xs opacity-80">{i.styleColor} · {i.name}</div>
                  {i.buy.length ? (
                    <div className="mt-1 text-base font-semibold">
                      EU {sizes(i.buy)}
                      {i.priceChf != null ? ` · jusqu'à +${Math.round(Math.max(...i.buy.map((s) => s.profitChf ?? 0)))} CHF` : ""}
                    </div>
                  ) : null}
                  {i.maybe.length ? <div className="text-sm">Peut-être EU {sizes(i.maybe)}</div> : null}
                  {i.inStore?.length ? <div className="text-xs">En rayon : EU {sizes(i.inStore)}</div> : null}
                  {i.note ? <div className="text-xs">{i.note}</div> : null}
                  {!i.shelfKnown && (i.buy.length || i.maybe.length) ? <div className="text-xs">Tailles en rayon à vérifier.</div> : null}
                </a>
              ))
            )}
          </section>
        ))}
      </div>
    </main>
  );
}

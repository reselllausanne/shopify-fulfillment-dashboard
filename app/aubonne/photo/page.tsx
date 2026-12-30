"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { seeFrame, startState } from "@/lib/aubonne/liveFrame";
import type { PhotoItem, PhotoSize } from "@/lib/aubonne/photoVerdict";
import type { ScanEntry } from "@/lib/aubonne/scanLog";

/** `items` null: being read. `blob` kept while the server has not received it. */
type Shot = { id: string; serverId?: string; thumb: string; items: PhotoItem[] | null; error: string | null; blob?: Blob };

/** Small print on the tags needs pixels: keep the photo this wide. */
const UPLOAD_WIDTH = 2000;
/** How often the camera picture is looked at. */
const LOOK_MS = 150;

/** The part of the camera picture shown in the viewfinder (object-cover). */
function visible(v: HTMLVideoElement) {
  const scale = Math.max(v.clientWidth / v.videoWidth, v.clientHeight / v.videoHeight);
  const width = v.clientWidth / scale;
  const height = v.clientHeight / scale;
  return { x: (v.videoWidth - width) / 2, y: (v.videoHeight - height) / 2, width, height };
}

let audio: AudioContext | null = null;
/** iPhones play no sound, and do not vibrate, before a first touch. */
const unlockSound = () => {
  audio ??= new AudioContext();
  void audio.resume();
};
/** High and short: taken or read. Low and long: not read, aim again. */
function beep(ok: boolean) {
  navigator.vibrate?.(ok ? 60 : [80, 60, 80]);
  if (!audio) return;
  const tone = audio.createOscillator();
  tone.frequency.value = ok ? 1400 : 300;
  tone.connect(audio.destination);
  tone.start();
  tone.stop(audio.currentTime + (ok ? 0.08 : 0.35));
}

const sizes = (list: PhotoSize[]) => list.map((s) => s.sizeEu ?? "?").join(" ");

function toJpeg(source: HTMLVideoElement | ImageBitmap, from: { x: number; y: number; width: number; height: number }): Promise<Blob> {
  const scale = Math.min(1, UPLOAD_WIDTH / Math.max(from.width, from.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(from.width * scale);
  canvas.height = Math.round(from.height * scale);
  canvas.getContext("2d")!.drawImage(source, from.x, from.y, from.width, from.height, 0, 0, canvas.width, canvas.height);
  return new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("Photo illisible"))), "image/jpeg", 0.85));
}

export default function AubonnePhotoPage() {
  const [shots, setShots] = useState<Shot[]>([]);
  const [cameraError, setCameraError] = useState("");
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
      if (!entry.items.length) beep(false);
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

  const shoot = useCallback(async () => {
    const v = videoRef.current;
    if (!v?.videoWidth) return;
    beep(true);
    send(await toJpeg(v, visible(v)));
  }, [send]);

  // No button to press: the shot is taken as soon as a tag is held still in the frame.
  useEffect(() => {
    const small = document.createElement("canvas");
    small.width = 140;
    small.height = 100;
    const ctx = small.getContext("2d", { willReadFrequently: true })!;
    let state = startState();
    const timer = window.setInterval(() => {
      const v = videoRef.current;
      if (!v?.videoWidth || document.hidden) return;
      const from = visible(v);
      ctx.drawImage(v, from.x, from.y, from.width, from.height, 0, 0, small.width, small.height);
      const next = seeFrame(state, ctx.getImageData(0, 0, small.width, small.height).data);
      state = next.state;
      if (next.shoot) void shoot();
    }, LOOK_MS);
    return () => window.clearInterval(timer);
  }, [shoot]);

  const pick = async (files: FileList | null) => {
    for (const file of Array.from(files ?? [])) {
      const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
      send(await toJpeg(bitmap, { x: 0, y: 0, width: bitmap.width, height: bitmap.height }));
    }
  };

  const styles = new Set(shots.flatMap((s) => s.items?.map((i) => i.styleColor) ?? []));

  return (
    <main onPointerDown={unlockSound} className="min-h-screen bg-zinc-950 text-zinc-100 px-3 py-2">
      <div className="max-w-xl mx-auto space-y-2">
        {/* The frame has the shape of a tag; touching it forces a shot. */}
        <button type="button" onClick={shoot} className="sticky top-0 z-10 block w-full overflow-hidden rounded-lg border-4 border-emerald-600 bg-black">
          <video ref={videoRef} className="aspect-[7/5] w-full object-cover" muted playsInline />
        </button>
        {cameraError ? <p className="text-sm text-amber-300">{cameraError}</p> : null}

        <div className="flex items-center justify-between text-sm text-zinc-400">
          <span>
            {styles.size} modèles{unsent ? ` · ${unsent} à envoyer` : ""}
          </span>
          <span className="flex gap-4">
            <label className="underline">
              Depuis l&apos;album
              <input type="file" accept="image/*" multiple className="hidden" onChange={(e) => void pick(e.target.files)} />
            </label>
            <a href="/api/aubonne/photo?csv=1" className="underline">Liste</a>
            <a href="/api/aubonne/photo?sim=1" className="underline">Simulation</a>
          </span>
        </div>

        <ul className="divide-y divide-zinc-800">
          {shots.map((shot) =>
            shot.items?.length ? (
              shot.items.map((i) => (
                <li key={`${shot.id}-${i.styleColor}`} className="py-2">
                  <div className="flex justify-between gap-2 font-semibold">
                    <span>{i.styleColor}</span>
                    <span>{i.priceChf != null ? `${i.priceChf} CHF` : "prix ?"}</span>
                  </div>
                  <div className="truncate text-xs text-zinc-400">{i.name}</div>
                  <div className="text-xs text-zinc-300">{i.inStore?.length ? `EU ${sizes(i.inStore)}` : i.note}</div>
                </li>
              ))
            ) : (
              <li key={shot.id} className="flex items-center gap-2 py-2 text-sm text-amber-300">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={shot.thumb} alt="" loading="lazy" className="h-10 w-10 rounded object-cover" />
                {shot.items === null ? "Lecture…" : (shot.error ?? "Pas lue : refais-la.")}
              </li>
            )
          )}
        </ul>
      </div>
    </main>
  );
}

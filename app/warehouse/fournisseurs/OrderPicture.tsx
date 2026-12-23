"use client";

import { useEffect, useState } from "react";
import { Btn, ErrorNote, Loading, Modal, Notice } from "../_components/ui";

/**
 * The order as pictures with the photos (Théo 23.12: the supplier wants to see the models), drawn by the server,
 * ready for WhatsApp: share them from the phone, copy one to paste in WhatsApp Web, or download them. The pictures
 * are fetched as soon as the window opens, so « Partager » runs right on the tap (phones refuse a share that waits
 * for the network).
 */

type Picture = { file: File; url: string };

async function loadPicture(orderId: string, reference: string, page: number, pages: number): Promise<Picture> {
  const res = await fetch(`/api/supplier-orders/${orderId}/picture?page=${page}`, { cache: "no-store" });
  if (!res.ok) {
    const json = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new Error(json?.error || `Image non générée (${res.status}).`);
  }
  const blob = await res.blob();
  const name = `${reference}${pages > 1 ? `-${page}` : ""}.png`.replace(/[^\w.-]+/g, "_");
  const file = new File([blob], name, { type: "image/png" });
  return { file, url: URL.createObjectURL(file) };
}

export function OrderPictureModal({ open, onClose, orderId, reference, pages }: { open: boolean; onClose: () => void; orderId: string; reference: string; pages: number }) {
  const [pictures, setPictures] = useState<Picture[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [note, setNote] = useState<{ tone: "green" | "amber"; text: string } | null>(null);
  const [round, setRound] = useState(0);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    let made: Picture[] = [];
    setLoading(true);
    setError(null);
    setNote(null);
    setPictures([]);
    Promise.all(Array.from({ length: pages }, (_, i) => loadPicture(orderId, reference, i + 1, pages)))
      .then((list) => {
        made = list;
        if (cancelled) list.forEach((p) => URL.revokeObjectURL(p.url));
        else setPictures(list);
      })
      .catch((err) => {
        if (!cancelled) setError(err);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
      made.forEach((p) => URL.revokeObjectURL(p.url));
    };
  }, [open, orderId, reference, pages, round]);

  const files = pictures.map((p) => p.file);
  const canShare = typeof navigator !== "undefined" && typeof navigator.canShare === "function" && files.length > 0 && navigator.canShare({ files });
  const canCopy = typeof window !== "undefined" && typeof window.ClipboardItem === "function" && Boolean(navigator.clipboard?.write);

  const share = async () => {
    try {
      await navigator.share({ files, title: `Order ${reference}` });
    } catch (err) {
      if ((err as Error)?.name !== "AbortError") setNote({ tone: "amber", text: "Partage impossible ici : télécharger l'image puis l'envoyer dans WhatsApp." });
    }
  };
  const copy = async (p: Picture) => {
    try {
      await navigator.clipboard.write([new window.ClipboardItem({ "image/png": p.file })]);
      setNote({ tone: "green", text: "Image copiée : la coller dans la conversation WhatsApp (WhatsApp Web ou ordinateur)." });
    } catch {
      setNote({ tone: "amber", text: "Copie impossible dans ce navigateur : télécharger l'image." });
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      wide
      title="Image de la commande pour WhatsApp"
      footer={
        <>
          <Btn onClick={onClose}>Fermer</Btn>
          {canShare ? (
            <Btn variant="primary" onClick={() => void share()}>
              {pictures.length > 1 ? `Partager les ${pictures.length} images` : "Partager l'image"}
            </Btn>
          ) : null}
        </>
      }
    >
      <div className="space-y-3">
        <p className="text-sm text-slate-600 dark:text-slate-300">
          Les modèles avec leur photo, dans le même ordre et avec les mêmes numéros que le message. Sur le téléphone : « Partager » puis WhatsApp. Sur l&apos;ordinateur : copier
          l&apos;image et la coller dans WhatsApp, ou la télécharger. L&apos;application n&apos;envoie rien.
        </p>
        {note ? <Notice tone={note.tone}>{note.text}</Notice> : null}
        {loading ? <Loading label="Préparation de l'image avec les photos…" /> : null}
        <ErrorNote error={error} onRetry={() => setRound((n) => n + 1)} />
        <div className="grid gap-4 sm:grid-cols-2">
          {pictures.map((p, i) => (
            <figure key={p.url} className="space-y-2">
              {/* eslint-disable-next-line @next/next/no-img-element -- a blob made here, not an optimisable asset */}
              <img src={p.url} alt={`Commande ${reference}${pictures.length > 1 ? `, image ${i + 1}` : ""}`} className="w-full rounded-lg border border-slate-200 dark:border-slate-700" />
              <figcaption className="flex flex-wrap gap-2">
                {canCopy ? (
                  <Btn size="sm" onClick={() => void copy(p)}>
                    Copier l&apos;image
                  </Btn>
                ) : null}
                <a
                  href={p.url}
                  download={p.file.name}
                  className="inline-flex min-h-[36px] items-center rounded-lg border border-slate-300 bg-white px-3 text-xs font-medium text-slate-800 hover:bg-slate-50 dark:border-slate-600 dark:bg-slate-900 dark:text-slate-100 dark:hover:bg-slate-800"
                >
                  Télécharger{pictures.length > 1 ? ` (${i + 1}/${pictures.length})` : ""}
                </a>
              </figcaption>
            </figure>
          ))}
        </div>
      </div>
    </Modal>
  );
}

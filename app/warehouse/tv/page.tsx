"use client";

import { useEffect, useState } from "react";
import type { TvBoard, TvCount, TvLine } from "@/lib/warehouse/tvBoard";
import type { TvAnswer } from "@/lib/warehouseTv/source";
import { isWhError, whGet } from "../_lib/api";
import { useLoad } from "../_lib/hooks";

/**
 * Wall screen of the warehouse: nothing to click, read from the other end of the room.
 * It covers the warehouse menu (fixed, full screen) and asks the server again every 30 seconds.
 */

const REFRESH_MS = 30_000;
type TvBoardDeparture = NonNullable<TvBoard["departure"]>;
/** The order book is normally read every two minutes: older than this, the screen says so. */
const STALE_AFTER_MS = 10 * 60_000;
const TZ = "Europe/Zurich";

const nf = new Intl.NumberFormat("fr-CH");
const num = (n: number) => nf.format(n).replace(/[\u202f\u00a0\u2019]/g, "'");
const hhmm = (ms: number) => new Date(ms).toLocaleTimeString("fr-CH", { hour: "2-digit", minute: "2-digit", timeZone: TZ });

function Split({ count }: { count: TvCount | undefined }) {
  // The two main doors keep their place even at zero; any other channel shows only when it has something.
  const parts = (count?.split ?? []).filter((g, i) => i < 2 || g.count > 0);
  return (
    <div className="wtv-split flex flex-wrap gap-x-[1.2vw] text-white/55">
      {parts.map((g) => (
        <span key={g.code} className="whitespace-nowrap">
          {g.label} <span className="font-semibold tabular-nums text-white/85">{num(g.count)}</span>
        </span>
      ))}
    </div>
  );
}

function Tile({ label, unit, count, tone = "plain", children }: { label: string; unit?: string; count: TvCount | undefined; tone?: "plain" | "alert"; children?: React.ReactNode }) {
  const alert = tone === "alert" && (count?.total ?? 0) > 0;
  return (
    <div className={`wtv-tile flex min-w-0 flex-col justify-between rounded-[1.6vh] border ${alert ? "border-[#dc3c3d] bg-[#dc3c3d]/[0.14]" : "border-white/10 bg-white/[0.04]"}`}>
      <div className={`wtv-label flex items-center gap-[0.5vw] font-semibold ${alert ? "text-[#ff9c9c]" : "text-white/65"}`}>
        {alert ? <AlertIcon /> : null}
        <span className={unit ? "shrink-0" : "truncate"}>{label}</span>
        {unit ? <span className="wtv-label-unit ml-auto truncate font-normal text-white/45">{unit}</span> : null}
      </div>
      <div className={`wtv-figure font-black tabular-nums ${alert ? "text-[#ff9c9c]" : "text-white"}`}>{count ? num(count.total) : "–"}</div>
      {children ?? <Split count={count} />}
    </div>
  );
}

/** Parcels still to put in the Post bag before the daily deadline; red once the deadline is near with parcels left. */
function DepartureTile({ d }: { d: TvBoardDeparture | undefined }) {
  const left = d?.toHandOver ?? 0;
  const urgent = Boolean(d) && left > 0 && d!.minutesLeft <= 60;
  const late = Boolean(d) && left > 0 && d!.minutesLeft < 0;
  const alert = urgent || late;
  const when = !d ? "" : d.minutesLeft >= 60 ? `${Math.floor(d.minutesLeft / 60)} h ${String(d.minutesLeft % 60).padStart(2, "0")}` : d.minutesLeft >= 0 ? `${d.minutesLeft} min` : "dépassé";
  return (
    <div className={`wtv-tile flex min-w-0 flex-col justify-between rounded-[1.6vh] border ${alert ? "border-[#dc3c3d] bg-[#dc3c3d]/[0.14]" : "border-white/10 bg-white/[0.04]"}`}>
      <div className={`wtv-label flex items-center gap-[0.5vw] font-semibold ${alert ? "text-[#ff9c9c]" : "text-white/65"}`}>
        {alert ? <AlertIcon /> : null}
        <span className="truncate">À remettre à la Poste</span>
        <span className="wtv-label-unit ml-auto truncate font-normal text-white/45">avant {d?.deadline ?? "16:00"}</span>
      </div>
      <div className={`wtv-figure font-black tabular-nums ${alert ? "text-[#ff9c9c]" : "text-white"}`}>{d ? num(left) : "–"}</div>
      <div className="wtv-split flex flex-wrap gap-x-[1.2vw] text-white/55">
        <span className="whitespace-nowrap">
          Remis <span className="font-semibold tabular-nums text-white/85">{d ? num(d.handedOver) : "–"}</span>
        </span>
        {d ? <span className="whitespace-nowrap">{late ? "Heure dépassée" : `Reste ${when}`}</span> : null}
      </div>
    </div>
  );
}

function AlertIcon() {
  return (
    <svg viewBox="0 0 24 24" className="wtv-icon shrink-0" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M12 9v4m0 4h.01M10.3 3.9 2.6 17.5A2 2 0 0 0 4.3 20.5h15.4a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z" />
    </svg>
  );
}

function Photo({ src }: { src: string | null }) {
  const [broken, setBroken] = useState(false);
  useEffect(() => setBroken(false), [src]);
  return (
    <span className="wtv-photo flex shrink-0 items-center justify-center overflow-hidden rounded-[0.8vh] bg-white">
      {src && !broken ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={src} alt="" className="h-full w-full object-contain" onError={() => setBroken(true)} />
      ) : (
        <svg viewBox="0 0 24 24" className="h-1/2 w-1/2 text-slate-300" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden>
          <path strokeLinecap="round" strokeLinejoin="round" d="M3 16.5c2.5 0 4-1 5.5-3l2 1.5c1.5 1 3 1.5 5 1.5h3.5a2 2 0 0 1 2 2V19H3v-2.5Z" />
        </svg>
      )}
    </span>
  );
}

function Line({ line }: { line: TvLine }) {
  const work = line.stage === "PICK" || line.stage === "PACK";
  return (
    <li className={`wtv-line grid min-h-0 flex-1 items-center overflow-hidden rounded-[1vh] border-l-[0.45vw] ${line.late ? "border-[#dc3c3d] bg-[#dc3c3d]/[0.13]" : "border-transparent bg-white/[0.04]"}`}>
      <Photo src={line.imageUrl} />
      <span className="wtv-channel truncate text-white/60">{line.channelLabel}</span>
      <span className="truncate font-bold tabular-nums">{line.orderRef}</span>
      <span className="flex min-w-0 items-center gap-[0.6vw]">
        {line.express ? <span className="wtv-tag shrink-0 rounded-[0.5vh] bg-white font-bold uppercase text-black">Express</span> : null}
        <span className="truncate text-white/85">{line.productName}</span>
      </span>
      <span className="truncate font-bold tabular-nums">
        {line.sizeLabel ?? ""}
        {line.quantity > 1 ? <span className="text-white/55"> ×{line.quantity}</span> : null}
      </span>
      <span className={`flex items-center justify-end gap-[0.4vw] whitespace-nowrap font-bold tabular-nums ${line.late ? "text-[#ff9c9c]" : "text-white/85"}`}>
        {line.late ? <AlertIcon /> : null}
        {line.age}
      </span>
      <span className={`truncate text-right font-semibold ${work ? "text-white" : "text-white/45"}`}>
        {line.stageLabel}
        {line.location ? <span className="ml-[0.6vw] font-mono font-bold">{line.location}</span> : null}
      </span>
    </li>
  );
}

function Bar({ label, value, max, strong = false }: { label: string; value: number; max: number; strong?: boolean }) {
  const width = max > 0 ? Math.max(value > 0 ? 1.5 : 0, (value / max) * 100) : 0;
  return (
    <div className="wtv-bar grid items-center">
      <span className={`truncate ${strong ? "font-semibold text-white" : "text-white/55"}`}>{label}</span>
      <span className="wtv-track block overflow-hidden rounded-[4px] bg-white/[0.07]">
        <span className={`block h-full rounded-[4px] ${strong ? "bg-white" : "bg-white/35"}`} style={{ width: `${width}%` }} />
      </span>
      <span className={`text-right font-bold tabular-nums ${strong ? "text-white" : "text-white/70"}`}>{num(value)}</span>
    </div>
  );
}

function Delta({ today, reference }: { today: number; reference: number }) {
  const d = today - reference;
  const tone = d > 0 ? "text-[#53c556]" : d < 0 ? "text-[#fbb315]" : "text-white/55";
  return (
    <div className="wtv-split flex items-baseline gap-[0.6vw] whitespace-nowrap text-white/55">
      <span className={`font-bold tabular-nums ${tone}`}>
        {d > 0 ? "▲ +" : d < 0 ? "▼ −" : "= "}
        {d === 0 ? "" : num(Math.abs(d))}
      </span>
      <span className="truncate">hier à cette heure</span>
    </div>
  );
}

export default function WarehouseTvPage() {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 5_000);
    return () => window.clearInterval(id);
  }, []);

  const state = useLoad<TvAnswer>(() => whGet<TvAnswer>("tv", undefined, { silent: true }), [], { intervalMs: REFRESH_MS });
  const board = state.data;
  const error = state.error;

  // Session lost: back to the login page, which returns here.
  useEffect(() => {
    if (isWhError(error) && error.status === 401) window.location.href = "/login?callbackUrl=/warehouse/tv";
  }, [error]);

  const day = new Date(now).toLocaleDateString("fr-CH", { weekday: "long", day: "numeric", month: "long", timeZone: TZ });
  const date = day.charAt(0).toUpperCase() + day.slice(1);
  const dataAt = board?.dataAt ? Date.parse(board.dataAt) : null;
  const stale = dataAt !== null && now - dataAt > STALE_AFTER_MS;
  const c = board?.counters;
  const t = board?.throughput;
  const a = board?.arrivals;
  const scale = Math.max(t?.today ?? 0, t?.yesterday ?? 0, 1);

  return (
    <div className="wtv-shell fixed inset-0 z-[100] flex select-none flex-col overflow-hidden bg-[#0d0f12] text-white">
      <header className="wtv-header flex items-end justify-between">
        <div className="min-w-0 leading-none">
          <div className="wtv-kicker font-semibold uppercase text-white/75">Entrepôt</div>
          <div className="wtv-date truncate text-white/45">{date}</div>
        </div>
        <div className="flex shrink-0 items-end gap-[1.6vw] leading-none">
          {error ? (
            <span className="wtv-note flex items-center gap-[0.4vw] rounded-[0.8vh] bg-[#dc3c3d] font-semibold text-white">
              <AlertIcon />
              Hors ligne
            </span>
          ) : dataAt !== null ? (
            <span className={`wtv-note flex items-center gap-[0.4vw] rounded-[0.8vh] ${stale ? "bg-[#fbb315] font-semibold text-black" : "text-white/40"}`}>
              {stale ? <AlertIcon /> : null}
              Données {hhmm(dataAt)}
            </span>
          ) : null}
          <span className="wtv-clock font-bold tabular-nums">{hhmm(now)}</span>
        </div>
      </header>

      <section className="wtv-tiles grid">
        <Tile label="À prélever" count={c?.toPick} />
        <Tile label="À emballer" count={c?.toPack} />
        <Tile label="Expédiés aujourd'hui" count={c?.shippedToday}>
          <div className="flex flex-col gap-[0.3vh]">
            <Split count={c?.shippedToday} />
            {t ? <Delta today={t.today} reference={t.yesterdaySameTime} /> : null}
          </div>
        </Tile>
        <Tile label="En retard" unit="commandes" count={c?.late} tone="alert" />
        <Tile label="À acheter" count={c?.toBuy} />
        <DepartureTile d={board?.departure} />
      </section>

      <main className="wtv-main grid min-h-0 flex-1">
        <section className="wtv-panel flex min-h-0 flex-col rounded-[1.6vh] border border-white/10 bg-white/[0.03]">
          <div className="wtv-label flex items-baseline justify-between font-semibold text-white/65">
            <span>Les plus anciennes</span>
            {board && board.moreLines > 0 ? <span className="font-normal text-white/40">+ {num(board.moreLines)}</span> : null}
          </div>
          <ul className="wtv-lines flex min-h-0 flex-1 flex-col">
            {(board?.lines ?? []).map((l) => (
              <Line key={l.key} line={l} />
            ))}
            {board && board.lines.length === 0 ? <li className="wtv-empty m-auto text-white/40">Rien à sortir</li> : null}
          </ul>
        </section>

        <aside className="wtv-side flex min-h-0 flex-col">
          <section className="wtv-panel flex flex-col rounded-[1.6vh] border border-white/10 bg-white/[0.03]">
            <div className="wtv-label font-semibold text-white/65">Expédiés</div>
            <div className="wtv-bars flex flex-col">
              <Bar label="Aujourd'hui" value={t?.today ?? 0} max={scale} strong />
              <Bar label="Hier à cette heure" value={t?.yesterdaySameTime ?? 0} max={scale} />
              <Bar label="Hier" value={t?.yesterday ?? 0} max={scale} />
            </div>
          </section>

          <section className="wtv-panel flex min-h-0 flex-1 flex-col rounded-[1.6vh] border border-white/10 bg-white/[0.03]">
            <div className="wtv-label font-semibold text-white/65">Arrivées attendues</div>
            <div className="flex min-h-0 flex-1 flex-col justify-around">
              <div>
                <div className="flex items-baseline gap-[0.7vw] leading-none">
                  <span className="wtv-figure-md font-black tabular-nums">{a ? num(a.today.pairs) : "–"}</span>
                  <span className="wtv-unit font-semibold text-white/45">aujourd'hui</span>
                </div>
                <div className="wtv-split mt-[0.6vh] text-white/55">
                  Colis suivis <span className="font-semibold tabular-nums text-white/85">{a ? num(a.today.parcels) : "–"}</span>
                </div>
              </div>
              <div className="wtv-rows flex flex-col">
                <div className="flex items-baseline justify-between">
                  <span className="text-white/55">Demain</span>
                  <span className="font-bold tabular-nums">{a ? num(a.tomorrow.pairs) : "–"}</span>
                </div>
                <div className="flex items-baseline justify-between">
                  <span className="text-white/55">En route</span>
                  <span className="font-bold tabular-nums">{a ? num(a.onTheWay) : "–"}</span>
                </div>
              </div>
            </div>
          </section>
        </aside>
      </main>

      <style jsx global>{`
        html:has(.wtv-shell),
        body:has(.wtv-shell) {
          height: 100%;
          overflow: hidden;
        }
        .wtv-shell {
          /* One unit for every size: 1 % of the height of a 16:9 screen, smaller on a narrower one so nothing is cut. */
          --u: min(1vh, 0.5625vw);
          cursor: none;
          gap: calc(1.6 * var(--u));
          padding: calc(1.8 * var(--u)) 1.6vw calc(2 * var(--u));
        }
        .wtv-kicker {
          font-size: calc(2.6 * var(--u));
          letter-spacing: 0.22em;
        }
        .wtv-date {
          margin-top: calc(0.7 * var(--u));
          font-size: calc(2.2 * var(--u));
        }
        .wtv-clock {
          font-size: calc(6 * var(--u));
          line-height: 0.9;
        }
        .wtv-note {
          padding: calc(0.6 * var(--u)) 0.8vw;
          font-size: calc(2.2 * var(--u));
        }
        .wtv-icon {
          height: 1em;
          width: 1em;
        }
        .wtv-tiles {
          grid-template-columns: repeat(6, minmax(0, 1fr));
          gap: 1.2vw;
        }
        .wtv-tile {
          gap: calc(1 * var(--u));
          padding: calc(1.6 * var(--u)) 1.2vw;
        }
        .wtv-label {
          font-size: calc(2.7 * var(--u));
        }
        .wtv-figure {
          font-size: calc(12.5 * var(--u));
          line-height: 0.9;
        }
        .wtv-figure-md {
          font-size: calc(9 * var(--u));
          line-height: 0.9;
        }
        .wtv-unit {
          font-size: calc(2.6 * var(--u));
        }
        .wtv-label-unit {
          font-size: calc(2.2 * var(--u));
        }
        .wtv-split {
          font-size: calc(2.4 * var(--u));
        }
        .wtv-main {
          grid-template-columns: minmax(0, 3.1fr) minmax(0, 1fr);
          gap: 1.2vw;
        }
        .wtv-side {
          gap: calc(1.6 * var(--u));
        }
        .wtv-panel {
          gap: calc(1.2 * var(--u));
          padding: calc(1.4 * var(--u)) 1.1vw;
        }
        .wtv-lines {
          gap: calc(0.5 * var(--u));
        }
        .wtv-line {
          grid-template-columns: calc(4.2 * var(--u)) 9.4vw 8.6vw minmax(0, 1fr) 6vw 5.6vw 12vw;
          column-gap: 1vw;
          max-height: calc(6 * var(--u));
          padding: 0 0.9vw 0 0.6vw;
          font-size: calc(2.5 * var(--u));
        }
        .wtv-channel {
          font-size: calc(2.1 * var(--u));
        }
        .wtv-photo {
          height: calc(4.2 * var(--u));
          width: calc(4.2 * var(--u));
        }
        .wtv-tag {
          padding: calc(0.1 * var(--u)) 0.4vw;
          font-size: calc(1.7 * var(--u));
          letter-spacing: 0.06em;
        }
        .wtv-empty {
          font-size: calc(3 * var(--u));
        }
        .wtv-bars {
          gap: calc(1.2 * var(--u));
        }
        .wtv-bar {
          grid-template-columns: minmax(0, 2.2fr) minmax(0, 1fr) minmax(0, 0.6fr);
          column-gap: 0.8vw;
          font-size: calc(2.4 * var(--u));
        }
        .wtv-track {
          height: calc(1.8 * var(--u));
        }
        .wtv-rows {
          gap: calc(1 * var(--u));
          font-size: calc(2.8 * var(--u));
        }
      `}</style>
    </div>
  );
}

import sharp from "sharp";
import { tradeinnSourceUrl } from "@/galaxus/images/feedJpeg";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Public: Galaxus downloads the product pictures here (see galaxus/images/feedJpeg.ts). Reads one tradeinn picture and
 * answers it as JPEG. The address is rebuilt from digits, so the route cannot be used to reach anything else.
 */
const MAX_BYTES = 8 * 1024 * 1024;
const MAX_PARALLEL = 12;
const MAX_WAITING = 300;
let running = 0;
const waiting: Array<() => void> = [];

async function slot(): Promise<boolean> {
  if (running < MAX_PARALLEL) {
    running += 1;
    return true;
  }
  if (waiting.length >= MAX_WAITING) return false;
  await new Promise<void>((resolve) => waiting.push(resolve)); // the slot is handed over, `running` does not move
  return true;
}

function release() {
  const next = waiting.shift();
  if (next) next();
  else running -= 1;
}

const fail = (status: number, retryAfter?: number) =>
  new Response(null, { status, headers: { "Cache-Control": "no-store", ...(retryAfter ? { "Retry-After": String(retryAfter) } : {}) } });

export async function GET(_req: Request, ctx: { params: Promise<{ group: string; product: string; file: string }> }) {
  const { group, product, file } = await ctx.params;
  const source = tradeinnSourceUrl(group, product, file);
  if (!source) return fail(404);
  if (!(await slot())) return fail(503, 30);
  try {
    const res = await fetch(source, {
      headers: { "User-Agent": "Mozilla/5.0", Accept: "image/webp,image/*" },
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    if (res.status === 404) return fail(404);
    if (!res.ok || !String(res.headers.get("content-type") ?? "").startsWith("image/")) return fail(502);
    if (Number(res.headers.get("content-length") ?? 0) > MAX_BYTES) return fail(502);
    const input = Buffer.from(await res.arrayBuffer());
    if (!input.length || input.length > MAX_BYTES) return fail(502);
    const jpeg = await sharp(input, { limitInputPixels: 40_000_000 })
      .flatten({ background: "#ffffff" })
      .jpeg({ quality: 88 })
      .toBuffer();
    return new Response(new Uint8Array(jpeg), {
      status: 200,
      headers: { "Content-Type": "image/jpeg", "Content-Length": String(jpeg.length), "Cache-Control": "public, max-age=2592000, immutable" },
    });
  } catch (err) {
    console.warn("[feed-image] tradeinn", group, product, err instanceof Error ? err.message : err);
    return fail(502);
  } finally {
    release();
  }
}

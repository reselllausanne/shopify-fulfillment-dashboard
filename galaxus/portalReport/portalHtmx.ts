/**
 * Pure helpers for the Partner Portal "stateless render + htmx" download button (no network).
 *
 * Reverse-engineered from the live responses of 2 Dec 2026 (and the public client script
 * `Chabis.Blazor.Htmx/interactive.js`):
 *
 *  1. GET  /en/ui/ProviderOfferIntegration/IssuesOverview/Show
 *       -> lazy partials: <div data-target="/ui/ProviderOfferIntegration/IssuesOverview/InteractiveButtonWrapper?…">
 *  2. GET  that data-target (header X-Requested-With: XMLHttpRequest) -> JSON {"html": "<div stl-fragment-root … hx-post hx-vals hx-headers …>"}
 *  3. POST hx-post (x-www-form-urlencoded) = hx-vals + __fragment + __event=load + stl-state inputs
 *       -> HTML with the button  <button stl-name="InteractiveDownloadButton.DownloadReportButton"> + state inputs
 *  4. POST same + __trigger=<button stl-name> + __event=click (+ __event-value) + state inputs
 *       -> "Preparing…" + <div stl-name="InteractiveDownloadButton.PollTimer" hx-trigger="every 2000ms">, ExcelGenerationInProgress=true
 *  5. POST same + __trigger=<PollTimer stl-name> + __event=load + latest state inputs, every 2 s (~35 s)
 *       -> ExcelGenerated=true and an inline script fetching DownloadDeferredReport?filePath=CatalogueItemIssues%2F<id>%2F<ts>_AssortmentErrors.xlsx
 */

function decodeAttr(s: string): string {
  return s
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#x([0-9a-f]+);/gi, (_m, h: string) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&amp;/g, "&");
}

export function extractLazyTargets(pageHtml: string): string[] {
  const out: string[] = [];
  for (const m of pageHtml.matchAll(/data-target\s*=\s*"([^"]+)"/gi)) {
    const t = decodeAttr(m[1]);
    if (t.startsWith("/") && !out.includes(t)) out.push(t);
  }
  return out;
}

/** The lazy partial that renders the interactive download button. */
export function findButtonWrapperTarget(pageHtml: string): string | null {
  return extractLazyTargets(pageHtml).find((t) => /InteractiveButtonWrapper/i.test(t)) ?? null;
}

export type FragmentRoot = {
  post: string;
  vals: Record<string, string>;
  headers: Record<string, string>;
  fragment: string;
};

/** Accepts the JSON envelope `{"html": "..."}` or raw HTML. */
export function unwrapHtml(body: string): string {
  const t = body.trimStart();
  if (t.startsWith("{")) {
    try {
      const j = JSON.parse(t) as { html?: unknown };
      if (typeof j.html === "string") return j.html;
    } catch {
      /* fall through: treat as html */
    }
  }
  return body;
}

function tagAttr(tag: string, name: string): string | null {
  const m = new RegExp(`(?:^|\\s)${name}\\s*=\\s*"([^"]*)"`, "i").exec(tag);
  return m ? decodeAttr(m[1]) : null;
}

export function parseFragmentRoot(body: string): FragmentRoot {
  const html = unwrapHtml(body);
  const tag = /<div\b[^>]*\bstl-fragment-root\b[^>]*>/i.exec(html)?.[0];
  if (!tag) throw new Error("no stl-fragment-root in the button partial (markup changed or session expired)");
  const post = tagAttr(tag, "hx-post");
  if (!post) throw new Error("fragment root has no hx-post");
  const valsRaw = tagAttr(tag, "hx-vals");
  const headersRaw = tagAttr(tag, "hx-headers");
  const parseObj = (raw: string | null): Record<string, string> => {
    if (!raw) return {};
    const o = JSON.parse(raw) as Record<string, unknown>;
    return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, String(v)]));
  };
  const fragment = tagAttr(tag, "stl-fragment") ?? (tagAttr(tag, "hx-target") ?? "").replace(/^#/, "");
  if (!fragment) throw new Error("fragment root has no stl-fragment / hx-target");
  return { post, vals: parseObj(valsRaw), headers: parseObj(headersRaw), fragment };
}

export type StateInput = [name: string, value: string];

/** `<input type="hidden" stl-state name="__state.X" value="…">` in document order. */
export function parseStlState(body: string): StateInput[] {
  const html = unwrapHtml(body);
  const out: StateInput[] = [];
  for (const m of html.matchAll(/<input\b[^>]*\bstl-state\b[^>]*>/gi)) {
    const name = tagAttr(m[0], "name");
    if (!name) continue;
    out.push([name, tagAttr(m[0], "value") ?? ""]);
  }
  return out;
}

export function findStlName(body: string, pattern: RegExp): string | null {
  const html = unwrapHtml(body);
  for (const m of html.matchAll(/stl-name\s*=\s*"([^"]+)"/gi)) if (pattern.test(m[1])) return m[1];
  return null;
}

const MOUSE_CLICK_EVENT_VALUE = JSON.stringify({
  type: "click",
  detail: 1,
  screenX: 0,
  screenY: 0,
  clientX: 0,
  clientY: 0,
  offsetX: 0,
  offsetY: 0,
  pageX: 0,
  pageY: 0,
  button: 0,
  buttons: 0,
  ctrlKey: false,
  shiftKey: false,
  altKey: false,
  metaKey: false,
});

export type InteractionKind = "load" | "click" | "poll";

/** Form body for one interaction: hx-vals, __fragment, event fields, then the current stl-state inputs. */
export function buildInteractionBody(
  root: FragmentRoot,
  kind: InteractionKind,
  state: StateInput[],
  names: { button?: string | null; pollTimer?: string | null }
): URLSearchParams {
  const b = new URLSearchParams();
  for (const [k, v] of Object.entries(root.vals)) b.append(k, v);
  b.append("__fragment", root.fragment);
  if (kind === "click") {
    if (!names.button) throw new Error("button stl-name unknown");
    b.append("__trigger", names.button);
    b.append("__event", "click");
    b.append("__event-value", MOUSE_CLICK_EVENT_VALUE);
  } else if (kind === "poll") {
    b.append("__trigger", names.pollTimer ?? `${root.fragment}.PollTimer`);
    b.append("__event", "load");
  } else {
    b.append("__event", "load");
  }
  for (const [k, v] of state) b.append(k, v);
  return b;
}

/** Headers htmx would send for this fragment (cookie/origin are added by the caller). */
export function interactionHeaders(root: FragmentRoot, pageUrl: string): Record<string, string> {
  const h: Record<string, string> = {
    "content-type": "application/x-www-form-urlencoded",
    "hx-request": "true",
    "hx-current-url": pageUrl,
    "hx-target": root.fragment,
  };
  for (const [k, v] of Object.entries(root.headers)) h[k.toLowerCase()] = v;
  return h;
}

export type DownloadButtonState = {
  generated: boolean;
  failed: boolean;
  inProgress: boolean;
  pollAttempts: number | null;
  /** raw (URL-decoded) filePath once generated, e.g. CatalogueItemIssues/<id>/<ts>_AssortmentErrors.xlsx */
  filePath: string | null;
};

export function classifyDownloadState(body: string): DownloadButtonState {
  const state = new Map(parseStlState(body));
  const flag = (suffix: string) => String(state.get(`__state.InteractiveDownloadButton.${suffix}`) ?? "").toLowerCase() === "true";
  const attempts = state.get("__state.InteractiveDownloadButton.PollAttempts");
  const m = /CatalogueItemIssues(?:%2F|%2f|\/)\d+(?:%2F|%2f|\/)\d{4}\.\d{2}\.\d{2}\.\d{6}_AssortmentErrors\.xlsx/.exec(unwrapHtml(body));
  let filePath: string | null = null;
  if (m) {
    try {
      filePath = decodeURIComponent(m[0]);
    } catch {
      filePath = m[0];
    }
  }
  return {
    generated: flag("ExcelGenerated"),
    failed: flag("ExcelGenerationFailed"),
    inProgress: flag("ExcelGenerationInProgress"),
    pollAttempts: attempts === undefined ? null : Number(attempts),
    filePath,
  };
}

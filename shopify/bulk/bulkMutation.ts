/**
 * Shopify bulk mutation import: one JSONL file of variables, one mutation run once per line
 * by Shopify, outside the per-request rate limit. The Galaxus feed sends one file per run;
 * this is the Shopify equivalent.
 *
 * Flow (https://shopify.dev/docs/api/usage/bulk-operations/imports):
 *   stagedUploadsCreate(BULK_MUTATION_VARIABLES, text/jsonl) → multipart POST of the file
 *   → bulkOperationRunMutation(mutation, stagedUploadPath = `key` parameter) → poll → result JSONL,
 *   one line per input line (`__lineNumber`), userErrors per line, FAILED only on system errors.
 *
 * Limits: 100 MB per file, 5 bulk mutations at once per shop, 24 h per operation.
 */
import { shopifyGraphQL } from "@/lib/shopifyAdmin";
import { streamJsonl } from "@/shopify/bulk/variantSnapshot";

const STAGED_UPLOAD = /* GraphQL */ `
mutation BulkMutationStagedUpload($input: [StagedUploadInput!]!) {
  stagedUploadsCreate(input: $input) {
    stagedTargets { url resourceUrl parameters { name value } }
    userErrors { field message }
  }
}`;

const RUN_MUTATION = /* GraphQL */ `
mutation BulkMutationRun($mutation: String!, $stagedUploadPath: String!, $clientIdentifier: String) {
  bulkOperationRunMutation(mutation: $mutation, stagedUploadPath: $stagedUploadPath, clientIdentifier: $clientIdentifier) {
    bulkOperation { id status }
    userErrors { field message code }
  }
}`;

const POLL = /* GraphQL */ `
query BulkMutationPoll($id: ID!) {
  node(id: $id) {
    ... on BulkOperation { id status errorCode url partialDataUrl objectCount rootObjectCount }
  }
}`;

export const BULK_JSONL_MAX_BYTES = 100 * 1024 * 1024;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export type BulkLineResult = {
  lineNumber: number;
  /** `data` of the mutation response for that line (null when the line errored before running). */
  data: Record<string, unknown> | null;
  /** userErrors of the mutation plus GraphQL errors of the line, flattened to messages. */
  errors: string[];
};

export type BulkMutationRun = {
  operationId: string;
  status: string;
  errorCode: string | null;
  lines: number;
  ok: number;
  failed: number;
  results: BulkLineResult[];
  durationMs: number;
};

/** Serialises variables objects to JSONL (one object per line). */
export function toJsonl(lines: ReadonlyArray<Record<string, unknown>>): string {
  return lines.map((l) => JSON.stringify(l)).join("\n") + (lines.length ? "\n" : "");
}

/**
 * Splits lines into files under the 100 MB cap (and an optional line cap). Each file is one
 * bulk operation; the caller maps results back with `__lineNumber` + the file's offset.
 */
export function chunkJsonlLines(
  lines: ReadonlyArray<Record<string, unknown>>,
  options: { maxBytes?: number; maxLines?: number } = {}
): Array<{ offset: number; lines: Record<string, unknown>[] }> {
  const maxBytes = options.maxBytes ?? BULK_JSONL_MAX_BYTES - 1024 * 1024;
  const maxLines = options.maxLines ?? Number.POSITIVE_INFINITY;
  const out: Array<{ offset: number; lines: Record<string, unknown>[] }> = [];
  let current: Record<string, unknown>[] = [];
  let bytes = 0;
  let offset = 0;
  for (const line of lines) {
    const size = Buffer.byteLength(JSON.stringify(line), "utf8") + 1;
    if (current.length > 0 && (bytes + size > maxBytes || current.length >= maxLines)) {
      out.push({ offset, lines: current });
      offset += current.length;
      current = [];
      bytes = 0;
    }
    current.push(line);
    bytes += size;
  }
  if (current.length > 0) out.push({ offset, lines: current });
  return out;
}

/** Flattens one result line of the bulk output file. Exported for tests. */
export function parseBulkResultLine(obj: any): BulkLineResult {
  const lineNumber = Number(obj?.__lineNumber ?? -1);
  const errors: string[] = [];
  for (const e of Array.isArray(obj?.errors) ? obj.errors : []) {
    if (e?.message) errors.push(String(e.message));
  }
  const data = obj?.data && typeof obj.data === "object" ? (obj.data as Record<string, unknown>) : null;
  if (data) {
    for (const value of Object.values(data)) {
      const ue = (value as any)?.userErrors;
      if (Array.isArray(ue)) {
        for (const u of ue) {
          const field = Array.isArray(u?.field) ? u.field.join(".") : u?.field;
          errors.push(field ? `${field}: ${u?.message}` : String(u?.message ?? "userError"));
        }
      }
    }
  }
  return { lineNumber, data, errors };
}

async function stageJsonl(body: string, filename: string): Promise<string> {
  const staged = await shopifyGraphQL<{
    stagedUploadsCreate: {
      stagedTargets: Array<{ url: string; resourceUrl: string; parameters: Array<{ name: string; value: string }> }>;
      userErrors: Array<{ message: string }>;
    };
  }>(STAGED_UPLOAD, {
    input: [{ resource: "BULK_MUTATION_VARIABLES", filename, mimeType: "text/jsonl", httpMethod: "POST" }],
  });
  const ue = staged.data?.stagedUploadsCreate?.userErrors ?? [];
  if (staged.errors?.length || ue.length) {
    throw new Error(`stagedUploadsCreate: ${[...(staged.errors ?? []), ...ue].map((e) => e.message).join("; ")}`);
  }
  const target = staged.data?.stagedUploadsCreate?.stagedTargets?.[0];
  if (!target) throw new Error("stagedUploadsCreate: no staged target");
  const form = new FormData();
  for (const p of target.parameters) form.append(p.name, p.value);
  // The file must be the last field of the form.
  form.append("file", new Blob([body], { type: "text/jsonl" }), filename);
  const up = await fetch(target.url, { method: "POST", body: form });
  if (!up.ok) throw new Error(`staged upload HTTP ${up.status}: ${(await up.text()).slice(0, 300)}`);
  const key = target.parameters.find((p) => p.name === "key")?.value;
  if (!key) throw new Error("staged upload: no key parameter");
  return key;
}

async function startBulkMutation(
  mutation: string,
  stagedUploadPath: string,
  clientIdentifier: string,
  waitForSlotMs: number
): Promise<string> {
  const deadline = Date.now() + waitForSlotMs;
  for (;;) {
    const res = await shopifyGraphQL<{
      bulkOperationRunMutation: {
        bulkOperation: { id: string; status: string } | null;
        userErrors: Array<{ message: string; code: string | null }>;
      };
    }>(RUN_MUTATION, { mutation, stagedUploadPath, clientIdentifier });
    if (res.errors?.length) throw new Error(`bulkOperationRunMutation: ${res.errors.map((e) => e.message).join("; ")}`);
    const ue = res.data?.bulkOperationRunMutation?.userErrors ?? [];
    const id = res.data?.bulkOperationRunMutation?.bulkOperation?.id;
    if (id && ue.length === 0) return id;
    // Five bulk mutations at once per shop: wait for a slot.
    const busy = ue.some((e) => /already in progress|operation(s)? (is|are) (already )?running|limit/i.test(e.message));
    if (!busy || Date.now() > deadline) {
      throw new Error(`bulkOperationRunMutation: ${ue.map((e) => `${e.code ?? ""} ${e.message}`.trim()).join("; ")}`);
    }
    await sleep(30_000);
  }
}

async function waitBulkMutation(
  id: string,
  timeoutMs: number
): Promise<{ status: string; errorCode: string | null; url: string | null }> {
  const deadline = Date.now() + timeoutMs;
  let delay = 3_000;
  while (Date.now() < deadline) {
    const res = await shopifyGraphQL<{
      node: { status: string; errorCode: string | null; url: string | null; partialDataUrl: string | null } | null;
    }>(POLL, { id });
    const op = res.data?.node;
    if (op?.status === "COMPLETED") return { status: op.status, errorCode: op.errorCode ?? null, url: op.url ?? null };
    if (op && ["FAILED", "CANCELED", "EXPIRED"].includes(op.status)) {
      return { status: op.status, errorCode: op.errorCode ?? null, url: op.partialDataUrl ?? op.url ?? null };
    }
    await sleep(delay);
    delay = Math.min(20_000, Math.round(delay * 1.5));
  }
  throw new Error(`bulk mutation ${id} timed out after ${Math.round(timeoutMs / 1000)}s`);
}

/**
 * Runs `mutation` once per line of `lines` (each line = the mutation's variables) as ONE bulk
 * operation and returns the per-line outcome. Lines must fit one file (see chunkJsonlLines).
 */
export async function runBulkMutation(input: {
  mutation: string;
  lines: ReadonlyArray<Record<string, unknown>>;
  /** 10–255 chars, shown in Shopify's bulk operation list. */
  label: string;
  /** Wait for a free slot (5 at once per shop). Default 20 min. */
  waitForSlotMs?: number;
  /** Max run time to wait for. Default 2 h. */
  timeoutMs?: number;
}): Promise<BulkMutationRun> {
  const t0 = Date.now();
  if (input.lines.length === 0) {
    return { operationId: "", status: "EMPTY", errorCode: null, lines: 0, ok: 0, failed: 0, results: [], durationMs: 0 };
  }
  const body = toJsonl(input.lines);
  if (Buffer.byteLength(body, "utf8") > BULK_JSONL_MAX_BYTES) {
    throw new Error(`bulk JSONL over 100 MB (${input.lines.length} lines): split with chunkJsonlLines`);
  }
  const label = input.label.length < 10 ? `${input.label}-bulk-feed` : input.label.slice(0, 255);
  const key = await stageJsonl(body, `${label.replace(/[^a-z0-9_-]+/gi, "-")}.jsonl`);
  const operationId = await startBulkMutation(input.mutation, key, label, input.waitForSlotMs ?? 20 * 60_000);
  const done = await waitBulkMutation(operationId, input.timeoutMs ?? 2 * 60 * 60_000);

  const results: BulkLineResult[] = [];
  if (done.url) {
    await streamJsonl(done.url, (obj) => {
      results.push(parseBulkResultLine(obj));
    });
  }
  const seen = new Set(results.map((r) => r.lineNumber));
  // A line with no result line at all (FAILED run, truncated output) counts as failed.
  for (let i = 0; i < input.lines.length; i += 1) {
    if (!seen.has(i)) results.push({ lineNumber: i, data: null, errors: [`no result (${done.status}${done.errorCode ? ` ${done.errorCode}` : ""})`] });
  }
  results.sort((a, b) => a.lineNumber - b.lineNumber);
  const failed = results.filter((r) => r.errors.length > 0).length;
  return {
    operationId,
    status: done.status,
    errorCode: done.errorCode,
    lines: input.lines.length,
    ok: results.length - failed,
    failed,
    results,
    durationMs: Date.now() - t0,
  };
}

/**
 * Zero-dependency streaming reader for .xlsx (OOXML) files.
 *
 * Why not exceljs/xlsx: neither is in package.json, and the Partner Portal exports reach
 * 40 MB zipped / 35 MB of sheet XML. We read the zip central directory, inflate ONLY the
 * requested entries as streams (node:zlib), and run a tiny SAX tokenizer over them. The sheet
 * is never materialised: rows are yielded one by one. Only sharedStrings.xml is held in
 * memory (one string per unique cell text, ~5 MB for a 46k-row report).
 *
 * Limits: no zip64, no encryption, no formulas evaluation (cached values are read as-is).
 */
import { createReadStream } from "node:fs";
import { open } from "node:fs/promises";
import { createInflateRaw } from "node:zlib";
import { StringDecoder } from "node:string_decoder";
import type { Readable } from "node:stream";

// ---------------------------------------------------------------------------------------
// ZIP
// ---------------------------------------------------------------------------------------

export type ZipEntry = {
  name: string;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
};

const EOCD_SIG = 0x06054b50;
const CEN_SIG = 0x02014b50;
const LOC_SIG = 0x04034b50;

/** Read the central directory of a zip file without reading the whole archive. */
export async function readZipEntries(filePath: string): Promise<Map<string, ZipEntry>> {
  const fh = await open(filePath, "r");
  try {
    const { size } = await fh.stat();
    const tailLen = Math.min(size, 65_557);
    const tail = Buffer.alloc(tailLen);
    await fh.read(tail, 0, tailLen, size - tailLen);
    let eocd = -1;
    for (let i = tailLen - 22; i >= 0; i -= 1) {
      if (tail.readUInt32LE(i) === EOCD_SIG) {
        eocd = i;
        break;
      }
    }
    if (eocd < 0) throw new Error("not a zip file (EOCD not found)");
    const total = tail.readUInt16LE(eocd + 10);
    const cdSize = tail.readUInt32LE(eocd + 12);
    const cdOffset = tail.readUInt32LE(eocd + 16);
    if (total === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
      throw new Error("zip64 archives are not supported");
    }
    const cd = Buffer.alloc(cdSize);
    await fh.read(cd, 0, cdSize, cdOffset);
    const entries = new Map<string, ZipEntry>();
    let p = 0;
    for (let n = 0; n < total; n += 1) {
      if (cd.readUInt32LE(p) !== CEN_SIG) throw new Error("corrupt zip central directory");
      const method = cd.readUInt16LE(p + 10);
      const compressedSize = cd.readUInt32LE(p + 20);
      const uncompressedSize = cd.readUInt32LE(p + 24);
      const nameLen = cd.readUInt16LE(p + 28);
      const extraLen = cd.readUInt16LE(p + 30);
      const commentLen = cd.readUInt16LE(p + 32);
      const localHeaderOffset = cd.readUInt32LE(p + 42);
      const name = cd.toString("utf8", p + 46, p + 46 + nameLen);
      entries.set(name, { name, method, compressedSize, uncompressedSize, localHeaderOffset });
      p += 46 + nameLen + extraLen + commentLen;
    }
    return entries;
  } finally {
    await fh.close();
  }
}

/** Stream of the UNCOMPRESSED bytes of one zip entry. */
export async function openZipEntry(filePath: string, entry: ZipEntry): Promise<Readable> {
  const fh = await open(filePath, "r");
  let dataStart: number;
  try {
    const head = Buffer.alloc(30);
    await fh.read(head, 0, 30, entry.localHeaderOffset);
    if (head.readUInt32LE(0) !== LOC_SIG) throw new Error(`corrupt local header for ${entry.name}`);
    dataStart = entry.localHeaderOffset + 30 + head.readUInt16LE(26) + head.readUInt16LE(28);
  } finally {
    await fh.close();
  }
  const raw = createReadStream(filePath, {
    start: dataStart,
    end: dataStart + Math.max(entry.compressedSize, 1) - 1,
  });
  if (entry.method === 0) return raw;
  if (entry.method !== 8) throw new Error(`unsupported zip method ${entry.method} for ${entry.name}`);
  const inflate = createInflateRaw();
  raw.on("error", (err) => inflate.destroy(err));
  inflate.on("close", () => raw.destroy());
  return raw.pipe(inflate);
}

// ---------------------------------------------------------------------------------------
// XML tokenizer (streaming, namespace prefixes stripped)
// ---------------------------------------------------------------------------------------

export type XmlHandler = {
  open(name: string, attrs: Record<string, string>, selfClosing: boolean): void;
  text(text: string): void;
  close(name: string): void;
};

function decodeEntities(s: string): string {
  if (s.indexOf("&") < 0 && s.indexOf("_x") < 0) return s;
  return s
    .replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_m, e: string) => {
      if (e === "amp") return "&";
      if (e === "lt") return "<";
      if (e === "gt") return ">";
      if (e === "quot") return '"';
      if (e === "apos") return "'";
      const code = e[1] === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/_x([0-9a-fA-F]{4})_/g, (_m, h: string) => String.fromCharCode(parseInt(h, 16)));
}

function stripPrefix(name: string): string {
  const i = name.indexOf(":");
  return i < 0 ? name : name.slice(i + 1);
}

const ATTR_RE = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

function parseTag(body: string): { name: string; attrs: Record<string, string>; selfClosing: boolean } {
  let selfClosing = false;
  let b = body;
  if (b.endsWith("/")) {
    selfClosing = true;
    b = b.slice(0, -1);
  }
  const m = /^([^\s/>]+)/.exec(b);
  const name = stripPrefix(m ? m[1] : "");
  const attrs: Record<string, string> = {};
  if (m && b.length > m[1].length) {
    ATTR_RE.lastIndex = m[1].length;
    let a: RegExpExecArray | null;
    while ((a = ATTR_RE.exec(b))) {
      attrs[a[1]] = decodeEntities(a[2] ?? a[3] ?? "");
    }
  }
  return { name, attrs, selfClosing };
}

/** Incremental tokenizer: feed(chunk) any number of times, then end(). */
export class XmlTokenizer {
  private buf = "";
  private readonly decoder = new StringDecoder("utf8");
  constructor(private readonly h: XmlHandler) {}

  feedBuffer(chunk: Buffer): void {
    this.feed(this.decoder.write(chunk));
  }

  feed(str: string): void {
    this.buf += str;
    let pos = 0;
    const b = this.buf;
    for (;;) {
      const lt = b.indexOf("<", pos);
      if (lt < 0) {
        // only text left: keep it (it may continue in the next chunk)
        break;
      }
      if (lt > pos) {
        this.h.text(decodeEntities(b.slice(pos, lt)));
        pos = lt;
      }
      // pos === lt, a tag starts here
      if (b.startsWith("<!--", pos)) {
        const end = b.indexOf("-->", pos + 4);
        if (end < 0) break;
        pos = end + 3;
        continue;
      }
      if (b.startsWith("<![CDATA[", pos)) {
        const end = b.indexOf("]]>", pos + 9);
        if (end < 0) break;
        this.h.text(b.slice(pos + 9, end));
        pos = end + 3;
        continue;
      }
      if (b.startsWith("<?", pos)) {
        const end = b.indexOf("?>", pos + 2);
        if (end < 0) break;
        pos = end + 2;
        continue;
      }
      if (b.startsWith("<!", pos)) {
        const end = b.indexOf(">", pos + 2);
        if (end < 0) break;
        pos = end + 1;
        continue;
      }
      // regular tag: find closing '>' outside quotes
      let i = pos + 1;
      let quote = "";
      let end = -1;
      for (; i < b.length; i += 1) {
        const c = b[i];
        if (quote) {
          if (c === quote) quote = "";
        } else if (c === '"' || c === "'") quote = c;
        else if (c === ">") {
          end = i;
          break;
        }
      }
      if (end < 0) break;
      const body = b.slice(pos + 1, end);
      if (body.startsWith("/")) {
        this.h.close(stripPrefix(body.slice(1).trim()));
      } else {
        const t = parseTag(body);
        this.h.open(t.name, t.attrs, t.selfClosing);
        if (t.selfClosing) this.h.close(t.name);
      }
      pos = end + 1;
    }
    this.buf = b.slice(pos);
  }

  end(): void {
    this.feed(this.decoder.end());
    if (this.buf.length > 0 && !this.buf.includes("<")) {
      if (this.buf.trim()) this.h.text(decodeEntities(this.buf));
    }
    this.buf = "";
  }
}

async function tokenizeStream(stream: Readable, h: XmlHandler): Promise<void> {
  const tok = new XmlTokenizer(h);
  for await (const chunk of stream) tok.feedBuffer(chunk as Buffer);
  tok.end();
}

// ---------------------------------------------------------------------------------------
// XLSX
// ---------------------------------------------------------------------------------------

export type XlsxRow = { rowNumber: number; cells: Map<number, string> };

export type XlsxSheetRef = { name: string; path: string };

/** "AB12" -> 27 (zero-based column index). */
export function columnIndexFromRef(ref: string): number {
  let n = 0;
  for (let i = 0; i < ref.length; i += 1) {
    const c = ref.charCodeAt(i);
    if (c >= 65 && c <= 90) n = n * 26 + (c - 64);
    else if (c >= 97 && c <= 122) n = n * 26 + (c - 96);
    else break;
  }
  return n - 1;
}

function normalizeZipPath(target: string): string {
  const t = target.startsWith("/") ? target.slice(1) : `xl/${target}`;
  const parts: string[] = [];
  for (const seg of t.split("/")) {
    if (seg === "..") parts.pop();
    else if (seg && seg !== ".") parts.push(seg);
  }
  return parts.join("/");
}

export class XlsxReader {
  private sharedStrings: string[] | null = null;
  private constructor(
    readonly filePath: string,
    private readonly entries: Map<string, ZipEntry>,
    readonly sheets: XlsxSheetRef[]
  ) {}

  static async open(filePath: string): Promise<XlsxReader> {
    const entries = await readZipEntries(filePath);
    const wbEntry = entries.get("xl/workbook.xml");
    const relsEntry = entries.get("xl/_rels/workbook.xml.rels");
    if (!wbEntry || !relsEntry) throw new Error("not an xlsx workbook (workbook.xml missing)");

    const rels = new Map<string, string>();
    await tokenizeStream(await openZipEntry(filePath, relsEntry), {
      open(name, attrs) {
        if (name === "Relationship" && attrs.Id && attrs.Target) {
          rels.set(attrs.Id, normalizeZipPath(attrs.Target));
        }
      },
      text() {},
      close() {},
    });
    const sheets: XlsxSheetRef[] = [];
    await tokenizeStream(await openZipEntry(filePath, wbEntry), {
      open(name, attrs) {
        if (name !== "sheet") return;
        const rid = attrs["r:id"] ?? attrs["id"] ?? Object.entries(attrs).find(([k]) => k.endsWith(":id"))?.[1];
        const path = rid ? rels.get(rid) : undefined;
        if (path && attrs.name) sheets.push({ name: attrs.name, path });
      },
      text() {},
      close() {},
    });
    return new XlsxReader(filePath, entries, sheets);
  }

  private async loadSharedStrings(): Promise<string[]> {
    if (this.sharedStrings) return this.sharedStrings;
    const out: string[] = [];
    const entry = this.entries.get("xl/sharedStrings.xml");
    if (entry) {
      let inSi = false;
      let inT = false;
      let skipDepth = 0; // phonetic runs <rPh>
      let cur = "";
      await tokenizeStream(await openZipEntry(this.filePath, entry), {
        open(name) {
          if (name === "si") {
            inSi = true;
            cur = "";
          } else if (name === "rPh") skipDepth += 1;
          else if (name === "t" && inSi) inT = true;
        },
        text(t) {
          if (inT && inSi && skipDepth === 0) cur += t;
        },
        close(name) {
          if (name === "t") inT = false;
          else if (name === "rPh") skipDepth -= 1;
          else if (name === "si") {
            out.push(cur);
            inSi = false;
          }
        },
      });
    }
    this.sharedStrings = out;
    return out;
  }

  /** Release the (potentially large) shared-strings table. */
  dispose(): void {
    this.sharedStrings = null;
  }

  /**
   * Stream rows of a sheet. Empty cells are omitted from `cells`. Breaking out of the
   * `for await` loop destroys the underlying file/inflate streams.
   */
  async *rows(sheetPath: string): AsyncGenerator<XlsxRow> {
    const entry = this.entries.get(sheetPath);
    if (!entry) throw new Error(`sheet part not found: ${sheetPath}`);
    const sst = await this.loadSharedStrings();
    const stream = await openZipEntry(this.filePath, entry);

    const queue: XlsxRow[] = [];
    let row: XlsxRow | null = null;
    let cellCol = -1;
    let cellType = "";
    let inV = false;
    let inT = false;
    let inIs = false;
    let vText = "";
    let isText = "";
    let rowSeq = 0;
    let colSeq = 0;

    const tok = new XmlTokenizer({
      open(name, attrs) {
        if (name === "row") {
          rowSeq += 1;
          colSeq = 0;
          row = { rowNumber: attrs.r ? Number(attrs.r) : rowSeq, cells: new Map() };
        } else if (name === "c" && row) {
          const col = attrs.r ? columnIndexFromRef(attrs.r) : colSeq;
          cellCol = col;
          colSeq = col + 1;
          cellType = attrs.t ?? "";
          vText = "";
          isText = "";
        } else if (name === "v") inV = true;
        else if (name === "is") inIs = true;
        else if (name === "t" && inIs) inT = true;
      },
      text(t) {
        if (inV) vText += t;
        else if (inT) isText += t;
      },
      close(name) {
        if (name === "v") inV = false;
        else if (name === "t") inT = false;
        else if (name === "is") inIs = false;
        else if (name === "c" && row && cellCol >= 0) {
          let value: string | undefined;
          if (cellType === "s") value = sst[Number(vText)];
          else if (cellType === "inlineStr") value = isText;
          else if (vText !== "") value = vText;
          if (value !== undefined && value !== "") row.cells.set(cellCol, value);
          cellCol = -1;
        } else if (name === "row" && row) {
          queue.push(row);
          row = null;
        }
      },
    });

    try {
      for await (const chunk of stream) {
        tok.feedBuffer(chunk as Buffer);
        while (queue.length) yield queue.shift() as XlsxRow;
      }
      tok.end();
      while (queue.length) yield queue.shift() as XlsxRow;
    } finally {
      stream.destroy();
    }
  }
}

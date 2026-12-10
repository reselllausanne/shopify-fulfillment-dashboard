/** CSV for Swiss spreadsheets: `;` separator, UTF-8 with BOM, CRLF. A text cell can never start a formula. */

export type Cell = string | { n: string } | null | undefined;

function cellText(cell: Cell): string {
  if (cell === null || cell === undefined) return "";
  if (typeof cell === "object") return cell.n;
  // Spreadsheet formula injection: text typed by a depositor (a product name) must stay text.
  return /^[=+\-@\t\r]/.test(cell) ? `'${cell}` : cell;
}

function quote(text: string): string {
  return /[";\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function toCsv(header: string[], rows: Cell[][]): string {
  const lines = [header.map((h) => quote(h)).join(";"), ...rows.map((r) => r.map((c) => quote(cellText(c))).join(";"))];
  return `﻿${lines.join("\r\n")}\r\n`;
}

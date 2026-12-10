import { execFile } from "node:child_process";

/** CUPS queue names of this machine (`lpstat -e`). Empty when CUPS is absent (VPS, CI). */
export function listCupsQueues(): Promise<string[]> {
  return new Promise((resolve) => {
    execFile("lpstat", ["-e"], { timeout: 4000 }, (err, stdout) => {
      if (err) return resolve([]);
      resolve(
        String(stdout)
          .split("\n")
          .map((l) => l.trim())
          .filter(Boolean)
      );
    });
  });
}

const norm = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "");

/**
 * Map what a person typed ("Inateck PR40", "inateck-pr40") to the real queue name ("Inateck_PR40").
 * Exact name first, then the same name ignoring case / spaces / punctuation. Null when no queue or several
 * queues match: never guess between two printers.
 */
export function matchCupsQueue(typed: string, queues: string[]): string | null {
  const t = typed.trim();
  if (queues.includes(t)) return t;
  const n = norm(t);
  if (!n) return null;
  const hits = queues.filter((q) => norm(q) === n);
  return hits.length === 1 ? hits[0] : null;
}

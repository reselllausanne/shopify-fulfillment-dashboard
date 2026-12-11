/**
 * The Gorgias variables, by name, and whether they are all there. Pure (no import, no network, no secret
 * value ever returned): the server uses it to connect, the screens to say which variable is missing.
 *
 * In Gorgias the three values are on one page, Settings → REST API (an admin of the Gorgias account sees it):
 * "Base API URL" gives the domain, "Username" the e-mail, "Password" the API key ("Create API key" when none).
 */

export type GorgiasVarName = "GORGIAS_DOMAIN" | "GORGIAS_USER_EMAIL" | "GORGIAS_API_KEY";

export type GorgiasVar = {
  name: GorgiasVarName;
  /** Other names accepted for the same value. */
  aliases: string[];
  /** What to write, in words, for the person who sets it. */
  help: string;
};

export const GORGIAS_VARS: readonly GorgiasVar[] = [
  { name: "GORGIAS_DOMAIN", aliases: [], help: "le nom de la boîte Gorgias, par ex. resell-lausanne pour resell-lausanne.gorgias.com (« Base API URL »)" },
  { name: "GORGIAS_USER_EMAIL", aliases: ["GORGIAS_EMAIL"], help: "l'e-mail du compte Gorgias qui a créé la clé (« Username »)" },
  { name: "GORGIAS_API_KEY", aliases: [], help: "la clé API (« Password » sur la même page)" },
];

/** The SAV switch every customer-facing action shares. Named here for the screens only: the gate stays in actions.ts. */
export const SAV_ACTIONS_VAR = "SAV_ACTIONS_ENABLED";

export type GorgiasEnv = Record<string, string | undefined>;

export type GorgiasEnvStatus = {
  configured: boolean;
  /** Variables to add, by their main name. */
  missing: GorgiasVarName[];
  /** Variables set but unreadable, with the reason in words (never the value). */
  invalid: { name: string; reason: string }[];
  /** The subdomain, when readable: not a secret, the screens build links with it. */
  domain: string | null;
};

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export const isEmail = (v: string | null | undefined): boolean => EMAIL.test(String(v ?? "").trim());

/** The subdomain, whatever shape the variable has ("acme", "acme.gorgias.com", "https://acme.gorgias.com/api/"). */
export function gorgiasDomain(raw: string | undefined | null): string | null {
  const d = String(raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/\.gorgias\.com.*$/, "")
    .replace(/\/.*$/, "");
  return /^[a-z0-9][a-z0-9-]*$/.test(d) ? d : null;
}

/** The value of a variable under its main name, else its first alias that is set: [name used, value]. */
function read(env: GorgiasEnv, v: GorgiasVar): [string, string] {
  for (const name of [v.name, ...v.aliases]) {
    const value = String(env[name] ?? "").trim();
    if (value) return [name, value];
  }
  return [v.name, ""];
}

/** The three values when they are all there and readable, else null. Server side only (the key is in it). */
export function readGorgiasEnv(env: GorgiasEnv): { domain: string; email: string; apiKey: string } | null {
  const s = gorgiasEnvStatus(env);
  if (!s.configured || !s.domain) return null;
  const [, email] = read(env, GORGIAS_VARS[1]);
  const [, apiKey] = read(env, GORGIAS_VARS[2]);
  return { domain: s.domain, email, apiKey };
}

export function gorgiasEnvStatus(env: GorgiasEnv): GorgiasEnvStatus {
  const missing: GorgiasVarName[] = [];
  const invalid: GorgiasEnvStatus["invalid"] = [];
  const [, rawDomain] = read(env, GORGIAS_VARS[0]);
  const domain = gorgiasDomain(rawDomain);
  if (!rawDomain) missing.push("GORGIAS_DOMAIN");
  else if (!domain) invalid.push({ name: "GORGIAS_DOMAIN", reason: "illisible : écrire le nom seul, par ex. resell-lausanne" });
  const [emailName, email] = read(env, GORGIAS_VARS[1]);
  if (!email) missing.push("GORGIAS_USER_EMAIL");
  else if (!isEmail(email)) invalid.push({ name: emailName, reason: "ce n'est pas une adresse e-mail" });
  const [, apiKey] = read(env, GORGIAS_VARS[2]);
  if (!apiKey) missing.push("GORGIAS_API_KEY");
  return { configured: missing.length === 0 && invalid.length === 0, missing, invalid, domain };
}

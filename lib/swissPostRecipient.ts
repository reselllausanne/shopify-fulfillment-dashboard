/**
 * Swiss Post Barcode / DCAPI recipient addressing.
 *
 * Docs (handbuch.post.ch + developer.post.ch):
 * - personallyAddressed=true (default): person first (particulier)
 * - personallyAddressed=false: company first, then recipient (professionnel)
 * - Name1: last name (+ first if no Firstname) OR company name (max 35)
 * - Firstname: person first name (optional)
 * - Name2: dept / company suffix / contact
 * - Name3: Attn/FAO / c/o / further contact
 *
 * Always put the natural person on the label when known (Name2/Name3 for business).
 */

export const SWISS_POST_RECIPIENT_NAME_MAX = 35;

export type SwissPostRecipientPayload = {
  personallyAddressed: boolean;
  name1: string;
  firstName: string | null;
  name2: string | null;
  name3: string | null;
  street: string;
  zip: string;
  city: string;
  country: string;
  phone: string | null;
  email: string | null;
};

export type SwissPostRecipientNameFields = Pick<
  SwissPostRecipientPayload,
  "personallyAddressed" | "name1" | "firstName" | "name2" | "name3"
>;

export function normalizeSwissPostText(value: unknown): string {
  return String(value ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Strip characters Swiss Post's DCAPI name `Pattern` rejects (brackets, commas,
 * etc.). Mirrors the proven street allow-set: letters, numbers, whitespace and
 * `. - / ' ’`. Prevents "Pattern" rejections like
 * `Hitachi Energy Ltd, CHPGS [Dietlikon SV/2657]`.
 */
export function sanitizeSwissPostName(value: unknown): string {
  return normalizeSwissPostText(value)
    .replace(/[^\p{L}\p{N}\s.\-/'’]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function truncateSwissPostName(value: string, max = SWISS_POST_RECIPIENT_NAME_MAX): string {
  const sanitized = sanitizeSwissPostName(value);
  if (sanitized.length <= max) return sanitized;
  return sanitized.slice(0, max).trim();
}

export function isSwissPostBusinessCustomerType(customerType?: string | null): boolean {
  const t = normalizeSwissPostText(customerType).toLowerCase();
  return ["company", "business", "organisation", "organization", "b2b"].includes(t);
}

export function isSwissPostPrivateCustomerType(customerType?: string | null): boolean {
  const t = normalizeSwissPostText(customerType).toLowerCase();
  return ["private_customer", "private", "person", "individual", "b2c"].includes(t);
}

export function looksLikeSwissPostBusinessName(name: string): boolean {
  const normalized = ` ${name.toLowerCase()} `;
  return [
    " ag ",
    " gmbh ",
    " sa ",
    " sarl ",
    " ltd ",
    " llc ",
    " inc ",
    " company ",
    " co ",
    " shop ",
    " digitec ",
    " galaxus ",
    " sàrl ",
    " s.a. ",
    " s.a ",
    " bv ",
    " nv ",
  ].some((needle) => normalized.includes(needle));
}

/** Galaxus ORDP often puts marketplace legal name as recipient — not the end customer. */
export function isGalaxusMarketplacePlaceholderName(name: string | null | undefined): boolean {
  const n = normalizeSwissPostText(name).toLowerCase();
  if (!n) return false;
  if (n.includes("digitec")) return true;
  if (/\bgalaxus\b/.test(n) && /\bag\b/.test(n)) return true;
  return n === "galaxus";
}

/** Warehouse dock / gate codes — keep Digitec as label name1. */
export function isGalaxusFacilityOrDockReference(name: string | null | undefined): boolean {
  const n = normalizeSwissPostText(name);
  if (!n) return false;
  return /\b(dock|tor\s*\d|gate|halle|ramp|wareneingang|receiving|lager|gdn[- ])/i.test(n);
}

function sameName(a: string | null | undefined, b: string | null | undefined): boolean {
  const left = normalizeSwissPostText(a).toLowerCase();
  const right = normalizeSwissPostText(b).toLowerCase();
  return Boolean(left) && left === right;
}

function joinPersonName(firstName?: string | null, lastName?: string | null): string {
  return [normalizeSwissPostText(firstName), normalizeSwissPostText(lastName)].filter(Boolean).join(" ");
}

function splitPersonName(rawName: string): { firstName: string | null; name1: string } {
  const cleaned = normalizeSwissPostText(rawName);
  if (!cleaned) return { firstName: null, name1: "" };
  if (looksLikeSwissPostBusinessName(cleaned)) {
    return { firstName: null, name1: cleaned };
  }
  const parts = cleaned.split(" ").filter(Boolean);
  if (parts.length < 2) {
    return { firstName: null, name1: cleaned };
  }
  const firstName = parts[0];
  const name1 = parts.slice(1).join(" ").trim();
  if (!name1) return { firstName: null, name1: cleaned };
  return { firstName, name1 };
}

/**
 * Resolve Name1 / Firstname / Name2 / Name3 + personallyAddressed for Post labels.
 */
export function buildSwissPostRecipientNameFields(input: {
  /** Explicit company / organisation (Shopify `company`, Galaxus business recipientName). */
  company?: string | null;
  /** Natural person full name (customer / contact / reference person). */
  personName?: string | null;
  firstName?: string | null;
  lastName?: string | null;
  /** Galaxus UDX.DG.CUSTOMER_TYPE: `company` | `private_customer` */
  customerType?: string | null;
  /** Department / NAME2 leftover when not the person. */
  department?: string | null;
}): SwissPostRecipientNameFields {
  const company = normalizeSwissPostText(input.company) || null;
  const department = normalizeSwissPostText(input.department) || null;
  const explicitFirst = normalizeSwissPostText(input.firstName) || null;
  const explicitLast = normalizeSwissPostText(input.lastName) || null;
  const joinedExplicit = joinPersonName(explicitFirst, explicitLast) || null;
  const personName =
    normalizeSwissPostText(input.personName) || joinedExplicit || null;

  const forcedPrivate = isSwissPostPrivateCustomerType(input.customerType);
  const forcedBusiness = isSwissPostBusinessCustomerType(input.customerType);

  const companyLooksBusiness = company ? looksLikeSwissPostBusinessName(company) : false;
  const personLooksBusiness = personName ? looksLikeSwissPostBusinessName(personName) : false;

  const hasDistinctCompany =
    Boolean(company) && (!personName || !sameName(company, personName));

  const isBusiness =
    !forcedPrivate &&
    (forcedBusiness ||
      hasDistinctCompany ||
      companyLooksBusiness ||
      (!company && personLooksBusiness));

  if (isBusiness) {
    const companyName =
      company ||
      (personLooksBusiness ? personName : null) ||
      personName ||
      "";

    let contact: string | null = null;
    if (personName && !sameName(personName, companyName) && !looksLikeSwissPostBusinessName(personName)) {
      contact = personName;
    } else if (
      joinedExplicit &&
      !sameName(joinedExplicit, companyName) &&
      !looksLikeSwissPostBusinessName(joinedExplicit)
    ) {
      contact = joinedExplicit;
    }

    const name2 = contact
      ? truncateSwissPostName(contact)
      : department && !sameName(department, companyName)
        ? truncateSwissPostName(department)
        : null;

    const name3 =
      contact && department && !sameName(department, contact) && !sameName(department, companyName)
        ? truncateSwissPostName(department)
        : null;

    return {
      personallyAddressed: false,
      name1: truncateSwissPostName(companyName),
      firstName: null,
      name2,
      name3,
    };
  }

  // Particulier
  let firstName: string | null = explicitFirst;
  let name1 = explicitLast || "";

  if (!name1) {
    const source = personName || company || "";
    if (explicitFirst && personName && personName.toLowerCase().startsWith(explicitFirst.toLowerCase())) {
      const rest = personName.slice(explicitFirst.length).trim();
      name1 = rest || source;
    } else {
      const split = splitPersonName(source);
      firstName = firstName || split.firstName;
      name1 = split.name1 || source;
    }
  }

  const name2 =
    department && !sameName(department, name1) && !sameName(department, joinPersonName(firstName, name1))
      ? truncateSwissPostName(department)
      : null;

  return {
    personallyAddressed: true,
    name1: truncateSwissPostName(name1 || personName || company || ""),
    firstName: firstName ? truncateSwissPostName(firstName) : null,
    name2,
    name3: null,
  };
}

/** House number alone: 8 / 3b / 12A (not a street name). */
function isSwissPostHouseNumberOnly(value: string): boolean {
  return /^\d+[a-zA-Z]?$/u.test(value.trim());
}

/**
 * Access / delivery notes that must not become the street line.
 * Galaxus often puts these in address2; Swiss Post street Pattern rejects them.
 */
function isSwissPostAccessNote(value: string): boolean {
  const raw = value.trim();
  if (!raw) return false;
  return /\b(door\s*code|digicode|code\s*(porte|digicode|acces|accès)?|buzzer|klingel|étage|etage|floor|appartement|apartment|apt\.?|app\.?|interphone|c\/o)\b/iu.test(
    raw
  );
}

/**
 * Access note written INSIDE address1 after the house number, e.g.
 * "Rue de la Navigation 21bis. Appt: 3.05" or "Bahnhofstrasse 4 3. Stock" → the street stops before the note.
 * Returns the street part and the note (kept for Name2/Name3), or note=null when there is none.
 */
export function splitSwissPostStreetAccessNote(address1: unknown): { street: string; note: string | null } {
  const raw = normalizeSwissPostText(address1);
  if (!raw) return { street: "", note: null };
  // "c/o Marie Exemple. rue du Lac 38bis": the host's name comes first, the street after it.
  const careOf = /^(c\/o\s+[^.,;:\d]+?)\s*[.,;:]\s*(\S.*\d.*)$/iu.exec(raw);
  if (careOf) {
    const rest = splitSwissPostStreetAccessNote(careOf[2]);
    return { street: rest.street, note: [normalizeSwissPostText(careOf[1]), rest.note].filter(Boolean).join(" ") };
  }
  const keyword =
    "appt?\\.?|apt\\.?|app\\.?|appartement|apartment|wohnung|whg\\.?|étage|etage|floor|stock|og|eg|c\\/o|chez|digicode|interphone|buzzer|klingel|door\\s*code|code\\s*(?:porte|d'entrée|entree|bâtiment|batiment|acces|accès)?|bâtiment|batiment|bat\\.?|entrée|entree|escalier|esc\\.?|porte|door|niveau|lvl|level|boîte\\s*aux\\s*lettres|bal";
  // street … house number (21, 21bis, 21 bis, 12A) · separator · note (optionally "3. Stock" / "2e étage" / "Appt: 3.05" …)
  const match = new RegExp(
    `^(.*?\\d+(?:\\s?(?:bis|ter|quater)|[a-zA-Z])?)\\s*[.,;:\\-–/]*\\s+((?:\\d+(?:er|e|ème|eme|st|nd|rd|th)?\\.?\\s*)?(?:${keyword})\\b\\s*[:.\\-]?\\s*.*)$`,
    "iu"
  ).exec(raw);
  if (!match) return { street: raw, note: null };
  const street = (match[1] ?? "").replace(/[\s.,;:\-–/]+$/u, "").trim();
  const note = normalizeSwissPostText(match[2]).replace(/[\s.,;:]+$/u, "");
  if (!street || !/\d/.test(street)) return { street: raw, note: null };
  return { street, note: note || null };
}

export function sanitizeStreetForSwissPost(baseStreet: unknown, extraStreet?: unknown): string {
  const base = splitSwissPostStreetAccessNote(baseStreet).street;
  const extra = normalizeSwissPostText(extraStreet);
  let street = base;

  if (!street && extra && !isSwissPostAccessNote(extra)) {
    street = extra;
  }

  // Comma in street:
  // - French prefix: "11, rue des Eaux-Vives" → "11 rue des Eaux-Vives"
  // - CH/FR suffix: "Rue des Maraîchers, 8" → "Rue des Maraîchers 8"
  // - Marketplace note: "Bahnhofstrasse 1, Dock A19" → keep left only
  if (street.includes(",")) {
    const [left, ...rest] = street.split(",");
    const leftTrim = (left ?? "").trim();
    const rightTrim = rest.join(",").trim();
    const leftIsHouseNumberOnly = isSwissPostHouseNumberOnly(leftTrim);
    const rightIsHouseNumberOnly = isSwissPostHouseNumberOnly(rightTrim);
    if (leftIsHouseNumberOnly && rightTrim) {
      street = `${leftTrim} ${rightTrim}`.trim();
    } else if (rightIsHouseNumberOnly && leftTrim) {
      street = `${leftTrim} ${rightTrim}`.trim();
    } else {
      street = leftTrim || street;
    }
  }

  // Only append address2 when street still lacks a number and address2 is a real
  // house number / street fragment — never door-code / floor notes.
  if (
    !/\d/.test(street) &&
    extra &&
    /\d/.test(extra) &&
    !isSwissPostAccessNote(extra)
  ) {
    street = `${street} ${extra}`.trim();
  }

  street = street
    .replace(/[^\p{L}\p{N}\s.\-/'’]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    // "21bis." / "8," → no punctuation after the house number
    .replace(/(\d[a-zA-Z]{0,3})[.,;:\-/]+$/u, "$1");

  return street;
}

export function normalizeSwissPostCountryCode(value: unknown): string | null {
  const raw = String(value ?? "").trim();
  if (!raw) return null;
  const upper = raw.toUpperCase();
  if (/^[A-Z]{2}$/.test(upper)) return upper;
  const lower = raw.toLowerCase();
  if (["schweiz", "suisse", "svizzera", "switzerland", "swiss"].includes(lower)) return "CH";
  if (["deutschland", "germany"].includes(lower)) return "DE";
  if (["france"].includes(lower)) return "FR";
  if (["italy", "italia"].includes(lower)) return "IT";
  if (["austria", "österreich", "osterreich"].includes(lower)) return "AT";
  return null;
}

export function normalizeSwissPostPostalCode(value: unknown): string | null {
  const raw = String(value ?? "").trim();
  if (!raw) return null;
  return raw.replace(/^CH[\s-]*/i, "").trim();
}

export function buildSwissPostRecipient(input: {
  company?: string | null;
  personName?: string | null;
  firstName?: string | null;
  lastName?: string | null;
  customerType?: string | null;
  department?: string | null;
  address1?: unknown;
  address2?: unknown;
  postalCode?: unknown;
  city?: unknown;
  countryCodeOrName?: unknown;
  phone?: string | null;
  email?: string | null;
}): SwissPostRecipientPayload {
  const names = buildSwissPostRecipientNameFields({
    company: input.company,
    personName: input.personName,
    firstName: input.firstName,
    lastName: input.lastName,
    customerType: input.customerType,
    department: input.department,
  });

  const country = normalizeSwissPostCountryCode(input.countryCodeOrName) ?? "CH";
  const zip = normalizeSwissPostPostalCode(input.postalCode) ?? "";
  const split = splitSwissPostStreetAccessNote(input.address1);
  const baseStreet = split.street;
  const extraStreet = normalizeSwissPostText(input.address2);
  const street = sanitizeStreetForSwissPost(baseStreet, extraStreet);

  // An access note found inside address1 ("Appt 3.05", "3. Stock") goes on the label as Name2/Name3, never in the street.
  let { name2, name3 } = names;
  if (split.note) {
    if (!name2) name2 = truncateSwissPostName(split.note);
    else if (!name3) name3 = truncateSwissPostName(split.note);
  }
  // If address2 was not used as street continuation and is not already a name field, keep as name2/3 filler.
  const leftover =
    extraStreet &&
    extraStreet !== street &&
    !sameName(extraStreet, names.name1) &&
    !sameName(extraStreet, names.name2) &&
    !sameName(extraStreet, joinPersonName(names.firstName, names.name1))
      ? extraStreet
      : null;

  if (leftover) {
    if (!name2) name2 = truncateSwissPostName(leftover);
    else if (!name3) name3 = truncateSwissPostName(leftover);
  }

  return {
    ...names,
    name2,
    name3,
    street,
    zip,
    city: normalizeSwissPostText(input.city) || "",
    country,
    phone: normalizeSwissPostText(input.phone) || null,
    email: normalizeSwissPostText(input.email) || null,
  };
}

function firstNonEmptyGalaxusText(...values: unknown[]): string {
  for (const value of values) {
    const text = normalizeSwissPostText(value);
    if (text) return text;
  }
  return "";
}

/** Human-readable end customer for ops UI (scan GTIN table, direct delivery, etc.). */
export function galaxusEndCustomerDisplayName(order: {
  referencePerson?: string | null;
  customerName?: string | null;
  recipientName?: string | null;
}): string {
  const ref = normalizeSwissPostText(order.referencePerson);
  const customer = normalizeSwissPostText(order.customerName);
  const recipient = normalizeSwissPostText(order.recipientName);
  if (
    ref &&
    !isGalaxusFacilityOrDockReference(ref) &&
    (isGalaxusMarketplacePlaceholderName(customer) ||
      isGalaxusMarketplacePlaceholderName(recipient) ||
      !customer)
  ) {
    return ref;
  }
  return firstNonEmptyGalaxusText(customer, recipient, ref);
}

export type GalaxusScanDisplayRecipient = {
  name: string | null;
  city: string | null;
  postalCode: string | null;
  countryCode: string | null;
};

/** Resolve scan/UI recipient line (name + city/zip) for a Galaxus order row. */
export function galaxusScanDisplayRecipient(order: {
  referencePerson?: string | null;
  customerName?: string | null;
  recipientName?: string | null;
  recipientCity?: string | null;
  recipientPostalCode?: string | null;
  recipientCountryCode?: string | null;
  customerCity?: string | null;
  customerPostalCode?: string | null;
  customerCountryCode?: string | null;
}): GalaxusScanDisplayRecipient {
  const displayName = galaxusEndCustomerDisplayName(order);
  const recipientIsPlaceholder = isGalaxusMarketplacePlaceholderName(order.recipientName);
  const useCustomerGeo =
    recipientIsPlaceholder &&
    Boolean(displayName) &&
    displayName !== normalizeSwissPostText(order.recipientName);

  return {
    name: displayName || normalizeSwissPostText(order.recipientName) || null,
    city: (useCustomerGeo ? order.customerCity : order.recipientCity) ?? order.customerCity ?? null,
    postalCode:
      (useCustomerGeo ? order.customerPostalCode : order.recipientPostalCode) ??
      order.customerPostalCode ??
      null,
    countryCode:
      (useCustomerGeo ? order.customerCountryCode : order.recipientCountryCode) ??
      order.customerCountryCode ??
      null,
  };
}

/** Galaxus order → Post recipient (company vs private_customer + referencePerson). */
export function buildSwissPostRecipientFromGalaxusOrder(order: {
  recipientName?: string | null;
  recipientAddress1?: string | null;
  recipientAddress2?: string | null;
  recipientPostalCode?: string | null;
  recipientCity?: string | null;
  recipientCountry?: string | null;
  recipientCountryCode?: string | null;
  recipientPhone?: string | null;
  recipientEmail?: string | null;
  customerName?: string | null;
  customerAddress1?: string | null;
  customerAddress2?: string | null;
  customerPostalCode?: string | null;
  customerCity?: string | null;
  customerCountry?: string | null;
  customerCountryCode?: string | null;
  customerPhone?: string | null;
  customerEmail?: string | null;
  referencePerson?: string | null;
  customerType?: string | null;
}): SwissPostRecipientPayload {
  const hasRecipient =
    Boolean(order.recipientName) ||
    Boolean(order.recipientAddress1) ||
    Boolean(order.recipientPostalCode) ||
    Boolean(order.recipientCity) ||
    Boolean(order.recipientCountry) ||
    Boolean(order.recipientCountryCode);

  const primaryName = hasRecipient
    ? normalizeSwissPostText(order.recipientName)
    : normalizeSwissPostText(order.customerName);
  const customerName = normalizeSwissPostText(order.customerName) || null;
  const contact = normalizeSwissPostText(order.referencePerson) || null;
  const customerType = order.customerType ?? null;

  // ORDP often sets recipientName/customerName = "Digitec Galaxus AG" even for
  // direct-to-end-customer parcels (customerType=company included). Never put the
  // marketplace legal name on the Swiss Post label when we have a real end-customer
  // contact. Warehouse dock codes (Dock A19) keep Digitec as name1.
  const marketplacePlaceholder =
    isGalaxusMarketplacePlaceholderName(primaryName) ||
    isGalaxusMarketplacePlaceholderName(customerName);
  const endCustomerContact =
    contact && !isGalaxusFacilityOrDockReference(contact) ? contact : null;

  if (marketplacePlaceholder && endCustomerContact) {
    return buildSwissPostRecipient({
      company: null,
      personName: endCustomerContact,
      // Force particulier layout so Name1/Firstname are the real person.
      customerType: "private_customer",
      department: null,
      address1: hasRecipient ? order.recipientAddress1 : order.customerAddress1,
      address2: hasRecipient ? order.recipientAddress2 : order.customerAddress2,
      postalCode: hasRecipient ? order.recipientPostalCode : order.customerPostalCode,
      city: hasRecipient ? order.recipientCity : order.customerCity,
      countryCodeOrName: hasRecipient
        ? order.recipientCountryCode ?? order.recipientCountry
        : order.customerCountryCode ?? order.customerCountry,
      phone: hasRecipient
        ? order.recipientPhone ?? null
        : order.customerPhone ?? order.recipientPhone ?? null,
      email: hasRecipient
        ? order.recipientEmail ?? order.customerEmail ?? null
        : order.customerEmail ?? null,
    });
  }

  const isBusiness =
    isSwissPostBusinessCustomerType(customerType) ||
    (!isSwissPostPrivateCustomerType(customerType) &&
      (looksLikeSwissPostBusinessName(primaryName) ||
        Boolean(contact && primaryName && !sameName(contact, primaryName))));

  // Always prefer a natural-person line when known (reference person, else distinct customer name).
  const businessPerson =
    contact ||
    (customerName && !sameName(customerName, primaryName) && !looksLikeSwissPostBusinessName(customerName)
      ? customerName
      : null);

  // Galaxus DD often sets recipientName=Digitec Galaxus AG + referencePerson=end customer
  // while customerType=private_customer. Prefer the reference person so the label shows Kees,
  // not Digitec, when the marketplace name is the only "recipient".
  const privatePerson =
    contact && (!primaryName || looksLikeSwissPostBusinessName(primaryName) || sameName(primaryName, customerName))
      ? contact
      : primaryName || contact || customerName;

  return buildSwissPostRecipient({
    company: isBusiness ? primaryName || null : null,
    personName: isBusiness ? businessPerson : privatePerson,
    customerType,
    department: null,
    address1: hasRecipient ? order.recipientAddress1 : order.customerAddress1,
    address2: hasRecipient ? order.recipientAddress2 : order.customerAddress2,
    postalCode: hasRecipient ? order.recipientPostalCode : order.customerPostalCode,
    city: hasRecipient ? order.recipientCity : order.customerCity,
    countryCodeOrName: hasRecipient
      ? order.recipientCountryCode ?? order.recipientCountry
      : order.customerCountryCode ?? order.customerCountry,
    phone: hasRecipient
      ? order.recipientPhone ?? null
      : order.customerPhone ?? order.recipientPhone ?? null,
    email: hasRecipient
      ? order.recipientEmail ?? order.customerEmail ?? null
      : order.customerEmail ?? null,
  });
}

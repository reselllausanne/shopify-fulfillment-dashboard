/**
 * The scanner is a keyboard: set to a US layout on a Windows PC in Swiss/German layout, it types Y for Z and Z for Y.
 * Every UPS number starts with "1Z" and has 18 characters, so "1Y" + 16 is always a UPS label read that way (2026-12-28:
 * the parcel was taken for a typed search and never matched its order). Both letters are swapped back. Nothing else is
 * guessed: carriers with digits only are not affected.
 */
export function fixSwappedUpsCode(raw: string): string {
  const value = String(raw ?? "");
  if (!/^(?:\][A-Za-z]\d)?1Y[0-9A-Z]{16}$/i.test(value.trim())) return value;
  const swap: Record<string, string> = { Y: "Z", Z: "Y", y: "z", z: "y" };
  const code = value.trim().replace(/^\][A-Za-z]\d/, "");
  return code.replace(/[YZ]/gi, (c) => swap[c]);
}

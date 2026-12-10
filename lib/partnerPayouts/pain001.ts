import { checkIban, normalizeBic, isValidBic } from "./iban";
import { rappenToDecimal } from "./money";
import { zurichParts } from "./schedule";
import { toCsv } from "./csv";
import type { DebtorConfig } from "./config";

/**
 * Swiss ISO 20022 credit transfer file: pain.001.001.09 (customer credit transfer initiation, Swiss Payment
 * Standards). One group header, one payment information block (batch booking, one debit), one credit transfer
 * per payout. PURE: the caller gives the debtor, the payments and the dates.
 *
 * Amounts have two decimals, the end-to-end id and the remittance information carry the statement number.
 */

export const PAIN001_NAMESPACE = "urn:iso:std:iso:20022:tech:xsd:pain.001.001.09";

export type CreditTransfer = {
  /** Statement number: end-to-end id and remittance text. */
  statementNumber: string;
  amountRappen: number;
  creditorName: string;
  iban: string;
  bic: string | null;
  street: string | null;
  postCode: string | null;
  city: string | null;
  country: string | null;
};

export type Pain001Input = {
  msgId: string;
  createdAt: Date;
  /** YYYY-MM-DD, Zurich business day. */
  executionDate: string;
  debtor: DebtorConfig;
  transfers: CreditTransfer[];
};

export type Pain001Output = { xml: string; msgId: string; nbOfTxs: number; ctrlSum: string; ctrlSumRappen: number };

export class Pain001Error extends Error {}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");

/** Latin characters only (the Swiss Payment Standards character set), no control characters, bounded length. */
export function sanitizeText(value: string | null | undefined, max: number): string {
  const clean = String(value ?? "")
    .normalize("NFC")
    .replace(/[^A-Za-z0-9À-ÿŒœŠšŽžŸ /\-?:().,'+&]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return clean.slice(0, max).trim();
}

const tag = (name: string, value: string) => `<${name}>${esc(value)}</${name}>`;

function postalAddress(a: { street: string | null; postCode: string | null; city: string | null; country: string | null }, indent: string): string {
  const parts: string[] = [];
  const street = sanitizeText(a.street, 70);
  const post = sanitizeText(a.postCode, 16);
  const city = sanitizeText(a.city, 35);
  const country = String(a.country ?? "").trim().toUpperCase();
  if (street) parts.push(tag("StrtNm", street));
  if (post) parts.push(tag("PstCd", post));
  if (city) parts.push(tag("TwnNm", city));
  if (/^[A-Z]{2}$/.test(country)) parts.push(tag("Ctry", country));
  if (parts.length === 0) return "";
  return `${indent}<PstlAdr>\n${parts.map((p) => `${indent}  ${p}`).join("\n")}\n${indent}</PstlAdr>\n`;
}

function localDateTime(at: Date): string {
  const p = zurichParts(at);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${p.year}-${two(p.month)}-${two(p.day)}T${two(p.hour)}:${two(p.minute)}:${two(p.second)}`;
}

export function buildPain001(input: Pain001Input): Pain001Output {
  const { debtor, transfers } = input;
  if (transfers.length === 0) throw new Pain001Error("Aucun versement à exporter.");
  if (!/^[A-Za-z0-9\-]{1,35}$/.test(input.msgId)) throw new Pain001Error("Identifiant de message invalide (35 caractères, lettres, chiffres et tirets).");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.executionDate)) throw new Pain001Error("Date d'exécution invalide (AAAA-MM-JJ).");
  const debtorName = sanitizeText(debtor.name, 70);
  if (!debtorName) throw new Pain001Error("PAYOUT_DEBTOR_NAME manquant.");
  const debtorIban = checkIban(debtor.iban);
  if (!debtorIban.ok) throw new Pain001Error(`PAYOUT_DEBTOR_IBAN : ${debtorIban.error}`);
  if (debtor.bic && !isValidBic(debtor.bic)) throw new Pain001Error("PAYOUT_DEBTOR_BIC invalide.");

  const seen = new Set<string>();
  let ctrl = 0;
  const txs = transfers.map((t, index) => {
    if (!Number.isSafeInteger(t.amountRappen) || t.amountRappen <= 0) throw new Pain001Error(`${t.statementNumber} : montant invalide.`);
    if (seen.has(t.statementNumber)) throw new Pain001Error(`${t.statementNumber} : relevé en double dans le fichier.`);
    seen.add(t.statementNumber);
    const iban = checkIban(t.iban);
    if (!iban.ok) throw new Pain001Error(`${t.statementNumber} : ${iban.error}`);
    const name = sanitizeText(t.creditorName, 70);
    if (!name) throw new Pain001Error(`${t.statementNumber} : nom du bénéficiaire manquant.`);
    ctrl += t.amountRappen;
    const bic = t.bic ? normalizeBic(t.bic) : "";
    if (bic && !isValidBic(bic)) throw new Pain001Error(`${t.statementNumber} : BIC invalide.`);
    return (
      `      <CdtTrfTxInf>\n` +
      `        <PmtId>\n          ${tag("InstrId", String(index + 1))}\n          ${tag("EndToEndId", t.statementNumber)}\n        </PmtId>\n` +
      `        <Amt>\n          <InstdAmt Ccy="CHF">${rappenToDecimal(t.amountRappen)}</InstdAmt>\n        </Amt>\n` +
      (bic ? `        <CdtrAgt>\n          <FinInstnId>\n            ${tag("BICFI", bic)}\n          </FinInstnId>\n        </CdtrAgt>\n` : "") +
      `        <Cdtr>\n          ${tag("Nm", name)}\n${postalAddress(t, "          ")}        </Cdtr>\n` +
      `        <CdtrAcct>\n          <Id>\n            ${tag("IBAN", iban.iban)}\n          </Id>\n        </CdtrAcct>\n` +
      `        <RmtInf>\n          ${tag("Ustrd", sanitizeText(`Versement ${t.statementNumber}`, 140))}\n        </RmtInf>\n` +
      `      </CdtTrfTxInf>\n`
    );
  });
  const ctrlSum = rappenToDecimal(ctrl);
  const n = String(transfers.length);
  const debtorBic = debtor.bic ? normalizeBic(debtor.bic) : "";
  const xml =
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<Document xmlns="${PAIN001_NAMESPACE}" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:schemaLocation="${PAIN001_NAMESPACE} pain.001.001.09.xsd">\n` +
    `  <CstmrCdtTrfInitn>\n` +
    `    <GrpHdr>\n      ${tag("MsgId", input.msgId)}\n      ${tag("CreDtTm", localDateTime(input.createdAt))}\n      ${tag("NbOfTxs", n)}\n      ${tag("CtrlSum", ctrlSum)}\n` +
    `      <InitgPty>\n        ${tag("Nm", debtorName)}\n      </InitgPty>\n    </GrpHdr>\n` +
    `    <PmtInf>\n      ${tag("PmtInfId", `${input.msgId}-1`)}\n      ${tag("PmtMtd", "TRF")}\n      ${tag("BtchBookg", "true")}\n      ${tag("NbOfTxs", n)}\n      ${tag("CtrlSum", ctrlSum)}\n` +
    `      <ReqdExctnDt>\n        ${tag("Dt", input.executionDate)}\n      </ReqdExctnDt>\n` +
    `      <Dbtr>\n        ${tag("Nm", debtorName)}\n${postalAddress({ street: debtor.street, postCode: debtor.postCode, city: debtor.city, country: debtor.country }, "        ")}      </Dbtr>\n` +
    `      <DbtrAcct>\n        <Id>\n          ${tag("IBAN", debtorIban.iban)}\n        </Id>\n      </DbtrAcct>\n` +
    `      <DbtrAgt>\n        <FinInstnId>\n` +
    (debtorBic ? `          ${tag("BICFI", debtorBic)}\n` : `          <Othr>\n            ${tag("Id", "NOTPROVIDED")}\n          </Othr>\n`) +
    `        </FinInstnId>\n      </DbtrAgt>\n` +
    txs.join("") +
    `    </PmtInf>\n  </CstmrCdtTrfInitn>\n</Document>\n`;
  return { xml, msgId: input.msgId, nbOfTxs: transfers.length, ctrlSum, ctrlSumRappen: ctrl };
}

/** The same payments as a spreadsheet, for the person who pays by hand or checks the file. */
export function buildPayoutCsv(transfers: CreditTransfer[], executionDate: string): string {
  return toCsv(
    ["Numéro de relevé", "Bénéficiaire", "IBAN", "BIC", "Montant CHF", "Référence", "Date d'exécution"],
    transfers.map((t) => [t.statementNumber, t.creditorName, t.iban, t.bic ?? "", { n: rappenToDecimal(t.amountRappen) }, `Versement ${t.statementNumber}`, executionDate])
  );
}

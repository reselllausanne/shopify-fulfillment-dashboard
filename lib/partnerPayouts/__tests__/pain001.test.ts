import { XMLParser, XMLValidator } from "fast-xml-parser";
import { describe, expect, it } from "vitest";
import type { DebtorConfig } from "../config";
import { PAIN001_NAMESPACE, Pain001Error, buildPain001, buildPayoutCsv, sanitizeText, type CreditTransfer, type Pain001Input } from "../pain001";

const debtor: DebtorConfig = { name: "Resell Lausanne Sàrl", iban: "CH93 0076 2011 6238 5295 7", bic: "BCVLCH2LXXX", street: "Rue du Lac 1", postCode: "1003", city: "Lausanne", country: "CH" };

const transfer = (over: Partial<CreditTransfer> = {}): CreditTransfer => ({
  statementNumber: "2026-000001",
  amountRappen: 20450,
  creditorName: "Sneakers SA",
  iban: "DE89 3704 0044 0532 0130 00",
  bic: "COBADEFFXXX",
  street: "Hauptstrasse 5",
  postCode: "10115",
  city: "Berlin",
  country: "DE",
  ...over,
});

const input = (transfers: CreditTransfer[], over: Partial<Pain001Input> = {}): Pain001Input => ({
  msgId: "PAY-20261210-1",
  createdAt: new Date("2026-12-10T10:30:15Z"),
  executionDate: "2026-12-11",
  debtor,
  transfers,
  ...over,
});

const parse = (xml: string) => new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "@_", parseTagValue: false }).parse(xml);
const asArray = <T,>(v: T | T[]): T[] => (Array.isArray(v) ? v : [v]);

describe("pain.001.001.09 export", () => {
  const out = buildPain001(input([transfer(), transfer({ statementNumber: "2026-000002", amountRappen: 7005, creditorName: "Boutique & Fils <Genève>", iban: "CH93 0076 2011 6238 5295 7", bic: null, country: "CH" })]));
  const doc = parse(out.xml);
  const initn = doc.Document.CstmrCdtTrfInitn;

  it("is well-formed XML in the pain.001.001.09 namespace", () => {
    expect(XMLValidator.validate(out.xml)).toBe(true);
    expect(out.xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true);
    expect(doc.Document["@_xmlns"]).toBe(PAIN001_NAMESPACE);
    expect(PAIN001_NAMESPACE.endsWith("pain.001.001.09")).toBe(true);
  });

  it("the group header counts the transactions and sums them to the rappen", () => {
    expect(initn.GrpHdr.MsgId).toBe("PAY-20261210-1");
    expect(initn.GrpHdr.NbOfTxs).toBe("2");
    expect(initn.GrpHdr.CtrlSum).toBe("274.55"); // 204.50 + 70.05
    expect(out.nbOfTxs).toBe(2);
    expect(out.ctrlSum).toBe("274.55");
    expect(out.ctrlSumRappen).toBe(27455);
    expect(initn.GrpHdr.InitgPty.Nm).toBe("Resell Lausanne Sàrl");
  });

  it("the payment block repeats the totals and names the debtor account", () => {
    const pmt = initn.PmtInf;
    expect(pmt.PmtMtd).toBe("TRF");
    expect(pmt.NbOfTxs).toBe("2");
    expect(pmt.CtrlSum).toBe("274.55");
    expect(pmt.ReqdExctnDt.Dt).toBe("2026-12-11");
    expect(pmt.DbtrAcct.Id.IBAN).toBe("CH9300762011623852957");
    expect(pmt.DbtrAgt.FinInstnId.BICFI).toBe("BCVLCH2LXXX");
  });

  it("CtrlSum equals the sum of the transaction amounts", () => {
    const txs = asArray(initn.PmtInf.CdtTrfTxInf) as any[];
    const sum = txs.reduce((s, t) => s + Math.round(Number(t.Amt.InstdAmt["#text"]) * 100), 0);
    expect(sum).toBe(out.ctrlSumRappen);
  });

  it("each transfer carries amount (2 decimals, CHF), IBAN, BIC, name and the statement number", () => {
    const txs = asArray(initn.PmtInf.CdtTrfTxInf) as any[];
    expect(txs).toHaveLength(2);
    expect(txs[0].Amt.InstdAmt["@_Ccy"]).toBe("CHF");
    expect(txs[0].Amt.InstdAmt["#text"]).toBe("204.50");
    expect(txs[0].CdtrAcct.Id.IBAN).toBe("DE89370400440532013000");
    expect(txs[0].CdtrAgt.FinInstnId.BICFI).toBe("COBADEFFXXX");
    expect(txs[0].Cdtr.Nm).toBe("Sneakers SA");
    expect(txs[0].Cdtr.PstlAdr).toMatchObject({ StrtNm: "Hauptstrasse 5", PstCd: "10115", TwnNm: "Berlin", Ctry: "DE" });
    expect(txs[0].PmtId.EndToEndId).toBe("2026-000001");
    expect(txs[0].RmtInf.Ustrd).toBe("Versement 2026-000001");
    expect(txs[1].Amt.InstdAmt["#text"]).toBe("70.05");
    expect(txs[1].CdtrAcct.Id.IBAN).toBe("CH9300762011623852957");
    expect(txs[1].CdtrAgt).toBeUndefined(); // no BIC given: the bank is found from the IBAN
  });

  it("escapes and cleans names so the file stays valid", () => {
    expect(out.xml).not.toContain("<Genève>");
    expect(out.xml).toContain("Boutique &amp; Fils");
    expect(sanitizeText("Jean <script>\u0000 Dupont\n\n", 70)).toBe("Jean script Dupont");
    expect(sanitizeText("x".repeat(100), 70)).toHaveLength(70);
    expect(sanitizeText("Zoë Müller-Çelik", 70)).toBe("Zoë Müller-Çelik");
  });

  it("uses the local time of Zurich for the creation date", () => {
    expect(initn.GrpHdr.CreDtTm).toBe("2026-12-10T11:30:15");
  });

  it("amounts never carry float noise, whatever the number of rappen", () => {
    for (const rappen of [1, 5, 10, 99, 100, 101, 10005, 12345678]) {
      const o = buildPain001(input([transfer({ amountRappen: rappen })]));
      expect(o.xml).toMatch(new RegExp(`<InstdAmt Ccy="CHF">${Math.floor(rappen / 100)}\\.${String(rappen % 100).padStart(2, "0")}</InstdAmt>`));
    }
  });

  it("falls back on NOTPROVIDED when the debtor has no BIC", () => {
    const o = buildPain001(input([transfer()], { debtor: { ...debtor, bic: null } }));
    expect(o.xml).toContain("<Id>NOTPROVIDED</Id>");
    expect(XMLValidator.validate(o.xml)).toBe(true);
  });

  describe("refuses a file that the bank would reject", () => {
    it.each([
      ["no payment", () => input([])],
      ["zero amount", () => input([transfer({ amountRappen: 0 })])],
      ["negative amount", () => input([transfer({ amountRappen: -100 })])],
      ["fractional rappen", () => input([transfer({ amountRappen: 10.5 })])],
      ["creditor IBAN with a bad check digit", () => input([transfer({ iban: "DE88 3704 0044 0532 0130 00" })])],
      ["same statement twice", () => input([transfer(), transfer()])],
      ["no creditor name", () => input([transfer({ creditorName: "  " })])],
      ["bad creditor BIC", () => input([transfer({ bic: "NOPE" })])],
      ["no debtor name", () => input([transfer()], { debtor: { ...debtor, name: "" } })],
      ["bad debtor IBAN", () => input([transfer()], { debtor: { ...debtor, iban: "CH00" } })],
      ["bad message id", () => input([transfer()], { msgId: "has space" })],
      ["bad execution date", () => input([transfer()], { executionDate: "11.12.2026" })],
    ])("%s", (_label, make) => {
      expect(() => buildPain001(make())).toThrow(Pain001Error);
    });
  });
});

describe("payout CSV", () => {
  it("lists the same payments, amounts with two decimals", () => {
    const csv = buildPayoutCsv([transfer(), transfer({ statementNumber: "2026-000002", amountRappen: 7005, creditorName: "=HYPERLINK(1)" })], "2026-12-11");
    const lines = csv.replace(/^﻿/, "").trim().split("\r\n");
    expect(lines[0]).toBe("Numéro de relevé;Bénéficiaire;IBAN;BIC;Montant CHF;Référence;Date d'exécution");
    expect(lines[1]).toBe("2026-000001;Sneakers SA;DE89 3704 0044 0532 0130 00;COBADEFFXXX;204.50;Versement 2026-000001;2026-12-11");
    expect(lines[2]).toContain("'=HYPERLINK(1)"); // never a formula
  });
});
